-- Prime Games — Phase 5b: traceable late-fee settlement
-- Target: poaxanthiifatydqbnqq.supabase.co (public). Idempotent.
-- Depends on: 0006, 0021.
--
-- A settled late_fee receipt that points at a rental is appended exactly once,
-- for the full remaining amount, by the edge function action
-- admin_rental_settle_late_fee. The partial unique index makes that race-safe
-- at the database level: the losing concurrent request fails instead of
-- double-crediting the customer.
--
-- customer_outstanding() is deliberately unchanged: the fee is still counted
-- from rentals.late_fee, and the settled receipt now linked to the rental
-- offsets it, so the balance clears exactly once.

create unique index if not exists payments_late_fee_settled_once
  on public.payments (rental_id)
  where kind = 'late_fee' and status = 'settled' and rental_id is not null;
