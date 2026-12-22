// Phase 5 identity: SMS OTP correctness and non-destructive linking
// (Flow A guest booking -> member account, Flow B register -> historical link).
import test from "node:test";
import assert from "node:assert/strict";
import { resetJwksCache } from "../../supabase/functions/app/lib/auth.mjs";
import { mintToken } from "../test-auth.mjs";
import { setup, installJwksStub, call, adminToken, seed, bookingFields, guestBookingBody } from "./helpers.mjs";

const jwks = installJwksStub();

const PHONE = "0713000111";
const PHONE_E164 = "255713000111";

async function seedMember(ctx, { userId, phone = null, verified = null, name = "Verified Member", tier = "standard" } = {}) {
  const id = crypto.randomUUID();
  await seed(ctx, "customers", {
    id, auth_user_id: userId, full_name: name, phone, phone_verified_at: verified,
    customer_tier: tier, credit_limit: 0, customer_status: "active",
  });
  return id;
}

async function seedGuest(ctx, { phone = PHONE_E164, name = "Guest History", tier = "basic" } = {}) {
  const id = crypto.randomUUID();
  await seed(ctx, "customers", {
    id, auth_user_id: null, full_name: name, phone, customer_tier: tier, credit_limit: 0, customer_status: "active",
  });
  return id;
}

async function startOtp(ctx, token, phone = PHONE) {
  const before = jwks.nextsms.length;
  const res = await call(ctx, "otp_start", { method: "POST", customer: token, body: { phone } });
  const msg = jwks.nextsms.slice(before).find((m) => m.to === PHONE_E164 || m.to === phone);
  return { res, code: msg?.code ?? null };
}

async function verify(ctx, token, code, phone = PHONE) {
  return call(ctx, "otp_verify", { method: "POST", customer: token, body: { phone, code, claim: false } });
}

async function claim(ctx, token, verificationId, phone = PHONE) {
  return call(ctx, "claim_guest_history", { method: "POST", customer: token, body: { phone, verification_id: verificationId } });
}

// Full two-phase flow: start -> verify (preview) -> explicit claim.
async function fullVerify(ctx, token, phone = PHONE) {
  const { res, code } = await startOtp(ctx, token, phone);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(code, "the OTP reached the NextSMS provider");
  const v = await verify(ctx, token, code, phone);
  if (v.status !== 200) return v;
  return claim(ctx, token, v.body.verification_id, phone);
}

const linkedRows = (ctx, authUserId) => ctx.supabase._tables.customer_links
  .filter((l) => l.auth_user_id === authUserId && l.status === "linked");

test("Flow A: guest booking attaches to the account after OTP verification", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  const memberId = await seedMember(ctx, { userId });
  const guestId = await seedGuest(ctx);
  const booking = await seed(ctx, "bookings", bookingFields(guestId, { status: "confirmed" }));
  const token = await mintToken({ sub: userId });

  const before = await call(ctx, "my_bookings", { customer: token });
  assert.equal(before.body.items.length, 0, "history is invisible before verification");

  const res = await fullVerify(ctx, token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.verified, true);
  assert.deepEqual(res.body.linked_customer_ids, [guestId]);

  const after = await call(ctx, "my_bookings", { customer: token });
  assert.ok(after.body.items.some((b) => b.id === booking.id));
  assert.equal(ctx.supabase._tables.bookings.find((b) => b.id === booking.id).customer_id, guestId, "booking row keeps its identity");
  assert.ok(ctx.supabase._tables.customers.some((c) => c.id === memberId));
  assert.ok(ctx.supabase._tables.customers.some((c) => c.id === guestId), "guest row is preserved, not merged");
});

test("Flow A: correct OTP writes an auditable linked relationship", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  const guestId = await seedGuest(ctx);
  const token = await mintToken({ sub: userId });
  const res = await fullVerify(ctx, token);
  assert.equal(res.status, 200);
  const links = linkedRows(ctx, userId);
  assert.equal(links.length, 1);
  assert.equal(links[0].customer_id, guestId);
  assert.equal(links[0].link_method, "otp");
  assert.ok(links[0].verified);
  assert.match(links[0].evidence, /^otp:/);
});

test("OTP: a wrong code is rejected and nothing is linked", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  const guestId = await seedGuest(ctx);
  const token = await mintToken({ sub: userId });
  const { res } = await startOtp(ctx, token);
  assert.equal(res.status, 200);
  const wrong = await verify(ctx, token, "000000");
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.error, "otp_invalid");
  assert.equal(linkedRows(ctx, userId).length, 0);
  const mine = await call(ctx, "my_bookings", { customer: token });
  assert.equal(mine.body.items.length, 0, `guest ${guestId} stays unattached`);
});

