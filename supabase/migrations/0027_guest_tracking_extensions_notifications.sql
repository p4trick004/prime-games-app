-- Prime Games — Phase 6: guest tracking, charged extensions, lifecycle notifications
-- Target: poaxanthiifatydqbnqq.supabase.co (public). NOT applied automatically.
-- Depends on: 0005, 0006, 0009, 0013, 0018, 0019, 0021, 0023.
--
-- CHANGES
--   1. rentals.extension_fee — additive charge (like late_fee) so a paid
--      extension receipt nets to zero and never offsets unrelated debt.
--   2. payments.kind gains 'extension' (a settled, positive receipt).
--   3. One notification outbox (notification_events, unique event_key) filled
--      transactionally by triggers / cron and drained by the edge dispatcher.
--      Kinds: booking_confirmed, rental_started, reminder_24h, reminder_1h,
--      due, overdue, extension_confirmed, extension_declined, rental_returned.
--   4. Guest tracking links: HMAC token verified by the edge; the database only
--      stores the nonce and the SHA-256 of the token (no raw token at rest).
--      Links expire 3 days after the rental is returned.
--   5. extension_requests + server-side pricing (weekend / night / starter /
--      hourly), request -> admin approval -> atomic apply + receipt.
--   6. pg_cron every minute enqueues reminders/expiry/overdue and, when pg_net
--      and Vault are available, calls the edge dispatcher (service-role Bearer
--      from vault.decrypted_secrets). Without them events simply queue; the
--      admin retry action drains them.
--
-- SECURITY: new tables are RLS-enabled and reachable only by service_role. All
-- new functions are SECURITY INVOKER with a pinned search_path, revoked from
-- PUBLIC/anon/authenticated and granted to service_role. The event triggers are
-- exception-guarded so a notification never rolls back a business action.

-- ===========================================================================
-- 1) Extension charge + receipt kind
-- ===========================================================================
alter table public.rentals
  add column if not exists extension_fee integer not null default 0;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'rentals_extension_fee_check') then
    alter table public.rentals
      add constraint rentals_extension_fee_check check (extension_fee >= 0);
  end if;
end $$;

alter table public.payments drop constraint if exists payments_kind_check;
alter table public.payments
  add constraint payments_kind_check
  check (kind in ('rental', 'deposit', 'refund', 'late_fee', 'damage_fee',
                  'adjustment', 'other', 'extension'));

alter table public.payments drop constraint if exists payments_receipt_sign_check;
alter table public.payments
  add constraint payments_receipt_sign_check
  check (kind not in ('rental', 'deposit', 'late_fee', 'damage_fee', 'extension')
         or amount > 0);

-- Outstanding = delivered/completed totals + late fees + extension fees
-- + liability incidents - settled payments. Identical to 0013 otherwise.
create or replace function public.customer_outstanding(p_customer_id uuid)
returns integer
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select
      coalesce((select sum(b.total)   from public.bookings b
                 where b.customer_id = p_customer_id
                   and b.status in ('delivered', 'completed')), 0)
    + coalesce((select sum(r.late_fee + r.extension_fee) from public.rentals r
                 where r.customer_id = p_customer_id and r.status <> 'cancelled'), 0)
    + coalesce((select sum(coalesce(i.resolved_amount, i.claim_amount, 0))
                  from public.incidents i
                 where i.customer_id = p_customer_id
                   and i.status in ('open', 'investigating', 'resolved')
                   and i.kind in ('damage', 'loss', 'theft', 'late_return')), 0)
    - coalesce((select sum(p.amount)  from public.payments p
                 where p.customer_id = p_customer_id and p.status = 'settled'), 0)
$$;

