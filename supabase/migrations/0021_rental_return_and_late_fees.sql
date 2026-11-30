-- Prime Games — Phase 5: server-side rental return + hourly late fees
-- Target: poaxanthiifatydqbnqq.supabase.co (public). Idempotent + reversible.
-- Depends on: 0005, 0006, 0013, 0016, 0018, 0019.
--
-- CHANGES
--   1. replacement return_rental(): the late fee is computed SERVER-SIDE from
--      rentals.expected_return_at and rentals.actual_return_at:
--          fee = max(0, floor(complete_hours_late)) * 2000
--      Callers can no longer inject an arbitrary fee. Returning an already
--      returned rental is a no-op (idempotent; no new fee, no new ledger row).
--   2. Backdated returns (entered timestamp earlier than server now) require an
--      explicit reason and write a rental_return_audit row.
--   3. A pending late_fee ledger row is appended exactly once per rental so the
--      charge is traceable; customer_outstanding() keeps counting the debt via
--      rentals.late_fee (only settled payments offset it).
--   4. Console closes to available unless it has open maintenance; booking
--      closes to completed.
--
-- SECURITY: SECURITY INVOKER with pinned search_path; revoked from
-- PUBLIC/anon/authenticated, granted to service_role only. The edge function is
-- the sole caller and requires an admin token before invoking.

-- ---------------------------------------------------------------------------
-- Audit trail for authorised backdated returns (never stores secrets).
-- ---------------------------------------------------------------------------
create table if not exists public.rental_return_audit (
  id                uuid primary key default gen_random_uuid(),
  rental_id         uuid not null,
  entered_return_at timestamptz not null,
  recorded_at       timestamptz not null default now(),
  actor             text not null,
  reason            text not null,
  late_fee          integer not null default 0,
  constraint rental_return_audit_rental_id_fkey
    foreign key (rental_id) references public.rentals (id) on delete restrict,
  constraint rental_return_audit_reason_check
    check (char_length(btrim(reason)) between 3 and 500),
  constraint rental_return_audit_late_fee_check check (late_fee >= 0)
);

create index if not exists rental_return_audit_rental_idx
  on public.rental_return_audit (rental_id);
create index if not exists rental_return_audit_recorded_idx
  on public.rental_return_audit (recorded_at);

alter table public.rental_return_audit enable row level security;
revoke all on public.rental_return_audit from anon, authenticated;
grant all on public.rental_return_audit to service_role;

-- Exactly one pending late-fee obligation per rental (settled receipts may
-- still be appended when the customer actually pays).
create unique index if not exists payments_late_fee_pending_once
  on public.payments (rental_id)
  where kind = 'late_fee' and status = 'pending';

-- The old signature accepted p_late_fee from the caller; drop it so no client
-- can bypass server-side fee calculation.
drop function if exists public.return_rental(uuid, timestamptz, integer, text, text, text);

create or replace function public.return_rental(
  p_rental_id        uuid,
  p_actual_return_at timestamptz default null,
  p_condition_in     text default null,
  p_notes            text default null,
  p_backdate_reason  text default null,
  p_actor            text default 'system'
)
returns public.rentals
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_rental      public.rentals;
  v_actual      timestamptz;
  v_fee         integer := 0;
  v_hours       numeric;
  v_condition   text;
  v_reason      text;
  v_backdated   boolean := false;
begin
  perform set_config('app.actor', coalesce(p_actor, 'system'), true);

  select * into v_rental from public.rentals where id = p_rental_id for update;
  if not found then
    raise exception 'rental_not_found' using errcode = 'P0002';
  end if;

  -- Idempotent: a repeated return never recalculates the fee or appends rows.
  if v_rental.status = 'returned' then
    return v_rental;
  end if;
  if v_rental.status not in ('active', 'overdue') then
    raise exception 'rental_not_active' using errcode = 'P0001';
  end if;

  v_actual := coalesce(p_actual_return_at, now());
  if v_actual > now() + interval '2 minutes' then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if v_rental.start_at is not null and v_actual < v_rental.start_at then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;

  v_reason := nullif(btrim(coalesce(p_backdate_reason, '')), '');
  if v_actual < now() - interval '2 minutes' then
    if v_reason is null or char_length(v_reason) < 3 then
      raise exception 'backdate_reason_required' using errcode = 'P0001';
    end if;
    if char_length(v_reason) > 500 then
      raise exception 'invalid_input' using errcode = 'P0001';
    end if;
    v_backdated := true;
  end if;

  -- Late fee: TZS 2,000 for every COMPLETE hour past due. Never rounds up.
  if v_rental.expected_return_at is not null
     and v_actual > v_rental.expected_return_at then
    v_hours := floor(extract(epoch from (v_actual - v_rental.expected_return_at)) / 3600);
    v_fee := greatest(0, (v_hours::bigint * 2000)::integer);
  end if;

  v_condition := case when p_condition_in in ('excellent', 'good', 'fair', 'poor')
                      then p_condition_in else null end;

  update public.rentals
    set status = 'returned',
        actual_return_at = v_actual,
        late_fee = v_fee,
        condition_in = coalesce(v_condition, condition_in),
        notes = coalesce(p_notes, notes)
  where id = v_rental.id
  returning * into v_rental;

  if v_rental.console_id is not null then
    update public.consoles
      set status = case
            when exists (select 1 from public.maintenance m
                          where m.console_id = v_rental.console_id
                            and m.status in ('open', 'in_progress'))
            then 'maintenance' else 'available' end,
          condition_grade = coalesce(v_condition, condition_grade)
    where id = v_rental.console_id;
  end if;

  if v_rental.booking_id is not null then
    update public.bookings set status = 'completed' where id = v_rental.booking_id;
  end if;

  if v_backdated then
    insert into public.rental_return_audit
      (rental_id, entered_return_at, recorded_at, actor, reason, late_fee)
    values
      (v_rental.id, v_actual, now(), coalesce(p_actor, 'system'), v_reason, v_fee);
  end if;

  -- Traceable charge in the append-only ledger; pending so it does not offset
  -- the debt (settled payments alone reduce customer_outstanding()).
  if v_fee > 0 then
    insert into public.payments
      (ref, customer_id, booking_id, rental_id, amount, kind, method, status, notes, recorded_by)
    select public.make_ledger_ref(), v_rental.customer_id, v_rental.booking_id,
           v_rental.id, v_fee, 'late_fee', 'cash', 'pending',
           'Late fee: complete hours past due (server-calculated on return)',
           coalesce(p_actor, 'system')
    where not exists (
      select 1 from public.payments p
      where p.rental_id = v_rental.id and p.kind = 'late_fee' and p.status = 'pending'
    );
  end if;

  return v_rental;
end;
$$;

revoke execute on function public.return_rental(uuid, timestamptz, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.return_rental(uuid, timestamptz, text, text, text, text)
  to service_role;
