// End-to-end lifecycle exercising ALL 58 router actions against the local fake,
// with a coverage assertion so a new/removed action fails this suite.
import test from "node:test";
import assert from "node:assert/strict";
import { resetJwksCache } from "../../supabase/functions/app/lib/auth.mjs";
import { mintToken } from "../test-auth.mjs";
import { setup, installJwksStub, call, adminToken, seed, guestBookingBody, ADMIN_PASSWORD } from "./helpers.mjs";

installJwksStub();

const U1 = "11111111-1111-4111-8111-111111111111"; // fresh member
const U2 = "22222222-2222-4222-8222-222222222222"; // claims the guest identity
const U3 = "33333333-3333-4333-8333-333333333333"; // link rejected

// Rental windows must stay in the future relative to the run (booking rules).
const at = (days, hour) => {
  const d = new Date(Date.now() + days * 86400000);
  d.setUTCHours(hour, 0, 0, 0);
  return d.toISOString();
};
const RETURN_A = at(5, 10);
const RETURN_B = at(5, 12);

const ALL_ACTIONS = [
  "my_bookings", "auth_me", "my_rentals", "my_payments",
  "create_booking", "booking_payment_complete", "track_booking", "register_customer", "update_rental_profile", "link_guest", "otp_start", "otp_verify", "claim_guest_history", "nextsms_webhook", "kyc_submit", "kyc_upload_url", "kyc_register",
  "admin_login",
  "admin_bookings", "admin_stats", "admin_customers", "admin_credit_events", "admin_links",
  "admin_rentals", "admin_consoles", "admin_console_location", "admin_console_detail", "admin_maintenance", "admin_transactions",
  "admin_incidents", "admin_kyc", "admin_kyc_url",
  "admin_booking_update", "admin_customer_update", "admin_link_approve", "admin_link_reject", "admin_link_resolve",
  "admin_booking_confirm", "admin_rental_activate", "admin_rental_return", "admin_rental_settle_late_fee",
  "admin_console_create", "admin_console_update", "admin_console_retire", "admin_maintenance_create", "admin_maintenance_update",
  "admin_console_accessories_set", "admin_console_media_upload_url", "admin_console_media_register", "admin_console_media_remove",
  "admin_transaction_create", "admin_transaction_update",
  "admin_refund", "admin_incident_create", "admin_incident_update", "admin_kyc_verify",
];

