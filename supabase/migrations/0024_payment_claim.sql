-- 2026-12-04
-- Pay now is an intent, not a receipt. The customer's "I've completed payment"
-- tap records payment_claimed_at so the admin can see the claim and match the
-- M-Pesa payment; the actual receipt is recorded by the admin at handover
-- (settle_booking), never by the customer-facing endpoint.
alter table public.bookings add column if not exists payment_claimed_at timestamptz;