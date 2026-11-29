-- 2026-11-29
-- Split handover into two admin steps:
--   1. assign_rental   — confirming a booking now also assigns the console,
--                        condition, expected return and notes, and creates a
--                        'scheduled' rental (the reservation).
--   2. activate_rental — handover only confirms payment (optional ledger
--                        receipt via settle_booking) and starts the timer:
--                        rental->active with start_at = now().
--
-- admin_update_booking also cancels a scheduled reservation when the booking
-- goes back to pending or is cancelled, so a unit never stays reserved.
--
-- handover_rental (0013/0016) is left in place but no longer called by the
-- edge function.

-- ===========================================================================
-- 1) Confirm + assign console (books a scheduled rental, no timer yet)
-- ===========================================================================
create or replace function public.assign_rental(
  p_booking_id         uuid,
  p_console_id         uuid,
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
  v_booking    public.bookings;
  v_console    public.consoles;
  v_rental     public.rentals;
  v_expected   timestamptz;
  v_condition  text;
begin
  perform set_config('app.actor', coalesce(p_actor, 'system'), true);

  select * into v_booking from public.bookings where id = p_booking_id for update;
  if not found then
    raise exception 'booking_not_found' using errcode = 'P0002';
  end if;
  if v_booking.status not in ('pending', 'confirmed') then
    raise exception 'booking_not_assignable' using errcode = 'P0001';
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
              where console_id = p_console_id
                and status in ('active', 'overdue')
                and booking_id <> p_booking_id) then
    raise exception 'console_not_available' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.rentals
              where booking_id = p_booking_id
                and status in ('active', 'overdue', 'returned')) then
    raise exception 'rental_already_exists' using errcode = 'P0001';
  end if;

  v_expected := coalesce(p_expected_return_at,
                         now() + make_interval(days => v_booking.days));
  if v_expected <= now() then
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
      set console_id = p_console_id,
          expected_return_at = v_expected,
          condition_out = v_condition,
          notes = coalesce(p_notes, notes)
    where id = v_rental.id
    returning * into v_rental;
  else
    insert into public.rentals (customer_id, booking_id, console_id, status,
                                expected_return_at, condition_out, notes)
    values (v_booking.customer_id, p_booking_id, p_console_id, 'scheduled',
            v_expected, v_condition, p_notes)
    returning * into v_rental;
  end if;

  update public.bookings set status = 'confirmed' where id = p_booking_id;
  return v_rental;
end;
$$;

-- ===========================================================================
-- 2) Handover = confirm payment + start the timer
-- ===========================================================================
create or replace function public.activate_rental(
  p_booking_id uuid,
  p_settle     boolean default true,
  p_actor      text default 'system'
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
begin
  perform set_config('app.actor', coalesce(p_actor, 'system'), true);

  select * into v_booking from public.bookings where id = p_booking_id for update;
  if not found then
    raise exception 'booking_not_found' using errcode = 'P0002';
  end if;
  if v_booking.status <> 'confirmed' then
    raise exception 'booking_not_confirmed' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.rentals
              where booking_id = p_booking_id
                and status in ('active', 'overdue', 'returned')) then
    raise exception 'rental_already_exists' using errcode = 'P0001';
  end if;

  select * into v_rental from public.rentals
  where booking_id = p_booking_id and status = 'scheduled'
  order by created_at, id
  limit 1
  for update;
  if not found then
    raise exception 'rental_not_assigned' using errcode = 'P0001';
  end if;
  if v_rental.console_id is null then
    raise exception 'rental_not_assigned' using errcode = 'P0001';
  end if;

  select * into v_console from public.consoles where id = v_rental.console_id for update;
  if not found then
    raise exception 'console_not_found' using errcode = 'P0002';
  end if;
  if v_console.status <> 'available' then
    raise exception 'console_not_available' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.maintenance
              where console_id = v_console.id
                and status in ('open', 'in_progress')) then
    raise exception 'console_in_maintenance' using errcode = 'P0001';
  end if;

  -- Record the remaining balance first: the credit trigger evaluates the
  -- booking's own total while it is still 'confirmed', and a settled booking
  -- nets to zero. Premium bookings may skip this and stay within credit.
  if p_settle then
    perform public.settle_booking(p_booking_id, p_actor);
  end if;

  v_start := now();
  v_expected := coalesce(v_rental.expected_return_at,
                         v_start + make_interval(days => v_booking.days));
  if v_expected <= v_start then
    v_expected := v_start + make_interval(days => v_booking.days);
  end if;

  update public.rentals
    set status = 'active', start_at = v_start, expected_return_at = v_expected
  where id = v_rental.id
  returning * into v_rental;

  update public.consoles set status = 'rented' where id = v_console.id;
  update public.bookings set status = 'delivered' where id = p_booking_id;
  return v_rental;
end;
$$;

-- ===========================================================================
-- 3) Cancelling / unconfirming a booking releases its reserved unit
-- ===========================================================================
create or replace function public.admin_update_booking(
  p_booking_id     uuid,
  p_status         text default null,
  p_payment_status text default null,
  p_notes          text default null,
  p_clear_notes    boolean default false,
  p_actor          text default 'system'
)
returns public.bookings
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_booking public.bookings;
begin
  perform set_config('app.actor', coalesce(p_actor, 'system'), true);

  if p_status is not null and p_status not in ('pending', 'confirmed', 'delivered', 'completed', 'cancelled') then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_payment_status is not null and p_payment_status not in ('unpaid', 'paid') then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_notes is not null and char_length(p_notes) > 1000 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_status is null and p_payment_status is null and p_notes is null and not p_clear_notes then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;

  select * into v_booking from public.bookings where id = p_booking_id for update;
  if not found then
    raise exception 'booking_not_found' using errcode = 'P0002';
  end if;

  if p_payment_status is not null and p_payment_status is distinct from v_booking.payment_status then
    if p_payment_status = 'paid' then
      perform public.settle_booking(p_booking_id, p_actor);
    else
      perform public.unsettle_booking(p_booking_id, p_actor);
    end if;
  end if;

  update public.bookings
    set status = coalesce(p_status, status),
        notes = case when p_clear_notes then null else coalesce(p_notes, notes) end
  where id = p_booking_id
  returning * into v_booking;

  if v_booking.status in ('pending', 'cancelled') then
    update public.rentals set status = 'cancelled'
    where booking_id = p_booking_id and status = 'scheduled';
  end if;
  return v_booking;
end;
$$;

do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.assign_rental(uuid, uuid, timestamptz, text, text, text)',
    'public.activate_rental(uuid, boolean, text)'
  ] loop
    execute format('revoke execute on function %s from public, anon, authenticated', fn);
    execute format('grant execute on function %s to service_role', fn);
  end loop;
end;
$$;