test("OTP: an expired code is rejected", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  const token = await mintToken({ sub: userId });
  const { res, code } = await startOtp(ctx, token);
  assert.equal(res.status, 200);
  const row = ctx.supabase._tables.phone_verifications.find((v) => v.phone === PHONE_E164 && !v.consumed_at);
  row.expires_at = new Date(Date.now() - 1000).toISOString();
  const out = await verify(ctx, token, code);
  assert.equal(out.status, 400);
  assert.equal(out.body.error, "otp_expired");
  assert.ok(row.consumed_at, "expired codes are invalidated");
});

test("OTP: a used code cannot be replayed", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  const token = await mintToken({ sub: userId });
  const { res, code } = await startOtp(ctx, token);
  assert.equal(res.status, 200);
  assert.equal((await verify(ctx, token, code)).status, 200);
  const replay = await verify(ctx, token, code);
  assert.equal(replay.status, 400);
  assert.equal(replay.body.error, "otp_not_found");
});

test("OTP: five wrong attempts invalidate the code", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  const token = await mintToken({ sub: userId });
  const { res } = await startOtp(ctx, token);
  assert.equal(res.status, 200);
  for (let i = 0; i < 5; i += 1) {
    const out = await verify(ctx, token, "999999");
    assert.equal(out.status, 400, `attempt ${i + 1}`);
  }
  const row = ctx.supabase._tables.phone_verifications.find((v) => v.phone === PHONE_E164);
  assert.equal(row.attempts, 5);
  assert.ok(row.consumed_at, "the code is burned at the attempt limit");
});

test("OTP: resend cooldown is enforced", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  const token = await mintToken({ sub: userId });
  const first = await call(ctx, "otp_start", { method: "POST", customer: token, body: { phone: PHONE } });
  assert.equal(first.status, 200);
  const second = await call(ctx, "otp_start", { method: "POST", customer: token, body: { phone: PHONE } });
  assert.equal(second.status, 429);
  assert.equal(second.body.error, "otp_cooldown");
});

test("OTP: hourly rate limit is enforced per phone", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  const token = await mintToken({ sub: userId });
  for (let i = 0; i < 5; i += 1) {
    const res = await call(ctx, "otp_start", { method: "POST", customer: token, body: { phone: PHONE } });
    assert.equal(res.status, 200, `send ${i + 1}`);
    for (const e of ctx.supabase._tables.otp_events) {
      if (e.phone === PHONE_E164 && ["requested", "resent"].includes(e.event)) {
        e.created_at = new Date(Date.now() - 70000).toISOString();
      }
    }
  }
  const limited = await call(ctx, "otp_start", { method: "POST", customer: token, body: { phone: PHONE } });
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error, "otp_rate_limited");
});

test("Flow B: registration after guest bookings links all historical bookings", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  const guestId = await seedGuest(ctx);
  const b1 = await seed(ctx, "bookings", bookingFields(guestId, { status: "completed" }));
  const b2 = await seed(ctx, "bookings", bookingFields(guestId, { status: "delivered" }));
  const token = await mintToken({ sub: userId });
  const customersBefore = ctx.supabase._tables.customers.length;

  const res = await fullVerify(ctx, token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(ctx.supabase._tables.customers.length, customersBefore, "no duplicate identity is created");

  const mine = await call(ctx, "my_bookings", { customer: token });
  assert.deepEqual(mine.body.items.map((b) => b.id).sort(), [b1.id, b2.id].sort());
  const me = await call(ctx, "auth_me", { customer: token });
  assert.equal(me.body.phone_verified, true);
  assert.ok(me.body.identity_count >= 1);
});

test("Flow B: rentals and payments from the guest history become visible", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  const guestId = await seedGuest(ctx);
  const booking = await seed(ctx, "bookings", bookingFields(guestId, { status: "completed" }));
  const rental = await seed(ctx, "rentals", {
    id: crypto.randomUUID(), customer_id: guestId, booking_id: booking.id, console_id: null,
    status: "returned", start_at: new Date(Date.now() - 7200000).toISOString(),
    expected_return_at: new Date(Date.now() - 3600000).toISOString(),
    actual_return_at: new Date(Date.now() - 1800000).toISOString(), late_fee: 2000,
  });
  const payment = await seed(ctx, "payments", {
    id: crypto.randomUUID(), ref: `TXN-${crypto.randomUUID().slice(0, 6)}`, customer_id: guestId,
    booking_id: booking.id, amount: 31000, kind: "rental", method: "mpesa", status: "settled",
  });
  const token = await mintToken({ sub: userId });
  assert.equal((await fullVerify(ctx, token)).status, 200);

  const rentals = await call(ctx, "my_rentals", { customer: token });
  assert.ok(rentals.body.items.some((r) => r.id === rental.id));
  const payments = await call(ctx, "my_payments", { customer: token });
  assert.ok(payments.body.items.some((p) => p.id === payment.id));
});

