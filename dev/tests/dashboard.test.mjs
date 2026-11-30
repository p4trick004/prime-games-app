// Phase 5 dashboard/financial correctness: ledger-derived figures, cancelled
// bookings, refund liability, credit exposure, and cross-view consistency.
import test from "node:test";
import assert from "node:assert/strict";
import { resetJwksCache } from "../../supabase/functions/app/lib/auth.mjs";
import { mintToken } from "../test-auth.mjs";
import { installJwksStub } from "./helpers.mjs";
import { setup, call, adminToken, seed, bookingFields } from "./helpers.mjs";

installJwksStub();

async function customer(ctx, { phone = "255713999001", tier = "basic", limit = 0 } = {}) {
  const id = crypto.randomUUID();
  await seed(ctx, "customers", {
    id, auth_user_id: null, full_name: "Finance Fixture", phone,
    customer_tier: tier, credit_limit: limit, customer_status: "active",
  });
  return id;
}

async function stats(ctx, token) {
  const res = await call(ctx, "admin_stats", { admin: token });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.stats;
}

const riskRow = (s, id) => s.risk.find((r) => r.customer_id === id);

test("dashboard: a cancelled unpaid booking is neither debt nor risk", async () => {
  const ctx = setup(); resetJwksCache();
  const token = await adminToken(ctx);
  const id = await customer(ctx);
  await seed(ctx, "bookings", bookingFields(id, { status: "cancelled", payment_status: "unpaid", total: 50000 }));
  const s = await stats(ctx, token);
  assert.equal(s.outstanding, 0);
  assert.equal(riskRow(s, id).outstanding, 0);
  assert.equal(s.refund_liability, 0);
});

test("dashboard: money taken on a cancelled booking is flagged as refund liability", async () => {
  const ctx = setup(); resetJwksCache();
  const token = await adminToken(ctx);
  const id = await customer(ctx);
  const booking = await seed(ctx, "bookings", bookingFields(id, { status: "cancelled", payment_status: "paid", total: 50000 }));
  await seed(ctx, "payments", {
    id: crypto.randomUUID(), ref: `TXN-${crypto.randomUUID().slice(0, 6)}`, customer_id: id,
    booking_id: booking.id, amount: 50000, kind: "rental", method: "mpesa", status: "settled",
  });
  const s = await stats(ctx, token);
  assert.equal(s.refund_liability, 50000);
  assert.ok(s.refund_due.some((r) => r.booking_id === booking.id && r.amount === 50000));
  assert.equal(s.outstanding, 0, "the cancelled total itself is not debt");
});

test("dashboard: outstanding reflects receipts, late fees and refunds exactly", async () => {
  const ctx = setup(); resetJwksCache();
  const token = await adminToken(ctx);
  const id = await customer(ctx);
  const booking = await seed(ctx, "bookings", bookingFields(id, { status: "delivered", payment_status: "paid", total: 31000 }));
  await seed(ctx, "rentals", {
    id: crypto.randomUUID(), customer_id: id, booking_id: booking.id, console_id: null,
    status: "returned", start_at: new Date(Date.now() - 7200000).toISOString(),
    expected_return_at: new Date(Date.now() - 3600000).toISOString(),
    actual_return_at: new Date(Date.now() - 1800000).toISOString(), late_fee: 2000,
  });
  await seed(ctx, "payments", {
    id: crypto.randomUUID(), ref: `TXN-${crypto.randomUUID().slice(0, 6)}`, customer_id: id,
    booking_id: booking.id, amount: 31000, kind: "rental", method: "cash", status: "settled",
  });
  await seed(ctx, "payments", {
    id: crypto.randomUUID(), ref: `TXN-${crypto.randomUUID().slice(0, 6)}`, customer_id: id,
    amount: -1000, kind: "refund", method: "cash", status: "settled",
  });
  const s = await stats(ctx, token);
  // 31000 delivered + 2000 late fee - 31000 receipt - (-1000 refund) = 3000.
  assert.equal(s.outstanding, 3000);
  const list = await call(ctx, "admin_customers", { admin: token });
  const row = list.body.customers.find((c) => c.id === id);
  assert.equal(row.outstanding, 3000, "customer view matches the dashboard");
});

