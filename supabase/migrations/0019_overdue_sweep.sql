-- 2026-11-30
-- Automatic overdue sweep: a rental whose expected_return_at passes becomes
-- 'overdue' on its own, so the admin bell, booking rows and the customer/guest
-- timers flip to overtime without a manual "Mark overdue" click.
--
-- pg_cron runs every minute in UTC; the sweep only touches rows whose due time
-- has already passed, so it is idempotent and safe to re-run.

create extension if not exists pg_cron;

create or replace function public.sweep_overdue_rentals()
returns integer
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_count integer;
begin
  with moved as (
    update public.rentals
      set status = 'overdue'
    where status = 'active'
      and expected_return_at is not null
      and expected_return_at <= now()
    returning id
  )
  select count(*) into v_count from moved;
  return v_count;
end;
$$;

revoke all on function public.sweep_overdue_rentals() from public, anon, authenticated;
grant execute on function public.sweep_overdue_rentals() to service_role;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'sweep-overdue-rentals') then
    perform cron.unschedule('sweep-overdue-rentals');
  end if;
  perform cron.schedule('sweep-overdue-rentals', '* * * * *', 'select public.sweep_overdue_rentals()');
end;
$$;