test("linking is idempotent: verifying twice creates no extra identity or link", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  const guestId = await seedGuest(ctx);
  const token = await mintToken({ sub: userId });
  assert.equal((await fullVerify(ctx, token)).status, 200);
  // Clear cooldown to allow a second code, then verify again.
  for (const e of ctx.supabase._tables.otp_events) e.created_at = new Date(Date.now() - 70000).toISOString();
  assert.equal((await fullVerify(ctx, token)).status, 200);
  assert.equal(linkedRows(ctx, userId).length, 1);
  assert.equal(ctx.supabase._tables.customers.filter((c) => c.phone === PHONE_E164).length, 2);
  assert.ok(ctx.supabase._tables.customers.some((c) => c.id === guestId));
});

test("phone match alone never links: no history before verification", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId, phone: PHONE_E164 });
  const guestId = await seedGuest(ctx);
  const booking = await seed(ctx, "bookings", bookingFields(guestId, { status: "completed" }));
  const token = await mintToken({ sub: userId });
  const mine = await call(ctx, "my_bookings", { customer: token });
  assert.equal(mine.body.items.length, 0);
  assert.equal(linkedRows(ctx, userId).length, 0);
  // Starting an OTP does not disclose or attach anything either.
  await startOtp(ctx, token);
  assert.equal((await call(ctx, "my_bookings", { customer: token })).body.items.length, 0);
  assert.equal(linkedRows(ctx, userId).length, 0);
  assert.ok(ctx.supabase._tables.bookings.some((b) => b.id === booking.id));
});

test("a phone verified by another account cannot be claimed", async () => {
  const ctx = setup(); resetJwksCache();
  const ownerId = crypto.randomUUID();
  await seedMember(ctx, { userId: ownerId, phone: PHONE_E164, verified: new Date().toISOString(), name: "Real Owner" });
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId, name: "Pretender" });
  const token = await mintToken({ sub: userId });
  const res = await fullVerify(ctx, token);
  assert.equal(res.status, 409);
  assert.equal(res.body.error, "phone_already_verified");
  assert.equal(linkedRows(ctx, userId).length, 0);
});

test("ambiguous guests (different names, one phone) are flagged, not merged", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  const g1 = await seedGuest(ctx, { name: "Alpha Name" });
  const g2 = await seedGuest(ctx, { name: "Beta Name" });
  const token = await mintToken({ sub: userId });
  const res = await fullVerify(ctx, token);
  assert.equal(res.status, 200);
  assert.equal(res.body.needs_review, true);
  assert.deepEqual(res.body.linked_customer_ids, []);
  const conflicts = ctx.supabase._tables.customer_links.filter((l) => l.auth_user_id === userId && l.status === "conflict");
  assert.equal(conflicts.length, 2);
  assert.equal(linkedRows(ctx, userId).length, 0);
  assert.ok(ctx.supabase._tables.customers.some((c) => c.id === g1));
  assert.ok(ctx.supabase._tables.customers.some((c) => c.id === g2));
});

test("manual review: an admin resolves a conflict link", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  await seedGuest(ctx, { name: "Alpha Name" });
  await seedGuest(ctx, { name: "Beta Name" });
  const token = await mintToken({ sub: userId });
  const res = await fullVerify(ctx, token);
  assert.equal(res.body.needs_review, true);
  const token2 = await adminToken(ctx);
  const conflict = ctx.supabase._tables.customer_links.find((l) => l.auth_user_id === userId && l.status === "conflict");
  const out = await call(ctx, "admin_link_resolve", {
    method: "POST", admin: token2, body: { link_id: conflict.id, action: "link" },
  });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.item.status, "linked");
});

test("history is preserved: ids, payments and the guest identity stay intact", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  const guestId = await seedGuest(ctx);
  const booking = await seed(ctx, "bookings", bookingFields(guestId, { status: "completed" }));
  const payment = await seed(ctx, "payments", {
    id: crypto.randomUUID(), ref: `TXN-${crypto.randomUUID().slice(0, 6)}`, customer_id: guestId,
    booking_id: booking.id, amount: 31000, kind: "rental", method: "cash", status: "settled",
  });
  const token = await mintToken({ sub: userId });
  assert.equal((await fullVerify(ctx, token)).status, 200);
  assert.equal(ctx.supabase._tables.bookings.find((b) => b.id === booking.id).customer_id, guestId);
  assert.equal(ctx.supabase._tables.payments.find((p) => p.id === payment.id).customer_id, guestId);
  assert.ok(ctx.supabase._tables.customers.some((c) => c.id === guestId));
  const group = await ctx.supabase.rpc("customer_group_outstanding", { p_customer_id: guestId });
  assert.equal(group.data, 0, "31000 charge - 31000 receipt nets to zero across the group");
});