test("dashboard: premium exposure uses actual outstanding against the approved limit", async () => {
  const ctx = setup(); resetJwksCache();
  const token = await adminToken(ctx);
  const id = await customer(ctx, { phone: "255713999002", tier: "premium", limit: 50000 });
  await seed(ctx, "bookings", bookingFields(id, { status: "delivered", payment_status: "unpaid", total: 31000 }));
  const s = await stats(ctx, token);
  const row = riskRow(s, id);
  assert.equal(row.outstanding, 31000);
  assert.equal(row.credit_limit, 50000);
  assert.equal(row.tier, "premium");
});

test("dashboard: Basic tier cannot accumulate outstanding (handover blocked)", async () => {
  const ctx = setup(); resetJwksCache();
  const token = await adminToken(ctx);
  const id = await customer(ctx, { phone: "255713999003" });
  const consoleId = crypto.randomUUID();
  await seed(ctx, "consoles", { id: consoleId, unit_code: "PS5-FIN1", model: "PS5", status: "available", condition_grade: "good" });
  const booking = await seed(ctx, "bookings", bookingFields(id, { status: "confirmed", payment_status: "unpaid", total: 31000 }));
  const assign = await call(ctx, "admin_booking_confirm", {
    method: "POST", admin: token,
    body: { booking_id: booking.id, console_id: consoleId, expected_return_at: new Date(Date.now() + 86400000).toISOString() },
  });
  assert.equal(assign.status, 200, JSON.stringify(assign.body));
  const activate = await call(ctx, "admin_rental_activate", {
    method: "POST", admin: token, body: { booking_id: booking.id, settle: false },
  });
  assert.equal(activate.status, 402, "unsettled Basic handover is refused");
  const s = await stats(ctx, token);
  assert.equal(riskRow(s, id).outstanding, 0);
  assert.equal(riskRow(s, id).commitments, 31000, "the reservation is a commitment, not debt");
});

test("dashboard: figures are consistent across dashboard, customer and portal views", async () => {
  const ctx = setup(); resetJwksCache();
  const token = await adminToken(ctx);
  const userId = crypto.randomUUID();
  const id = crypto.randomUUID();
  await seed(ctx, "customers", {
    id, auth_user_id: userId, full_name: "Consistent Member", phone: "255713999004",
    customer_tier: "standard", credit_limit: 0, customer_status: "active",
  });
  await seed(ctx, "bookings", bookingFields(id, { status: "completed", payment_status: "paid", total: 31000 }));
  await seed(ctx, "payments", {
    id: crypto.randomUUID(), ref: `TXN-${crypto.randomUUID().slice(0, 6)}`, customer_id: id,
    amount: 25000, kind: "rental", method: "cash", status: "settled",
  });
  const s = await stats(ctx, token);
  assert.equal(s.outstanding, 6000);
  const mine = await call(ctx, "my_payments", { customer: await mintToken({ sub: userId }) });
  assert.equal(mine.body.outstanding, 6000);
  const list = await call(ctx, "admin_customers", { admin: token });
  assert.equal(list.body.customers.find((c) => c.id === id).outstanding, 6000);
});

test("dashboard: rendering figures never creates financial transactions", async () => {
  const ctx = setup(); resetJwksCache();
  const token = await adminToken(ctx);
  const id = await customer(ctx, { phone: "255713999005" });
  await seed(ctx, "bookings", bookingFields(id, { status: "delivered", payment_status: "unpaid", total: 31000 }));
  const before = ctx.supabase._tables.payments.length;
  await stats(ctx, token);
  await stats(ctx, token);
  await call(ctx, "admin_customers", { admin: token });
  assert.equal(ctx.supabase._tables.payments.length, before);
});

test("dashboard: pending bookings are commitments, never outstanding debt", async () => {
  const ctx = setup(); resetJwksCache();
  const token = await adminToken(ctx);
  const id = await customer(ctx, { phone: "255713999006" });
  await seed(ctx, "bookings", bookingFields(id, { status: "pending", payment_status: "unpaid", total: 50000 }));
  const s = await stats(ctx, token);
  assert.equal(s.outstanding, 0);
  assert.equal(riskRow(s, id).outstanding, 0);
  assert.equal(riskRow(s, id).commitments, 50000);
});