-- ===========================================================================
-- 2) Notification outbox
-- ===========================================================================
create table if not exists public.notification_events (
  id                  uuid primary key default gen_random_uuid(),
  event_key           text not null unique,
  rental_id           uuid not null,
  booking_id          uuid not null,
  customer_id         uuid not null,
  kind                text not null,
  phone               text not null,
  payload             jsonb not null default '{}'::jsonb,
  status              text not null default 'pending',
  attempts            integer not null default 0,
  next_attempt_at     timestamptz not null default now(),
  provider_message_id text,
  last_error          text,
  sent_at             timestamptz,
  delivered_at        timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint notification_events_rental_id_fkey
    foreign key (rental_id) references public.rentals (id) on delete restrict,
  constraint notification_events_booking_id_fkey
    foreign key (booking_id) references public.bookings (id) on delete restrict,
  constraint notification_events_customer_id_fkey
    foreign key (customer_id) references public.customers (id) on delete restrict,
  constraint notification_events_kind_check
    check (kind in ('booking_confirmed', 'rental_started', 'reminder_24h',
                    'reminder_1h', 'due', 'overdue', 'extension_confirmed',
                    'extension_declined', 'rental_returned')),
  constraint notification_events_status_check
    check (status in ('pending', 'processing', 'sent', 'delivered',
                      'failed', 'cancelled', 'stale')),
  constraint notification_events_attempts_check check (attempts >= 0),
  constraint notification_events_phone_check check (char_length(phone) between 9 and 20)
);

create index if not exists notification_events_rental_idx
  on public.notification_events (rental_id, created_at desc);
create index if not exists notification_events_pending_idx
  on public.notification_events (status, next_attempt_at);
create index if not exists notification_events_provider_idx
  on public.notification_events (provider_message_id)
  where provider_message_id is not null;

drop trigger if exists notification_events_set_updated_at on public.notification_events;
create trigger notification_events_set_updated_at
  before update on public.notification_events
  for each row execute function public.set_updated_at();

-- ===========================================================================
-- 3) Guest tracking links (token hash only; raw token is never stored)
-- ===========================================================================
create table if not exists public.guest_tracking_links (
  id           uuid primary key default gen_random_uuid(),
  rental_id    uuid not null unique,
  customer_id  uuid not null,
  token_hash   text not null unique,
  nonce        text not null,
  expires_at   timestamptz not null,
  revoked_at   timestamptz,
  last_used_at timestamptz,
  created_at   timestamptz not null default now(),
  constraint guest_tracking_links_rental_id_fkey
    foreign key (rental_id) references public.rentals (id) on delete restrict,
  constraint guest_tracking_links_customer_id_fkey
    foreign key (customer_id) references public.customers (id) on delete restrict
);

create index if not exists guest_tracking_links_customer_idx
  on public.guest_tracking_links (customer_id);

-- ===========================================================================
-- 4) Charged extension requests
-- ===========================================================================
create table if not exists public.extension_requests (
  id                uuid primary key default gen_random_uuid(),
  rental_id         uuid not null,
  customer_id       uuid not null,
  requested_by      text not null,
  current_due_at    timestamptz not null,
  requested_due_at  timestamptz not null,
  mode              text not null,
  days              integer not null default 0,
  blocks            integer not null default 0,
  amount            integer not null,
  status            text not null default 'pending',
  note              text,
  decided_at        timestamptz,
  decided_by        text,
  payment_method    text,
  external_reference text,
  created_at        timestamptz not null default now(),
  constraint extension_requests_rental_id_fkey
    foreign key (rental_id) references public.rentals (id) on delete restrict,
  constraint extension_requests_customer_id_fkey
    foreign key (customer_id) references public.customers (id) on delete restrict,
  constraint extension_requests_requested_by_check
    check (requested_by in ('customer', 'guest')),
  constraint extension_requests_mode_check
    check (mode in ('hourly', 'night', 'starter', 'weekend')),
  constraint extension_requests_status_check
    check (status in ('pending', 'approved', 'declined', 'expired', 'cancelled')),
  constraint extension_requests_amount_check check (amount > 0),
  constraint extension_requests_due_check check (requested_due_at > current_due_at),
  constraint extension_requests_note_check
    check (note is null or char_length(note) <= 500)
);

create index if not exists extension_requests_rental_idx
  on public.extension_requests (rental_id, created_at desc);
create index if not exists extension_requests_status_idx
  on public.extension_requests (status, created_at desc);

-- At most one open request per rental; the race-safe gate for the UI.
create unique index if not exists extension_requests_one_pending
  on public.extension_requests (rental_id)
  where status = 'pending';

