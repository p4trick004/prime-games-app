// Phase 6: server-side extension pricing, charged request -> approval, guest
// tracker links and lifecycle NextSMS notifications (0027).
import test from "node:test";
import assert from "node:assert/strict";
import { resetJwksCache } from "../../supabase/functions/app/lib/auth.mjs";
import { mintToken } from "../test-auth.mjs";
import { setup, installJwksStub, call, adminToken, seed, bookingFields } from "./helpers.mjs";

const wa = installJwksStub();
const HOUR = 3600000;
const MIN = 60000;
const SERVICE = "Bearer test-service-role-key";

const uid = () => crypto.randomUUID();
const iso = (ms) => new Date(ms).toISOString();
const events = (ctx, rentalId) => ctx.supabase._tables.notification_events.filter((e) => e.rental_id === rentalId);
const eventOf = (ctx, rentalId, kind) => events(ctx, rentalId).find((e) => e.kind === kind);

async function fixture(ctx, { authUserId = null, dueOffset = 2 * HOUR, status = "active", name = "Extension Tester" } = {}) {
  const customerId = uid();
  const consoleId = uid();
  const bookingId = uid();
  const rentalId = uid();
  const phone = `2557${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
  await seed(ctx, "customers", {
    id: customerId, full_name: name, phone, auth_user_id: authUserId,
    customer_tier: authUserId ? "standard" : "basic", credit_limit: 0, customer_status: "active",
  });
  await seed(ctx, "consoles", {
    id: consoleId, unit_code: `PS5-${rentalId.slice(0, 6)}`, name: "Living Room",
    model: "PS5", status: "rented", condition_grade: "good",
  });
  await seed(ctx, "bookings", bookingFields(customerId, {
    id: bookingId, status: "delivered", payment_status: "paid", total: 31000,
  }));
  await seed(ctx, "payments", {
    id: uid(), ref: `TXN-${uid().slice(0, 6)}`, customer_id: customerId, booking_id: bookingId,
    amount: 31000, kind: "rental", method: "cash", status: "settled",
  });
  await seed(ctx, "rentals", {
    id: rentalId, customer_id: customerId, booking_id: bookingId, console_id: consoleId,
    status, start_at: iso(Date.now() - HOUR), expected_return_at: iso(Date.now() + dueOffset),
    late_fee: 0, condition_out: "good",
  });
  return { customerId, consoleId, bookingId, rentalId, phone, authUserId };
}

async function price(ctx, current, requested, pkg = "auto") {
  return ctx.supabase.rpc("extension_amount", {
    p_current_due: current, p_requested_due: requested, p_package: pkg,
  });
}

async function trackerToken(ctx, admin, rentalId) {
  const res = await call(ctx, "admin_tracking_link", { admin, params: { rental_id: rentalId } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.url, "tracker url issued");
  return decodeURIComponent(res.body.url.split("/").pop());
}

async function guestRequest(ctx, token, requestedDue, pkg = "auto") {
  return call(ctx, "tracker_request_extension", {
    method: "POST", body: { token, requested_due: requestedDue, package: pkg },
  });
}

async function dispatch(ctx) {
  return call(ctx, "dispatch_notifications", { method: "POST", headers: { authorization: SERVICE }, body: {} });
}

// 0028: every booking insert queues an emergency-contact event. Tests that
// focus on other kinds mark it as already handled so counts stay precise.
function cancelEmergency(ctx, bookingId) {
  for (const e of ctx.supabase._tables.notification_events) {
    if (e.kind === "emergency_contact" && e.booking_id === bookingId) e.status = "cancelled";
  }
}

// ---------------------------------------------------------------- pricing ----

test("pricing: hourly is 2,000/half-up hour, minimum one hour", async () => {
  const ctx = setup();
  const base = "2026-12-08T07:00:00.000Z"; // Tue 10:00 EAT
  const at = (h, m = 0) => iso(Date.parse(base) + h * HOUR + m * MIN);

  assert.deepEqual((await price(ctx, base, at(0, 5))).data, [
    { mode: "hourly", days: 0, blocks: 1, amount: 2000, new_due_at: at(0, 5) },
  ]);
  assert.equal((await price(ctx, base, at(1, 29))).data[0].amount, 2000); // 1h29 -> 1h
  assert.equal((await price(ctx, base, at(1, 30))).data[0].amount, 4000); // 1h30 -> 2h
  assert.equal((await price(ctx, base, at(23))).data[0].blocks, 23);
  assert.equal((await price(ctx, base, at(23))).data[0].amount, 46000);
});

test("pricing: 24h+ is a starter package with the starter discounts", async () => {
  const ctx = setup();
  const base = "2026-12-08T07:00:00.000Z";
  const day = 24 * HOUR;
  const q = async (h) => (await price(ctx, base, iso(Date.parse(base) + h * day))).data[0];

  assert.deepEqual(await q(1), { mode: "starter", days: 1, blocks: 0, amount: 25000, new_due_at: iso(Date.parse(base) + day) });
  assert.equal((await q(2)).amount, 50000);
  assert.equal((await q(3)).amount, 70000); // 75,000 - 5,000
  assert.equal((await q(4)).amount, 93000); // 100,000 - 7,000
  assert.equal((await q(5)).amount, 118000); // 125,000 - 7,000

  const starterShort = await price(ctx, base, iso(Date.parse(base) + 23 * HOUR), "starter");
  assert.equal(starterShort.error.message, "not_eligible");
  const hourlyLong = await price(ctx, base, iso(Date.parse(base) + day), "hourly");
  assert.equal(hourlyLong.error.message, "not_eligible");
});

test("pricing: sub-minute remainders cannot add a starter day or night block", async () => {
  const ctx = setup();
  const base = "2026-12-08T07:00:13.000Z";
  const roundedNextMinute = iso(Date.parse(base) + 24 * HOUR + 47 * 1000);

  const starter = (await price(ctx, base, roundedNextMinute)).data[0];
  assert.equal(starter.mode, "starter");
  assert.equal(starter.days, 1);
  assert.equal(starter.amount, 25000);

  const hourly = (await price(ctx, base, iso(Date.parse(base) + HOUR + 30 * MIN + 59 * 1000), "hourly")).data[0];
  assert.equal(hourly.blocks, 2);
  assert.equal(hourly.amount, 4000);

  const nightDue = "2026-12-08T18:00:13.000Z";
  const night = (await price(ctx, nightDue, iso(Date.parse(nightDue) + 12 * HOUR + 59 * 1000), "night")).data[0];
  assert.equal(night.blocks, 1);
  assert.equal(night.amount, 15000);

  const tooLong = await price(ctx, base, iso(Date.parse(base) + 30 * 24 * HOUR + 1000));
  assert.equal(tooLong.error.message, "invalid_input");
});

test("pricing: night blocks only start at 21:00 EAT; auto never picks night", async () => {
  const ctx = setup();
  const nightDue = "2026-12-08T18:00:00.000Z"; // 21:00 EAT
  const twelve = iso(Date.parse(nightDue) + 12 * HOUR);
  const thirteen = iso(Date.parse(nightDue) + 13 * HOUR);

  assert.deepEqual((await price(ctx, nightDue, twelve, "night")).data, [
    { mode: "night", days: 0, blocks: 1, amount: 15000, new_due_at: twelve },
  ]);
  assert.equal((await price(ctx, nightDue, thirteen, "night")).data[0].amount, 30000);
  assert.equal((await price(ctx, nightDue, thirteen, "night")).data[0].blocks, 2);

  // auto at 25h chooses starter, not night
  const auto = (await price(ctx, nightDue, iso(Date.parse(nightDue) + 25 * HOUR))).data[0];
  assert.equal(auto.mode, "starter");

  const dayDue = "2026-12-08T07:00:00.000Z";
  const notNight = await price(ctx, dayDue, iso(Date.parse(dayDue) + 2 * HOUR), "night");
  assert.equal(notNight.error.message, "not_eligible");
});

test("pricing: weekend requires a Friday due and ends Sunday 23:59:59 EAT", async () => {
  const ctx = setup();
  const friday = "2026-12-11T11:00:00.000Z"; // Fri 14:00 EAT
  const sundayLate = "2026-12-13T20:59:00.000Z"; // Sun 23:59 EAT
  const monday = "2026-12-13T21:30:00.000Z"; // Mon 00:30 EAT

  assert.deepEqual((await price(ctx, friday, sundayLate, "weekend")).data, [
    { mode: "weekend", days: 0, blocks: 1, amount: 50000, new_due_at: sundayLate },
  ]);
  assert.equal((await price(ctx, friday, monday, "weekend")).error.message, "not_eligible");

  const thursday = "2026-12-10T11:00:00.000Z";
  assert.equal((await price(ctx, thursday, sundayLate, "weekend")).error.message, "not_eligible");

  // Auto on Friday beyond 24h is a multi-day starter, never a weekend.
  const auto = (await price(ctx, friday, iso(Date.parse(friday) + 25 * HOUR))).data[0];
  assert.equal(auto.mode, "starter");
});

test("pricing: invalid window (<= due, > 30 days, bad package)", async () => {
  const ctx = setup();
  const base = "2026-12-08T07:00:00.000Z";
  assert.equal((await price(ctx, base, base)).error.message, "invalid_input");
  assert.equal((await price(ctx, base, iso(Date.parse(base) - HOUR))).error.message, "invalid_input");
  assert.equal((await price(ctx, base, iso(Date.parse(base) + 31 * 24 * HOUR))).error.message, "invalid_input");
  assert.equal((await price(ctx, base, iso(Date.parse(base) + HOUR), "vip")).error.message, "invalid_input");
});

// -------------------------------------------------- request -> approval ----

test("guest: quote, request, approve moves the due and nets extension fee to zero", async () => {
  const ctx = setup();
  resetJwksCache();
  const f = await fixture(ctx);
  const admin = await adminToken(ctx);
  const token = await trackerToken(ctx, admin, f.rentalId);
  const rental = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId);
  const requested = iso(Date.parse(rental.expected_return_at) + 2 * HOUR);
  const before = ctx.supabase._outstanding(f.customerId);

  const status = await call(ctx, "tracker_status", { method: "POST", body: { token } });
  assert.equal(status.status, 200, JSON.stringify(status.body));
  assert.equal(status.body.rental.unit_code, `PS5-${f.rentalId.slice(0, 6)}`);
  assert.equal(status.body.extension_request, null);

  const quote = await call(ctx, "tracker_quote", {
    method: "POST", body: { token, requested_due: requested, package: "auto" },
  });
  assert.equal(quote.status, 200, JSON.stringify(quote.body));
  assert.equal(quote.body.quote.mode, "hourly");
  assert.equal(quote.body.quote.amount, 4000);

  const created = await guestRequest(ctx, token, requested);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.request.amount, 4000);
  assert.equal(created.body.request.requested_by, "guest");
  assert.equal(created.body.request.status, "pending");
  assert.equal(rental.expected_return_at, created.body.request.current_due_at);
  assert.equal(rental.extension_fee, 0);
  assert.equal(ctx.supabase._tables.payments.filter((p) => p.kind === "extension").length, 0);

  const dup = await guestRequest(ctx, token, requested);
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error, "extension_pending");

  const list = await call(ctx, "admin_extension_requests", { admin, params: { status: "pending" } });
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
  assert.equal(list.body.items[0].customer_name, "Extension Tester");
  assert.equal(list.body.items[0].is_guest, true);
  assert.equal(list.body.items[0].unit_code, `PS5-${f.rentalId.slice(0, 6)}`);

  const approved = await call(ctx, "admin_rental_extend", {
    method: "POST", admin, body: { request_id: created.body.request.id, method: "cash" },
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));

  const moved = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId);
  assert.equal(moved.expected_return_at, requested);
  assert.equal(moved.extension_fee, 4000);
  const receipt = ctx.supabase._tables.payments.find((p) => p.rental_id === f.rentalId && p.kind === "extension");
  assert.equal(receipt.amount, 4000);
  assert.equal(receipt.status, "settled");
  assert.equal(ctx.supabase._outstanding(f.customerId), before); // charge + receipt net to zero

  const confirmed = eventOf(ctx, f.rentalId, "extension_confirmed");
  assert.ok(confirmed, "extension_confirmed event queued");
  assert.equal(confirmed.status, "pending");
  assert.equal(confirmed.payload.amount, 4000);

  const after = await call(ctx, "tracker_status", { method: "POST", body: { token } });
  assert.equal(after.body.rental.expected_return_at, requested);
  assert.equal(after.body.extension_request, null);
});

test("admin: approving a stale request is rejected and writes no receipt", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { dueOffset: 3 * HOUR });
  const admin = await adminToken(ctx);
  const token = await trackerToken(ctx, admin, f.rentalId);
  const rental = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId);
  const requested = iso(Date.parse(rental.expected_return_at) + 2 * HOUR);
  const created = await guestRequest(ctx, token, requested);
  assert.equal(created.status, 200);

  const shifted = iso(Date.parse(rental.expected_return_at) + HOUR);
  const moved = await ctx.supabase.from("rentals").update({ expected_return_at: shifted }).eq("id", f.rentalId);
  assert.equal(moved.error, null);

  const res = await call(ctx, "admin_rental_extend", {
    method: "POST", admin, body: { request_id: created.body.request.id, method: "cash" },
  });
  assert.equal(res.status, 409);
  assert.equal(res.body.error, "request_stale");
  assert.equal(ctx.supabase._tables.payments.filter((p) => p.kind === "extension").length, 0);
  assert.equal(ctx.supabase._tables.extension_requests[0].status, "pending");
});

test("deadline: late approval writes no receipt; expiry, overdue and return continue", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { dueOffset: 2 * HOUR });
  const admin = await adminToken(ctx);
  const token = await trackerToken(ctx, admin, f.rentalId);
  const originalDue = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId).expected_return_at;
  const created = await guestRequest(ctx, token, iso(Date.parse(originalDue) + 2 * HOUR));
  assert.equal(created.status, 200, JSON.stringify(created.body));

  const past = iso(Date.now() - 90 * MIN);
  await ctx.supabase.from("rentals").update({
    expected_return_at: past, start_at: iso(Date.now() - 3 * HOUR),
  }).eq("id", f.rentalId);
  await ctx.supabase.from("extension_requests").update({ current_due_at: past }).eq("id", created.body.request.id);

  const status = await call(ctx, "tracker_status", { method: "POST", body: { token } });
  assert.equal(status.status, 200);
  assert.equal(status.body.options, null);
  assert.equal(status.body.extension_request, null, "time-expired request is not actionable before cron");
  const pendingList = await call(ctx, "admin_extension_requests", { admin, params: { status: "pending" } });
  assert.equal(pendingList.body.items.length, 0);

  const lateApproval = await call(ctx, "admin_rental_extend", {
    method: "POST", admin, body: { request_id: created.body.request.id, method: "cash" },
  });
  assert.equal(lateApproval.status, 409);
  assert.equal(lateApproval.body.error, "request_expired");
  assert.equal(ctx.supabase._tables.payments.filter((p) => p.kind === "extension").length, 0);
  assert.equal(ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId).expected_return_at, past);
  assert.equal(ctx.supabase._tables.extension_requests.find((r) => r.id === created.body.request.id).status, "pending");

  assert.equal((await ctx.supabase.rpc("expire_extension_requests")).data, 1);
  assert.equal((await ctx.supabase.rpc("sweep_overdue_rentals")).data, 1);
  const expiredRow = ctx.supabase._tables.extension_requests.find((r) => r.id === created.body.request.id);
  assert.equal(expiredRow.status, "expired");
  assert.equal(expiredRow.decided_by, "system");
  assert.equal(ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId).status, "overdue");

  const storedExpired = await call(ctx, "admin_rental_extend", {
    method: "POST", admin, body: { request_id: created.body.request.id, method: "cash" },
  });
  assert.equal(storedExpired.status, 409);
  assert.equal(storedExpired.body.error, "request_expired");
  const quote = await call(ctx, "tracker_quote", {
    method: "POST", body: { token, requested_due: iso(Date.now() + 3 * HOUR), package: "auto" },
  });
  assert.equal(quote.status, 409);
  assert.equal(quote.body.error, "rental_not_active");
  const another = await guestRequest(ctx, token, iso(Date.now() + 3 * HOUR));
  assert.equal(another.status, 409);
  assert.equal(another.body.error, "rental_not_active");

  const returned = await call(ctx, "admin_rental_return", {
    method: "POST", admin, body: { rental_id: f.rentalId, condition_in: "good" },
  });
  assert.equal(returned.status, 200, JSON.stringify(returned.body));
  const rental = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId);
  assert.equal(rental.status, "returned");
  assert.equal(rental.expected_return_at, past);
  assert.equal(rental.extension_fee, 0);
  assert.equal(rental.late_fee, 2000);
  assert.equal(ctx.supabase._tables.consoles.find((c) => c.id === f.consoleId).status, "available");
  assert.equal(ctx.supabase._tables.payments.filter((p) => p.kind === "extension").length, 0);
});

test("overdue: options, quotes and new requests are all prohibited", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { status: "overdue", dueOffset: -2 * HOUR });
  const admin = await adminToken(ctx);
  const token = await trackerToken(ctx, admin, f.rentalId);
  const requested = iso(Date.now() + 2 * HOUR);

  const status = await call(ctx, "tracker_status", { method: "POST", body: { token } });
  assert.equal(status.status, 200);
  assert.equal(status.body.options, null);
  for (const [fn, args] of [
    ["rental_extension_options", { p_rental_id: f.rentalId }],
    ["extension_quote", { p_rental_id: f.rentalId, p_requested_due: requested, p_package: "auto" }],
    ["create_extension_request", { p_rental_id: f.rentalId, p_requested_due: requested, p_package: "auto", p_requested_by: "guest" }],
  ]) {
    const res = await ctx.supabase.rpc(fn, args);
    assert.equal(res.error.message, "rental_not_active");
  }
  const created = await guestRequest(ctx, token, requested);
  assert.equal(created.status, 409);
  assert.equal(created.body.error, "rental_not_active");
  assert.equal(ctx.supabase._tables.extension_requests.length, 0);
});

test("approval: concurrent submissions create one receipt; later decisions are blocked", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { dueOffset: 3 * HOUR });
  const admin = await adminToken(ctx);
  const token = await trackerToken(ctx, admin, f.rentalId);
  const due = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId).expected_return_at;
  const created = await guestRequest(ctx, token, iso(Date.parse(due) + 2 * HOUR));
  assert.equal(created.status, 200);
  const body = { request_id: created.body.request.id, method: "cash" };

  const results = await Promise.all([
    call(ctx, "admin_rental_extend", { method: "POST", admin, body }),
    call(ctx, "admin_rental_extend", { method: "POST", admin, body }),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal(results.find((r) => r.status === 409).body.error, "request_not_pending");
  assert.equal(ctx.supabase._tables.payments.filter((p) => p.kind === "extension").length, 1);
  assert.equal(ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId).extension_fee, 4000);
  assert.equal(ctx.supabase._tables.extension_requests.find((r) => r.id === created.body.request.id).status, "approved");

  const declined = await call(ctx, "admin_extension_decline", {
    method: "POST", admin, body: { request_id: created.body.request.id },
  });
  assert.equal(declined.status, 409);
  assert.equal(declined.body.error, "request_not_pending");
  assert.equal(ctx.supabase._tables.payments.filter((p) => p.kind === "extension").length, 1);
  assert.equal(eventOf(ctx, f.rentalId, "extension_declined"), undefined);
});

test("requests: concurrent submissions leave only one pending request", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { dueOffset: 3 * HOUR });
  const admin = await adminToken(ctx);
  const token = await trackerToken(ctx, admin, f.rentalId);
  const due = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId).expected_return_at;
  const requested = iso(Date.parse(due) + 2 * HOUR);

  const results = await Promise.all([guestRequest(ctx, token, requested), guestRequest(ctx, token, requested)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal(results.find((r) => r.status === 409).body.error, "extension_pending");
  assert.equal(ctx.supabase._tables.extension_requests.filter((r) => r.rental_id === f.rentalId).length, 1);
});

test("admin: decline keeps the due and queues a decline notice", async () => {
  const ctx = setup();
  resetJwksCache();
  const f = await fixture(ctx, { dueOffset: 3 * HOUR });
  cancelEmergency(ctx, f.bookingId);
  const admin = await adminToken(ctx);
  const token = await trackerToken(ctx, admin, f.rentalId);
  const rental = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId);
  const dueBefore = rental.expected_return_at;
  const created = await guestRequest(ctx, token, iso(Date.parse(dueBefore) + 2 * HOUR));
  assert.equal(created.status, 200);

  const declined = await call(ctx, "admin_extension_decline", {
    method: "POST", admin, body: { request_id: created.body.request.id, reason: "Unit reserved" },
  });
  assert.equal(declined.status, 200, JSON.stringify(declined.body));
  assert.equal(declined.body.request.status, "declined");
  assert.equal(rental.expected_return_at, dueBefore);
  assert.equal(rental.extension_fee, 0);

  const ev = eventOf(ctx, f.rentalId, "extension_declined");
  assert.ok(ev);

  const before = wa.nextsms.length;
  const sent = await dispatch(ctx);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.sent, 1);
  const msg = wa.nextsms[before];
  assert.match(msg.text, /extension declined/);
  assert.equal(msg.from, "PRIMEGAMES");
  assert.equal(ev.status, "sent");
});

test("member: quotes are owner-only; inactive rentals cannot be extended", async () => {
  const ctx = setup();
  resetJwksCache();
  const U = uid();
  const f = await fixture(ctx, { authUserId: U });
  const member = await mintToken({ sub: U });

  const opts = await call(ctx, "rental_extension_quote", {
    method: "POST", customer: member, body: { rental_id: f.rentalId },
  });
  assert.equal(opts.status, 200, JSON.stringify(opts.body));
  assert.equal(opts.body.options.weekend_eligible, false);
  assert.equal(opts.body.options.night_eligible, false);
  assert.ok(opts.body.options.starter_available_at);

  const requested = iso(Date.parse(ctx.supabase._tables.rentals[0].expected_return_at) + 3 * HOUR);
  const quote = await call(ctx, "rental_extension_quote", {
    method: "POST", customer: member, body: { rental_id: f.rentalId, requested_due: requested },
  });
  assert.equal(quote.status, 200, JSON.stringify(quote.body));
  assert.equal(quote.body.quote.amount, 6000);

  const req = await call(ctx, "request_rental_extension", {
    method: "POST", customer: member, body: { rental_id: f.rentalId, requested_due: requested },
  });
  assert.equal(req.status, 200, JSON.stringify(req.body));
  assert.equal(req.body.request.requested_by, "customer");

  const mine = await call(ctx, "my_rentals", { customer: member });
  assert.equal(mine.status, 200);
  assert.equal(mine.body.items[0].is_guest, false);
  assert.equal(mine.body.items[0].extension_request.status, "pending");

  const other = await mintToken({ sub: uid() });
  const denied = await call(ctx, "rental_extension_quote", {
    method: "POST", customer: other, body: { rental_id: f.rentalId },
  });
  assert.equal(denied.status, 404);

  const scheduled = await fixture(ctx, { status: "scheduled" });
  const scheduledToken = await trackerToken(ctx, await adminToken(ctx), scheduled.rentalId);
  const inactive = await call(ctx, "tracker_status", { method: "POST", body: { token: scheduledToken } });
  assert.equal(inactive.status, 200); // visible, but no timer yet
  assert.equal(inactive.body.options, null);
  const notActive = await ctx.supabase.rpc("extension_quote", {
    p_rental_id: scheduled.rentalId, p_requested_due: iso(Date.now() + 4 * HOUR), p_package: "auto",
  });
  assert.equal(notActive.error.message, "rental_not_active");
});

test("member: tracker link is refused for registered customers", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { authUserId: uid() });
  const admin = await adminToken(ctx);
  const res = await call(ctx, "admin_tracking_link", { admin, params: { rental_id: f.rentalId } });
  assert.equal(res.status, 409);
  assert.equal(res.body.error, "not_guest");
});

// ------------------------------------------------------- tracker links ----

test("tracker: revoke kills the link; reissue rotates and restores it", async () => {
  const ctx = setup();
  const f = await fixture(ctx);
  const admin = await adminToken(ctx);
  const token1 = await trackerToken(ctx, admin, f.rentalId);

  const ok = await call(ctx, "tracker_status", { method: "POST", body: { token: token1 } });
  assert.equal(ok.status, 200);

  const revoke = await call(ctx, "admin_tracking_revoke", { method: "POST", admin, body: { rental_id: f.rentalId } });
  assert.equal(revoke.status, 200);
  const dead = await call(ctx, "tracker_status", { method: "POST", body: { token: token1 } });
  assert.equal(dead.status, 404);

  const reissued = await call(ctx, "admin_tracking_reissue", { method: "POST", admin, body: { rental_id: f.rentalId } });
  assert.equal(reissued.status, 200);
  const token2 = decodeURIComponent(reissued.body.url.split("/").pop());
  assert.notEqual(token2, token1);

  const fresh = await call(ctx, "tracker_status", { method: "POST", body: { token: token2 } });
  assert.equal(fresh.status, 200);
  const old = await call(ctx, "tracker_status", { method: "POST", body: { token: token1 } });
  assert.equal(old.status, 404);
});

test("tracker: links expire; return pushes expiry to return + 3 days", async () => {
  const ctx = setup();
  const f = await fixture(ctx, { dueOffset: 2 * HOUR });
  const admin = await adminToken(ctx);
  const token = await trackerToken(ctx, admin, f.rentalId);

  const returned = await call(ctx, "admin_rental_return", {
    method: "POST", admin, body: { rental_id: f.rentalId, condition_in: "good" },
  });
  assert.equal(returned.status, 200, JSON.stringify(returned.body));
  const rental = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId);
  const link = ctx.supabase._tables.guest_tracking_links.find((l) => l.rental_id === f.rentalId);
  assert.equal(Date.parse(link.expires_at) - Date.parse(rental.actual_return_at), 3 * 24 * HOUR);

  const stillVisible = await call(ctx, "tracker_status", { method: "POST", body: { token } });
  assert.equal(stillVisible.status, 200);
  assert.equal(stillVisible.body.rental.status, "returned");
  assert.equal(stillVisible.body.options, null);
  assert.ok(eventOf(ctx, f.rentalId, "rental_returned"));

  const expiredAt = iso(Date.now() - MIN);
  await ctx.supabase.from("guest_tracking_links").update({ expires_at: expiredAt }).eq("rental_id", f.rentalId);
  const expired = await call(ctx, "tracker_status", { method: "POST", body: { token } });
  assert.equal(expired.status, 404);
});

// ------------------------------------------------------- notifications ----

test("enqueue: reminder windows, due and overdue are idempotent", async () => {
  const reminder = setup();
  const fReminder = await fixture(reminder, { dueOffset: 2 * HOUR });
  const first = await reminder.supabase.rpc("enqueue_due_rental_notifications");
  assert.equal(first.data, 1);
  assert.equal(events(reminder, fReminder.rentalId)[0].kind, "reminder_24h");
  const again = await reminder.supabase.rpc("enqueue_due_rental_notifications");
  assert.equal(again.data, 0);

  const soon = setup();
  const fSoon = await fixture(soon, { dueOffset: 30 * MIN });
  await soon.supabase.rpc("enqueue_due_rental_notifications");
  assert.deepEqual(events(soon, fSoon.rentalId).map((e) => e.kind), ["reminder_1h"]);

  const due = setup();
  const fDue = await fixture(due, { dueOffset: -30 * MIN });
  await due.supabase.rpc("enqueue_due_rental_notifications");
  assert.deepEqual(events(due, fDue.rentalId).map((e) => e.kind), ["due"]);

  const late = setup();
  const fLate = await fixture(late, { dueOffset: -90 * MIN });
  await late.supabase.rpc("enqueue_due_rental_notifications");
  assert.deepEqual(events(late, fLate.rentalId).map((e) => e.kind).sort(), ["due", "overdue"]);

  const far = setup();
  await fixture(far, { dueOffset: 30 * HOUR });
  assert.equal((await far.supabase.rpc("enqueue_due_rental_notifications")).data, 0);
});

test("dispatch: booking confirmation SMS and guest tracker link", async () => {
  const ctx = setup();
  resetJwksCache();
  const f = await fixture(ctx);
  cancelEmergency(ctx, f.bookingId);
  const rental = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId);
  await seed(ctx, "notification_events", {
    id: uid(),
    event_key: `booking_confirmed:${f.bookingId}`, rental_id: f.rentalId, booking_id: f.bookingId,
    customer_id: f.customerId, kind: "booking_confirmed", phone: f.phone,
    payload: { due_at: rental.expected_return_at },
  });

  const before = wa.nextsms.length;
  const res = await dispatch(ctx);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.sent, 1);

  const msg = wa.nextsms[before];
  assert.match(msg.text, new RegExp(ctx.supabase._tables.bookings[0].ref));
  assert.match(msg.text, /https:\/\/portal\.test\/#\/t\//);
  assert.equal(msg.from, "PRIMEGAMES");
  assert.equal(msg.reference, `pg-${eventOf(ctx, f.rentalId, "booking_confirmed").id}`);
  const ev = eventOf(ctx, f.rentalId, "booking_confirmed");
  assert.equal(ev.status, "sent");
  assert.ok(ev.provider_message_id);
  assert.ok(ctx.supabase._tables.guest_tracking_links.some((l) => l.rental_id === f.rentalId));
});

test("dispatch: every lifecycle event kind is rendered through NextSMS", async () => {
  const ctx = setup();
  resetJwksCache();
  const f = await fixture(ctx);
  cancelEmergency(ctx, f.bookingId);
  const rental = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId);
  const kinds = [
    "booking_confirmed", "rental_started", "reminder_24h", "reminder_1h",
    "due", "overdue", "extension_confirmed", "extension_declined",
  ];
  for (const kind of kinds) {
    await seed(ctx, "notification_events", {
      id: uid(), event_key: `${kind}:${f.rentalId}:all`, rental_id: f.rentalId, booking_id: f.bookingId,
      customer_id: f.customerId, kind, phone: f.phone, payload: { due_at: rental.expected_return_at },
    });
  }
  const before = wa.nextsms.length;
  const res = await dispatch(ctx);
  assert.equal(res.body.sent, kinds.length, JSON.stringify(res.body));
  const messages = wa.nextsms.slice(before);
  for (const phrase of ["confirmed", "started", "within 24 hours", "in 1 hour", "due now", "overdue", "extended", "declined"]) {
    assert.ok(messages.some((m) => m.text.includes(phrase)), phrase);
  }
  assert.ok(messages.every((m) => m.from === "PRIMEGAMES" && m.to === f.phone));
  assert.ok(events(ctx, f.rentalId).every((e) => e.status === "sent" && e.provider_message_id));

  const returnedCtx = setup();
  const returnedFixture = await fixture(returnedCtx, { status: "returned" });
  cancelEmergency(returnedCtx, returnedFixture.bookingId);
  const returnedRental = returnedCtx.supabase._tables.rentals[0];
  await seed(returnedCtx, "notification_events", {
    id: uid(), event_key: `rental_returned:${returnedFixture.rentalId}`, rental_id: returnedFixture.rentalId,
    booking_id: returnedFixture.bookingId, customer_id: returnedFixture.customerId, kind: "rental_returned",
    phone: returnedFixture.phone, payload: { returned_at: returnedRental.actual_return_at ?? new Date().toISOString() },
  });
  const returnedBefore = wa.nextsms.length;
  const returned = await call(returnedCtx, "dispatch_notifications", {
    method: "POST", headers: { authorization: SERVICE }, body: {},
  });
  assert.equal(returned.body.sent, 1, JSON.stringify(returned.body));
  assert.match(wa.nextsms[returnedBefore].text, /returned — thank you/);
});

test("dispatch: unconfigured NextSMS leaves events pending, never sent", async () => {
  const ctx = setup({ NEXTSMS_API_TOKEN: "" });
  const f = await fixture(ctx, { dueOffset: 2 * HOUR });
  cancelEmergency(ctx, f.bookingId);
  await ctx.supabase.rpc("enqueue_due_rental_notifications");

  const res = await dispatch(ctx);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.sent, 0);
  assert.equal(res.body.pending, 1);
  const ev = eventOf(ctx, f.rentalId, "reminder_24h");
  assert.equal(ev.status, "pending");
  assert.equal(ev.attempts, 1, "the claim attempt is consumed even when the provider is unconfigured");
});

test("dispatch: a due change after queueing makes the event stale", async () => {
  const ctx = setup();
  resetJwksCache();
  const f = await fixture(ctx);
  cancelEmergency(ctx, f.bookingId);
  const rental = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId);
  await seed(ctx, "notification_events", {
    id: uid(),
    event_key: `reminder_1h:${f.rentalId}:1`, rental_id: f.rentalId, booking_id: f.bookingId,
    customer_id: f.customerId, kind: "reminder_1h", phone: f.phone,
    payload: { due_at: rental.expected_return_at },
  });
  await ctx.supabase.from("rentals")
    .update({ expected_return_at: iso(Date.parse(rental.expected_return_at) + HOUR) })
    .eq("id", f.rentalId);

  const res = await dispatch(ctx);
  assert.equal(res.body.stale, 1);
  assert.equal(eventOf(ctx, f.rentalId, "reminder_1h").status, "stale");
});

test("webhook: NextSMS delivery receipts require the verify token", async () => {
  const ctx = setup();
  resetJwksCache();
  const f = await fixture(ctx);
  const ev = await seed(ctx, "notification_events", {
    id: uid(),
    event_key: `due:${f.rentalId}:2`, rental_id: f.rentalId, booking_id: f.bookingId,
    customer_id: f.customerId, kind: "due", phone: f.phone,
    payload: { due_at: ctx.supabase._tables.rentals[0].expected_return_at },
    status: "sent", attempts: 1, provider_message_id: "7391827364512378881",
  });

  const bad = await call(ctx, "nextsms_webhook", {
    method: "POST", body: { token: "wrong", messageId: "7391827364512378881", status: "DELIVERED" },
  });
  assert.equal(bad.status, 401);
  assert.equal(ctx.supabase._tables.notification_events.find((e) => e.id === ev.id).status, "sent");

  const pending = await call(ctx, "nextsms_webhook", {
    method: "POST", body: { token: "test-nextsms-webhook-token", messageId: "7391827364512378881", status: "ACCEPTED" },
  });
  assert.equal(pending.status, 200);
  assert.equal(ctx.supabase._tables.notification_events.find((e) => e.id === ev.id).status, "sent");

  const good = await call(ctx, "nextsms_webhook", {
    method: "POST", body: { token: "test-nextsms-webhook-token", messageId: "7391827364512378881", status: "DELIVERED" },
  });
  assert.equal(good.status, 200, JSON.stringify(good.body));
  const row = ctx.supabase._tables.notification_events.find((e) => e.id === ev.id);
  assert.equal(row.status, "delivered");
  assert.ok(row.delivered_at);
});

test("retry: a failed event is requeued and sent by an admin", async () => {
  const ctx = setup();
  resetJwksCache();
  const f = await fixture(ctx);
  cancelEmergency(ctx, f.bookingId);
  const rental = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId);
  const ev = await seed(ctx, "notification_events", {
    id: uid(),
    event_key: `due:${f.rentalId}:3`, rental_id: f.rentalId, booking_id: f.bookingId,
    customer_id: f.customerId, kind: "due", phone: f.phone,
    payload: { due_at: rental.expected_return_at }, status: "failed", attempts: 5,
  });
  const admin = await adminToken(ctx);

  const before = wa.nextsms.length;
  const res = await call(ctx, "admin_notifications_retry", {
    method: "POST", admin, body: { event_id: ev.id },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.reset, 1);
  assert.equal(res.body.sent, 1);
  const row = ctx.supabase._tables.notification_events.find((e) => e.id === ev.id);
  assert.equal(row.status, "sent");
  assert.equal(wa.nextsms.length, before + 1);
});

test("retry: sent, delivered and fresh processing events are never manually replayed", async () => {
  const ctx = setup();
  resetJwksCache();
  const f = await fixture(ctx);
  cancelEmergency(ctx, f.bookingId);
  const admin = await adminToken(ctx);
  const rental = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId);
  const before = wa.nextsms.length;

  for (const status of ["sent", "delivered", "processing"]) {
    const ev = await seed(ctx, "notification_events", {
      id: uid(), event_key: `due:${f.rentalId}:${status}`, rental_id: f.rentalId, booking_id: f.bookingId,
      customer_id: f.customerId, kind: "due", phone: f.phone,
      payload: { due_at: rental.expected_return_at }, status, attempts: 1,
    });
    const res = await call(ctx, "admin_notifications_retry", {
      method: "POST", admin, body: { event_id: ev.id },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.reset, 0);
    assert.equal(ctx.supabase._tables.notification_events.find((e) => e.id === ev.id).status, status);
  }
  assert.equal(wa.nextsms.length, before);
});

test("dispatch: abandoned processing leases recover and concurrent workers send once", async () => {
  const ctx = setup();
  resetJwksCache();
  const f = await fixture(ctx);
  cancelEmergency(ctx, f.bookingId);
  const rental = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId);
  const ev = await seed(ctx, "notification_events", {
    id: uid(), event_key: `due:${f.rentalId}:lease`, rental_id: f.rentalId, booking_id: f.bookingId,
    customer_id: f.customerId, kind: "due", phone: f.phone,
    payload: { due_at: rental.expected_return_at }, status: "processing", attempts: 1,
    updated_at: iso(Date.now() - 16 * MIN),
  });
  const before = wa.nextsms.length;

  const results = await Promise.all([dispatch(ctx), dispatch(ctx)]);
  assert.equal(results.reduce((sum, r) => sum + r.body.sent, 0), 1, JSON.stringify(results.map((r) => r.body)));
  assert.equal(results.reduce((sum, r) => sum + r.body.recovered, 0), 1);
  assert.equal(wa.nextsms.length, before + 1);
  const row = ctx.supabase._tables.notification_events.find((e) => e.id === ev.id);
  assert.equal(row.status, "sent");
  assert.equal(row.attempts, 2);
});

test("dispatch: retryable provider failures leave a claimed event pending with backoff", async () => {
  const ctx = setup();
  resetJwksCache();
  const f = await fixture(ctx);
  cancelEmergency(ctx, f.bookingId);
  const rental = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId);
  const ev = await seed(ctx, "notification_events", {
    id: uid(), event_key: `due:${f.rentalId}:retryable`, rental_id: f.rentalId, booking_id: f.bookingId,
    customer_id: f.customerId, kind: "due", phone: f.phone,
    payload: { due_at: rental.expected_return_at },
  });
  const priorFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => String(input) === "https://messaging-service.co.tz/api/sms/v2/text/single"
    ? Response.json({ error: { message: "temporary" } }, { status: 500 })
    : priorFetch(input, init);
  try {
    const res = await dispatch(ctx);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.pending, 1);
    assert.equal(res.body.sent, 0);
  } finally {
    globalThis.fetch = priorFetch;
  }
  const row = ctx.supabase._tables.notification_events.find((e) => e.id === ev.id);
  assert.equal(row.status, "pending");
  assert.equal(row.attempts, 1);
  assert.equal(row.last_error, "send_failed");
  assert.ok(Date.parse(row.next_attempt_at) > Date.now());
});

test("dispatch: fresh processing claims are fenced off from stale workers", async () => {
  const ctx = setup();
  resetJwksCache();
  const f = await fixture(ctx);
  cancelEmergency(ctx, f.bookingId);
  const rental = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId);
  const ev = await seed(ctx, "notification_events", {
    id: uid(), event_key: `due:${f.rentalId}:fence`, rental_id: f.rentalId, booking_id: f.bookingId,
    customer_id: f.customerId, kind: "due", phone: f.phone,
    payload: { due_at: rental.expected_return_at },
  });

  // Worker A claims the event.
  const claimToken = uid();
  const claimed = await ctx.supabase.from("notification_events").update({
    status: "processing", claim_token: claimToken, attempts: 1, updated_at: new Date().toISOString(),
  }).eq("id", ev.id).eq("status", "pending").select("*").maybeSingle();
  assert.ok(claimed.data, "worker A claims the event");

  // A concurrent dispatcher neither re-claims it nor recovers the fresh lease.
  const before = wa.nextsms.length;
  const res = await dispatch(ctx);
  assert.equal(res.body.processed, 0, JSON.stringify(res.body));
  assert.equal(res.body.recovered, 0);
  assert.equal(wa.nextsms.length, before);

  // A stale worker holding an old token can never finish the claim.
  const stale = await ctx.supabase.from("notification_events").update({ status: "sent" })
    .eq("id", ev.id).eq("status", "processing").eq("claim_token", uid()).select("id").maybeSingle();
  assert.equal(stale.data, null, "a wrong claim token matches nothing");
  assert.equal(ctx.supabase._tables.notification_events.find((e) => e.id === ev.id).status, "processing");

  // Only the genuine claimant can finish it.
  const finish = await ctx.supabase.from("notification_events").update({ status: "sent" })
    .eq("id", ev.id).eq("status", "processing").eq("claim_token", claimToken).select("id").maybeSingle();
  assert.ok(finish.data, "the real claim token completes the update");
});

test("dispatch: abandoned claims at the attempt limit fail permanently", async () => {
  const ctx = setup();
  resetJwksCache();
  const f = await fixture(ctx);
  cancelEmergency(ctx, f.bookingId);
  const rental = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId);
  const ev = await seed(ctx, "notification_events", {
    id: uid(), event_key: `due:${f.rentalId}:limit`, rental_id: f.rentalId, booking_id: f.bookingId,
    customer_id: f.customerId, kind: "due", phone: f.phone,
    payload: { due_at: rental.expected_return_at }, status: "processing", attempts: 5,
    claim_token: uid(), updated_at: iso(Date.now() - 16 * MIN),
  });

  const before = wa.nextsms.length;
  const res = await dispatch(ctx);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.recovered, 1);
  assert.equal(res.body.sent, 0);
  const row = ctx.supabase._tables.notification_events.find((e) => e.id === ev.id);
  assert.equal(row.status, "failed", "an exhausted event is not retried");
  assert.equal(row.last_error, "processing_timeout");

  const again = await dispatch(ctx);
  assert.equal(again.body.sent, 0);
  assert.equal(wa.nextsms.length, before, "nothing is sent after the permanent failure");
});

test("dispatch: uncertain provider outcomes fail the event without automatic retries", async () => {
  const ctx = setup();
  resetJwksCache();
  const f = await fixture(ctx);
  cancelEmergency(ctx, f.bookingId);
  const rental = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId);
  const ev = await seed(ctx, "notification_events", {
    id: uid(), event_key: `due:${f.rentalId}:uncertain`, rental_id: f.rentalId, booking_id: f.bookingId,
    customer_id: f.customerId, kind: "due", phone: f.phone,
    payload: { due_at: rental.expected_return_at },
  });
  const priorFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => String(input) === "https://messaging-service.co.tz/api/sms/v2/text/single"
    ? new Response("{}", { status: 200 }) // malformed success: delivery unknown
    : priorFetch(input, init);
  let res;
  try {
    res = await dispatch(ctx);
  } finally {
    globalThis.fetch = priorFetch;
  }
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.failed, 1);
  assert.equal(res.body.sent, 0);
  const row = ctx.supabase._tables.notification_events.find((e) => e.id === ev.id);
  assert.equal(row.status, "failed");
  assert.equal(row.last_error, "provider_uncertain:invalid_provider_response");

  const before = wa.nextsms.length;
  const again = await dispatch(ctx);
  assert.equal(again.body.sent, 0, "uncertain events are never silently retried");
  assert.equal(wa.nextsms.length, before);
});

test("dispatch: database faults count as errors and never fabricate outcomes", async () => {
  const ctx = setup();
  resetJwksCache();
  const f = await fixture(ctx);
  cancelEmergency(ctx, f.bookingId);
  const rental = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId);
  const ev = await seed(ctx, "notification_events", {
    id: uid(), event_key: `due:${f.rentalId}:fault`, rental_id: f.rentalId, booking_id: f.bookingId,
    customer_id: f.customerId, kind: "due", phone: f.phone,
    payload: { due_at: rental.expected_return_at },
  });

  // A failing claim update is an error, not a phantom pending outcome.
  ctx.supabase._failNext("notification_events", "update");
  const before = wa.nextsms.length;
  const res = await dispatch(ctx);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.errors, 1);
  assert.equal(res.body.pending, 0);
  assert.equal(wa.nextsms.length, before);
  let row = ctx.supabase._tables.notification_events.find((e) => e.id === ev.id);
  assert.equal(row.status, "pending");
  assert.equal(row.attempts, 0);

  // A failing rental read releases the claim honestly with an error.
  ctx.supabase._failNext("rentals", "select");
  const res2 = await dispatch(ctx);
  assert.equal(res2.body.errors, 0, JSON.stringify(res2.body));
  assert.equal(res2.body.pending, 1);
  assert.equal(res2.body.sent, 0);
  row = ctx.supabase._tables.notification_events.find((e) => e.id === ev.id);
  assert.equal(row.status, "pending");
  assert.equal(row.attempts, 1);
  assert.equal(row.last_error, "database_request_failed");
  assert.ok(Date.parse(row.next_attempt_at) > Date.now());
});

test("dispatch: events whose backoff has not elapsed are never fetched", async () => {
  const ctx = setup();
  resetJwksCache();
  const f = await fixture(ctx);
  cancelEmergency(ctx, f.bookingId);
  const rental = ctx.supabase._tables.rentals.find((r) => r.id === f.rentalId);
  const ev = await seed(ctx, "notification_events", {
    id: uid(), event_key: `due:${f.rentalId}:backoff`, rental_id: f.rentalId, booking_id: f.bookingId,
    customer_id: f.customerId, kind: "due", phone: f.phone,
    payload: { due_at: rental.expected_return_at }, next_attempt_at: iso(Date.now() + 10 * MIN),
  });

  const before = wa.nextsms.length;
  const res = await dispatch(ctx);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.processed, 0);
  assert.equal(res.body.sent, 0);
  assert.equal(wa.nextsms.length, before);
  assert.equal(ctx.supabase._tables.notification_events.find((e) => e.id === ev.id).status, "pending");
});

test("webhook: unknown IDs, database faults and conflicting states are honest", async () => {
  const ctx = setup();
  resetJwksCache();
  const f = await fixture(ctx);

  const unknown = await call(ctx, "nextsms_webhook", {
    method: "POST", body: { token: "test-nextsms-webhook-token", messageId: "999999999999", status: "DELIVERED" },
  });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error, "notification_not_found");

  const ev = await seed(ctx, "notification_events", {
    id: uid(), event_key: `due:${f.rentalId}:cb`, rental_id: f.rentalId, booking_id: f.bookingId,
    customer_id: f.customerId, kind: "due", phone: f.phone,
    payload: { due_at: ctx.supabase._tables.rentals[0].expected_return_at },
    status: "sent", attempts: 1, provider_message_id: "7391827364512378881",
  });
  ctx.supabase._failNext("notification_events", "update");
  const faulted = await call(ctx, "nextsms_webhook", {
    method: "POST", body: { token: "test-nextsms-webhook-token", messageId: "7391827364512378881", status: "DELIVERED" },
  });
  assert.equal(faulted.status, 503);
  assert.equal(faulted.body.error, "database_request_failed");
  assert.equal(ctx.supabase._tables.notification_events.find((e) => e.id === ev.id).status, "sent");

  const good = await call(ctx, "nextsms_webhook", {
    method: "POST", body: { token: "test-nextsms-webhook-token", messageId: "7391827364512378881", status: "DELIVERED" },
  });
  assert.equal(good.status, 200, JSON.stringify(good.body));
  assert.equal(good.body.ok, true);

  const repeat = await call(ctx, "nextsms_webhook", {
    method: "POST", body: { token: "test-nextsms-webhook-token", messageId: "7391827364512378881", status: "DELIVERED" },
  });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.already_processed, true);

  const conflict = await call(ctx, "nextsms_webhook", {
    method: "POST", body: { token: "test-nextsms-webhook-token", messageId: "7391827364512378881", status: "EXPIRED" },
  });
  assert.equal(conflict.status, 409, "a failed delivery cannot contradict a delivered one");
  assert.equal(conflict.body.error, "notification_state_conflict");
  assert.equal(ctx.supabase._tables.notification_events.find((e) => e.id === ev.id).status, "delivered");

  // A genuinely failed message accepts its failure receipt exactly once.
  const failedEv = await seed(ctx, "notification_events", {
    id: uid(), event_key: `due:${f.rentalId}:cb2`, rental_id: f.rentalId, booking_id: f.bookingId,
    customer_id: f.customerId, kind: "due", phone: f.phone,
    payload: { due_at: ctx.supabase._tables.rentals[0].expected_return_at },
    status: "sent", attempts: 1, provider_message_id: "7391827364512378002",
  });
  const expired = await call(ctx, "nextsms_webhook", {
    method: "POST", body: { token: "test-nextsms-webhook-token", messageId: "7391827364512378002", status: "EXPIRED" },
  });
  assert.equal(expired.status, 200, JSON.stringify(expired.body));
  const failedRow = ctx.supabase._tables.notification_events.find((e) => e.id === failedEv.id);
  assert.equal(failedRow.status, "failed");
  assert.equal(failedRow.last_error, "provider_expired");

  const conflictingRepeat = await call(ctx, "nextsms_webhook", {
    method: "POST", body: { token: "test-nextsms-webhook-token", messageId: "7391827364512378002", status: "REJECTED" },
  });
  assert.equal(conflictingRepeat.status, 409);
});

test("dispatch: emergency contact and account notice events send without a rental", async () => {
  const ctx = setup();
  resetJwksCache();
  const f = await fixture(ctx);
  cancelEmergency(ctx, f.bookingId);
  const booking = ctx.supabase._tables.bookings[0];
  const emergencyPhone = `2557${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
  await seed(ctx, "notification_events", {
    id: uid(), event_key: `emergency_contact:${f.bookingId}:extra`, rental_id: null, booking_id: f.bookingId,
    customer_id: f.customerId, kind: "emergency_contact", phone: emergencyPhone,
    payload: { customer_name: "Extension Tester", booking_ref: booking.ref, start_date: booking.start_date },
  });
  await seed(ctx, "notification_events", {
    id: uid(), event_key: `account_notice:${f.bookingId}:extra`, rental_id: null, booking_id: f.bookingId,
    customer_id: f.customerId, kind: "account_notice", phone: f.phone,
    payload: { booking_ref: booking.ref },
  });

  const before = wa.nextsms.length;
  const res = await dispatch(ctx);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.sent, 2);
  const messages = wa.nextsms.slice(before);
  const emergency = messages.find((m) => m.to === emergencyPhone);
  assert.ok(emergency, "the emergency contact is texted");
  assert.match(emergency.text, /Extension Tester/);
  assert.ok(emergency.text.includes(booking.ref));
  assert.ok(emergency.text.includes("255 750 389 393"));
  const notice = messages.find((m) => m.to === f.phone);
  assert.ok(notice, "the account notice is texted");
  assert.match(notice.text, /guest booking/);
  assert.equal(notice.text.includes(booking.ref), false, "account notices carry no booking details");
  assert.equal(ctx.supabase._tables.guest_tracking_links.length, 0, "no rental means no tracker link");
  for (const ev of ctx.supabase._tables.notification_events.filter((e) => e.kind !== "emergency_contact" || e.phone === emergencyPhone)) {
    assert.equal(ev.status, "sent");
    assert.ok(ev.provider_message_id);
  }
});