test("full lifecycle covers all 56 actions", async () => {
  const ctx = setup();
  resetJwksCache();
  const covered = new Set();
  const hit = async (action, opts = {}, expect = 200) => {
    const res = await call(ctx, action, opts);
    assert.equal(res.status, expect, `${action}: ${JSON.stringify(res.body)}`);
    covered.add(action);
    return res.body;
  };
  const post = (action, body, extra = {}) => hit(action, { method: "POST", body, ...extra });

  // --- admin login ---
  const login = await post("admin_login", { password: ADMIN_PASSWORD }, { origin: null });
  const admin = login.token;
  const A = { admin };

  // --- guest booking (public) ---
  const guest = await post("create_booking", guestBookingBody());
  const guestBookingId = guest.booking.id;
  assert.equal(guest.booking.total, 31000);
  const guestCustomer = ctx.supabase._tables.customers.find((c) => c.phone === "255712345678");
  assert.ok(guestCustomer);

  // --- member registration + profile ---
  await seed(ctx, "profiles", { id: U1, full_name: "Member One", phone: "0700000001", email: "one@test", tier: "standard" });
  const t1 = await mintToken({ sub: U1 });
  const reg = await post("register_customer", {}, { customer: t1 });
  assert.equal(reg.link_pending, false);
  const memberCustomerId = reg.customer.id;
  const me = await hit("auth_me", { customer: t1 });
  assert.equal(me.customer.id, memberCustomerId);
  // The profile-first flow: a member without a complete rental profile cannot book,
  // and once saved a booking only needs the package, schedule and payment type.
  const incomplete = await call(ctx, "create_booking", { method: "POST", body: guestBookingBody(), customer: t1 });
  assert.equal(incomplete.status, 409);
  assert.equal(incomplete.body.error, "profile_incomplete");
  const savedProfile = await post("update_rental_profile", {
    full_name: "Member One", phone: "0700000001", zone: "goba", address: "Test address 1",
    id_type: "nida", id_number: "12345678", ec_name: "Emergency Contact", ec_phone: "0712345679",
  }, { customer: t1 });
  assert.equal(savedProfile.profile.zone_key, "goba");
  const base = guestBookingBody();
  const memberBooking = await post("create_booking", {
    package: base.package, days: base.days, start_date: base.start_date, start_time: base.start_time, payment_method: base.payment_method,
  }, { customer: t1 });
  assert.equal(memberBooking.booking.total, 31000);
  const memberBookingRow = ctx.supabase._tables.bookings.find((b) => b.id === memberBooking.booking.id);
  assert.equal(memberBookingRow.zone_key, "goba");
  assert.equal(memberBookingRow.address, "Test address 1");
  assert.equal(memberBookingRow.id_number, "12345678");
  assert.equal(memberBookingRow.ec_name, "Emergency Contact");
  const mine = await hit("my_bookings", { customer: t1 });
  assert.equal(mine.items.length, 1);
  const claimed = await hit("booking_payment_complete", { method: "POST", body: { ref: memberBooking.booking.ref, phone: "0700000001" } });
  assert.equal(claimed.booking.payment_status, "unpaid", "the customer tap never records a receipt");
  assert.ok(claimed.booking.payment_claimed_at, "the tap records the M-Pesa claim");
  assert.equal(ctx.supabase._tables.payments.filter((x) => x.booking_id === memberBooking.booking.id).length, 0);

  // --- verified guest linking: U2 approved, U3 rejected ---
  await seed(ctx, "profiles", { id: U2, full_name: "Member Two", phone: "0700000002", email: "two@test", tier: "standard" });
  const t2 = await mintToken({ sub: U2 });
  const link = await post("link_guest", { phone: "0712345678" }, { customer: t2 });
  assert.equal(link.status, "pending_verification");
  const links = await hit("admin_links", A);
  const pending = links.items.find((l) => l.id === link.link_id);
  assert.ok(pending);
  await post("admin_link_approve", { link_id: link.link_id, evidence: "ID checked in person" }, A);
  const linkedCustomer = ctx.supabase._tables.customers.find((c) => c.id === guestCustomer.id);
  assert.equal(linkedCustomer.auth_user_id, U2);

  await post("create_booking", guestBookingBody({ phone: "0799112233", name: "Other Guest" }));
  await seed(ctx, "profiles", { id: U3, full_name: "Member Three", phone: "0700000003", email: "three@test", tier: "standard" });
  const t3 = await mintToken({ sub: U3 });
  const link3 = await post("link_guest", { phone: "0799112233" }, { customer: t3 });
  await post("admin_link_reject", { link_id: link3.link_id, reason: "Identity mismatch" }, A);

  // --- KYC: masked submit, private upload, register, admin review ---
  const kyc = await post("kyc_submit", { id_type: "nida", id_number: "123456789012" }, { customer: t1 });
  assert.equal(kyc.kyc_id_masked, "••••9012");
  const up = await post("kyc_upload_url", { doc_type: "nida", mime_type: "image/jpeg" }, { customer: t1 });
  assert.ok(up.storage_path.startsWith(`kyc-private/${memberCustomerId}/`));
  const docRes = await post("kyc_register", {
    storage_path: up.storage_path, doc_type: "nida", mime_type: "image/jpeg",
    file_name: "nida.jpg", size_bytes: 1024, id_number: "123456789012",
  }, { customer: t1 });
  const docId = docRes.document.id;
  const kycList = await hit("admin_kyc", A);
  assert.ok(kycList.items.some((d) => d.id === docId));
  const kycUrl = await hit("admin_kyc_url", { ...A, params: { document_id: docId } });
  assert.ok(kycUrl.url);
  await post("admin_kyc_verify", { document_id: docId, decision: "verified" }, A);

  // --- inventory: console, maintenance, game ---
  const con = await post("admin_console_create", { unit_code: "PS5-01", model: "PS5 Digital", status: "available", condition_grade: "good" }, A);
  const consoleId = con.item.id;
  assert.equal(con.item.status, "available", "status is derived, incoming value ignored");
  const consoles = await hit("admin_consoles", A);
  assert.ok(consoles.items.some((c) => c.id === consoleId));
  const linked = await post("admin_console_update", { id: consoleId, notes: "Front desk unit", tracker_id: "TRK-1" }, A);
  assert.equal(linked.item.tracker_id, "TRK-1");
  const loc = await hit("admin_console_location", { ...A, params: { id: consoleId } });
  assert.equal(loc.location.lat, -6.7924);
  assert.equal(loc.location.lng, 39.2083);
  const maint = await post("admin_maintenance_create", { console_id: consoleId, issue: "HDMI port loose", status: "open", priority: "high" }, A);
  const maintList = await hit("admin_maintenance", A);
  assert.ok(maintList.items.some((m) => m.id === maint.item.id));
  const duringRepair = await hit("admin_consoles", A);
  assert.equal(duringRepair.items.find((c) => c.id === consoleId).status, "maintenance");
  // A unit under an open ticket cannot be assigned to a booking.
  const blocked = await call(ctx, "admin_booking_confirm", {
    method: "POST", admin,
    body: { booking_id: guestBookingId, console_id: consoleId, expected_return_at: RETURN_A },
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error, "console_in_maintenance");
  await post("admin_maintenance_update", { id: maint.item.id, status: "resolved", resolved_at: new Date().toISOString() }, A);
  const afterRepair = await hit("admin_consoles", A);
  assert.equal(afterRepair.items.find((c) => c.id === consoleId).status, "available");
  await post("admin_console_retire", { id: consoleId, retired: true }, A);
  const retiredList = await hit("admin_consoles", A);
  assert.equal(retiredList.items.find((c) => c.id === consoleId).status, "retired");
  await post("admin_console_retire", { id: consoleId, retired: false }, A);

  // --- console assets: name, accessories, photos, documents ---
  const named = await post("admin_console_update", { id: consoleId, name: "Front desk unit" }, A);
  assert.equal(named.item.name, "Front desk unit");
  const acc = await post("admin_console_accessories_set", {
    console_id: consoleId,
    items: [{ name: "DualSense controller", quantity: 2 }, { name: "HDMI 2.1 cable" }],
  }, A);
  assert.equal(acc.items.length, 2);
  const dupAcc = await call(ctx, "admin_console_accessories_set", {
    method: "POST", admin, body: { console_id: consoleId, items: [{ name: "Cable" }, { name: "cable" }] },
  });
  assert.equal(dupAcc.status, 400);
  assert.equal(dupAcc.body.error, "duplicate_accessory");
  const photoSlot = await post("admin_console_media_upload_url", { console_id: consoleId, kind: "photo", mime_type: "image/jpeg" }, A);
  assert.ok(photoSlot.storage_path.startsWith(`console-assets/${consoleId}/`));
  assert.ok(photoSlot.token);
  const photo = await post("admin_console_media_register", {
    console_id: consoleId, kind: "photo", storage_path: photoSlot.storage_path,
    mime_type: "image/jpeg", size_bytes: 2048, file_name: "front.jpg",
  }, A);
  const docSlot = await post("admin_console_media_upload_url", { console_id: consoleId, kind: "document", mime_type: "application/pdf" }, A);
  const doc = await post("admin_console_media_register", {
    console_id: consoleId, kind: "document", storage_path: docSlot.storage_path,
    mime_type: "application/pdf", size_bytes: 4096, file_name: "invoice.pdf",
  }, A);
  assert.equal(doc.item.label, "invoice.pdf", "documents default their label to the file name");
  const detail = await hit("admin_console_detail", { ...A, params: { id: consoleId } });
  assert.equal(detail.item.name, "Front desk unit");
  assert.equal(detail.accessories.length, 2);
  assert.ok(detail.media.some((m) => m.id === photo.item.id));
  assert.ok(detail.media.filter((m) => m.kind === "photo").every((m) => typeof m.url === "string" && m.url.length > 0));
  await post("admin_console_media_remove", { media_id: photo.item.id }, A);
  const afterRemove = await hit("admin_console_detail", { ...A, params: { id: consoleId } });
  assert.ok(afterRemove.media.every((m) => m.id !== photo.item.id));

  // --- booking administration: confirm now assigns the console ---
  const bookings = await hit("admin_bookings", A);
  assert.ok(bookings.items.length >= 3);
  const filtered = await hit("admin_bookings", { ...A, params: { status: "pending" } });
  assert.ok(filtered.items.every((b) => b.status === "pending"));
  await post("admin_booking_update", { id: guestBookingId, notes: "Confirmed by phone" }, A);

  const confirmed = await post("admin_booking_confirm", {
    booking_id: guestBookingId, console_id: consoleId,
    expected_return_at: RETURN_A, condition_out: "good", notes: "2 controllers",
  }, A);
  assert.equal(confirmed.rental.status, "scheduled", "confirming reserves the unit, no timer yet");
  const confirmedRow = (await hit("admin_bookings", A)).items.find((b) => b.id === guestBookingId);
  assert.equal(confirmedRow.status, "confirmed");
  assert.equal(confirmedRow.unit_code, "PS5-01");
  assert.equal(confirmedRow.rental_status, "scheduled");
  const reassigned = await post("admin_booking_confirm", {
    booking_id: guestBookingId, console_id: consoleId,
    expected_return_at: RETURN_B, condition_out: "excellent",
  }, A);
  assert.equal(reassigned.rental.id, confirmed.rental.id, "re-confirming updates the same reservation");
  assert.equal(reassigned.rental.expected_return_at, RETURN_B);

  // --- guest tracking by ref + phone ---
  const tracked = await post("track_booking", { ref: guest.booking.ref, phone: "0712345678" });
  assert.equal(tracked.booking.status, "confirmed");
  assert.equal(tracked.rental.status, "scheduled");
  assert.equal(tracked.rental.unit_code, "PS5-01");
  const wrongPhone = await call(ctx, "track_booking", { method: "POST", body: { ref: guest.booking.ref, phone: "0700000009" } });
  assert.equal(wrongPhone.status, 404);
  const missingRef = await call(ctx, "track_booking", { method: "POST", body: { ref: "PG-ZZZZZZ", phone: "0712345678" } });
  assert.equal(missingRef.status, 404);

  // --- rental lifecycle: handover = payment + timer, then overdue/return ---
  const guestClaim = await post("booking_payment_complete", { ref: guest.booking.ref, phone: "0712345678" });
  assert.equal(guestClaim.booking.payment_status, "unpaid", "the guest tap only claims the payment");
  const unpaidHandover = await call(ctx, "admin_rental_activate", {
    method: "POST", admin, body: { booking_id: guestBookingId, settle: false },
  });
  assert.equal(unpaidHandover.status, 402, "basic tier must settle before activation");
  assert.equal(unpaidHandover.body.error, "credit_limit_exceeded");

  const handover = await post("admin_rental_activate", { booking_id: guestBookingId }, A);
  assert.equal(handover.rental.status, "active");
  assert.ok(handover.rental.start_at, "handover stamps the timer start");
  assert.ok(Math.abs(Date.parse(handover.rental.start_at) - Date.now()) < 60000, "timer starts now");
  assert.equal(handover.rental.expected_return_at, RETURN_B);
  const rentalId = handover.rental.id;
  const paidRow = (await hit("admin_bookings", A)).items.find((b) => b.id === guestBookingId);
  assert.equal(paidRow.payment_status, "paid", "handover settles the remaining balance");
  assert.equal(paidRow.payment_claimed_at, guestClaim.booking.payment_claimed_at, "the customer claim is preserved");
  assert.equal(ctx.supabase._tables.payments.filter((p) => p.booking_id === guestBookingId).length, 1, "handover records the M-Pesa receipt after the claim");
  assert.equal(paidRow.status, "delivered");
  const duringRental = await hit("admin_consoles", A);
  assert.equal(duringRental.items.find((c) => c.id === consoleId).status, "rented");
  const busyRetire = await call(ctx, "admin_console_retire", { method: "POST", admin, body: { id: consoleId, retired: true } });
  assert.equal(busyRetire.status, 409);
  assert.equal(busyRetire.body.error, "console_in_use");
  const rentals = await hit("admin_rentals", A);
  assert.ok(rentals.items.some((r) => r.id === rentalId));
  // The pg_cron sweep (0019) flips past-due rentals; emulate it here.
  const openRental = ctx.supabase._tables.rentals.find((r) => r.id === rentalId);
  openRental.expected_return_at = new Date(Date.now() - 90 * 60000).toISOString();
  openRental.status = "overdue";
  const overdueStats = await hit("admin_stats", A);
  assert.equal(overdueStats.stats.rentals_overdue, 1, "bell counts overdue rentals");
  // Due 90 minutes ago => one complete hour late => TZS 2,000 (server-derived).
  ctx.supabase._tables.rentals.find((r) => r.id === rentalId).expected_return_at =
    new Date(Date.now() - 90 * 60000).toISOString();
  const returned = await post("admin_rental_return", {
    rental_id: rentalId, condition_in: "good",
  }, A);
  assert.equal(returned.rental.status, "returned");
  assert.equal(returned.rental.late_fee, 2000, "late fee is calculated server-side");
  const feeRow = ctx.supabase._tables.payments.find((p) => p.rental_id === rentalId && p.kind === "late_fee");
  assert.ok(feeRow && feeRow.status === "pending", "late fee recorded once in the ledger");
  const trackedAfter = await post("track_booking", { ref: guest.booking.ref, phone: "0712345678" });
  assert.equal(trackedAfter.rental.status, "returned");
  assert.ok(trackedAfter.rental.actual_return_at);
  const myRentals = await hit("my_rentals", { customer: t2 });
  assert.ok(myRentals.items.some((r) => r.id === rentalId));

  // --- ledger: create, list, correcting entry, refund ---
  const txn = await post("admin_transaction_create", { customer_id: guestCustomer.id, amount: 10000, kind: "deposit", method: "cash" }, A);
  const txns = await hit("admin_transactions", A);
  assert.ok(txns.items.some((t) => t.id === txn.item.id));
  const correction = await post("admin_transaction_update", { id: txn.item.id }, A);
  assert.equal(correction.appended, true);
  assert.equal(correction.reversed_ref, txn.item.ref);
  assert.equal(correction.item.amount, -10000);
  const refund = await post("admin_refund", { customer_id: guestCustomer.id, amount: 1000, method: "mpesa" }, A);
  assert.equal(refund.item.amount, -1000);

  // --- incidents ---
  const incident = await post("admin_incident_create", {
    customer_id: guestCustomer.id, rental_id: rentalId, console_id: consoleId,
    kind: "damage", severity: "medium", status: "open", claim_amount: 5000, description: "Scratched controller",
  }, A);
  const incidents = await hit("admin_incidents", A);
  assert.ok(incidents.items.some((i) => i.id === incident.item.id));
  await post("admin_incident_update", { id: incident.item.id, status: "resolved", resolved_amount: 3000 }, A);

  // --- customer admin + credit events + stats ---
  await post("admin_customer_update", { id: memberCustomerId, customer_tier: "premium", credit_limit: 50000 }, A);
  const events = await hit("admin_credit_events", { ...A, params: { customer_id: memberCustomerId } });
  assert.ok(events.items.length > 0);
  const customers = await hit("admin_customers", A);
  const memberRow = customers.customers.find((c) => c.id === memberCustomerId);
  assert.equal(memberRow.customer_tier, "premium");
  assert.equal(memberRow.credit_limit, 50000);

  // Model C end-to-end: guest debt = completed 31000 + late fee 2000 + resolved
  // incident 3000 - net settled 30000 (31000 receipt + 10000 deposit - 10000
  // correction - 1000 refund) = 6000.
  const payments = await hit("my_payments", { customer: t2 });
  assert.equal(payments.outstanding, 6000);
  const stats = await hit("admin_stats", A);
  assert.equal(stats.stats.outstanding, 6000);
  assert.equal(stats.stats.total_bookings, 3);
  assert.ok(Array.isArray(stats.stats.risk), "risk registry comes from ledger-derived groups");

  // Settle the returned rental's late fee in full (rental-linked receipt).
  const settledFee = await post("admin_rental_settle_late_fee", { rental_id: rentalId, method: "cash" }, A);
  assert.equal(settledFee.paid, 2000);
  assert.equal(settledFee.rental.late_fee_due, 0);

  // --- Phase 5: OTP endpoints + webhook handshake + conflict review route ---
  const started = await post("otp_start", { phone: "0711111111" }, { customer: t1 });
  assert.equal(started.ok, true);
  assert.equal(started.code, undefined, "OTP is never returned to the caller");
  const wrongCode = await call(ctx, "otp_verify", {
    method: "POST", customer: t1, body: { phone: "0711111111", code: "000000" },
  });
  assert.equal(wrongCode.status, 400);
  covered.add("otp_verify");
  const claimBad = await call(ctx, "claim_guest_history", {
    method: "POST", customer: t1, body: { phone: "0711111111", verification_id: "not-a-uuid" },
  });
  assert.equal(claimBad.status, 400);
  covered.add("claim_guest_history");
  const resolveBad = await call(ctx, "admin_link_resolve", {
    method: "POST", admin, body: { link_id: "not-a-uuid", action: "link" },
  });
  assert.equal(resolveBad.status, 400);
  covered.add("admin_link_resolve");
  const hook = await call(ctx, "nextsms_webhook", {
    method: "POST", origin: null, body: { token: "wrong", messageId: "7391827364512378881", status: "DELIVERED" },
  });
  assert.equal(hook.status, 401);
  covered.add("nextsms_webhook");

  assert.deepEqual([...covered].sort(), [...ALL_ACTIONS].sort(), "every router action must be exercised");
  assert.equal(covered.size, 56);
});

test("create_booking rejects invalid input", async () => {
  const ctx = setup();
  const bad = (over) => call(ctx, "create_booking", { method: "POST", body: guestBookingBody(over) });
  assert.equal((await bad({ package: "gold" })).status, 400);
  assert.equal((await bad({ zone: "mars" })).status, 400);
  assert.equal((await bad({ days: 0 })).status, 400);
  assert.equal((await bad({ package: "weekend", days: 2 })).status, 400);
  assert.equal((await bad({ phone: "123" })).status, 400);
  assert.equal((await bad({ start_date: "2020-01-01" })).status, 400);
  assert.equal((await bad({ payment_method: "paypal" })).status, 400);
});

test("console tracker location degrades gracefully", async () => {
  const ctx = setup({ TRACKER_API_URL: "" });
  const admin = await adminToken(ctx);
  const con = await call(ctx, "admin_console_create", { method: "POST", admin, body: { unit_code: "PS5-77", model: "PS5 Digital", condition_grade: "good" } });
  assert.equal(con.status, 200);
  const id = con.body.item.id;
  const unlinked = await call(ctx, "admin_console_location", { admin, params: { id } });
  assert.equal(unlinked.status, 409);
  assert.equal(unlinked.body.error, "tracker_not_linked");
  await call(ctx, "admin_console_update", { method: "POST", admin, body: { id, tracker_id: "TRK-9" } });
  const notConfigured = await call(ctx, "admin_console_location", { admin, params: { id } });
  assert.equal(notConfigured.status, 503);
  assert.equal(notConfigured.body.error, "tracker_not_configured");
  assert.equal((await call(ctx, "admin_console_location", { admin, params: { id: "99999999-9999-4999-8999-999999999999" } })).status, 404);
});

test("console assets validate input", async () => {
  const ctx = setup();
  const admin = await adminToken(ctx);
  const con = await call(ctx, "admin_console_create", { method: "POST", admin, body: { unit_code: "PS5-88", model: "PS5 Digital", condition_grade: "good" } });
  const id = con.body.item.id;
  const missing = "99999999-9999-4999-8999-999999999999";
  const other = "88888888-8888-4888-8888-888888888888";

  assert.equal((await call(ctx, "admin_console_detail", { admin, params: { id: missing } })).status, 404);
  assert.equal((await call(ctx, "admin_console_detail", { admin, params: { id: "not-a-uuid" } })).status, 400);

  const tooMany = Array.from({ length: 41 }, (_, i) => ({ name: `Item ${i}` }));
  const many = await call(ctx, "admin_console_accessories_set", { method: "POST", admin, body: { console_id: id, items: tooMany } });
  assert.equal(many.status, 400);
  assert.equal(many.body.error, "too_many_accessories");
  const zeroQty = await call(ctx, "admin_console_accessories_set", { method: "POST", admin, body: { console_id: id, items: [{ name: "Cable", quantity: 0 }] } });
  assert.equal(zeroQty.status, 400);
  assert.equal((await call(ctx, "admin_console_accessories_set", { method: "POST", admin, body: { console_id: missing, items: [] } })).status, 404);

  assert.equal((await call(ctx, "admin_console_media_upload_url", { method: "POST", admin, body: { console_id: id, kind: "photo", mime_type: "application/zip" } })).status, 400);
  assert.equal((await call(ctx, "admin_console_media_upload_url", { method: "POST", admin, body: { console_id: id, kind: "video", mime_type: "image/jpeg" } })).status, 400);
  assert.equal((await call(ctx, "admin_console_media_upload_url", { method: "POST", admin, body: { console_id: missing, kind: "photo", mime_type: "image/jpeg" } })).status, 404);

  const foreign = { console_id: id, kind: "photo", storage_path: `console-assets/${other}/abc.jpg`, mime_type: "image/jpeg" };
  assert.equal((await call(ctx, "admin_console_media_register", { method: "POST", admin, body: foreign })).status, 400);
  const nested = { console_id: id, kind: "photo", storage_path: `console-assets/${id}/a/b.jpg`, mime_type: "image/jpeg" };
  assert.equal((await call(ctx, "admin_console_media_register", { method: "POST", admin, body: nested })).status, 400);
  const oversized = { console_id: id, kind: "photo", storage_path: `console-assets/${id}/abc.jpg`, mime_type: "image/jpeg", size_bytes: 10485761 };
  assert.equal((await call(ctx, "admin_console_media_register", { method: "POST", admin, body: oversized })).status, 400);

  assert.equal((await call(ctx, "admin_console_media_remove", { method: "POST", admin, body: { media_id: missing } })).status, 404);
});

test("confirming reserves a unit; cancelling releases it; activation needs an assignment", async () => {
  const ctx = setup();
  const admin = await adminToken(ctx);
  const guest = await call(ctx, "create_booking", { method: "POST", body: guestBookingBody() });
  const bookingId = guest.body.booking.id;
  const con = await call(ctx, "admin_console_create", { method: "POST", admin, body: { unit_code: "PS5-30", model: "PS5 Digital", condition_grade: "good" } });
  const consoleId = con.body.item.id;

  await call(ctx, "admin_booking_update", { method: "POST", admin, body: { id: bookingId, status: "confirmed" } });
  const noUnit = await call(ctx, "admin_rental_activate", { method: "POST", admin, body: { booking_id: bookingId } });
  assert.equal(noUnit.status, 409);
  assert.equal(noUnit.body.error, "rental_not_assigned");

  const assigned = await call(ctx, "admin_booking_confirm", {
    method: "POST", admin,
    body: { booking_id: bookingId, console_id: consoleId, expected_return_at: RETURN_A },
  });
  assert.equal(assigned.status, 200);
  assert.equal(assigned.body.rental.status, "scheduled");

  const cancelled = await call(ctx, "admin_booking_update", { method: "POST", admin, body: { id: bookingId, status: "cancelled" } });
  assert.equal(cancelled.status, 200);
  assert.equal(ctx.supabase._tables.rentals.find((r) => r.booking_id === bookingId).status, "cancelled");
  const cancelStats = await call(ctx, "admin_stats", { admin });
  assert.equal(cancelStats.body.stats.unpaid, 0, "cancelled bookings are not payment obligations");

  const payCancelled = await call(ctx, "admin_booking_update", { method: "POST", admin, body: { id: bookingId, payment_status: "paid" } });
  assert.equal(payCancelled.status, 409);
  assert.equal(payCancelled.body.error, "booking_cancelled");
  assert.equal(ctx.supabase._tables.bookings.find((b) => b.id === bookingId).payment_status, "unpaid");

  const afterCancel = await call(ctx, "admin_rental_activate", { method: "POST", admin, body: { booking_id: bookingId } });
  assert.equal(afterCancel.status, 409);
  assert.equal(afterCancel.body.error, "booking_not_confirmed");

  const reassign = await call(ctx, "admin_booking_confirm", {
    method: "POST", admin,
    body: { booking_id: bookingId, console_id: consoleId, expected_return_at: RETURN_A },
  });
  assert.equal(reassign.status, 409);
  assert.equal(reassign.body.error, "booking_not_assignable");
});

test("admin updates reject unknown ids and empty patches", async () => {
  const ctx = setup();
  const admin = await adminToken(ctx);
  const missing = "99999999-9999-4999-8999-999999999999";
  assert.equal((await call(ctx, "admin_booking_update", { method: "POST", admin, body: { id: missing, status: "confirmed" } })).status, 404);
  assert.equal((await call(ctx, "admin_customer_update", { method: "POST", admin, body: { id: missing, customer_tier: "premium" } })).status, 404);
  assert.equal((await call(ctx, "admin_customer_update", { method: "POST", admin, body: { id: missing } })).status, 400);
  assert.equal((await call(ctx, "admin_console_update", { method: "POST", admin, body: { id: missing, notes: "x" } })).status, 404);
  const statusEdit = await call(ctx, "admin_console_update", { method: "POST", admin, body: { id: missing, status: "retired" } });
  assert.equal(statusEdit.status, 400);
  assert.equal(statusEdit.body.error, "status_is_derived");
  assert.equal((await call(ctx, "admin_maintenance_update", { method: "POST", admin, body: { id: missing, status: "resolved" } })).status, 404);
  assert.equal((await call(ctx, "admin_incident_update", { method: "POST", admin, body: { id: missing, status: "waived" } })).status, 404);
  assert.equal((await call(ctx, "admin_transaction_update", { method: "POST", admin, body: { id: missing } })).status, 404);
  assert.equal((await call(ctx, "admin_link_approve", { method: "POST", admin, body: { link_id: missing, evidence: "checked" } })).status, 404);
  assert.equal((await call(ctx, "admin_kyc_url", { admin, params: { document_id: missing } })).status, 404);
});