// Backend enforcement for the updated booking rules: day cap, Friday-only
// weekends, fixed night start, pay-now/COD only, weekend-only free delivery,
// the four-day discount, verified-ID defaults and the emergency-contact SMS.
import test from "node:test";
import assert from "node:assert/strict";
import { resetJwksCache } from "../../supabase/functions/app/lib/auth.mjs";
import { mintToken } from "../test-auth.mjs";
import { setup, installJwksStub, call, seed, guestBookingBody } from "./helpers.mjs";

installJwksStub();

const smsCalls = [];
const jwksFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (String(input) === "https://sms.test/send") {
    smsCalls.push({ init });
    return Response.json({ ok: true });
  }
  return jwksFetch(input, init);
};

// Calendar dates in EAT (UTC+3), matching the server's date checks.
const eatNow = () => new Date(Date.now() + 3 * 60 * 60 * 1000);
const iso = (d) => d.toISOString().slice(0, 10);
const upcoming = (weekday) => {
  const d = eatNow();
  d.setUTCDate(d.getUTCDate() + ((weekday - d.getUTCDay() + 7) % 7));
  return iso(d);
};
const today = iso(eatNow());
const friday = upcoming(5);
const monday = upcoming(1);

const book = (ctx, over = {}, opts = {}) => call(ctx, "create_booking", { method: "POST", body: guestBookingBody({ start_date: today, ...over }), ...opts });

test("rentals are capped at five days", async () => {
  const ctx = setup();
  assert.equal((await book(ctx, { days: 6 })).status, 400);
  assert.equal((await book(ctx, { days: 0 })).status, 400);
  assert.equal((await book(ctx, { days: 5 })).status, 200);
});

test("weekend bookings must start on a Friday", async () => {
  const ctx = setup();
  const rejected = await book(ctx, { package: "weekend", days: 1, start_date: monday });
  assert.equal(rejected.status, 400);
  const accepted = await book(ctx, { package: "weekend", days: 1, start_date: friday });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.booking.total, 50000);
  assert.equal(accepted.body.booking.delivery_fee, 0);
});

test("only the weekend package delivers free", async () => {
  const ctx = setup();
  const starter = await book(ctx, { days: 2 });
  assert.equal(starter.status, 200);
  assert.equal(starter.body.booking.delivery_fee, 6000);
  assert.equal(starter.body.booking.total, 56000);
});

test("the four-day starter discount applies and stops there", async () => {
  const ctx = setup();
  const four = await book(ctx, { days: 4 });
  assert.equal(four.body.booking.discount, 7000);
  assert.equal(four.body.booking.rental_amount, 100000 - 7000);
  assert.equal(four.body.booking.total, 99000);
});

test("night rentals always start at 21:00", async () => {
  const ctx = setup();
  const res = await book(ctx, { package: "night", days: 2, start_time: "23:45" });
  assert.equal(res.status, 200);
  const row = ctx.supabase._tables.bookings.find((b) => b.ref === res.body.booking.ref);
  assert.equal(row.start_time, "21:00");
});

test("payment is pay-now or cash on delivery only", async () => {
  const ctx = setup();
  assert.equal((await book(ctx, { payment_method: "mpesa" })).status, 400);
  assert.equal((await book(ctx, { payment_method: "now" })).status, 200);
  assert.equal((await book(ctx, { payment_method: "cod" })).status, 200);
});

test("auth_me returns the last booking's ID for verified customers", async () => {
  const ctx = setup();
  resetJwksCache();
  const U = "44444444-4444-4444-8444-444444444444";
  await seed(ctx, "profiles", { id: U, full_name: "Member Four", phone: "0700000004", email: "four@test", tier: "standard" });
  const token = await mintToken({ sub: U });
  const reg = await call(ctx, "register_customer", { method: "POST", customer: token });
  assert.equal(reg.status, 200);
  const created = await book(ctx, { phone: "0700000004", name: "Member Four", id_number: "19900101-00001-00001-01" }, { customer: token });
  assert.equal(created.status, 200);
  const me = await call(ctx, "auth_me", { customer: token });
  assert.deepEqual(me.body.id_defaults, { id_type: "nida", id_number: "19900101-00001-00001-01" });
});

test("pay-now bookings return the merchant till", async () => {
  const ctx = setup();
  const res = await book(ctx, { payment_method: "now" });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.pay_to, { mpesa_number: "36980543", name: "PATRICK DAUDI ABICHI" });
  assert.equal(res.body.booking.payment_status, "unpaid");
  const cod = await book(ctx, { payment_method: "cod" });
  assert.equal(cod.body.pay_to, undefined);
});

test("payment complete records the M-Pesa claim without a receipt", async () => {
  const ctx = setup();
  const created = await book(ctx, { payment_method: "now" });
  const ref = created.body.booking.ref;
  assert.equal((await call(ctx, "booking_payment_complete", { method: "POST", body: { ref, phone: "0712000000" } })).status, 404);
  assert.equal((await call(ctx, "booking_payment_complete", { method: "POST", body: { ref: "NOPE", phone: "0712345678" } })).status, 400);
  assert.equal((await call(ctx, "booking_payment_complete", { method: "POST", body: { ref: "PG-ZZZZZZ", phone: "0712345678" } })).status, 404);
  const done = await call(ctx, "booking_payment_complete", { method: "POST", body: { ref, phone: "0712345678" } });
  assert.equal(done.status, 200);
  assert.equal(done.body.booking.payment_status, "unpaid");
  assert.ok(done.body.booking.payment_claimed_at);
  const row = ctx.supabase._tables.bookings.find((b) => b.ref === ref);
  assert.equal(row.payment_status, "unpaid", "the tap never records a receipt");
  assert.ok(row.payment_claimed_at);
  assert.equal(ctx.supabase._tables.payments.filter((p) => p.booking_id === row.id).length, 0, "receipts are recorded at handover");
  const again = await call(ctx, "booking_payment_complete", { method: "POST", body: { ref, phone: "0712345678" } });
  assert.equal(again.body.already_claimed, true);
  assert.equal(again.body.booking.payment_claimed_at, row.payment_claimed_at, "the claim timestamp is not overwritten");
});

test("a cancelled booking cannot be paid", async () => {
  const ctx = setup();
  const created = await book(ctx, { payment_method: "now" });
  const row = ctx.supabase._tables.bookings.find((b) => b.ref === created.body.booking.ref);
  row.status = "cancelled";
  const res = await call(ctx, "booking_payment_complete", { method: "POST", body: { ref: row.ref, phone: "0712345678" } });
  assert.equal(res.status, 409);
  assert.equal(res.body.error, "booking_cancelled");
  assert.equal(row.payment_status, "unpaid");
});

test("payment complete only applies to pay-now bookings", async () => {
  const ctx = setup();
  const created = await book(ctx, { payment_method: "cod" });
  const done = await call(ctx, "booking_payment_complete", { method: "POST", body: { ref: created.body.booking.ref, phone: "0712345678" } });
  assert.equal(done.status, 400);
});

test("a confirmed booking texts the emergency contact", async () => {
  const ctx = setup({ SMS_API_URL: "https://sms.test/send", SMS_API_KEY: "test-key" });
  smsCalls.length = 0;
  const res = await book(ctx, { ec_phone: "0712345679" });
  assert.equal(res.status, 200);
  assert.equal(smsCalls.length, 1);
  const payload = JSON.parse(smsCalls[0].init.body);
  assert.equal(payload.to, "255712345679");
  assert.ok(payload.message.includes(res.body.booking.ref));
  assert.ok(payload.message.includes(today));
});