test("two-phase claim: verifying alone attaches nothing until the customer confirms", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  const guestId = await seedGuest(ctx);
  await seed(ctx, "bookings", bookingFields(guestId, { status: "completed" }));
  await seed(ctx, "bookings", bookingFields(guestId, { status: "delivered" }));
  const token = await mintToken({ sub: userId });

  const { res, code } = await startOtp(ctx, token);
  assert.equal(res.status, 200);
  const preview = await verify(ctx, token, code);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.claim_required, true);
  assert.deepEqual(preview.body.claimable, { records: 1, bookings: 2 });
  assert.ok(preview.body.verification_id);
  assert.equal(linkedRows(ctx, userId).length, 0, "verification alone links nothing");
  assert.equal((await call(ctx, "my_bookings", { customer: token })).body.items.length, 0);

  const confirmed = await claim(ctx, token, preview.body.verification_id);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.deepEqual(confirmed.body.linked_customer_ids, [guestId]);
  assert.equal(linkedRows(ctx, userId).length, 1);
  assert.equal((await call(ctx, "my_bookings", { customer: token })).body.items.length, 2);
});

test("two-phase claim: repeating the same confirmed claim is idempotent", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  const guestId = await seedGuest(ctx);
  const token = await mintToken({ sub: userId });
  const { code } = await startOtp(ctx, token);
  const preview = await verify(ctx, token, code);
  assert.equal(preview.status, 200);

  assert.equal((await claim(ctx, token, preview.body.verification_id)).status, 200);
  const replay = await claim(ctx, token, preview.body.verification_id);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(replay.body.linked_customer_ids, [guestId]);
  assert.equal(linkedRows(ctx, userId).length, 1, "no duplicate relationship is written");
  assert.equal(ctx.supabase._tables.customers.length, 2);
});

test("two-phase claim: a stale verification cannot be used", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  await seedGuest(ctx);
  const token = await mintToken({ sub: userId });
  const { code } = await startOtp(ctx, token);
  const preview = await verify(ctx, token, code);
  assert.equal(preview.status, 200);

  const row = ctx.supabase._tables.phone_verifications.find((v) => v.id === preview.body.verification_id);
  row.verified_at = new Date(Date.now() - 20 * 60000).toISOString();
  const late = await claim(ctx, token, preview.body.verification_id);
  assert.equal(late.status, 409);
  assert.equal(late.body.error, "verification_invalid");
  assert.equal(linkedRows(ctx, userId).length, 0);
});

test("two-phase claim: another account's verification_id is rejected", async () => {
  const ctx = setup(); resetJwksCache();
  const ownerId = crypto.randomUUID();
  await seedMember(ctx, { userId: ownerId });
  await seedGuest(ctx);
  const ownerToken = await mintToken({ sub: ownerId });
  const { code } = await startOtp(ctx, ownerToken);
  const preview = await verify(ctx, ownerToken, code);
  assert.equal(preview.status, 200);

  const pretenderId = crypto.randomUUID();
  await seedMember(ctx, { userId: pretenderId, name: "Pretender" });
  const pretenderToken = await mintToken({ sub: pretenderId });
  const stolen = await claim(ctx, pretenderToken, preview.body.verification_id);
  assert.equal(stolen.status, 409);
  assert.equal(stolen.body.error, "verification_invalid");
  assert.equal(linkedRows(ctx, pretenderId).length, 0);
});

test("unique counting: a verified group counts once and identical names never merge", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId, name: "Alpha Member" });
  await seedGuest(ctx, { name: "Alpha Member" });
  const token = await mintToken({ sub: userId });
  assert.equal((await fullVerify(ctx, token)).status, 200);

  // Look-alikes without an account: same phone, same name — kept separate.
  await seedGuest(ctx, { phone: "255713000222", name: "Same Name" });
  await seedGuest(ctx, { phone: "255713000222", name: "Same Name" });

  const stats = (await ctx.supabase.rpc("customer_identity_stats")).data[0];
  assert.equal(stats.total_records, 4);
  assert.equal(stats.unique_identities, 3, "verified group counts once; names alone never merge");
  assert.equal(stats.registered, 1);
  assert.equal(stats.guest, 3);
  assert.equal(stats.conflicts, 0);

  const map = (await ctx.supabase.rpc("customer_identity_map")).data;
  const linked = ctx.supabase._tables.customer_links.find((l) => l.status === "linked");
  assert.equal(map.find((r) => r.customer_id === linked.customer_id).alias_count, 2);
  const twin = map.find((r) => ctx.supabase._tables.customers.find((c) => c.id === r.customer_id).phone === "255713000222");
  assert.equal(twin.alias_count, 1);

  const admin = await adminToken(ctx);
  const dash = await call(ctx, "admin_stats", { admin });
  assert.equal(dash.body.stats.customers_unique, 3);
  assert.equal(dash.body.stats.customers_records, 4);
  const customers = await call(ctx, "admin_customers", { admin });
  const member = ctx.supabase._tables.customers.find((c) => c.auth_user_id === userId);
  const guestRow = customers.body.customers.find((c) => c.id === linked.customer_id);
  assert.equal(guestRow.anchor_id, member.id, "group members point at the registered anchor");
  assert.equal(guestRow.alias_count, 2);
});