-- ===========================================================================
-- 5) Server-side extension pricing (single implementation)
-- ===========================================================================
-- Rules (Africa/Dar_es_Salaam, UTC+3):
--   weekend  current due on Friday, requested due inside that same weekend
--            (<= Sunday 23:59:59.999 EAT) -> flat 50,000
--   night    current due exactly 21:00 -> 15,000 per started 12h block (min 1)
--   starter  requested extension >= 24h -> ceil(h/24) days at 25,000/day with
--            the starter discounts (3 days -5,000, 4+ days -7,000)
--   hourly   < 24h otherwise -> 2,000 per hour, half-up to the nearest hour
--            (1h29m -> 1h, 1h30m -> 2h), minimum 1 hour
-- 'auto' never picks weekend/night (both are explicit opt-ins); it picks
-- starter at >= 24h and hourly otherwise.
create or replace function public.extension_amount(
  p_current_due   timestamptz,
  p_requested_due timestamptz,
  p_package       text default 'auto'
)
returns table (mode text, days integer, blocks integer, amount integer, new_due_at timestamptz)
language plpgsql
stable
security invoker
set search_path = public, pg_temp
as $$
declare
  v_pkg      text := coalesce(nullif(btrim(lower(coalesce(p_package, ''))), ''), 'auto');
  v_seconds  numeric;
  v_hours    numeric;
  v_due_eat  timestamp;
  v_req_eat  timestamp;
  v_days     integer;
  v_blocks   integer;
  v_discount integer;
  v_weekend_end timestamp;
begin
  if p_current_due is null or p_requested_due is null or p_requested_due <= p_current_due then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  v_seconds := extract(epoch from (p_requested_due - p_current_due));
  if v_seconds > 30 * 86400 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  -- datetime-local has minute precision. Ignore only the sub-minute remainder
  -- so rounding an input up to the next minute cannot buy an extra day/block.
  v_hours := floor(v_seconds / 60.0) / 60.0;
  if v_pkg not in ('auto', 'hourly', 'night', 'starter', 'weekend') then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;

  -- Local wall-clock values (UTC + 3h) for weekday/time rules.
  v_due_eat := p_current_due + interval '3 hours';
  v_req_eat := p_requested_due + interval '3 hours';

  if v_pkg = 'weekend' then
    if extract(isodow from v_due_eat) <> 5 then
      raise exception 'not_eligible' using errcode = 'P0001';
    end if;
    v_weekend_end := (v_due_eat::date + 2)::timestamp + time '23:59:59.999';
    if v_req_eat > v_weekend_end then
      raise exception 'not_eligible' using errcode = 'P0001';
    end if;
    return query select 'weekend'::text, 0, 1, 50000, p_requested_due;
    return;
  end if;

  if v_pkg = 'night' then
    if to_char(v_due_eat, 'HH24:MI') <> '21:00' then
      raise exception 'not_eligible' using errcode = 'P0001';
    end if;
    v_blocks := greatest(1, ceil(v_hours / 12.0)::integer);
    return query select 'night'::text, 0, v_blocks, 15000 * v_blocks, p_requested_due;
    return;
  end if;

  if v_pkg = 'starter' then
    if v_hours < 24 then
      raise exception 'not_eligible' using errcode = 'P0001';
    end if;
    v_days := ceil(v_hours / 24.0)::integer;
    v_discount := case when v_days >= 4 then 7000 when v_days = 3 then 5000 else 0 end;
    return query select 'starter'::text, v_days, 0, 25000 * v_days - v_discount, p_requested_due;
    return;
  end if;

  if v_pkg = 'hourly' then
    if v_hours >= 24 then
      raise exception 'not_eligible' using errcode = 'P0001';
    end if;
    v_blocks := greatest(1, floor(v_hours + 0.5)::integer);
    return query select 'hourly'::text, 0, v_blocks, 2000 * v_blocks, p_requested_due;
    return;
  end if;

  -- auto
  if v_hours >= 24 then
    v_days := ceil(v_hours / 24.0)::integer;
    v_discount := case when v_days >= 4 then 7000 when v_days = 3 then 5000 else 0 end;
    return query select 'starter'::text, v_days, 0, 25000 * v_days - v_discount, p_requested_due;
  else
    v_blocks := greatest(1, floor(v_hours + 0.5)::integer);
    return query select 'hourly'::text, 0, v_blocks, 2000 * v_blocks, p_requested_due;
  end if;
end;
$$;

