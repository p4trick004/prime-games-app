-- 2026-11-29
-- Console status is derived by the edge function (active rental > open repair
-- ticket > available, with 'retired' as an explicit admin action). This
-- migration adds the tracker device identifier and enforces the repair guard
-- in handover_rental so a unit under an open ticket can never be dispatched.
--
-- Note: consoles.status stays as a column because the RPCs still stamp
-- rented/available and the retire action stamps retired; the edge function no
-- longer reads it for 'available'/'rented' display.

alter table public.consoles add column if not exists tracker_id text;

create index if not exists consoles_tracker_id_idx
  on public.consoles (tracker_id)
  where tracker_id is not null;

create or replace function public.handover_rental(
  p_booking_id         uuid,
  p_console_id         uuid,
  p_start_at           timestamptz default null,
  p_expected_return_at timestamptz default null,
  p_condition_out      text default null,
  p_notes              text default null,
  p_actor              text default 'system'
)
returns public.rentals
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_booking  public.bookings;
  v_console  public.consoles;
  v_rental   public.rentals;
  v_start    timestamptz;
  v_expected timestamptz;
  v_condition text;
begin
  perform set_config('app.actor', coalesce(p_actor, 'system'), true);

  select * into v_booking from public.bookings where id = p_booking_id for update;
  if not found then
    raise exception 'booking_not_found' using errcode = 'P0002';
  end if;
  if v_booking.status in ('cancelled', 'completed') then
    raise exception 'booking_not_handoverable' using errcode = 'P0001';
  end if;

  select * into v_console from public.consoles where id = p_console_id for update;
  if not found then
    raise exception 'console_not_found' using errcode = 'P0002';
  end if;
  if v_console.status <> 'available' then
    raise exception 'console_not_available' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.maintenance
              where console_id = p_console_id
                and status in ('open', 'in_progress')) then
    raise exception 'console_in_maintenance' using errcode = 'P0001';
  end if;

  if exists (select 1 from public.rentals
              where booking_id = p_booking_id
                and status in ('active', 'overdue', 'returned')) then
    raise exception 'rental_already_exists' using errcode = 'P0001';
  end if;

  v_start := coalesce(p_start_at, now());
  v_expected := coalesce(p_expected_return_at, v_start + make_interval(days => v_booking.days));
  if v_expected < v_start then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  v_condition := case when p_condition_out in ('excellent', 'good', 'fair', 'poor')
                      then p_condition_out else v_console.condition_grade end;

  select * into v_rental from public.rentals
  where booking_id = p_booking_id and status = 'scheduled'
  order by created_at, id
  limit 1
  for update;

  if found then
    update public.rentals
      set console_id = p_console_id, status = 'active',
          start_at = v_start, expected_return_at = v_expected,
          condition_out = v_condition, notes = coalesce(p_notes, notes)
    where id = v_rental.id
    returning * into v_rental;
  else
    insert into public.rentals (customer_id, booking_id, console_id, status,
                                start_at, expected_return_at, condition_out, notes)
    values (v_booking.customer_id, p_booking_id, p_console_id, 'active',
            v_start, v_expected, v_condition, p_notes)
    returning * into v_rental;
  end if;

  update public.consoles set status = 'rented' where id = p_console_id;
  update public.bookings set status = 'delivered' where id = p_booking_id;
  return v_rental;
end;
$$;