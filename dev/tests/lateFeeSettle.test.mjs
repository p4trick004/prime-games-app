// Phase 5b: settling a returned rental's late fee (rental-linked receipt).
import test from "node:test";
import assert from "node:assert/strict";
import { resetJwksCache } from "../../supabase/functions/app/lib/auth.mjs";
import { setup, installJwksStub, call, adminToken, seed, bookingFields } from "./helpers.mjs";
import { mintToken } from "../test-auth.mjs";

installJwksStub();

const HOUR = 3600000;

async function fixture(ctx, { authUserId = null, expectedOffset = -(HOUR + 60000), lateFee = 0 } = {}) {
  const customerId = crypto.randomUUID();
  const consoleId = crypto.randomUUID();
  const bookingId = crypto.randomUUID();
  const rentalId = crypto.randomUUID();
  await seed(ctx, "customers", {
    id: customerId, auth_user_id: authUserId, full_name: "Late Fee Tester",
    phone: `2557${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
    customer_tier: "standard", credit_limit: 0, customer_status: "active",
  });
  await seed(ctx, "consoles", {
    id: consoleId, unit_code: `PS5-${crypto.randomUUID().slice(0, 6)}`, model: "PS5", status: "rented", condition_grade: "good",
  });
  await seed(ctx, "bookings", bookingFields(customerId, {
    id: bookingId, status: "delivered", payment_status: "paid", total: 31000,
  }));
  await seed(ctx, "payments", {
    id: crypto.randomUUID(), ref: `TXN-${crypto.randomUUID().slice(0, 6)}`, customer_id: customerId,
    booking_id: bookingId, amount: 31000, kind: "rental", method: "cash", status: "settled",
  });
  await seed(ctx, "rentals", {
    id: rentalId, customer_id: customerId, booking_id: bookingId, console_id: consoleId,
    status: "active", start_at: new Date(Date.now() - 6 * HOUR).toISOString(),
    expected_return_at: new Date(Date.now() + expectedOffset).toISOString(),
    late_fee: lateFee, condition_out: "good",
  });
  return { customerId, consoleId, bookingId, rentalId };
}

async function returnedFixture(ctx, opts = {}) {
  const f = await fixture(ctx, opts);
  const token = await adminToken(ctx);
  const res = await call(ctx, "admin_rental_return", {
    method: "POST", admin: token, body: { rental_id: f.rentalId, condition_in: "good" },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { ...f, token, returned: res.body.rental };
}

const settle = (ctx, token, rentalId, extra = {}) =>
  call(ctx, "admin_rental_settle_late_fee", {
    method: "POST", admin: token, body: { rental_id: rentalId, method: "cash", ...extra },
  });

const dueOf = async (ctx, token, rentalId) => {
  const list = await call(ctx, "admin_rentals", { admin: token });
  return list.body.items.find((r) => r.id === rentalId);
};

test("settle: full fee is recorded once, linked to the rental, and clears the balance", async () => {
  const ctx = setup();
  const f = await returnedFixture(ctx);
  assert.equal(f.returned.late_fee, 2000);

  const before = await dueOf(ctx, f.token, f.rentalId);
  assert.equal(before.late_fee_due, 2000);
  assert.equal(before.late_fee_settled, 0);

  const res = await settle(ctx, f.token, f.rentalId, { external_reference: "SFJ4K2L9" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.paid, 2000);
  assert.equal(res.body.rental.late_fee_due, 0);

  const receipts = ctx.supabase._tables.payments.filter(
    (p) => p.rental_id === f.rentalId && p.kind === "late_fee" && p.status === "settled",
  );
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].amount, 2000);
  assert.equal(receipts[0].external_reference, "SFJ4K2L9");

  const customers = await call(ctx, "admin_customers", { admin: f.token });
  assert.equal(customers.body.customers.find((c) => c.id === f.customerId).outstanding, 0);

  const after = await dueOf(ctx, f.token, f.rentalId);
  assert.equal(after.late_fee_due, 0);
  assert.equal(after.late_fee_settled, 2000);
});

test("settle: a second attempt is refused (one settled receipt per rental)", async () => {
  const ctx = setup();
  const f = await returnedFixture(ctx);
  assert.equal((await settle(ctx, f.token, f.rentalId)).status, 200);
  const again = await settle(ctx, f.token, f.rentalId);
  assert.equal(again.status, 409);
  assert.equal(again.body.error, "late_fee_settled");
});

test("settle: a rental with no fee is refused", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { expectedOffset: 2 * HOUR });
  const token = await adminToken(ctx);
  const res = await call(ctx, "admin_rental_return", {
    method: "POST", admin: token, body: { rental_id: f.rentalId, condition_in: "good" },
  });
  assert.equal(res.body.rental.late_fee, 0);
  const out = await settle(ctx, token, f.rentalId);
  assert.equal(out.status, 409);
  assert.equal(out.body.error, "late_fee_none");
});

test("settle: unknown method is rejected", async () => {
  const ctx = setup();
  const f = await returnedFixture(ctx);
  const res = await settle(ctx, f.token, f.rentalId, { method: "bitcoin" });
  assert.equal(res.status, 400);
});

test("settle: requires an admin token", async () => {
  const ctx = setup();
  const f = await returnedFixture(ctx);
  const res = await call(ctx, "admin_rental_settle_late_fee", {
    method: "POST", body: { rental_id: f.rentalId, method: "cash" },
  });
  assert.equal(res.status, 401);
});

test("settle: a rental-linked late_fee receipt via the generic route settles in full", async () => {
  const ctx = setup();
  const f = await returnedFixture(ctx);
  // The client-supplied amount is ignored: the server settles the whole due.
  const res = await call(ctx, "admin_transaction_create", {
    method: "POST", admin: f.token,
    body: {
      customer_id: f.customerId, rental_id: f.rentalId, amount: 1,
      kind: "late_fee", method: "mpesa", status: "settled",
    },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.paid, 2000);
  assert.equal(res.body.item.rental_id, f.rentalId);
  assert.ok(res.body.item.rental_ref.startsWith("R-"));
  const after = await dueOf(ctx, f.token, f.rentalId);
  assert.equal(after.late_fee_due, 0);
});

test("settle: customer portal sees the due fee and the cleared balance", async () => {
  const ctx = setup();
  resetJwksCache();
  const userId = crypto.randomUUID();
  const f = await returnedFixture(ctx, { authUserId: userId });
  const token = await mintToken({ sub: userId });

  const mine = await call(ctx, "my_rentals", { customer: token });
  const rental = mine.body.items.find((r) => r.id === f.rentalId);
  assert.equal(rental.late_fee, 2000);
  assert.equal(rental.late_fee_due, 2000);

  const pay = await call(ctx, "my_payments", { customer: token });
  assert.equal(pay.body.outstanding, 2000);

  assert.equal((await settle(ctx, f.token, f.rentalId)).status, 200);

  const mineAfter = await call(ctx, "my_rentals", { customer: token });
  assert.equal(mineAfter.body.items.find((r) => r.id === f.rentalId).late_fee_due, 0);
  const payAfter = await call(ctx, "my_payments", { customer: token });
  assert.equal(payAfter.body.outstanding, 0);
});