test("unique counting: ambiguous claims are flagged for review, not merged", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  await seedGuest(ctx, { name: "Alpha Name" });
  await seedGuest(ctx, { name: "Beta Name" });
  const token = await mintToken({ sub: userId });
  const res = await fullVerify(ctx, token);
  assert.equal(res.status, 200);
  assert.equal(res.body.needs_review, true);

  const stats = (await ctx.supabase.rpc("customer_identity_stats")).data[0];
  assert.equal(stats.unique_identities, 3, "conflicted records are never collapsed");
  assert.equal(stats.conflicts, 2);
});

test("admin tier authority: only standard and premium can be assigned", async () => {
  const ctx = setup(); resetJwksCache();
  const admin = await adminToken(ctx);
  const guestId = await seedGuest(ctx, { phone: "255713000333" });
  const basicUp = await call(ctx, "admin_customer_update", {
    method: "POST", admin, body: { id: guestId, customer_tier: "standard" },
  });
  assert.equal(basicUp.status, 409);
  assert.equal(basicUp.body.error, "tier_change_not_allowed");

  const stdId = crypto.randomUUID();
  await seed(ctx, "customers", {
    id: stdId, auth_user_id: null, full_name: "Std Member", phone: "255713000334",
    customer_tier: "standard", credit_limit: 0, customer_status: "active",
  });
  const up = await call(ctx, "admin_customer_update", {
    method: "POST", admin, body: { id: stdId, customer_tier: "premium", credit_limit: 50000 },
  });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.customer.customer_tier, "premium");

  const down = await call(ctx, "admin_customer_update", {
    method: "POST", admin, body: { id: stdId, customer_tier: "standard" },
  });
  assert.equal(down.status, 200, JSON.stringify(down.body));
  assert.equal(down.body.customer.customer_tier, "standard");

  const toBasic = await call(ctx, "admin_customer_update", {
    method: "POST", admin, body: { id: stdId, customer_tier: "basic" },
  });
  assert.equal(toBasic.status, 409);
  assert.equal(toBasic.body.error, "tier_change_not_allowed");
});

test("two-phase claim without a member: invalid verification IDs never attach guests", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  const guestId = await seedGuest(ctx);
  const booking = await seed(ctx, "bookings", bookingFields(guestId, { status: "completed" }));
  const token = await mintToken({ sub: userId });

  // Malformed IDs are rejected before any database work.
  const malformed = await claim(ctx, token, "not-a-uuid");
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error, "invalid_input");

  // Random valid-format IDs fail before any guest attachment (the old code
  // attached the oldest guest here and only then failed the OTP check).
  const random = await claim(ctx, token, crypto.randomUUID());
  assert.equal(random.status, 409);
  assert.equal(random.body.error, "verification_invalid");

  // Expired and unrelated verifications behave the same.
  const { code } = await startOtp(ctx, token);
  const preview = await verify(ctx, token, code);
  assert.equal(preview.status, 200);
  const row = ctx.supabase._tables.phone_verifications.find((v) => v.id === preview.body.verification_id);
  row.verified_at = new Date(Date.now() - 20 * 60000).toISOString();
  const expired = await claim(ctx, token, preview.body.verification_id);
  assert.equal(expired.status, 409);
  assert.equal(expired.body.error, "verification_invalid");

  const ownerId = crypto.randomUUID();
  await seedMember(ctx, { userId: ownerId, name: "Owner" });
  const customersBefore = ctx.supabase._tables.customers.length;
  // The first OTP consumed the per-phone cooldown window.
  ctx.supabase._tables.otp_events.find((e) => e.event === "requested").created_at =
    new Date(Date.now() - 10 * 60000).toISOString();
  const ownerToken = await mintToken({ sub: ownerId });
  const { code: ownerCode } = await startOtp(ctx, ownerToken);
  const ownerPreview = await verify(ctx, ownerToken, ownerCode);
  assert.equal(ownerPreview.status, 200);
  const stolen = await claim(ctx, token, ownerPreview.body.verification_id);
  assert.equal(stolen.status, 409);
  assert.equal(stolen.body.error, "verification_invalid");

  const guest = ctx.supabase._tables.customers.find((c) => c.id === guestId);
  assert.equal(guest.auth_user_id, null, "the guest is never attached");
  assert.equal(ctx.supabase._tables.customers.length, customersBefore, "only the seeded owner is a member");
  assert.equal(ctx.supabase._tables.customers.some((c) => c.auth_user_id === userId), false, "no member is materialised for the attacker");
  assert.equal(linkedRows(ctx, userId).length, 0);
  assert.equal(ctx.supabase._tables.bookings.find((b) => b.id === booking.id).customer_id, guestId);
  const mine = await call(ctx, "my_bookings", { customer: token });
  assert.equal(mine.body.items.length, 0);
});