-- Extensions are available only while the rental is active and before its due.
create or replace function public.rental_extension_options(p_rental_id uuid)
returns table (
  current_due_at      timestamptz,
  weekend_eligible    boolean,
  weekend_max_due     timestamptz,
  night_eligible      boolean,
  starter_available_at timestamptz
)
language plpgsql
stable
security invoker
set search_path = public, pg_temp
as $$
declare
  v_due      timestamptz;
  v_due_eat  timestamp;
begin
  select r.expected_return_at into v_due
  from public.rentals r
  where r.id = p_rental_id and r.status = 'active'
    and r.expected_return_at is not null and r.expected_return_at > now();
  if not found or v_due is null then
    raise exception 'rental_not_active' using errcode = 'P0001';
  end if;
  v_due_eat := v_due + interval '3 hours';
  return query select
    v_due,
    extract(isodow from v_due_eat) = 5,
    case when extract(isodow from v_due_eat) = 5
         then (((v_due_eat::date + 2)::timestamp + time '23:59:59.999') - interval '3 hours')::timestamptz
         else null end,
    to_char(v_due_eat, 'HH24:MI') = '21:00',
    v_due + interval '24 hours';
end;
$$;

create or replace function public.extension_quote(
  p_rental_id     uuid,
  p_requested_due timestamptz,
  p_package       text default 'auto'
)
returns table (mode text, days integer, blocks integer, amount integer,
               new_due_at timestamptz, current_due_at timestamptz)
language plpgsql
stable
security invoker
set search_path = public, pg_temp
as $$
declare
  v_rental public.rentals;
begin
  select * into v_rental from public.rentals where id = p_rental_id;
  if not found then
    raise exception 'rental_not_found' using errcode = 'P0002';
  end if;
  if v_rental.status <> 'active' or v_rental.expected_return_at is null
     or v_rental.expected_return_at <= now() then
    raise exception 'rental_not_active' using errcode = 'P0001';
  end if;
  return query
    select e.mode, e.days, e.blocks, e.amount, e.new_due_at, v_rental.expected_return_at
    from public.extension_amount(v_rental.expected_return_at, p_requested_due, p_package) e;
end;
$$;

-- Request (customer or guest). Pricing is computed here, never by a browser.
create or replace function public.create_extension_request(
  p_rental_id     uuid,
  p_requested_due timestamptz,
  p_package       text default 'auto',
  p_note          text default null,
  p_requested_by  text default 'customer',
  p_actor         text default 'system'
)
returns public.extension_requests
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_rental public.rentals;
  v_quote  record;
  v_note   text;
  v_req    public.extension_requests;
begin
  perform set_config('app.actor', coalesce(p_actor, 'system'), true);
  if p_requested_by not in ('customer', 'guest') then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  v_note := nullif(btrim(coalesce(p_note, '')), '');
  if v_note is not null and char_length(v_note) > 500 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;

  select * into v_rental from public.rentals where id = p_rental_id for update;
  if not found then
    raise exception 'rental_not_found' using errcode = 'P0002';
  end if;
  if v_rental.status <> 'active' or v_rental.expected_return_at is null
     or v_rental.expected_return_at <= clock_timestamp() then
    raise exception 'rental_not_active' using errcode = 'P0001';
  end if;

  select * into v_quote from public.extension_amount(
    v_rental.expected_return_at, p_requested_due, p_package);

  insert into public.extension_requests
    (rental_id, customer_id, requested_by, current_due_at, requested_due_at,
     mode, days, blocks, amount, note)
  values
    (v_rental.id, v_rental.customer_id, p_requested_by, v_rental.expected_return_at,
     p_requested_due, v_quote.mode, v_quote.days, v_quote.blocks, v_quote.amount, v_note)
  returning * into v_req;
  return v_req;
end;
$$;

-- Approve: append the settled receipt, add the charge and move the due time in
-- one transaction. extension_fee (+amount) and the settled receipt (-amount)
-- net to zero, so unrelated debt is never reduced.
create or replace function public.extend_rental(
  p_request_id        uuid,
  p_method            text,
  p_external_reference text default null,
  p_notes             text default null,
  p_actor             text default 'system'
)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_req    public.extension_requests;
  v_rental public.rentals;
  v_quote  record;
  v_notes  text;
