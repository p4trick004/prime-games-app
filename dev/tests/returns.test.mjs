// Phase 5 rental return workflow + server-side hourly late fees (0021).
import test from "node:test";
import assert from "node:assert/strict";
import { setup, call, adminToken, seed, bookingFields } from "./helpers.mjs";

const MIN = 60000;
const HOUR = 3600000;

async function fixture(ctx, { startOffset = -6 * HOUR, expectedOffset = -HOUR, consoleStatus = "rented", over = {} } = {}) {
  const customerId = crypto.randomUUID();
  const consoleId = crypto.randomUUID();
  const bookingId = crypto.randomUUID();
  const rentalId = crypto.randomUUID();
  await seed(ctx, "customers", {
    id: customerId, full_name: "Return Tester", phone: `2557${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
    customer_tier: "basic", credit_limit: 0, customer_status: "active",
  });
  await seed(ctx, "consoles", {
    id: consoleId, unit_code: `PS5-${crypto.randomUUID().slice(0, 6)}`, model: "PS5", status: consoleStatus, condition_grade: "good",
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
    status: "active", start_at: new Date(Date.now() + startOffset).toISOString(),
    expected_return_at: new Date(Date.now() + expectedOffset).toISOString(),
    late_fee: 0, condition_out: "good", ...over,
  });
  const token = await adminToken(ctx);
  return { customerId, consoleId, bookingId, rentalId, token };
}

async function doReturn(ctx, token, rentalId, body = {}) {
  return call(ctx, "admin_rental_return", { method: "POST", admin: token, body: { rental_id: rentalId, ...body } });
}

const rentalOf = (ctx, id) => ctx.supabase._tables.rentals.find((r) => r.id === id);
const feeRows = (ctx, id) => ctx.supabase._tables.payments.filter((p) => p.rental_id === id && p.kind === "late_fee");

test("return: before due date incurs no fee", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { expectedOffset: 2 * HOUR });
  const res = await doReturn(ctx, f.token, f.rentalId, { condition_in: "good" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.rental.late_fee, 0);
  assert.equal(feeRows(ctx, f.rentalId).length, 0);
});

test("return: exactly at due time incurs no fee", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { expectedOffset: -HOUR });
  const at = new Date(Date.now() - HOUR).toISOString();
  const res = await doReturn(ctx, f.token, f.rentalId, { actual_return_at: at, reason: "Backdated entry correction" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.rental.late_fee, 0);
});

test("return: 45 minutes late is still zero complete hours", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { expectedOffset: -45 * MIN });
  const res = await doReturn(ctx, f.token, f.rentalId);
  assert.equal(res.status, 200);
  assert.equal(res.body.rental.late_fee, 0);
});

test("return: 1 hour late is TZS 2,000", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { expectedOffset: -(HOUR + 5000) });
  const res = await doReturn(ctx, f.token, f.rentalId);
  assert.equal(res.body.rental.late_fee, 2000);
});

test("return: 1h59 is still TZS 2,000 (no rounding up)", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { expectedOffset: -((HOUR * 1) + (59 * MIN)) });
  const res = await doReturn(ctx, f.token, f.rentalId);
  assert.equal(res.body.rental.late_fee, 2000);
});

test("return: 2 complete hours is TZS 4,000", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { expectedOffset: -(2 * HOUR + 5000) });
  const res = await doReturn(ctx, f.token, f.rentalId);
  assert.equal(res.body.rental.late_fee, 4000);
});

test("return: 3h20 is TZS 6,000", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { expectedOffset: -((3 * HOUR) + (20 * MIN)) });
  const res = await doReturn(ctx, f.token, f.rentalId);
  assert.equal(res.body.rental.late_fee, 6000);
});

test("overdue: rental stays active/overdue until physically returned", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { expectedOffset: -3 * HOUR });
  const owed = await call(ctx, "admin_rental_overdue", { method: "POST", admin: f.token, body: { rental_id: f.rentalId } });
  assert.equal(owed.status, 200);
  assert.equal(rentalOf(ctx, f.rentalId).status, "overdue");
  assert.equal(rentalOf(ctx, f.rentalId).late_fee, 0, "no fee is charged merely because it is overdue");
  assert.equal(feeRows(ctx, f.rentalId).length, 0, "no ledger row before return");
  const res = await doReturn(ctx, f.token, f.rentalId);
  assert.equal(res.status, 200);
  assert.equal(rentalOf(ctx, f.rentalId).status, "returned");
  assert.equal(res.body.rental.late_fee, 6000);
});

test("idempotency: a second return leaves the rental unchanged", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { expectedOffset: -(2 * HOUR + 5000) });
  const first = await doReturn(ctx, f.token, f.rentalId);
  const firstAt = first.body.rental.actual_return_at;
  const second = await doReturn(ctx, f.token, f.rentalId);
  assert.equal(second.status, 200);
  assert.equal(second.body.rental.late_fee, 4000);
  assert.equal(second.body.rental.actual_return_at, firstAt, "return time is not overwritten");
});

test("idempotency: repeated returns never duplicate ledger entries", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { expectedOffset: -(HOUR + 5000) });
  await doReturn(ctx, f.token, f.rentalId);
  await doReturn(ctx, f.token, f.rentalId);
  await doReturn(ctx, f.token, f.rentalId);
  assert.equal(feeRows(ctx, f.rentalId).length, 1);
  assert.equal(feeRows(ctx, f.rentalId)[0].status, "pending", "the charge stays outstanding until settled");
});

test("concurrency: parallel returns produce one fee and one ledger row", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { expectedOffset: -(3 * HOUR + 5000) });
  const results = await Promise.all([
    doReturn(ctx, f.token, f.rentalId),
    doReturn(ctx, f.token, f.rentalId),
  ]);
  assert.ok(results.every((r) => r.status === 200));
  assert.equal(rentalOf(ctx, f.rentalId).late_fee, 6000);
  assert.equal(feeRows(ctx, f.rentalId).length, 1);
});

test("return frees the console, completes the booking and restores condition", async () => {
  const ctx = setup();
  const f = await fixture(ctx);
  const res = await doReturn(ctx, f.token, f.rentalId, { condition_in: "fair" });
  assert.equal(res.status, 200);
  const con = ctx.supabase._tables.consoles.find((c) => c.id === f.consoleId);
  assert.equal(con.status, "available");
  assert.equal(con.condition_grade, "fair");
  const booking = ctx.supabase._tables.bookings.find((b) => b.id === f.bookingId);
  assert.equal(booking.status, "completed");
});

test("backdating: requires reason, records an audited correction, admin only", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { startOffset: -8 * HOUR, expectedOffset: -4 * HOUR });

  const noToken = await call(ctx, "admin_rental_return", {
    method: "POST", body: { rental_id: f.rentalId, actual_return_at: new Date(Date.now() - 5 * HOUR).toISOString(), reason: "x y z" },
  });
  assert.equal(noToken.status, 401);
  assert.equal(rentalOf(ctx, f.rentalId).status, "active", "unauthenticated calls change nothing");

  const entered = new Date(Date.now() - 5 * HOUR).toISOString();
  const missingReason = await doReturn(ctx, f.token, f.rentalId, { actual_return_at: entered });
  assert.equal(missingReason.status, 422);
  assert.equal(missingReason.body.error, "backdate_reason_required");
  assert.equal(rentalOf(ctx, f.rentalId).status, "active");

  const ok = await doReturn(ctx, f.token, f.rentalId, { actual_return_at: entered, reason: "Customer returned while office closed" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.rental.late_fee, 0, "returned 1h before due => no fee");
  const audits = ctx.supabase._tables.rental_return_audit.filter((a) => a.rental_id === f.rentalId);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].entered_return_at, entered);
  assert.equal(audits[0].actor, "admin");
  assert.match(audits[0].reason, /office closed/);
  assert.ok(audits[0].recorded_at, "entry time is recorded");
});