test("Flow B without a member: a valid claim promotes the oldest guest, never duplicates it", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  const oldestId = await seedGuest(ctx, { name: "Flow B Guest" });
  const newestId = await seedGuest(ctx, { name: "Flow B Guest" });
  const base = Date.now() - 2 * 3600000;
  ctx.supabase._tables.customers.find((c) => c.id === oldestId).created_at = new Date(base).toISOString();
  ctx.supabase._tables.customers.find((c) => c.id === newestId).created_at = new Date(base + 3600000).toISOString();
  const booking = await seed(ctx, "bookings", bookingFields(oldestId, { status: "completed" }));
  const token = await mintToken({ sub: userId });
  const customersBefore = ctx.supabase._tables.customers.length;

  const res = await fullVerify(ctx, token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.customer_id, oldestId, "the oldest guest becomes the member");
  assert.equal(ctx.supabase._tables.customers.length, customersBefore, "no duplicate identity");
  const oldest = ctx.supabase._tables.customers.find((c) => c.id === oldestId);
  assert.equal(oldest.auth_user_id, userId);
  assert.equal(oldest.customer_tier, "standard");
  assert.ok(oldest.phone_verified_at);
  assert.deepEqual(res.body.linked_customer_ids, [newestId], "the younger same-name guest is linked");

  const mine = await call(ctx, "my_bookings", { customer: token });
  assert.ok(mine.body.items.some((b) => b.id === booking.id));
});

test("claim without member or guests materialises exactly one verified member", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  const token = await mintToken({ sub: userId });
  await seed(ctx, "profiles", { id: userId, full_name: "New Member", phone: PHONE_E164, email: null, tier: "standard" });

  const res = await fullVerify(ctx, token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const member = ctx.supabase._tables.customers.find((c) => c.auth_user_id === userId);
  assert.ok(member, "a member row is created");
  assert.equal(member.full_name, "New Member");
  assert.equal(member.phone, PHONE_E164);
  assert.equal(member.customer_tier, "standard");
  assert.ok(member.phone_verified_at);
  assert.equal(ctx.supabase._tables.customers.filter((c) => c.phone === PHONE_E164).length, 1);
  assert.deepEqual(res.body.linked_customer_ids, []);

  const me = await call(ctx, "auth_me", { customer: token });
  assert.equal(me.body.phone_verified, true);
});

test("replaying a claimed verification attaches nothing newly inserted", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  const guestId = await seedGuest(ctx);
  const token = await mintToken({ sub: userId });
  const { code } = await startOtp(ctx, token);
  const preview = await verify(ctx, token, code);
  assert.equal(preview.status, 200);

  assert.equal((await claim(ctx, token, preview.body.verification_id)).status, 200);
  const lateGuestId = await seedGuest(ctx);
  const replay = await claim(ctx, token, preview.body.verification_id);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(replay.body.linked_customer_ids, [guestId], "the read-only replay reports the original result");
  const lateGuest = ctx.supabase._tables.customers.find((c) => c.id === lateGuestId);
  assert.equal(lateGuest.auth_user_id, null, "a guest created after the claim is not attached by replay");
  assert.equal(linkedRows(ctx, userId).length, 1);
});

test("two users verifying one phone: one claim succeeds, the other conflicts", async () => {
  const ctx = setup(); resetJwksCache();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const guestId = await seedGuest(ctx);
  const tokenA = await mintToken({ sub: userA });
  const tokenB = await mintToken({ sub: userB });

  const first = await fullVerify(ctx, tokenA);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(ctx.supabase._tables.customers.find((c) => c.id === guestId).auth_user_id, userA);

  // User A's send owns the per-phone cooldown slot; backdate it so user B can start.
  for (const e of ctx.supabase._tables.otp_events.filter((e) => ["requested", "resent"].includes(e.event))) {
    e.created_at = new Date(Date.now() - 10 * 60000).toISOString();
  }
  const second = await fullVerify(ctx, tokenB);
  assert.equal(second.status, 409);
  assert.equal(second.body.error, "phone_already_verified");
  assert.equal(linkedRows(ctx, userB).length, 0);
  assert.equal(ctx.supabase._tables.customers.find((c) => c.id === guestId).auth_user_id, userA, "ownership never moves");
  assert.equal(ctx.supabase._tables.customers.filter((c) => c.auth_user_id === userB).length, 0, "the loser is never materialised");
});