begin
  perform set_config('app.actor', coalesce(p_actor, 'system'), true);
  if p_method not in ('mpesa', 'cod', 'cash', 'bank') then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_external_reference is not null and char_length(p_external_reference) > 200 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_notes is not null and char_length(p_notes) > 1000 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  v_notes := nullif(btrim(coalesce(p_notes, '')), '');

  select * into v_req from public.extension_requests where id = p_request_id for update;
  if not found then
    raise exception 'request_not_found' using errcode = 'P0002';
  end if;
  if v_req.status = 'expired' then
    raise exception 'request_expired' using errcode = 'P0001';
  elsif v_req.status <> 'pending' then
    raise exception 'request_not_pending' using errcode = 'P0001';
  end if;

  select * into v_rental from public.rentals where id = v_req.rental_id for update;
  if not found then
    raise exception 'rental_not_found' using errcode = 'P0002';
  end if;
  -- The timestamp is authoritative even if the once-per-minute expiry/overdue
  -- jobs have not run yet. No receipt may be written at or after this instant.
  if clock_timestamp() >= v_req.current_due_at then
    raise exception 'request_expired' using errcode = 'P0001';
  end if;
  if v_rental.status <> 'active' then
    raise exception 'rental_not_active' using errcode = 'P0001';
  end if;
  if v_rental.expected_return_at is distinct from v_req.current_due_at then
    raise exception 'request_stale' using errcode = 'P0001';
  end if;

  select * into v_quote from public.extension_amount(
    v_req.current_due_at, v_req.requested_due_at, v_req.mode);
  if v_quote.mode <> v_req.mode or v_quote.amount <> v_req.amount then
    raise exception 'request_stale' using errcode = 'P0001';
  end if;

  insert into public.payments
    (ref, customer_id, booking_id, rental_id, amount, kind, method, status,
     external_reference, notes, recorded_by)
  values
    (public.make_ledger_ref(), v_rental.customer_id, v_rental.booking_id, v_rental.id,
     v_req.amount, 'extension', p_method, 'settled', nullif(btrim(coalesce(p_external_reference, '')), ''),
     coalesce(v_notes, 'Rental extension (' || v_req.mode || ')'), coalesce(p_actor, 'system'));

  update public.rentals
    set extension_fee = extension_fee + v_req.amount,
        expected_return_at = v_req.requested_due_at
  where id = v_rental.id
  returning * into v_rental;

  update public.extension_requests
    set status = 'approved', decided_at = now(), decided_by = coalesce(p_actor, 'system'),
        payment_method = p_method,
        external_reference = nullif(btrim(coalesce(p_external_reference, '')), '')
  where id = v_req.id
  returning * into v_req;

  insert into public.notification_events
    (event_key, rental_id, booking_id, customer_id, kind, phone, payload)
  select 'extension_confirmed:' || v_req.id::text, v_rental.id, v_rental.booking_id,
         v_rental.customer_id, 'extension_confirmed', c.phone,
         jsonb_build_object('due_at', v_rental.expected_return_at,
                            'amount', v_req.amount, 'mode', v_req.mode)
  from public.customers c
  where c.id = v_rental.customer_id and c.phone is not null
  on conflict (event_key) do nothing;

  return jsonb_build_object('rental', to_jsonb(v_rental), 'request', to_jsonb(v_req));
end;
$$;

create or replace function public.decline_extension_request(
  p_request_id uuid,
  p_reason     text default null,
  p_actor      text default 'system'
)
returns public.extension_requests
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_req    public.extension_requests;
  v_rental public.rentals;
  v_reason text;
begin
  perform set_config('app.actor', coalesce(p_actor, 'system'), true);
  v_reason := nullif(btrim(coalesce(p_reason, '')), '');
  if v_reason is not null and char_length(v_reason) > 500 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;

  select * into v_req from public.extension_requests where id = p_request_id for update;
  if not found then
    raise exception 'request_not_found' using errcode = 'P0002';
  end if;
  if v_req.status = 'expired' then
    raise exception 'request_expired' using errcode = 'P0001';
  elsif v_req.status <> 'pending' then
    raise exception 'request_not_pending' using errcode = 'P0001';
  end if;
  if clock_timestamp() >= v_req.current_due_at then
    raise exception 'request_expired' using errcode = 'P0001';
  end if;

  update public.extension_requests
    set status = 'declined', decided_at = now(), decided_by = coalesce(p_actor, 'system'),
        note = coalesce(v_reason, note)
  where id = v_req.id
  returning * into v_req;

  select * into v_rental from public.rentals where id = v_req.rental_id;
  if found then
    insert into public.notification_events
      (event_key, rental_id, booking_id, customer_id, kind, phone, payload)
    select 'extension_declined:' || v_req.id::text, v_rental.id, v_rental.booking_id,
           v_rental.customer_id, 'extension_declined', c.phone,
           jsonb_build_object('due_at', v_rental.expected_return_at)
    from public.customers c
    where c.id = v_rental.customer_id and c.phone is not null
    on conflict (event_key) do nothing;
  end if;
  return v_req;
