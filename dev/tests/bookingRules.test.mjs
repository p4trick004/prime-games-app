// Backend enforcement for the updated booking rules: day cap, Friday-only
// weekends, fixed night start, pay-now/COD only, weekend-only free delivery,
// the four-day discount, verified-ID defaults and the emergency-contact SMS.
import test from "node:test";
import assert from "node:assert/strict";
import { resetJwksCache } from "../../supabase/functions/app/lib/auth.mjs";
import { mintToken } from "../test-auth.mjs";
import { setup, installJwksStub, call, seed, guestBookingBody, bookingFields } from "./helpers.mjs";

installJwksStub();

const smsCalls = [];
const jwksFetch = globalThis.fetch;
let smsSeq = 0n;
globalThis.fetch = async (input, init) => {
  if (String(input) === "https://messaging-service.co.tz/api/sms/v2/text/single") {
    smsCalls.push({ init });
    return Response.json({
      messages: [{ status: { groupId: 18, groupName: "PENDING", id: 51, name: "ENROUTE (SENT)" }, messageId: (7391827364512378881n + smsSeq++).toString() }],
    });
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

test("auth_me prefers the profile's saved ID and falls back to the last booking", async () => {
  const ctx = setup();
  resetJwksCache();
  const U = "44444444-4444-4444-8444-444444444444";
  await seed(ctx, "profiles", { id: U, full_name: "Member Four", phone: "0700000004", email: "four@test", tier: "standard" });
  const token = await mintToken({ sub: U });
  const reg = await call(ctx, "register_customer", { method: "POST", customer: token });
  assert.equal(reg.status, 200);
  // Legacy member with no saved rental profile: the last booking supplies the ID.
  await seed(ctx, "bookings", bookingFields(reg.body.customer.id, { id_type: "nida", id_number: "19900101-00001-00001-01" }));
  const legacy = await call(ctx, "auth_me", { customer: token });
  assert.deepEqual(legacy.body.id_defaults, { id_type: "nida", id_number: "19900101-00001-00001-01" });
  // Once saved on the profile, the profile's ID wins.
  const saved = await call(ctx, "update_rental_profile", {
    method: "POST", customer: token,
    body: memberProfileBody({ id_type: "licence", id_number: "LIC-400-400-4" }),
  });
  assert.equal(saved.status, 200);
  const me = await call(ctx, "auth_me", { customer: token });
  assert.deepEqual(me.body.id_defaults, { id_type: "licence", id_number: "LIC-400-400-4" });
});

const memberProfileBody = (over = {}) => ({
  full_name: "Member Four", phone: "0700000004", zone: "goba", address: "Profile Street 7, Goba",
  id_type: "nida", id_number: "19900101-00001-00001-01", ec_name: "Profile Contact", ec_phone: "0712345679",
  ...over,
});

async function memberCtx() {
  resetJwksCache();
  const ctx = setup();
  const U = "77777777-7777-4777-8777-777777777777";
  await seed(ctx, "profiles", { id: U, full_name: "Member Seven", phone: "0700000007", email: "seven@test", tier: "standard" });
  const token = await mintToken({ sub: U });
  const reg = await call(ctx, "register_customer", { method: "POST", customer: token });
  assert.equal(reg.status, 200);
  return { ctx, token, customerId: reg.body.customer.id };
}

test("a member without a complete rental profile cannot book", async () => {
  const { ctx, token } = await memberCtx();
  // Even a legacy-style full booking body is refused until the profile is completed.
  const res = await book(ctx, { phone: "0700000007", name: "Member Seven" }, { customer: token });
  assert.equal(res.status, 409);
  assert.equal(res.body.error, "profile_incomplete");
  assert.equal(ctx.supabase._tables.bookings.filter((b) => b.ec_name === "Emergency Contact").length, 0);

  // Saving a profile missing one detail (emergency contact) still keeps booking closed.
  const partial = await call(ctx, "update_rental_profile", {
    method: "POST", customer: token, body: { ...memberProfileBody({ full_name: "Member Seven", phone: "0700000007" }), ec_phone: "" },
  });
  assert.equal(partial.status, 400);
  const partialRow = await call(ctx, "update_rental_profile", {
    method: "POST", customer: token, body: { ...memberProfileBody({ full_name: "Member Seven", phone: "0700000007" }), ec_phone: "not-a-phone" },
  });
  assert.equal(partialRow.status, 400);
  assert.equal((await book(ctx, {}, { customer: token })).status, 409, "nothing was saved by the rejected profile");
});

test("member booking only asks for package, schedule, payment type and optional location", async () => {
  const { ctx, token, customerId } = await memberCtx();
  const saved = await call(ctx, "update_rental_profile", {
    method: "POST", customer: token, body: memberProfileBody({ full_name: "Member Seven", phone: "0700000007" }),
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.profile.zone_key, "goba");
  assert.equal(saved.body.profile.ec_phone, "255712345679", "profile stores the normalized contact phone");
  const customerRow = ctx.supabase._tables.customers.find((c) => c.id === customerId);
  assert.equal(customerRow.full_name, "Member Seven");

  const res = await book(ctx, {
    package: "starter", days: 2, start_date: today, start_time: "10:00", payment_method: "cod",
    zone: undefined, address: undefined, name: undefined, phone: undefined, id_type: undefined,
    id_number: undefined, ec_name: undefined, ec_phone: undefined,
  }, { customer: token });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.booking.total, 56000, "2 days + default Goba delivery");
  assert.equal(res.body.pay_to, undefined);
  const row = ctx.supabase._tables.bookings.find((b) => b.id === res.body.booking.id);
  assert.equal(row.customer_id, customerId);
  assert.equal(row.zone_key, "goba");
  assert.equal(row.address, "Profile Street 7, Goba");
  assert.equal(row.id_type, "nida");
  assert.equal(row.id_number, "19900101-00001-00001-01");
  assert.equal(row.ec_name, "Profile Contact");
  assert.equal(row.ec_phone, "255712345679");
});

test("member booking may override the delivery location for a non-default address", async () => {
  const { ctx, token } = await memberCtx();
  const saved = await call(ctx, "update_rental_profile", { method: "POST", customer: token, body: memberProfileBody() });
  assert.equal(saved.status, 200);

  const moved = await book(ctx, { zone: "kigamboni", address: "Beach Road 12, Kigamboni" }, { customer: token });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.booking.delivery_fee, 10000);
  assert.equal(moved.body.booking.total, 35000);
  const row = ctx.supabase._tables.bookings.find((b) => b.id === moved.body.booking.id);
  assert.equal(row.zone_key, "kigamboni");
  assert.equal(row.address, "Beach Road 12, Kigamboni");
  assert.equal(row.ec_name, "Profile Contact", "other details still come from the profile");

  // An invalid override is rejected, never silently replaced by the default.
  assert.equal((await book(ctx, { zone: "mars" }, { customer: token })).status, 400);
  assert.equal((await book(ctx, { address: "ab" }, { customer: token })).status, 400);
  // The override does not change the saved default.
  assert.equal(ctx.supabase._tables.profiles.find((p) => p.id === saved.body.profile.id).zone_key, "goba");
});

test("update_rental_profile validates every rental field", async () => {
  const { ctx, token } = await memberCtx();
  const save = (body) => call(ctx, "update_rental_profile", { method: "POST", customer: token, body });
  assert.equal((await save({ ...memberProfileBody(), full_name: "" })).status, 400);
  assert.equal((await save({ ...memberProfileBody(), phone: "123" })).status, 400);
  assert.equal((await save({ ...memberProfileBody(), address: "ab" })).status, 400);
  assert.equal((await save({ ...memberProfileBody(), zone: "mars" })).status, 400);
  assert.equal((await save({ ...memberProfileBody(), id_type: "voter" })).status, 400);
  assert.equal((await save({ ...memberProfileBody(), id_number: "bad id$" })).status, 400);
  assert.equal((await save({ ...memberProfileBody(), ec_name: "" })).status, 400);
  assert.equal((await save({ ...memberProfileBody(), ec_phone: "123" })).status, 400);
  assert.equal((await save({ ...memberProfileBody(), zone_key: "sinza", zone: undefined })).status, 400, "zone_key is not the booking field name");
  const ok = await save(memberProfileBody({ zone: "sinza" }));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.profile.zone_key, "sinza");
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

const SERVICE = "Bearer test-service-role-key";
const dispatch = (ctx) => call(ctx, "dispatch_notifications", { method: "POST", headers: { authorization: SERVICE }, body: {} });

test("a booking queues the emergency contact notice and the dispatcher texts it", async () => {
  const ctx = setup();
  smsCalls.length = 0;
  const res = await book(ctx, { ec_phone: "0712345679" });
  assert.equal(res.status, 200);

  const events = ctx.supabase._tables.notification_events.filter((e) => e.kind === "emergency_contact");
  assert.equal(events.length, 1);
  assert.equal(events[0].phone, "255712345679");
  assert.equal(events[0].status, "pending");
  assert.equal(smsCalls.length, 0, "no provider call happens inside booking creation");

  const sent = await dispatch(ctx);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.sent, 1);
  assert.equal(smsCalls.length, 1);
  const payload = JSON.parse(smsCalls[0].init.body);
  assert.equal(payload.to, "255712345679");
  assert.ok(payload.text.includes(res.body.booking.ref));
  assert.ok(payload.text.includes(today));
  assert.equal(payload.from, "PRIMEGAMES");
  assert.equal(events[0].status, "sent");
});

test("a guest booking on a registered number queues the account notice", async () => {
  const ctx = setup();
  smsCalls.length = 0;
  const userId = "55555555-5555-5555-8555-555555555555";
  await seed(ctx, "customers", {
    id: "66666666-6666-6666-8666-666666666666", auth_user_id: userId, full_name: "Registered Owner",
    phone: "255712345678", customer_tier: "standard", credit_limit: 0, customer_status: "active",
  });
  const res = await book(ctx, { phone: "0712345678" });
  assert.equal(res.status, 200);

  const notices = ctx.supabase._tables.notification_events.filter((e) => e.kind === "account_notice");
  assert.equal(notices.length, 1);
  assert.equal(notices[0].phone, "255712345678");
  assert.equal(smsCalls.length, 0);

  const sent = await dispatch(ctx);
  assert.equal(sent.body.sent, 2, JSON.stringify(sent.body));
  const account = smsCalls.find((c) => JSON.parse(c.init.body).to === "255712345678");
  assert.ok(account, "the registered owner receives the notice");
  const text = JSON.parse(account.init.body).text;
  assert.match(text, /guest booking/);
  assert.equal(text.includes(res.body.booking.ref), false, "the notice carries no booking details");
});

test("a provider outage never blocks booking creation", async () => {
  const ctx = setup();
  smsCalls.length = 0;
  const priorFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input) === "https://messaging-service.co.tz/api/sms/v2/text/single") {
      throw new TypeError("provider unreachable");
    }
    return priorFetch(input, init);
  };
  try {
    const res = await book(ctx, { ec_phone: "0712345679" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  } finally {
    globalThis.fetch = priorFetch;
  }
  const events = ctx.supabase._tables.notification_events.filter((e) => e.kind === "emergency_contact");
  assert.equal(events.length, 1, "the notice is durable despite the outage");
  assert.equal(events[0].status, "pending");
});