test("OTP: a definitive provider rejection consumes the code and releases quota", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  const token = await mintToken({ sub: userId });
  const priorFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input) === "https://messaging-service.co.tz/api/sms/v2/text/single") {
      return Response.json({ success: false, message: "rejected" }, { status: 400 });
    }
    return priorFetch(input, init);
  };
  let res;
  try {
    res = await call(ctx, "otp_start", { method: "POST", customer: token, body: { phone: PHONE } });
  } finally {
    globalThis.fetch = priorFetch;
  }
  assert.equal(res.status, 502);
  assert.equal(res.body.error, "sms_send_failed");

  const verification = ctx.supabase._tables.phone_verifications.find((v) => v.phone === PHONE_E164);
  assert.ok(verification.consumed_at, "the failed code cannot be used");
  const failed = ctx.supabase._tables.otp_events.filter((e) => e.event === "send_failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0].verification_id, verification.id, "the audit event is linked to its verification");
  const requested = ctx.supabase._tables.otp_events.find((e) => e.event === "requested" && e.verification_id === verification.id);
  assert.ok(requested.quota_released_at, "definitive rejection releases the quota slot");

  const retry = await call(ctx, "otp_start", { method: "POST", customer: token, body: { phone: PHONE } });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
});

test("OTP: an uncertain provider outcome consumes the code but keeps abuse limits", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  const token = await mintToken({ sub: userId });
  const priorFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input) === "https://messaging-service.co.tz/api/sms/v2/text/single") {
      throw new TypeError("provider unreachable");
    }
    return priorFetch(input, init);
  };
  let res;
  try {
    res = await call(ctx, "otp_start", { method: "POST", customer: token, body: { phone: PHONE } });
  } finally {
    globalThis.fetch = priorFetch;
  }
  assert.equal(res.status, 502);
  assert.equal(res.body.error, "sms_send_failed");

  const verification = ctx.supabase._tables.phone_verifications.find((v) => v.phone === PHONE_E164);
  assert.ok(verification.consumed_at, "the code is still burned");
  const requested = ctx.supabase._tables.otp_events.find((e) => e.event === "requested" && e.verification_id === verification.id);
  assert.equal(requested.quota_released_at ?? null, null, "uncertain outcomes never release quota");
  assert.equal(ctx.supabase._tables.otp_events.filter((e) => e.event === "send_failed").length, 1);

  const retry = await call(ctx, "otp_start", { method: "POST", customer: token, body: { phone: PHONE } });
  assert.equal(retry.status, 429);
  assert.equal(retry.body.error, "otp_cooldown", "the uncertain send still counts toward cooldown");
});

test("OTP: a failed cleanup reports a server error and leaves no partial audit", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  const token = await mintToken({ sub: userId });
  const priorFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input) === "https://messaging-service.co.tz/api/sms/v2/text/single") {
      throw new TypeError("provider unreachable");
    }
    return priorFetch(input, init);
  };
  ctx.supabase._failNextRpc("fail_phone_verification");
  let res;
  try {
    res = await call(ctx, "otp_start", { method: "POST", customer: token, body: { phone: PHONE } });
  } finally {
    globalThis.fetch = priorFetch;
  }
  assert.equal(res.status, 503);
  assert.equal(res.body.error, "database_request_failed");
  const verification = ctx.supabase._tables.phone_verifications.find((v) => v.phone === PHONE_E164);
  assert.ok(verification, "the row still exists after a failed cleanup");
  assert.equal(verification.consumed_at ?? null, null, "cleanup rolled back atomically");
  assert.equal(ctx.supabase._tables.otp_events.filter((e) => e.event === "send_failed").length, 0);
});