end;
$$;

-- Stored expiry is bookkeeping; extend_rental independently enforces the same
-- timestamp so a delayed cron tick can never approve or receipt a late request.
create or replace function public.expire_extension_requests()
returns integer
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_count integer;
begin
  with expired as (
    update public.extension_requests
      set status = 'expired', decided_at = now(), decided_by = 'system'
    where status = 'pending' and current_due_at <= now()
    returning id
  )
  select count(*) into v_count from expired;
  return v_count;
end;
$$;

-- ===========================================================================
-- 6) Lifecycle events (exception-guarded: never roll back the business action)
-- ===========================================================================
create or replace function public.notify_booking_confirmed()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_rental public.rentals;
  v_phone  text;
begin
  if new.status = 'confirmed' and old.status is distinct from 'confirmed' then
    select * into v_rental from public.rentals
    where booking_id = new.id and status in ('scheduled', 'active', 'overdue')
    order by created_at desc limit 1;
    if found then
      select phone into v_phone from public.customers where id = new.customer_id;
      if v_phone is not null then
        insert into public.notification_events
          (event_key, rental_id, booking_id, customer_id, kind, phone, payload)
        values
          ('booking_confirmed:' || new.id::text, v_rental.id, new.id, new.customer_id,
           'booking_confirmed', v_phone,
           jsonb_build_object('due_at', v_rental.expected_return_at,
                              'start_date', new.start_date, 'start_time', new.start_time,
                              'package_key', new.package_key, 'total', new.total,
                              'booking_ref', new.ref))
        on conflict (event_key) do nothing;
      end if;
    end if;
  end if;
  return new;
exception when others then
  return new;
end;
$$;

create or replace function public.notify_rental_lifecycle()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_phone text;
begin
  if new.status = 'active' and old.status = 'scheduled' then
    select phone into v_phone from public.customers where id = new.customer_id;
    if v_phone is not null then
      insert into public.notification_events
        (event_key, rental_id, booking_id, customer_id, kind, phone, payload)
      values
        ('rental_started:' || new.id::text, new.id, new.booking_id, new.customer_id,
         'rental_started', v_phone,
         jsonb_build_object('due_at', new.expected_return_at, 'started_at', new.start_at))
      on conflict (event_key) do nothing;
    end if;
  end if;

  if new.status = 'returned' and old.status is distinct from 'returned' then
    update public.guest_tracking_links
      set expires_at = greatest(coalesce(new.actual_return_at, now()) + interval '3 days', now())
    where rental_id = new.id;
    select phone into v_phone from public.customers where id = new.customer_id;
    if v_phone is not null then
      insert into public.notification_events
        (event_key, rental_id, booking_id, customer_id, kind, phone, payload)
      values
        ('rental_returned:' || new.id::text, new.id, new.booking_id, new.customer_id,
         'rental_returned', v_phone,
         jsonb_build_object('returned_at', new.actual_return_at, 'late_fee', new.late_fee))
      on conflict (event_key) do nothing;
    end if;
  end if;
  return new;
exception when others then
  return new;
end;
$$;

drop trigger if exists bookings_notify_confirmed on public.bookings;
create trigger bookings_notify_confirmed
  after update of status on public.bookings
  for each row execute function public.notify_booking_confirmed();

drop trigger if exists rentals_notify_lifecycle on public.rentals;
create trigger rentals_notify_lifecycle
  after update of status on public.rentals
  for each row execute function public.notify_rental_lifecycle();

