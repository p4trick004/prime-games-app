-- Pay-now / cash-on-delivery replace the post-confirmation M-Pesa option.
-- 'mpesa' stays allowed so existing rows remain valid; new bookings only send
-- 'now' or 'cod' (validated by the Edge Function).
alter table public.bookings drop constraint if exists bookings_payment_method_check;
alter table public.bookings add constraint bookings_payment_method_check
  check (payment_method in ('now', 'cod', 'mpesa'));