test("OTP cleanup: wrong owner, verified rows and repeats cannot release quota twice", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  const token = await mintToken({ sub: userId });
  const { res } = await startOtp(ctx, token);
  assert.equal(res.status, 200);
  const verificationId = ctx.supabase._tables.phone_verifications.find((v) => v.phone === PHONE_E164).id;

  const wrongOwner = await ctx.supabase.rpc("fail_phone_verification", {
    p_verification_id: verificationId, p_auth_user_id: crypto.randomUUID(),
    p_detail: "x", p_definitive_rejection: true,
  });
  assert.equal(wrongOwner.error.message, "unauthorized");
  // The failed call rolled back; the row object is replaced, so refetch it.
  assert.equal(ctx.supabase._tables.phone_verifications.find((v) => v.id === verificationId).consumed_at ?? null, null);

  const first = await ctx.supabase.rpc("fail_phone_verification", {
    p_verification_id: verificationId, p_auth_user_id: userId,
    p_detail: "x", p_definitive_rejection: true,
  });
  assert.equal(first.error, null);
  assert.ok(ctx.supabase._tables.phone_verifications.find((v) => v.id === verificationId).consumed_at);
  const requested = ctx.supabase._tables.otp_events.find((e) => e.event === "requested" && e.verification_id === verificationId);
  assert.ok(requested.quota_released_at);

  const repeat = await ctx.supabase.rpc("fail_phone_verification", {
    p_verification_id: verificationId, p_auth_user_id: userId,
    p_detail: "x", p_definitive_rejection: true,
  });
  assert.equal(repeat.error, null);
  assert.equal(repeat.data.status, "already_failed");
  assert.equal(ctx.supabase._tables.otp_events.filter((e) => e.event === "send_failed").length, 1, "no duplicate audit events");

  // A verified row can never be cleaned up as failed.
  const userId2 = crypto.randomUUID();
  await seedMember(ctx, { userId: userId2 });
  const token2 = await mintToken({ sub: userId2 });
  const { res: res2, code } = await startOtp(ctx, token2);
  assert.equal(res2.status, 200);
  assert.equal((await verify(ctx, token2, code)).status, 200);
  const verifiedRow = ctx.supabase._tables.phone_verifications.find((v) => v.verified_at);
  const verified = await ctx.supabase.rpc("fail_phone_verification", {
    p_verification_id: verifiedRow.id, p_auth_user_id: userId2, p_detail: "x", p_definitive_rejection: true,
  });
  assert.equal(verified.error.message, "verification_already_verified");
});

test("the generic link_customer_auth RPC no longer accepts an OTP shortcut", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  const guestId = await seedGuest(ctx);
  const out = await ctx.supabase.rpc("link_customer_auth", {
    p_customer_id: guestId, p_auth_user_id: userId, p_method: "otp", p_evidence: "otp:fake",
  });
  assert.equal(out.error.message, "unverified_link_method");
  const guest = ctx.supabase._tables.customers.find((c) => c.id === guestId);
  assert.equal(guest.auth_user_id, null);
  assert.equal(linkedRows(ctx, userId).length, 0);
});

test("Scenario A: a guest booking on a registered number sends the account-holder notice", async () => {
  const ctx = setup(); resetJwksCache();
  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId, phone: PHONE_E164, name: "Registered Owner" });
  const before = jwks.nextsms.length;
  const booking = await call(ctx, "create_booking", { method: "POST", body: guestBookingBody({ phone: PHONE }) });
  assert.equal(booking.status, 200, JSON.stringify(booking.body));

  const notices = ctx.supabase._tables.notification_events.filter((e) => e.kind === "account_notice");
  assert.equal(notices.length, 1);
  assert.equal(notices[0].phone, PHONE_E164);
  assert.equal(notices[0].status, "pending");
  assert.equal(jwks.nextsms.length, before, "nothing is sent until the dispatcher runs");

  const sent = await call(ctx, "dispatch_notifications", {
    method: "POST", headers: { authorization: "Bearer test-service-role-key" }, body: {},
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const notice = jwks.nextsms.slice(before).find((m) => m.to === PHONE_E164);
  assert.ok(notice, "the registered owner receives the notice");
  assert.match(notice.text, /guest booking/);
  assert.equal(notice.text.includes(booking.body.booking.ref), false, "the notice carries no booking details");
  assert.equal(notice.code, null, "the notice carries no codes or booking details");
  const stored = ctx.supabase._tables.bookings.find((b) => b.ref === booking.body.booking.ref);
  assert.equal(stored.customer_id !== userId, true, "the booking still belongs to the guest record");

  // A plain guest number without an account gets no notice.
  const guest = await call(ctx, "create_booking", { method: "POST", body: guestBookingBody({ phone: "0713000999", name: "No Account" }) });
  assert.equal(guest.status, 200, JSON.stringify(guest.body));
  assert.equal(ctx.supabase._tables.notification_events.filter((e) => e.kind === "account_notice").length, 1);
});

test("unauthenticated callers are blocked and OTPs are never returned or stored raw", async () => {
  const ctx = setup(); resetJwksCache();
  assert.equal((await call(ctx, "otp_start", { method: "POST", body: { phone: PHONE } })).status, 401);
  assert.equal((await call(ctx, "otp_verify", { method: "POST", body: { phone: PHONE, code: "123456" } })).status, 401);

  const userId = crypto.randomUUID();
  await seedMember(ctx, { userId });
  const token = await mintToken({ sub: userId });
  const { res, code } = await startOtp(ctx, token);
  assert.equal(res.status, 200);
  assert.equal(res.body.code, undefined);
  assert.equal(JSON.stringify(res.body).includes(code), false, "the code is not echoed in the response");
  const row = ctx.supabase._tables.phone_verifications.find((v) => v.phone === PHONE_E164);
  assert.notEqual(row.otp_hash, code);
  assert.equal(row.otp_hash.length, 64, "only a SHA-256 digest is stored");

});