-- ===========================================================================
-- 7) Minute tick: enqueue reminders / due / overdue, then poke the dispatcher
-- ===========================================================================
create or replace function public.enqueue_due_rental_notifications()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_count integer := 0;
begin
  with candidates as (
    select r.id as rental_id, r.booking_id, r.customer_id,
           r.expected_return_at as due, c.phone
    from public.rentals r
    join public.customers c on c.id = r.customer_id
    where r.status in ('active', 'overdue')
      and r.expected_return_at is not null
      and c.phone is not null
      and c.phone <> ''
  ), events as (
    select rental_id, booking_id, customer_id, due, phone,
           'reminder_24h'::text as kind
    from candidates
    where now() >= due - interval '24 hours' and now() < due - interval '1 hour'
    union all
    select rental_id, booking_id, customer_id, due, phone, 'reminder_1h'::text
    from candidates
    where now() >= due - interval '1 hour' and now() < due
    union all
    select rental_id, booking_id, customer_id, due, phone, 'due'::text
    from candidates
    where now() >= due
    union all
    select rental_id, booking_id, customer_id, due, phone, 'overdue'::text
    from candidates
    where now() >= due + interval '1 hour'
  )
  insert into public.notification_events
    (event_key, rental_id, booking_id, customer_id, kind, phone, payload)
  select kind || ':' || rental_id::text || ':' || extract(epoch from due)::bigint,
         rental_id, booking_id, customer_id, kind, phone,
         jsonb_build_object('due_at', due)
  from events
  on conflict (event_key) do nothing;

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- Posts to the edge dispatcher with the service-role key from Vault. No-ops
-- silently when pg_net/Vault are not provisioned; events stay queued.
create or replace function public.request_notification_dispatch()
returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_key text;
  v_url text;
begin
  if to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is null then
    return null;
  end if;
  if to_regclass('vault.decrypted_secrets') is null then
    return null;
  end if;
  execute 'select decrypted_secret from vault.decrypted_secrets where name = $1 limit 1'
    into v_key using 'prime_games_service_role_key';
  execute 'select decrypted_secret from vault.decrypted_secrets where name = $1 limit 1'
    into v_url using 'prime_games_edge_url';
  if v_key is null or btrim(v_key) = '' then
    return null;
  end if;
  v_url := coalesce(nullif(btrim(v_url), ''),
                    'https://poaxanthiifatydqbnqq.supabase.co/functions/v1/app');
  return net.http_post(
    url := v_url || '?action=dispatch_notifications',
    headers := jsonb_build_object('content-type', 'application/json',
                                  'authorization', 'Bearer ' || v_key),
    body := '{}'::jsonb,
    timeout_milliseconds := 10000
  );
end;
$$;

create or replace function public.run_rental_notification_tick()
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform public.expire_extension_requests();
  perform public.enqueue_due_rental_notifications();
  perform public.request_notification_dispatch();
end;
$$;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'rental-notifications') then
    perform cron.unschedule('rental-notifications');
  end if;
  perform cron.schedule('rental-notifications', '* * * * *',
                        'select public.run_rental_notification_tick()');
end;
$$;

-- ===========================================================================
-- 8) RLS + grants (service_role only)
-- ===========================================================================
alter table public.notification_events enable row level security;
alter table public.guest_tracking_links enable row level security;
alter table public.extension_requests enable row level security;

revoke all on public.notification_events from anon, authenticated;
revoke all on public.guest_tracking_links from anon, authenticated;
revoke all on public.extension_requests from anon, authenticated;
grant all on public.notification_events to service_role;
grant all on public.guest_tracking_links to service_role;
grant all on public.extension_requests to service_role;

do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.extension_amount(timestamptz, timestamptz, text)',
    'public.rental_extension_options(uuid)',
    'public.extension_quote(uuid, timestamptz, text)',
    'public.create_extension_request(uuid, timestamptz, text, text, text, text)',
    'public.extend_rental(uuid, text, text, text, text)',
    'public.decline_extension_request(uuid, text, text)',
    'public.expire_extension_requests()',
    'public.enqueue_due_rental_notifications()',
    'public.request_notification_dispatch()',
    'public.run_rental_notification_tick()'
  ] loop
    execute format('revoke execute on function %s from public, anon, authenticated', fn);
    execute format('grant execute on function %s to service_role', fn);
  end loop;
end;
$$;
