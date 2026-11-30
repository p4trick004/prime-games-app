-- Cancelling a booking voids its charge: a cancelled booking can never be
-- marked paid afterwards (nothing was incurred, so there is nothing to settle).
-- The payment flag on a cancellation itself is left untouched: a booking that
-- was already settled keeps its receipt, and customer_outstanding() already
-- nets that receipt against zero charges as a credit.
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

  if p_payment_status = 'paid' and coalesce(p_status, v_booking.status) = 'cancelled' then
    raise exception 'booking_cancelled' using errcode = 'P0001';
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