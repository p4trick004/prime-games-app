// Prime Games API — Supabase Edge Function handler (Phase 3 customer-centred schema).
// Runtime-agnostic: takes { request, supabase, env }. The Deno entry (index.ts)
// supplies a service_role client; the Node harness supplies an in-memory fake.
// Routes are selected with the `action` query parameter. Never trust browser money.
import {
  json, preflight, readJsonBody, str, normalizePhone, eatToday, weekdayOf, corsOriginHeaders, rpcFailure,
  RATES, ZONE_FEES, ID_TYPES, PAYMENT_METHODS, STATUSES, PAYMENT_STATUSES,
  CONSOLE_STATUSES, CONSOLE_CONDITIONS, MAINT_STATUSES, MAINT_PRIORITIES,
  TXN_METHODS, TXN_KINDS, TXN_STATUSES,
  INCIDENT_KINDS, INCIDENT_SEVERITIES, INCIDENT_STATUSES,
  CUSTOMER_TIERS, CUSTOMER_STATUSES, RENTAL_STATUSES, KYC_DOC_STATUSES,
  UUID_RE, DATE_RE, TIME_RE, ID_NUMBER_RE,
  BOOKING_MAX_DAYS, WEEKEND_START_WEEKDAY, NIGHT_START_TIME, M_PESA_MERCHANT,
  optStr, optInt, optIso, optEnum, optUuid, collectFields, hasRequired,
} from "./lib/core.mjs";
import { priceBooking, makeRef, makeIncidentRef } from "./lib/pricing.mjs";
import { currentUser, requireAdmin, hmacSign, safeEqual, issueAdminToken } from "./lib/auth.mjs";
import { verifyTotp, base32Encode, TOTP_DIGITS, TOTP_PERIOD } from "./lib/totp.mjs";
import { clientKey, throttleStatus, recordFailure, clearThrottle } from "./lib/throttle.mjs";
import { mapBookings, mapConsoles, mapMaintenance, mapTransactions, mapIncidents, mapById } from "./lib/mapping.mjs";
import {
  resolveGuestCustomer, resolveMemberCustomer, getCustomerByAuth, getProfile,
  registerCustomer, requestGuestLink, approveLink, rejectLink, findGuestByPhone,
  syncCustomerFromProfile, rentalProfileFrom,
} from "./lib/customers.mjs";
import { appendPayment, aggregateOutstanding, revenueStats } from "./lib/ledger.mjs";
import { assignRental, activateRental, returnRental, settleLateFee, mapRentals } from "./lib/rentals.mjs";
import { startPhoneVerification, verifyPhoneOtp, claimGuestHistory, identityGroup, resolveConflict } from "./lib/identity.mjs";
import {
  resolveTrackerLink, ensureTrackerLink, reissueTrackerLink, revokeTrackerLink,
} from "./lib/tracker.mjs";
import { dispatchNotifications, retryNotifications, decorateRentals } from "./lib/notifications.mjs";
import {
  submitKyc, createKycUploadUrl, registerKycDocument, adminVerifyKyc, adminKycDownloadUrl, listKycDocuments,
} from "./lib/kyc.mjs";

const BOOKING_PAGE = 25;
const LOGIN_MAX_FAILURES = 10;
const RECOVER_MAX_FAILURES = 5;
const TOTP_MAX_FAILURES = 5;
const TOTP_SETTINGS_ID = "totp";
const TOTP_ISSUER = "Prime Games";
const TOTP_ACCOUNT = "admin";

// ---- generic list helper (filters + guards) ----
async function listRows(supabase, table, opts) {
  const { order, orderAsc = false, filters = {}, guards = {}, limit = 500 } = opts;
  let query = supabase.from(table).select("*");
  if (order) query = query.order(order, { ascending: orderAsc });
  for (const [col, val] of Object.entries(filters)) {
    if (val === null || val === undefined || val === "") continue;
    const allowed = guards[col];
    if (allowed && !allowed.includes(val)) return { badInput: true };
    query = query.eq(col, val);
  }
  const { data, error } = await query.limit(limit);
  if (error || !Array.isArray(data)) return { failed: true };
  return { data };
}

const bad = (error = "invalid_input", status = 400) => json({ error }, status);
const failed = () => json({ error: "database_request_failed" }, 503);

// ============================ CUSTOMER-FACING ============================

async function handleCreateBooking(request, supabase, env) {
  const body = await readJsonBody(request);
  if (!body) return bad();
  const packageKey = typeof body.package === "string" && Object.hasOwn(RATES, body.package) ? body.package : null;
  if (!packageKey) return bad();
  const days = Number(body.days);
  if (!Number.isInteger(days) || days < 1 || days > BOOKING_MAX_DAYS) return bad();
  if (packageKey === "weekend" && days !== 1) return bad();

  const startDate = typeof body.start_date === "string" && DATE_RE.test(body.start_date)
    && !Number.isNaN(Date.parse(`${body.start_date}T00:00:00Z`))
    && body.start_date >= eatToday() ? body.start_date : null;
  const submittedTime = typeof body.start_time === "string" && TIME_RE.test(body.start_time) ? body.start_time : null;
  // Night rentals always run 21:00 -> 09:00; the server owns the start time.
  const startTime = packageKey === "night" ? NIGHT_START_TIME : submittedTime;
  const paymentMethod = typeof body.payment_method === "string" && PAYMENT_METHODS.includes(body.payment_method) ? body.payment_method : null;
  if (!startDate || !startTime || !paymentMethod) return bad();
  if (packageKey === "weekend" && weekdayOf(startDate) !== WEEKEND_START_WEEKDAY) return bad();

  const rawNotes = typeof body.notes === "string" ? body.notes.trim().slice(0, 400) : "";
  const notes = rawNotes === "" ? null : rawNotes;

  // Resolve the permanent customer: member by auth_user_id, guest by normalized phone.
  // Members book from the rental details saved on their profile (package,
  // schedule, payment type and an optional one-off location only); guests
  // still supply everything with the booking.
  const user = await currentUser(request);
  let customer;
  let details;
  let zoneKey;
  let address;
  if (user) {
    let rp;
    try {
      rp = rentalProfileFrom(await getProfile(supabase, user.sub));
    } catch {
      return failed();
    }
    if (!rp) return json({ error: "profile_incomplete" }, 409);
    zoneKey = body.zone === undefined
      ? rp.zoneKey
      : (typeof body.zone === "string" && Object.hasOwn(ZONE_FEES, body.zone) ? body.zone : null);
    address = body.address === undefined ? rp.address : str(body.address, 3, 200);
    if (!zoneKey || !address) return bad();
    details = { name: rp.name, phone: rp.phone, idType: rp.idType, idNumber: rp.idNumber, ecName: rp.ecName, ecPhone: rp.ecPhone };
    try {
      customer = await resolveMemberCustomer(supabase, user, { name: details.name, phone: details.phone });
    } catch {
      return failed();
    }
  } else {
    zoneKey = typeof body.zone === "string" && Object.hasOwn(ZONE_FEES, body.zone) ? body.zone : null;
    address = str(body.address, 3, 200);
    const name = str(body.name, 2, 120);
    const phone = normalizePhone(body.phone);
    const idType = typeof body.id_type === "string" && ID_TYPES.includes(body.id_type) ? body.id_type : null;
    const idNumber = str(body.id_number, 4, 64);
    const ecName = str(body.ec_name, 2, 120);
    const ecPhone = normalizePhone(body.ec_phone);
    if (!zoneKey || !address || !name || !phone || !idType || !idNumber || !ecName || !ecPhone) return bad();
    if (!ID_NUMBER_RE.test(idNumber)) return bad();
    details = { name, phone, idType, idNumber, ecName, ecPhone };
    try {
      customer = await resolveGuestCustomer(supabase, { phone, name });
    } catch {
      return failed();
    }
  }

  const price = priceBooking(packageKey, days, zoneKey);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const ref = makeRef();
    const { data, error } = await supabase.from("bookings").insert({
      id: crypto.randomUUID(),
      ref,
      customer_id: customer.id,
      zone_key: zoneKey,
      address,
      package_key: packageKey,
      days,
      start_date: startDate,
      start_time: startTime,
      id_type: details.idType,
      id_number: details.idNumber,
      ec_name: details.ecName,
      ec_phone: details.ecPhone,
      payment_method: paymentMethod,
      rental_amount: price.rental,
      discount: price.discount,
      delivery_fee: price.delivery,
      total: price.total,
      status: "pending",
      payment_status: "unpaid",
      notes,
    }).select("id,ref,rental_amount,discount,delivery_fee,total,status,payment_status").single();
    if (!error && data) {
      return json({
        ok: true,
        booking: data,
        ...(paymentMethod === "now" ? { pay_to: { mpesa_number: M_PESA_MERCHANT.number, name: M_PESA_MERCHANT.name } } : {}),
      });
    }
    if (!error || error.code !== "23505") return failed();
  }
  return failed();
}

const REF_RE = /^PG-[A-Z0-9]{6}$/;

// Customer taps "payment complete" after paying into the merchant till. The
// caller must own the booking (signed-in customer) or match its phone (guest).
async function handleBookingPaymentComplete(request, supabase) {
  const body = await readJsonBody(request);
  if (!body) return bad();
  const ref = typeof body.ref === "string" && REF_RE.test(body.ref) ? body.ref : null;
  if (!ref) return bad();
  const phone = normalizePhone(body.phone);
  const { data: booking, error } = await supabase.from("bookings").select("*").eq("ref", ref).maybeSingle();
  if (error) return failed();
  if (!booking) return json({ error: "not_found" }, 404);
  if (booking.payment_method !== "now") return json({ error: "not_pay_now" }, 400);
  if (booking.status === "cancelled") return json({ error: "booking_cancelled" }, 409);

  let allowed = false;
  const user = await currentUser(request);
  if (user) {
    const customer = await getCustomerByAuth(supabase, user.sub);
    if (customer) {
      const ids = await identityGroup(supabase, customer.id);
      allowed = ids.includes(booking.customer_id);
    }
  }
  if (!allowed) {
    const { data: customer } = await supabase.from("customers").select("id,phone").eq("id", booking.customer_id).maybeSingle();
    allowed = !!customer && !!phone && normalizePhone(customer.phone) === phone;
  }
  if (!allowed) return json({ error: "not_found" }, 404);

  if (booking.payment_status === "paid") {
    return json({ ok: true, already_paid: true, booking: { ref, payment_status: "paid" }, pay_to: { mpesa_number: M_PESA_MERCHANT.number, name: M_PESA_MERCHANT.name } });
  }
  // The tap only claims the M-Pesa payment; the receipt is recorded by the
  // admin at handover through settle_booking. Claiming is idempotent.
  if (!booking.payment_claimed_at) {
    const { data: claimed, error: claimErr } = await supabase
      .from("bookings")
      .update({ payment_claimed_at: new Date().toISOString() })
      .eq("id", booking.id)
      .select("payment_claimed_at")
      .maybeSingle();
    if (claimErr || !claimed) return failed();
    booking.payment_claimed_at = claimed.payment_claimed_at;
  }
  return json({
    ok: true,
    already_claimed: Boolean(booking.payment_claimed_at),
    booking: { ref, payment_status: "unpaid", payment_claimed_at: booking.payment_claimed_at },
    pay_to: { mpesa_number: M_PESA_MERCHANT.number, name: M_PESA_MERCHANT.name },
  });
}

// Public guest tracking: booking ref + the phone used to book. Returns only the
// booking status and the assigned rental's timer fields.
async function handleTrackBooking(request, supabase) {
  const body = await readJsonBody(request);
  if (!body) return bad();
  const rawRef = typeof body.ref === "string" ? body.ref.trim().toUpperCase() : "";
  const ref = REF_RE.test(rawRef) ? rawRef : null;
  const phone = normalizePhone(body.phone);
  if (!ref || !phone) return bad();
  const { data: booking, error } = await supabase.from("bookings").select("*").eq("ref", ref).maybeSingle();
  if (error) return failed();
  if (!booking) return json({ error: "not_found" }, 404);
  const { data: customer } = await supabase.from("customers").select("phone").eq("id", booking.customer_id).maybeSingle();
  if (!customer || normalizePhone(customer.phone) !== phone) return json({ error: "not_found" }, 404);

  const { data: rentals, error: rErr } = await supabase.from("rentals").select("*")
    .eq("booking_id", booking.id).order("created_at", { ascending: false }).limit(1);
  if (rErr) return failed();
  const rental = Array.isArray(rentals) ? rentals[0] ?? null : null;
  let consoleRow = null;
  if (rental?.console_id) {
    const { data } = await supabase.from("consoles").select("id,unit_code,name").eq("id", rental.console_id).maybeSingle();
    consoleRow = data ?? null;
  }
  return json({
    ok: true,
    booking: {
      ref: booking.ref,
      status: booking.status,
      payment_status: booking.payment_status,
      package_key: booking.package_key,
      days: booking.days,
      total: booking.total,
      start_date: booking.start_date,
      start_time: booking.start_time,
    },
    rental: rental ? {
      status: rental.status,
      start_at: rental.start_at,
      expected_return_at: rental.expected_return_at,
      actual_return_at: rental.actual_return_at,
      unit_code: consoleRow?.unit_code ?? null,
      console_name: consoleRow?.name ?? null,
    } : null,
  });
}

async function handleMyBookings(request, supabase) {
  const user = await currentUser(request);
  if (!user) return json({ error: "unauthorized" }, 401);
  const customer = await getCustomerByAuth(supabase, user.sub);
  if (!customer) return json({ items: [] });
  const ids = await identityGroup(supabase, customer.id);
  const { data, error } = await supabase.from("bookings").select("*")
    .in("customer_id", ids)
    .order("created_at", { ascending: false }).order("id", { ascending: false }).limit(200);
  if (error || !Array.isArray(data)) return failed();
  return json({ items: await mapBookings(supabase, data) });
}

async function handleAuthMe(request, supabase) {
  const user = await currentUser(request);
  if (!user) return json({ error: "unauthorized" }, 401);
  const customer = await getCustomerByAuth(supabase, user.sub);
  const profile = await getProfile(supabase, user.sub);
  const { data: links } = await supabase.from("customer_links").select("*").eq("auth_user_id", user.sub).eq("status", "pending");
  // The profile's saved rental ID wins; legacy members fall back to the last
  // booking's ID so returning customers still skip retyping it.
  let idDefaults = null;
  let identityIds = [];
  const profileIdType = typeof profile?.id_type === "string" && ID_TYPES.includes(profile.id_type) ? profile.id_type : null;
  const profileIdNumber = typeof profile?.id_number === "string" && profile.id_number.trim().length >= 4 ? profile.id_number.trim() : null;
  if (profileIdType && profileIdNumber) {
    idDefaults = { id_type: profileIdType, id_number: profileIdNumber };
  }
  if (customer) {
    identityIds = await identityGroup(supabase, customer.id);
    if (!idDefaults) {
      const { data: last } = await supabase.from("bookings").select("id_type,id_number")
        .in("customer_id", identityIds).order("created_at", { ascending: false }).limit(1);
      if (Array.isArray(last) && last[0]) idDefaults = { id_type: last[0].id_type, id_number: last[0].id_number };
    }
  }
  return json({
    ok: true,
    customer,
    profile,
    id_defaults: idDefaults,
    link_pending: (links ?? []).length > 0,
    phone_verified: Boolean(customer?.phone_verified_at),
    identity_count: identityIds.length,
  });
}

async function handleRegisterCustomer(request, supabase) {
  const user = await currentUser(request);
  if (!user) return json({ error: "unauthorized" }, 401);
  try {
    const result = await registerCustomer(supabase, user);
    return json({ ok: true, ...result });
  } catch {
    return failed();
  }
}

// Saves the member's rental profile: contact details, default delivery
// location, government ID and emergency contact. Bookings then only need the
// package, schedule, payment type and an optional non-default location.
async function handleUpdateRentalProfile(request, supabase) {
  const user = await currentUser(request);
  if (!user) return json({ error: "unauthorized" }, 401);
  const body = await readJsonBody(request);
  if (!body) return bad();
  const name = str(body.full_name, 2, 120);
  const phone = normalizePhone(body.phone);
  const address = str(body.address, 3, 200);
  const zoneKey = typeof body.zone === "string" && Object.hasOwn(ZONE_FEES, body.zone) ? body.zone : null;
  const idType = typeof body.id_type === "string" && ID_TYPES.includes(body.id_type) ? body.id_type : null;
  const idNumber = str(body.id_number, 4, 64);
  const ecName = str(body.ec_name, 2, 120);
  const ecPhone = normalizePhone(body.ec_phone);
  if (!name || !phone || !address || !zoneKey || !idType || !idNumber || !ecName || !ecPhone) return bad();
  if (!ID_NUMBER_RE.test(idNumber)) return bad();
  const patch = {
    full_name: name,
    phone,
    address,
    zone_key: zoneKey,
    id_type: idType,
    id_number: idNumber,
    ec_name: ecName,
    ec_phone: ecPhone,
  };
  let saved;
  try {
    const { data, error } = await supabase.from("profiles").update(patch).eq("id", user.sub).select("*").maybeSingle();
    if (error) return failed();
    saved = data;
  } catch {
    return failed();
  }
  if (!saved) return json({ error: "profile_not_found" }, 404);
  try {
    const existing = await getCustomerByAuth(supabase, user.sub);
    if (existing) await syncCustomerFromProfile(supabase, existing, saved);
  } catch {
    // The profile is already saved; a failed contact sync is retried by the next booking.
  }
  return json({ ok: true, profile: saved });
}

async function handleMyRentals(request, supabase) {
  const user = await currentUser(request);
  if (!user) return json({ error: "unauthorized" }, 401);
  const customer = await getCustomerByAuth(supabase, user.sub);
  if (!customer) return json({ items: [] });
  const ids = await identityGroup(supabase, customer.id);
  const { data, error } = await supabase.from("rentals").select("*")
    .in("customer_id", ids).order("created_at", { ascending: false }).limit(200);
  if (error || !Array.isArray(data)) return failed();
  return json({ items: await decorateRentals(supabase, await mapRentals(supabase, data)) });
}

// ---- Charged extensions + guest tracker (members use their account) ----
const EXTENSION_PACKAGES = ["auto", "hourly", "night", "starter", "weekend"];

function extensionPackage(value) {
  return typeof value === "string" && EXTENSION_PACKAGES.includes(value) ? value : null;
}

function extensionFailure(error) {
  const msg = String(error?.message ?? "");
  if (msg.includes("not_eligible")) return { error: "not_eligible", status: 409 };
  if (msg.includes("request_stale")) return { error: "request_stale", status: 409 };
  if (msg.includes("request_expired")) return { error: "request_expired", status: 409 };
  if (msg.includes("request_not_pending")) return { error: "request_not_pending", status: 409 };
  if (msg.includes("request_not_found")) return { error: "request_not_found", status: 404 };
  if (msg.includes("rental_not_active")) return { error: "rental_not_active", status: 409 };
  if (msg.includes("rental_not_found")) return { error: "rental_not_found", status: 404 };
  if (msg.includes("invalid_input")) return { error: "invalid_input", status: 400 };
  if (error?.code === "23505") return { error: "extension_pending", status: 409 };
  return { error: "database_request_failed", status: 503 };
}

async function ownedRental(supabase, request, rentalId) {
  const user = await currentUser(request);
  if (!user) return { error: "unauthorized", status: 401 };
  const customer = await getCustomerByAuth(supabase, user.sub);
  if (!customer) return { error: "not_found", status: 404 };
  const { data: rental, error } = await supabase.from("rentals").select("*").eq("id", rentalId).maybeSingle();
  if (error) return { error: "database_request_failed", status: 503 };
  if (!rental) return { error: "not_found", status: 404 };
  const ids = await identityGroup(supabase, customer.id);
  if (!ids.includes(rental.customer_id)) return { error: "not_found", status: 404 };
  return { rental };
}

async function pendingExtension(supabase, rentalId) {
  const { data } = await supabase.from("extension_requests").select("*")
    .eq("rental_id", rentalId).eq("status", "pending")
    .gt("current_due_at", new Date().toISOString()).limit(1);
  return Array.isArray(data) ? data[0] ?? null : null;
}

// Member quote: without requested_due returns the eligible options; with it
// returns the server-computed price. The browser never sends a price.
async function handleRentalExtensionQuote(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || !UUID_RE.test(String(body.rental_id))) return bad();
  const owned = await ownedRental(supabase, request, body.rental_id);
  if (owned.error) return json({ error: owned.error }, owned.status);

  if (body.requested_due === undefined || body.requested_due === null) {
    const { data, error } = await supabase.rpc("rental_extension_options", { p_rental_id: body.rental_id });
    if (error) { const f = extensionFailure(error); return json({ error: f.error }, f.status); }
    return json({ ok: true, options: Array.isArray(data) ? data[0] ?? null : data ?? null });
  }

  const due = typeof body.requested_due === "string" && !Number.isNaN(Date.parse(body.requested_due))
    ? new Date(body.requested_due).toISOString() : null;
  const pkg = extensionPackage(body.package ?? "auto");
  if (!due || !pkg) return bad();
  const { data, error } = await supabase.rpc("extension_quote", {
    p_rental_id: body.rental_id, p_requested_due: due, p_package: pkg,
  });
  if (error) { const f = extensionFailure(error); return json({ error: f.error }, f.status); }
  return json({ ok: true, quote: Array.isArray(data) ? data[0] ?? null : data ?? null });
}

async function handleRequestRentalExtension(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || !UUID_RE.test(String(body.rental_id))) return bad();
  const owned = await ownedRental(supabase, request, body.rental_id);
  if (owned.error) return json({ error: owned.error }, owned.status);
  const due = typeof body.requested_due === "string" && !Number.isNaN(Date.parse(body.requested_due))
    ? new Date(body.requested_due).toISOString() : null;
  const pkg = extensionPackage(body.package ?? "auto");
  if (!due || !pkg) return bad();
  if (body.note !== undefined && (typeof body.note !== "string" || body.note.length > 500)) return bad();
  const { data, error } = await supabase.rpc("create_extension_request", {
    p_rental_id: body.rental_id, p_requested_due: due, p_package: pkg,
    p_note: typeof body.note === "string" && body.note.trim() ? body.note.trim() : null,
    p_requested_by: "customer", p_actor: "customer",
  });
  if (error) { const f = extensionFailure(error); return json({ error: f.error }, f.status); }
  return json({ ok: true, request: data });
}

// ---- Public guest tracker: the token is the credential ----
function trackerTokenOf(body) {
  return typeof body?.token === "string" && body.token.length >= 20 && body.token.length <= 200 ? body.token : null;
}

async function handleTrackerStatus(request, supabase) {
  const body = await readJsonBody(request);
  const token = trackerTokenOf(body);
  if (!token) return bad();
  const ctx = await resolveTrackerLink(supabase, token);
  if (!ctx) return json({ error: "tracker_not_found" }, 404);
  const { data: options, error } = await supabase.rpc("rental_extension_options", { p_rental_id: ctx.rental.id });
  // Returned rentals stay viewable for 3 days; they just have no extension options.
  const notActive = error && String(error.message ?? "").includes("rental_not_active");
  if (error && !notActive) return failed();
  return json({
    ok: true,
    customer_name: ctx.customer?.full_name ?? "Customer",
    booking: ctx.booking ? {
      ref: ctx.booking.ref, status: ctx.booking.status, payment_status: ctx.booking.payment_status,
      package_key: ctx.booking.package_key, days: ctx.booking.days, total: ctx.booking.total,
      start_date: ctx.booking.start_date, start_time: ctx.booking.start_time,
    } : null,
    rental: {
      status: ctx.rental.status, start_at: ctx.rental.start_at,
      expected_return_at: ctx.rental.expected_return_at, actual_return_at: ctx.rental.actual_return_at,
      late_fee: Number(ctx.rental.late_fee ?? 0), late_fee_due: ctx.lateFeeDue,
      unit_code: ctx.console?.unit_code ?? null, console_name: ctx.console?.name ?? null,
    },
    options: error ? null : (Array.isArray(options) ? options[0] ?? null : options ?? null),
    extension_request: await pendingExtension(supabase, ctx.rental.id),
  });
}

async function handleTrackerQuote(request, supabase) {
  const body = await readJsonBody(request);
  const token = trackerTokenOf(body);
  const due = typeof body?.requested_due === "string" && !Number.isNaN(Date.parse(body.requested_due))
    ? new Date(body.requested_due).toISOString() : null;
  const pkg = extensionPackage(body?.package ?? "auto");
  if (!token || !due || !pkg) return bad();
  const ctx = await resolveTrackerLink(supabase, token);
  if (!ctx) return json({ error: "tracker_not_found" }, 404);
  const { data, error } = await supabase.rpc("extension_quote", {
    p_rental_id: ctx.rental.id, p_requested_due: due, p_package: pkg,
  });
  if (error) { const f = extensionFailure(error); return json({ error: f.error }, f.status); }
  return json({ ok: true, quote: Array.isArray(data) ? data[0] ?? null : data ?? null });
}

async function handleTrackerRequestExtension(request, supabase) {
  const body = await readJsonBody(request);
  const token = trackerTokenOf(body);
  const due = typeof body?.requested_due === "string" && !Number.isNaN(Date.parse(body.requested_due))
    ? new Date(body.requested_due).toISOString() : null;
  const pkg = extensionPackage(body?.package ?? "auto");
  if (!token || !due || !pkg) return bad();
  if (body.note !== undefined && (typeof body.note !== "string" || body.note.length > 500)) return bad();
  const ctx = await resolveTrackerLink(supabase, token);
  if (!ctx) return json({ error: "tracker_not_found" }, 404);
  const { data, error } = await supabase.rpc("create_extension_request", {
    p_rental_id: ctx.rental.id, p_requested_due: due, p_package: pkg,
    p_note: typeof body.note === "string" && body.note.trim() ? body.note.trim() : null,
    p_requested_by: "guest", p_actor: "guest",
  });
  if (error) { const f = extensionFailure(error); return json({ error: f.error }, f.status); }
  return json({ ok: true, request: data });
}

async function handleMyPayments(request, supabase) {
  const user = await currentUser(request);
  if (!user) return json({ error: "unauthorized" }, 401);
  const customer = await getCustomerByAuth(supabase, user.sub);
  if (!customer) return json({ items: [], outstanding: 0 });
  const ids = await identityGroup(supabase, customer.id);
  const { data, error } = await supabase.from("payments").select("*")
    .in("customer_id", ids).order("occurred_at", { ascending: false }).limit(200);
  if (error || !Array.isArray(data)) return failed();
  const { data: outstanding, error: oErr } = await supabase.rpc("customer_group_outstanding", { p_customer_id: customer.id });
  return json({ items: await mapTransactions(supabase, data), outstanding: oErr ? null : outstanding });
}

async function handleLinkGuest(request, supabase) {
  const user = await currentUser(request);
  if (!user) return json({ error: "unauthorized" }, 401);
  const body = await readJsonBody(request);
  if (!body) return bad();
  const res = await requestGuestLink(supabase, user, body.phone);
  if (res.error) return json({ error: res.error }, res.status);
  return json(res);
}

// ---- SMS OTP verification (no account probes) ----
async function handleOtpStart(request, supabase, env) {
  const user = await currentUser(request);
  if (!user) return json({ error: "unauthorized" }, 401);
  const body = await readJsonBody(request);
  if (!body) return bad();
  const res = await startPhoneVerification(supabase, env, { rawPhone: body.phone, user });
  return res.error ? json({ error: res.error }, res.status) : json(res);
}

async function handleOtpVerify(request, supabase, env) {
  const user = await currentUser(request);
  if (!user) return json({ error: "unauthorized" }, 401);
  const body = await readJsonBody(request);
  if (!body) return bad();
  const res = await verifyPhoneOtp(supabase, env, {
    rawPhone: body.phone, code: body.code, user, claim: body.claim === true,
  });
  return res.error ? json({ error: res.error }, res.status) : json(res);
}

// Customer confirms the claim after verifying: links every eligible guest
// record for the verified phone in one transaction.
async function handleClaimGuestHistory(request, supabase) {
  const user = await currentUser(request);
  if (!user) return json({ error: "unauthorized" }, 401);
  const body = await readJsonBody(request);
  if (!body) return bad();
  const res = await claimGuestHistory(supabase, {
    rawPhone: body.phone, verificationId: body.verification_id, user,
  });
  return res.error ? json({ error: res.error }, res.status) : json(res);
}

async function handleSubmitKyc(request, supabase) {
  const user = await currentUser(request);
  if (!user) return json({ error: "unauthorized" }, 401);
  const body = await readJsonBody(request);
  if (!body) return bad();
  const res = await submitKyc(supabase, user, body);
  return res.error ? json({ error: res.error }, res.status) : json(res);
}

async function handleKycUploadUrl(request, supabase) {
  const user = await currentUser(request);
  if (!user) return json({ error: "unauthorized" }, 401);
  const body = await readJsonBody(request);
  if (!body) return bad();
  const res = await createKycUploadUrl(supabase, user, body);
  return res.error ? json({ error: res.error }, res.status) : json(res);
}

async function handleKycRegister(request, supabase) {
  const user = await currentUser(request);
  if (!user) return json({ error: "unauthorized" }, 401);
  const body = await readJsonBody(request);
  if (!body) return bad();
  const res = await registerKycDocument(supabase, user, body);
  return res.error ? json({ error: res.error }, res.status) : json(res);
}

// ============================ ADMIN: auth ============================

function tooManyAttempts(retryAfterSec) {
  const res = json({ error: "rate_limited" }, 429);
  res.headers.set("retry-after", String(retryAfterSec));
  return res;
}

async function handleAdminLogin(request, env) {
  const password = env("ADMIN_PASSWORD");
  if (!password) return json({ error: "service_not_configured" }, 503);
  const limitKey = clientKey(request, "admin_login");
  const gate = throttleStatus(limitKey, LOGIN_MAX_FAILURES);
  if (gate.blocked) return tooManyAttempts(gate.retryAfterSec);
  const body = await readJsonBody(request);
  if (!body || typeof body.password !== "string" || body.password.length > 512) return bad();
  const a = await hmacSign(password, `login-check:${body.password}`);
  const b = await hmacSign(password, `login-check:${password}`);
  if (!safeEqual(a, b)) {
    recordFailure(limitKey);
    return json({ error: "invalid_credentials" }, 401);
  }
  clearThrottle(limitKey);
  const { token, expires_at } = await issueAdminToken(password);
  return json({ ok: true, token, expires_at });
}

// ---- authenticator (TOTP) enrollment --------------------------------------
// The secret lives in admin_settings (service_role only, migration 0014).
// Enrollment is two-step: admin_totp_setup stores a pending secret and returns
// it once for the QR/manual key; admin_totp_verify activates it only after a
// code from the connected app matches. The active secret is never returned.

async function readTotpSettings(supabase) {
  const { data, error } = await supabase.from("admin_settings").select("*")
    .eq("id", TOTP_SETTINGS_ID).maybeSingle();
  if (error) return { failed: true };
  return { row: data ?? null };
}

async function writeTotpSettings(supabase, fields) {
  const existing = await readTotpSettings(supabase);
  if (existing.failed) return false;
  const patch = { ...fields, updated_at: new Date().toISOString() };
  const { error } = existing.row
    ? await supabase.from("admin_settings").update(patch).eq("id", TOTP_SETTINGS_ID)
    : await supabase.from("admin_settings").insert({ id: TOTP_SETTINGS_ID, ...patch });
  return !error;
}

function otpauthUri(secret) {
  const label = `${encodeURIComponent(TOTP_ISSUER)}:${encodeURIComponent(TOTP_ACCOUNT)}`;
  return `otpauth://totp/${label}?secret=${secret}`
    + `&issuer=${encodeURIComponent(TOTP_ISSUER)}&algorithm=SHA1`
    + `&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD}`;
}

async function handleAdminTotpStatus(_request, supabase) {
  const { row, failed: dbFailed } = await readTotpSettings(supabase);
  if (dbFailed) return failed();
  return json({
    active: Boolean(row?.totp_secret),
    activated_at: row?.totp_activated_at ?? null,
    pending: Boolean(row?.totp_pending_secret),
  });
}

async function handleAdminTotpSetup(_request, supabase) {
  const secret = base32Encode(crypto.getRandomValues(new Uint8Array(20)));
  const ok = await writeTotpSettings(supabase, {
    totp_pending_secret: secret,
    totp_pending_issued_at: new Date().toISOString(),
  });
  if (!ok) return failed();
  return json({
    secret,
    otpauth_uri: otpauthUri(secret),
    issuer: TOTP_ISSUER,
    account: TOTP_ACCOUNT,
    digits: TOTP_DIGITS,
    period: TOTP_PERIOD,
  });
}

async function handleAdminTotpVerify(request, supabase) {
  const { row, failed: dbFailed } = await readTotpSettings(supabase);
  if (dbFailed) return failed();
  if (!row?.totp_pending_secret) return json({ error: "setup_required" }, 400);
  const limitKey = clientKey(request, "admin_totp_verify");
  const gate = throttleStatus(limitKey, TOTP_MAX_FAILURES);
  if (gate.blocked) return tooManyAttempts(gate.retryAfterSec);
  const body = await readJsonBody(request);
  if (!body || typeof body.code !== "string" || body.code.length > 16) return bad();
  if (!(await verifyTotp(row.totp_pending_secret, body.code))) {
    recordFailure(limitKey);
    return json({ error: "invalid_code" }, 401);
  }
  clearThrottle(limitKey);
  const activatedAt = new Date().toISOString();
  const ok = await writeTotpSettings(supabase, {
    totp_secret: row.totp_pending_secret,
    totp_activated_at: activatedAt,
    totp_pending_secret: null,
    totp_pending_issued_at: null,
  });
  if (!ok) return failed();
  return json({ ok: true, active: true, activated_at: activatedAt });
}

// Password recovery via the enrolled authenticator app. Fails closed until an
// admin completes enrollment; issues the same admin session token as login.
async function handleAdminRecover(request, env, supabase) {
  const password = env("ADMIN_PASSWORD");
  if (!password) return json({ error: "service_not_configured" }, 503);
  const { row, failed: dbFailed } = await readTotpSettings(supabase);
  if (dbFailed) return failed();
  if (!row?.totp_secret || !row.totp_activated_at) return json({ error: "recovery_not_configured" }, 503);
  const limitKey = clientKey(request, "admin_recover");
  const gate = throttleStatus(limitKey, RECOVER_MAX_FAILURES);
  if (gate.blocked) return tooManyAttempts(gate.retryAfterSec);
  const body = await readJsonBody(request);
  if (!body || typeof body.code !== "string" || body.code.length > 16) return bad();
  if (!(await verifyTotp(row.totp_secret, body.code))) {
    recordFailure(limitKey);
    return json({ error: "invalid_code" }, 401);
  }
  clearThrottle(limitKey);
  const { token, expires_at } = await issueAdminToken(password);
  return json({ ok: true, token, expires_at });
}

// ============================ ADMIN: bookings ============================

async function handleAdminBookings(request, supabase) {
  const params = new URL(request.url).searchParams;
  const status = params.get("status");
  if (status !== null && status !== "" && !STATUSES.includes(status)) return bad();
  const rawOffset = params.get("offset") ?? "0";
  if (!/^(0|[1-9][0-9]{0,5})$/.test(rawOffset)) return bad();
  const offset = Number(rawOffset);
  let query = supabase.from("bookings").select("*")
    .order("created_at", { ascending: false }).order("id", { ascending: false })
    .range(offset, offset + BOOKING_PAGE);
  if (status) query = query.eq("status", status);
  const { data, error } = await query;
  if (error || !Array.isArray(data)) return failed();
  const hasMore = data.length > BOOKING_PAGE;
  const items = await mapBookings(supabase, data.slice(0, BOOKING_PAGE));
  return json({ items, hasMore, nextOffset: hasMore ? offset + BOOKING_PAGE : null });
}

async function handleAdminBookingUpdate(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || typeof body.id !== "string" || !UUID_RE.test(body.id)) return bad();
  if (body.status !== undefined && !STATUSES.includes(body.status)) return bad();
  if (body.payment_status !== undefined && !PAYMENT_STATUSES.includes(body.payment_status)) return bad();
  let notes = null;
  let clearNotes = false;
  if (body.notes !== undefined) {
    if (body.notes === null) clearNotes = true;
    else {
      const parsed = optStr(body.notes, 0, 1000);
      if (parsed.invalid) return bad();
      if (parsed.value === null) clearNotes = true;
      else notes = parsed.value;
    }
  }
  if (body.status === undefined && body.payment_status === undefined && body.notes === undefined) return bad();

  // One transaction: payment-flag changes mirror into the append-only ledger
  // inside the RPC, so the flag and the ledger can never diverge.
  const { data, error } = await supabase.rpc("admin_update_booking", {
    p_booking_id: body.id,
    p_status: body.status ?? null,
    p_payment_status: body.payment_status ?? null,
    p_notes: notes,
    p_clear_notes: clearNotes,
    p_actor: "admin",
  });
  if (error) {
    if (String(error.message ?? "").includes("booking_not_found")) return json({ error: "not_found" }, 404);
    const f = rpcFailure(error, { booking_cancelled: 409 });
    return json({ error: f.error }, f.status);
  }
  if (!data) return json({ error: "not_found" }, 404);
  const [booking] = await mapBookings(supabase, [data]);
  return json({ ok: true, booking });
}

// ============================ ADMIN: stats ============================

async function handleAdminStats(request, supabase) {
  const countOf = async (table, filters) => {
    let q = supabase.from(table).select("id", { count: "exact" }).limit(1);
    for (const [column, value] of filters) q = q.eq(column, value);
    const { count, error } = await q;
    if (error || !Number.isSafeInteger(count)) throw new Error("count_unavailable");
    return count;
  };
  // Cancelled bookings are not payment obligations: their agreed total was never
  // incurred, so they never count as unpaid commitments.
  const countUnpaid = async () => {
    const { count, error } = await supabase.from("bookings").select("id", { count: "exact" })
      .eq("payment_status", "unpaid").neq("status", "cancelled").limit(1);
    if (error || !Number.isSafeInteger(count)) throw new Error("count_unavailable");
    return count;
  };
  // Console status is derived, never stored for display: retired flag wins,
  // then an active rental, then an open repair ticket, else available.
  const consoleBuckets = async () => {
    const [consolesRes, rentalsRes, maintRes] = await Promise.all([
      supabase.from("consoles").select("id,status").limit(1000),
      supabase.from("rentals").select("console_id").in("status", ["active", "overdue"]).limit(1000),
      supabase.from("maintenance").select("console_id").in("status", ["open", "in_progress"]).limit(1000),
    ]);
    if (consolesRes.error || rentalsRes.error || maintRes.error) throw new Error("count_unavailable");
    const rows = consolesRes.data ?? [];
    const rentedIds = new Set((rentalsRes.data ?? []).map((r) => r.console_id));
    const maintIds = new Set((maintRes.data ?? []).map((m) => m.console_id));
    const out = { total: rows.length, available: 0, rented: 0, maintenance: 0, retired: 0 };
    for (const c of rows) {
      if (c.status === "retired") out.retired += 1;
      else if (rentedIds.has(c.id)) out.rented += 1;
      else if (maintIds.has(c.id)) out.maintenance += 1;
      else out.available += 1;
    }
    return out;
  };
  // Cancelled bookings are not obligations, but money actually received against
  // a cancelled booking is a refund liability — surface it instead of hiding it.
  const refundLiability = async () => {
    const [bRes, pRes] = await Promise.all([
      supabase.from("bookings").select("id,ref,total").eq("status", "cancelled").limit(2000),
      supabase.from("payments").select("booking_id,amount,status").limit(5000),
    ]);
    if (bRes.error || pRes.error) throw new Error("count_unavailable");
    const net = new Map();
    for (const p of pRes.data ?? []) {
      if (p.status !== "settled" || !p.booking_id) continue;
      net.set(p.booking_id, (net.get(p.booking_id) ?? 0) + (p.amount ?? 0));
    }
    const items = [];
    for (const b of bRes.data ?? []) {
      const amount = net.get(b.id) ?? 0;
      if (amount > 0) items.push({ booking_id: b.id, ref: b.ref, amount });
    }
    return { total: items.reduce((s, r) => s + r.amount, 0), items };
  };
  try {
    const [
      pending, confirmed, delivered, totalBookings, unpaid,
      fleet, rentalsOverdue,
      maintOpen, maintProgress, incidentsOpen,
      outstandingMap, revenue, riskRows, refunds, identityStats,
    ] = await Promise.all([
      countOf("bookings", [["status", "pending"]]),
      countOf("bookings", [["status", "confirmed"]]),
      countOf("bookings", [["status", "delivered"]]),
      countOf("bookings", []),
      countUnpaid(),
      consoleBuckets(),
      countOf("rentals", [["status", "overdue"]]),
      countOf("maintenance", [["status", "open"]]),
      countOf("maintenance", [["status", "in_progress"]]),
      countOf("incidents", [["status", "open"]]),
      aggregateOutstanding(supabase),
      revenueStats(supabase),
      supabase.rpc("customer_risk_summary"),
      refundLiability(),
      supabase.rpc("customer_identity_stats"),
    ]);
    if (riskRows?.error || identityStats?.error) throw new Error("count_unavailable");
    const identities = Array.isArray(identityStats?.data) ? identityStats.data[0] ?? {} : {};
    const risk = (riskRows?.data ?? []).map((r) => ({
      customer_id: r.customer_id,
      name: r.full_name,
      phone: r.phone,
      tier: r.customer_tier,
      status: r.customer_status,
      credit_limit: Number(r.credit_limit ?? 0),
      outstanding: Number(r.outstanding ?? 0),
      commitments: Number(r.commitments ?? 0),
      aliases: Number(r.alias_count ?? 1),
    }));
    let outstanding = 0;
    for (const v of outstandingMap.values()) if (v > 0) outstanding += v;
    return json({
      ok: true,
      stats: {
        pending, confirmed, active: confirmed + delivered, unpaid,
        total_bookings: totalBookings, revenue: revenue.revenue, revenue_today: revenue.revenueToday, outstanding,
        consoles_total: fleet.total, consoles_available: fleet.available,
        consoles_rented: fleet.rented, consoles_maintenance: fleet.maintenance, consoles_retired: fleet.retired,
        rentals_overdue: rentalsOverdue,
        maintenance_open: maintOpen + maintProgress,
        incidents_open: incidentsOpen,
        customers_unique: Number(identities.unique_identities ?? 0),
        customers_records: Number(identities.total_records ?? 0),
        customers_registered: Number(identities.registered ?? 0),
        customers_guest: Number(identities.guest ?? 0),
        customer_conflicts: Number(identities.conflicts ?? 0),
        risk,
        refund_due: refunds.items,
        refund_liability: refunds.total,
      },
    });
  } catch {
    return failed();
  }
}

// ============================ ADMIN: customers ============================

async function handleAdminCustomers(request, supabase) {
  const { data: customers, error } = await supabase.from("customers").select("*")
    .order("created_at", { ascending: false }).limit(500);
  if (error || !Array.isArray(customers)) return failed();

  // Aggregates are computed in SQL (0013): complete at any row count, and
  // outstanding uses the same Model C function as the credit gate.
  let summaries;
  let outstandingMap;
  let identityMap;
  try {
    const { data, error: sErr } = await supabase.rpc("customer_summaries");
    if (sErr || !Array.isArray(data)) return failed();
    summaries = new Map(data.map((s) => [s.customer_id, s]));
    outstandingMap = await aggregateOutstanding(supabase);
    const { data: identityData, error: mErr } = await supabase.rpc("customer_identity_map");
    if (mErr || !Array.isArray(identityData)) return failed();
    identityMap = new Map(identityData.map((m) => [m.customer_id, m]));
  } catch { return failed(); }

  const rows = customers.map((c) => {
    const s = summaries.get(c.id);
    return {
      id: c.id,
      name: c.full_name,
      phone: c.phone ?? "",
      zone_key: s?.zone_key ?? "other",
      bookings: Number(s?.bookings ?? 0),
      spend: Number(s?.spend ?? 0),
      open: Number(s?.open ?? 0),
      last_at: s?.last_at ?? c.created_at,
      email: c.email ?? null,
      customer_tier: c.customer_tier,
      credit_limit: c.credit_limit,
      customer_status: c.customer_status,
      auth_user_id: c.auth_user_id,
      outstanding: outstandingMap.get(c.id) ?? 0,
      anchor_id: identityMap.get(c.id)?.anchor_id ?? c.id,
      alias_count: Number(identityMap.get(c.id)?.alias_count ?? 1),
    };
  }).sort((a, b) => String(b.last_at).localeCompare(String(a.last_at)));
  return json({ ok: true, customers: rows });
}

const CUSTOMER_UPDATE_SPEC = {
  customer_tier: { type: "enum", allowed: CUSTOMER_TIERS },
  credit_limit: { type: "int", min: 0, max: 100000000 },
  customer_status: { type: "enum", allowed: CUSTOMER_STATUSES },
  notes: { type: "str", min: 0, max: 1000 },
};

async function handleAdminCustomerUpdate(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || typeof body.id !== "string" || !UUID_RE.test(body.id)) return bad();
  const parsed = collectFields(body, CUSTOMER_UPDATE_SPEC);
  if (parsed.error) return bad();
  const fields = parsed.fields;
  if (Object.keys(fields).length === 0) return bad();

  // The RPC enforces the non-premium-no-credit rule, syncs the legacy profile
  // tier and sets app.actor so the audit triggers record the real actor.
  const { data, error } = await supabase.rpc("admin_update_customer", {
    p_customer_id: body.id,
    p_customer_tier: fields.customer_tier ?? null,
    p_credit_limit: fields.credit_limit ?? null,
    p_customer_status: fields.customer_status ?? null,
    p_notes: fields.notes ?? null,
    p_clear_notes: Object.hasOwn(fields, "notes") && fields.notes === null,
    p_actor: "admin",
  });
  if (error) {
    const msg = String(error.message ?? "");
    if (msg.includes("customer_not_found")) return json({ error: "not_found" }, 404);
    // Basic/Guest are earned by booking/verification, never set by an admin.
    if (msg.includes("tier_change_not_allowed")) return json({ error: "tier_change_not_allowed" }, 409);
    const f = rpcFailure(error);
    return json({ error: f.error }, f.status);
  }
  if (!data) return json({ error: "not_found" }, 404);
  return json({ ok: true, customer: data });
}

async function handleAdminCreditEvents(request, supabase) {
  const p = new URL(request.url).searchParams;
  const customerId = p.get("customer_id");
  if (customerId && !UUID_RE.test(customerId)) return bad();
  const r = await listRows(supabase, "customer_credit_events", { order: "created_at", filters: { customer_id: customerId }, limit: 500 });
  if (r.badInput) return bad();
  if (r.failed) return failed();
  return json({ ok: true, items: r.data });
}

// ============================ ADMIN: linking ============================

async function handleAdminLinks(request, supabase) {
  const p = new URL(request.url).searchParams;
  const status = p.get("status");
  const r = await listRows(supabase, "customer_links", {
    order: "created_at", filters: { status: status || "pending" },
    guards: { status: ["pending", "linked", "rejected", "conflict"] }, limit: 500,
  });
  if (r.badInput) return bad();
  if (r.failed) return failed();
  const { mapById } = await import("./lib/mapping.mjs");
  const customers = await mapById(supabase, "customers", r.data.map((l) => l.customer_id), "id,full_name,phone");
  const items = r.data.map((l) => ({ ...l, customer_name: customers.get(l.customer_id)?.full_name ?? "", customer_phone: customers.get(l.customer_id)?.phone ?? null }));
  return json({ ok: true, items });
}

async function handleAdminLinkApprove(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || typeof body.link_id !== "string" || !UUID_RE.test(body.link_id)) return bad();
  try {
    const res = await approveLink(supabase, body.link_id, body.evidence);
    return res.error ? json({ error: res.error }, res.status) : json(res);
  } catch {
    return failed();
  }
}

async function handleAdminLinkReject(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || typeof body.link_id !== "string" || !UUID_RE.test(body.link_id)) return bad();
  try {
    const res = await rejectLink(supabase, body.link_id, body.reason);
    return res.error ? json({ error: res.error }, res.status) : json(res);
  } catch {
    return failed();
  }
}

// Manual review outcome for an OTP-detected identity ambiguity.
async function handleAdminLinkResolve(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || typeof body.link_id !== "string" || !UUID_RE.test(body.link_id)) return bad();
  const res = await resolveConflict(supabase, body.link_id, body.action);
  return res.error ? json({ error: res.error }, res.status) : json(res);
}

// ============================ ADMIN: rentals ============================

async function handleAdminRentals(request, supabase) {
  const p = new URL(request.url).searchParams;
  const status = p.get("status");
  if (status && !RENTAL_STATUSES.includes(status)) return bad();
  const customerId = p.get("customer_id");
  if (customerId && !UUID_RE.test(customerId)) return bad();
  const bookingId = p.get("booking_id");
  if (bookingId && !UUID_RE.test(bookingId)) return bad();
  const r = await listRows(supabase, "rentals", {
    order: "created_at", filters: { status, customer_id: customerId, booking_id: bookingId }, limit: 500,
  });
  if (r.badInput) return bad();
  if (r.failed) return failed();
  return json({ ok: true, items: await decorateRentals(supabase, await mapRentals(supabase, r.data)) });
}

// Confirm a booking and reserve its console (no timer yet).
async function handleAdminBookingConfirm(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || !UUID_RE.test(String(body.booking_id)) || !UUID_RE.test(String(body.console_id))) return bad();
  if (body.expected_return_at !== undefined && body.expected_return_at !== null
    && (typeof body.expected_return_at !== "string" || Number.isNaN(Date.parse(body.expected_return_at)))) {
    return bad();
  }
  if (body.condition_out !== undefined && !CONSOLE_CONDITIONS.includes(body.condition_out)) return bad();
  if (body.notes !== undefined && (typeof body.notes !== "string" || body.notes.length > 500)) return bad();
  try {
    const res = await assignRental(supabase, body);
    return res.error ? json({ error: res.error }, res.status) : json(res);
  } catch {
    return failed();
  }
}

// Handover: confirm payment (optional) and start the rental timer.
async function handleAdminRentalActivate(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || !UUID_RE.test(String(body.booking_id))) return bad();
  if (body.settle !== undefined && typeof body.settle !== "boolean") return bad();
  try {
    const res = await activateRental(supabase, body);
    return res.error ? json({ error: res.error }, res.status) : json(res);
  } catch {
    return failed();
  }
}

async function handleAdminRentalReturn(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || !UUID_RE.test(String(body.rental_id))) return bad();
  // The late fee is never accepted from the client; only the server derives it.
  if (body.actual_return_at !== undefined && body.actual_return_at !== null
    && (typeof body.actual_return_at !== "string" || Number.isNaN(Date.parse(body.actual_return_at)))) {
    return bad();
  }
  if (body.reason !== undefined && body.reason !== null
    && (typeof body.reason !== "string" || body.reason.length > 500)) {
    return bad();
  }
  try {
    const res = await returnRental(supabase, body);
    return res.error ? json({ error: res.error }, res.status) : json(res);
  } catch {
    return failed();
  }
}

// Settle a returned rental's late fee in full (one settled, rental-linked receipt).
async function handleAdminRentalSettleLateFee(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || !UUID_RE.test(String(body.rental_id))) return bad();
  if (body.method !== undefined && (typeof body.method !== "string" || !TXN_METHODS.includes(body.method))) return bad();
  if (body.external_reference !== undefined
    && (typeof body.external_reference !== "string" || body.external_reference.length > 200)) return bad();
  if (body.notes !== undefined && (typeof body.notes !== "string" || body.notes.length > 1000)) return bad();
  try {
    const res = await settleLateFee(supabase, {
      rental_id: body.rental_id,
      method: body.method ?? "mpesa",
      external_reference: typeof body.external_reference === "string" && body.external_reference.trim()
        ? body.external_reference.trim() : null,
      notes: typeof body.notes === "string" && body.notes.trim() ? body.notes.trim() : null,
    });
    return res.error ? json({ error: res.error }, res.status) : json(res);
  } catch {
    return failed();
  }
}

// ============================ ADMIN: extensions + tracker ============================

async function handleAdminExtensionRequests(request, supabase) {
  const status = new URL(request.url).searchParams.get("status") || "pending";
  if (!["pending", "approved", "declined", "expired", "cancelled"].includes(status)) return bad();
  let query = supabase.from("extension_requests").select("*").eq("status", status);
  if (status === "pending") query = query.gt("current_due_at", new Date().toISOString());
  const { data: rows, error } = await query.order("created_at", { ascending: false }).limit(200);
  if (error || !Array.isArray(rows)) return failed();
  try {
    const rentals = await mapById(supabase, "rentals", rows.map((r) => r.rental_id),
      "id,booking_id,customer_id,status,expected_return_at,actual_return_at,console_id");
    const bookings = await mapById(supabase, "bookings", [...rentals.values()].map((r) => r.booking_id), "id,ref,package_key,days");
    const customers = await mapById(supabase, "customers", [...rentals.values()].map((r) => r.customer_id), "id,full_name,phone,auth_user_id");
    const consoles = await mapById(supabase, "consoles", [...rentals.values()].map((r) => r.console_id), "id,unit_code");
    const items = rows.map((row) => {
      const rental = rentals.get(row.rental_id);
      const customer = rental ? customers.get(rental.customer_id) : null;
      const booking = rental ? bookings.get(rental.booking_id) : null;
      return {
        ...row,
        customer_name: customer?.full_name ?? "",
        customer_phone: customer?.phone ?? null,
        is_guest: customer ? customer.auth_user_id == null : false,
        booking_ref: booking?.ref ?? null,
        package_key: booking?.package_key ?? null,
        unit_code: rental?.console_id ? consoles.get(rental.console_id)?.unit_code ?? null : null,
        rental_status: rental?.status ?? null,
        rental_due_at: rental?.expected_return_at ?? null,
      };
    });
    return json({ ok: true, items });
  } catch {
    return failed();
  }
}

async function handleAdminRentalExtend(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || !UUID_RE.test(String(body.request_id))) return bad();
  if (typeof body.method !== "string" || !TXN_METHODS.includes(body.method)) return bad();
  if (body.external_reference !== undefined
    && (typeof body.external_reference !== "string" || body.external_reference.length > 200)) return bad();
  if (body.notes !== undefined && (typeof body.notes !== "string" || body.notes.length > 1000)) return bad();
  try {
    const { data, error } = await supabase.rpc("extend_rental", {
      p_request_id: body.request_id,
      p_method: body.method,
      p_external_reference: typeof body.external_reference === "string" && body.external_reference.trim()
        ? body.external_reference.trim() : null,
      p_notes: typeof body.notes === "string" && body.notes.trim() ? body.notes.trim() : null,
      p_actor: "admin",
    });
    if (error) { const f = extensionFailure(error); return json({ error: f.error }, f.status); }
    if (!data?.rental) return failed();
    const [rental] = await mapRentals(supabase, [data.rental]);
    return json({ ok: true, rental, request: data.request ?? null });
  } catch {
    return failed();
  }
}

async function handleAdminExtensionDecline(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || !UUID_RE.test(String(body.request_id))) return bad();
  if (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 500)) return bad();
  try {
    const { data, error } = await supabase.rpc("decline_extension_request", {
      p_request_id: body.request_id,
      p_reason: typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : null,
      p_actor: "admin",
    });
    if (error) { const f = extensionFailure(error); return json({ error: f.error }, f.status); }
    return json({ ok: true, request: data });
  } catch {
    return failed();
  }
}

async function adminGuestRental(supabase, rentalId) {
  if (!UUID_RE.test(rentalId)) return { error: "invalid_input", status: 400 };
  const { data: rental, error } = await supabase.from("rentals").select("*").eq("id", rentalId).maybeSingle();
  if (error) return { error: "database_request_failed", status: 503 };
  if (!rental) return { error: "rental_not_found", status: 404 };
  const { data: customer } = await supabase.from("customers").select("id,auth_user_id").eq("id", rental.customer_id).maybeSingle();
  if (!customer) return { error: "customer_not_found", status: 404 };
  if (customer.auth_user_id) return { error: "not_guest", status: 409 };
  return { rental, customer };
}

async function handleAdminTrackingLink(request, supabase, env) {
  const rentalId = new URL(request.url).searchParams.get("rental_id");
  const ctx = await adminGuestRental(supabase, rentalId);
  if (ctx.error) return json({ error: ctx.error }, ctx.status);
  try {
    const res = await ensureTrackerLink(supabase, env, {
      rentalId: ctx.rental.id, customerId: ctx.customer.id, rental: ctx.rental,
    });
    return json({
      ok: true,
      url: res.url,
      expires_at: res.row?.expires_at ?? null,
      revoked: Boolean(res.row?.revoked_at),
    });
  } catch {
    return json({ error: "tracker_not_configured" }, 503);
  }
}

async function handleAdminTrackingRevoke(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || !UUID_RE.test(String(body.rental_id))) return bad();
  const row = await revokeTrackerLink(supabase, body.rental_id);
  if (!row) return json({ error: "tracker_not_found" }, 404);
  return json({ ok: true, revoked_at: row.revoked_at });
}

async function handleAdminTrackingReissue(request, supabase, env) {
  const body = await readJsonBody(request);
  if (!body || !UUID_RE.test(String(body.rental_id))) return bad();
  const ctx = await adminGuestRental(supabase, body.rental_id);
  if (ctx.error) return json({ error: ctx.error }, ctx.status);
  try {
    const res = await reissueTrackerLink(supabase, env, {
      rentalId: ctx.rental.id, customerId: ctx.customer.id, rental: ctx.rental,
    });
    return json({ ok: true, url: res.url, expires_at: res.row?.expires_at ?? null });
  } catch {
    return json({ error: "tracker_not_configured" }, 503);
  }
}

async function handleAdminNotificationsRetry(request, supabase, env) {
  const body = await readJsonBody(request);
  if (!body) return bad();
  const eventId = body.event_id ?? null;
  const rentalId = body.rental_id ?? null;
  if (eventId !== null && (typeof eventId !== "string" || !UUID_RE.test(eventId))) return bad();
  if (rentalId !== null && (typeof rentalId !== "string" || !UUID_RE.test(rentalId))) return bad();
  const counts = await retryNotifications(supabase, env, { eventId, rentalId });
  return json({ ok: true, ...counts });
}

async function handleDispatchNotifications(request, supabase, env) {
  const counts = await dispatchNotifications(supabase, env);
  return json({ ok: true, ...counts });
}

// NextSMS delivery receipts use the callback verify token configured in its
// dashboard. Only a genuine DELIVERED result advances an accepted event.
async function handleNextSmsWebhook(request, supabase, env) {
  const verifyToken = env("NEXTSMS_WEBHOOK_VERIFY_TOKEN");
  if (!verifyToken) return json({ error: "not_found" }, 404);
  const body = await readJsonBody(request);
  if (!body || typeof body.token !== "string" || !safeEqual(body.token, verifyToken)) {
    return json({ error: "unauthorized" }, 401);
  }
  if (typeof body.messageId !== "string" || !/^\d+$/.test(body.messageId) || typeof body.status !== "string") {
    return bad();
  }
  if (!["DELIVERED", "EXPIRED", "DELETED", "UNDELIVERABLE", "REJECTED", "SKIPPED", "DISCARDED"].includes(body.status)) {
    return json({ ok: true, ignored: true });
  }
  const failure = `provider_${body.status.toLowerCase()}`;
  const delivered = body.status === "DELIVERED";
  const updated = await supabase.from("notification_events")
    .update(delivered
      ? { status: "delivered", delivered_at: new Date().toISOString(), last_error: null }
      : { status: "failed", last_error: failure })
    .eq("provider_message_id", body.messageId).eq("status", "sent").select("id").maybeSingle();
  if (updated.error) return json({ error: "database_request_failed" }, 503);
  if (updated.data) return json({ ok: true });

  const existing = await supabase.from("notification_events").select("id,status,last_error")
    .eq("provider_message_id", body.messageId).maybeSingle();
  if (existing.error) return json({ error: "database_request_failed" }, 503);
  if (!existing.data) return json({ error: "notification_not_found" }, 404);
  if ((delivered && existing.data.status === "delivered")
    || (!delivered && existing.data.status === "failed" && existing.data.last_error === failure)) {
    return json({ ok: true, already_processed: true });
  }
  return json({ error: "notification_state_conflict" }, 409);
}

// ============================ ADMIN: entity specs ============================

// Status is not editable: it is derived from rentals + open maintenance tickets
// (see lib/mapping.mjs mapConsoles). Retirement is its own action.
const CONSOLE_SPEC = {
  name: { type: "str", min: 1, max: 80 },
  unit_code: { type: "str", min: 2, max: 32 },
  model: { type: "str", min: 2, max: 64 },
  serial_number: { type: "str", min: 2, max: 64 },
  tracker_id: { type: "str", min: 1, max: 120 },
  condition_grade: { type: "enum", allowed: CONSOLE_CONDITIONS },
  last_audit_at: { type: "iso" },
  purchased_at: { type: "iso" },
  notes: { type: "str", min: 1, max: 1000 },
};
const MAINT_SPEC = {
  issue: { type: "str", min: 2, max: 300 },
  status: { type: "enum", allowed: MAINT_STATUSES },
  priority: { type: "enum", allowed: MAINT_PRIORITIES },
  engineer: { type: "str", min: 2, max: 120 },
  cost: { type: "int", min: 0, max: 100000000 },
  notes: { type: "str", min: 1, max: 1000 },
  opened_at: { type: "iso" },
  resolved_at: { type: "iso" },
};
const INCIDENT_SPEC = {
  kind: { type: "enum", allowed: INCIDENT_KINDS },
  severity: { type: "enum", allowed: INCIDENT_SEVERITIES },
  status: { type: "enum", allowed: INCIDENT_STATUSES },
  description: { type: "str", min: 1, max: 1000 },
  claim_amount: { type: "int", min: 0, max: 100000000 },
  resolved_amount: { type: "int", min: 0, max: 100000000 },
  occurred_at: { type: "iso" },
};

// ---- Consoles ----
async function handleAdminConsoles(request, supabase) {
  const status = new URL(request.url).searchParams.get("status");
  if (status && !CONSOLE_STATUSES.includes(status)) return bad();
  const r = await listRows(supabase, "consoles", { order: "unit_code", orderAsc: true });
  if (r.badInput) return bad();
  if (r.failed) return failed();
  const items = await mapConsoles(supabase, r.data);
  return json({ ok: true, items: status ? items.filter((c) => c.status === status) : items });
}
async function handleAdminConsoleCreate(request, supabase) {
  const body = await readJsonBody(request);
  if (!body) return bad();
  const parsed = collectFields(body, CONSOLE_SPEC);
  if (parsed.error) return bad();
  const f = parsed.fields;
  if (!hasRequired(f, ["unit_code", "model", "condition_grade"])) return bad();
  if (!/^[A-Za-z0-9][A-Za-z0-9\- ]{1,31}$/.test(f.unit_code)) return bad();
  const row = {
    id: crypto.randomUUID(), unit_code: f.unit_code, model: f.model, name: f.name ?? null,
    serial_number: f.serial_number ?? null,
    status: "available", condition_grade: f.condition_grade, tracker_id: f.tracker_id ?? null,
    last_audit_at: f.last_audit_at ?? null, purchased_at: f.purchased_at ?? null, notes: f.notes ?? null,
  };
  const { data, error } = await supabase.from("consoles").insert(row).select("*").single();
  if (error) return json({ error: error.code === "23505" ? "duplicate_unit_code" : "database_request_failed" }, error.code === "23505" ? 409 : 503);
  const [item] = await mapConsoles(supabase, [data]);
  return json({ ok: true, item });
}
async function handleAdminConsoleUpdate(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || typeof body.id !== "string" || !UUID_RE.test(body.id)) return bad();
  if (Object.hasOwn(body, "status")) return json({ error: "status_is_derived" }, 400);
  const parsed = collectFields(body, CONSOLE_SPEC);
  if (parsed.error) return bad();
  const fields = parsed.fields;
  delete fields.unit_code; // immutable once issued
  if (Object.keys(fields).length === 0) return bad();
  const { data, error } = await supabase.from("consoles").update(fields).eq("id", body.id).select("*").maybeSingle();
  if (error) return failed();
  if (!data) return json({ error: "not_found" }, 404);
  const [item] = await mapConsoles(supabase, [data]);
  return json({ ok: true, item });
}
async function handleAdminConsoleRetire(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || typeof body.id !== "string" || !UUID_RE.test(body.id) || typeof body.retired !== "boolean") return bad();
  const { data: con, error } = await supabase.from("consoles").select("id,status").eq("id", body.id).maybeSingle();
  if (error) return failed();
  if (!con) return json({ error: "not_found" }, 404);
  if (body.retired && con.status !== "retired") {
    const { data: active, error: rErr } = await supabase.from("rentals").select("id")
      .eq("console_id", body.id).in("status", ["active", "overdue"]).limit(1);
    if (rErr) return failed();
    if (Array.isArray(active) && active.length > 0) return json({ error: "console_in_use" }, 409);
  }
  const { data, error: uErr } = await supabase.from("consoles")
    .update({ status: body.retired ? "retired" : "available" }).eq("id", body.id).select("*").maybeSingle();
  if (uErr) return failed();
  const [item] = await mapConsoles(supabase, [data]);
  return json({ ok: true, item });
}

// Tracker proxy: the provider URL/key live in Supabase secrets, never the
// portal. TRACKER_API_URL may contain {id}; otherwise ?device_id= is appended.
// Expected JSON (either bare or under `data`/`location`): lat/lng + last-seen.
const TRACKER_TIMEOUT_MS = 8000;
async function handleAdminConsoleLocation(request, supabase, env) {
  const id = new URL(request.url).searchParams.get("id");
  if (!id || !UUID_RE.test(id)) return bad();
  const { data: con, error } = await supabase.from("consoles").select("id,unit_code,tracker_id").eq("id", id).maybeSingle();
  if (error) return failed();
  if (!con) return json({ error: "not_found" }, 404);
  const trackerId = typeof con.tracker_id === "string" ? con.tracker_id.trim() : "";
  if (!trackerId) return json({ error: "tracker_not_linked" }, 409);
  const base = String(env("TRACKER_API_URL") ?? "").trim();
  if (!base) return json({ error: "tracker_not_configured" }, 503);
  const url = base.includes("{id}")
    ? base.replaceAll("{id}", encodeURIComponent(trackerId))
    : `${base}${base.includes("?") ? "&" : "?"}device_id=${encodeURIComponent(trackerId)}`;
  const key = String(env("TRACKER_API_KEY") ?? "").trim();
  let res;
  try {
    res = await fetch(url, {
      headers: { accept: "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      signal: AbortSignal.timeout(TRACKER_TIMEOUT_MS),
    });
  } catch {
    return json({ error: "tracker_unreachable" }, 502);
  }
  if (!res.ok) return json({ error: "tracker_unreachable" }, 502);
  let payload;
  try { payload = await res.json(); } catch { return json({ error: "tracker_invalid_response" }, 502); }
  const src = payload && typeof payload === "object" && payload.data && typeof payload.data === "object" ? payload.data : payload;
  const loc = src && typeof src === "object" && src.location && typeof src.location === "object" ? src.location : src;
  const num = (v) => {
    const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : null;
    return Number.isFinite(n) ? n : null;
  };
  const lat = num(loc?.lat ?? loc?.latitude);
  const lng = num(loc?.lng ?? loc?.lon ?? loc?.longitude);
  if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return json({ error: "tracker_invalid_response" }, 502);
  }
  const seen = [src?.last_seen, src?.lastSeen, src?.time, src?.timestamp, src?.updated_at, loc?.last_seen, loc?.timestamp]
    .find((v) => typeof v === "string" && v.trim() !== "");
  return json({
    ok: true,
    location: { lat, lng, last_seen: seen ?? null, tracker_id: trackerId, unit_code: con.unit_code },
  });
}

// ---- Console assets: details, accessories, photos/documents ----
const CONSOLE_ASSET_BUCKET = "console-assets";
const CONSOLE_MEDIA_MIME = {
  photo: ["image/jpeg", "image/png", "image/webp"],
  document: ["image/jpeg", "image/png", "application/pdf"],
};
const CONSOLE_MEDIA_LIMIT = 30;
const ACCESSORY_LIMIT = 40;

async function loadConsoleRow(supabase, id) {
  const { data, error } = await supabase.from("consoles").select("*").eq("id", id).maybeSingle();
  if (error) throw new Error("database_request_failed");
  return data ?? null;
}

async function handleAdminConsoleDetail(request, supabase) {
  const id = new URL(request.url).searchParams.get("id");
  if (!id || !UUID_RE.test(id)) return bad();
  try {
    const con = await loadConsoleRow(supabase, id);
    if (!con) return json({ error: "not_found" }, 404);
    const [accRes, mediaRes] = await Promise.all([
      supabase.from("console_accessories").select("*").eq("console_id", id).order("created_at"),
      supabase.from("console_media").select("*").eq("console_id", id).order("created_at"),
    ]);
    if (accRes.error || mediaRes.error) return failed();
    const [item] = await mapConsoles(supabase, [con]);
    const media = [];
    for (const m of mediaRes.data ?? []) {
      let url = null;
      try {
        const objectName = String(m.storage_path).replace(`${CONSOLE_ASSET_BUCKET}/`, "");
        const { data } = await supabase.storage.from(CONSOLE_ASSET_BUCKET).createSignedUrl(objectName, 300);
        url = data?.signedUrl ?? null;
      } catch { /* leave the row visible without a preview */ }
      media.push({ ...m, url });
    }
    return json({ ok: true, item, accessories: accRes.data ?? [], media });
  } catch { return failed(); }
}

// Replace a unit's accessory list in one shot (the UI edits the whole list).
async function handleAdminConsoleAccessoriesSet(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || typeof body.console_id !== "string" || !UUID_RE.test(body.console_id) || !Array.isArray(body.items)) return bad();
  if (body.items.length > ACCESSORY_LIMIT) return json({ error: "too_many_accessories" }, 400);
  const rows = [];
  const seen = new Set();
  for (const raw of body.items) {
    if (!raw || typeof raw !== "object") return bad();
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (name.length < 1 || name.length > 80) return bad();
    if (seen.has(name.toLowerCase())) return json({ error: "duplicate_accessory" }, 400);
    seen.add(name.toLowerCase());
    const quantity = raw.quantity === undefined ? 1 : Number(raw.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) return bad();
    const notes = raw.notes === undefined || raw.notes === null ? null : String(raw.notes).trim();
    if (notes !== null && notes.length > 300) return bad();
    rows.push({ id: crypto.randomUUID(), console_id: body.console_id, name, quantity, notes: notes || null });
  }
  try {
    const con = await loadConsoleRow(supabase, body.console_id);
    if (!con) return json({ error: "not_found" }, 404);
    const del = await supabase.from("console_accessories").delete().eq("console_id", body.console_id);
    if (del.error) return failed();
    for (const row of rows) {
      const { error } = await supabase.from("console_accessories").insert(row);
      if (error) return failed();
    }
    const { data, error } = await supabase.from("console_accessories").select("*").eq("console_id", body.console_id).order("created_at");
    if (error) return failed();
    return json({ ok: true, items: data ?? [] });
  } catch { return failed(); }
}

async function consoleMediaCount(supabase, consoleId) {
  const { count, error } = await supabase.from("console_media").select("id", { count: "exact" }).eq("console_id", consoleId).limit(1);
  if (error || !Number.isSafeInteger(count)) throw new Error("count_unavailable");
  return count;
}

async function handleAdminConsoleMediaUploadUrl(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || typeof body.console_id !== "string" || !UUID_RE.test(body.console_id)) return bad();
  const kind = body.kind;
  const mime = body.mime_type;
  if (!Object.hasOwn(CONSOLE_MEDIA_MIME, kind)) return bad();
  if (typeof mime !== "string" || !CONSOLE_MEDIA_MIME[kind].includes(mime)) return bad();
  try {
    const con = await loadConsoleRow(supabase, body.console_id);
    if (!con) return json({ error: "not_found" }, 404);
    if (await consoleMediaCount(supabase, body.console_id) >= CONSOLE_MEDIA_LIMIT) {
      return json({ error: "media_limit_reached" }, 409);
    }
    const objectName = `${body.console_id}/${crypto.randomUUID()}`;
    const { data, error } = await supabase.storage.from(CONSOLE_ASSET_BUCKET).createSignedUploadUrl(objectName);
    if (error || !data) return json({ error: "storage_unavailable" }, 503);
    return json({
      ok: true,
      bucket: CONSOLE_ASSET_BUCKET,
      path: objectName,
      storage_path: `${CONSOLE_ASSET_BUCKET}/${objectName}`,
      token: data.token,
      upload_url: data.signedUrl,
      kind,
      mime_type: mime,
    });
  } catch { return failed(); }
}

async function handleAdminConsoleMediaRegister(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || typeof body.console_id !== "string" || !UUID_RE.test(body.console_id)) return bad();
  const kind = body.kind;
  if (!Object.hasOwn(CONSOLE_MEDIA_MIME, kind)) return bad();
  const prefix = `${CONSOLE_ASSET_BUCKET}/${body.console_id}/`;
  const path = body.storage_path;
  if (typeof path !== "string" || !path.startsWith(prefix) || path.length > prefix.length + 64
      || path.slice(prefix.length).includes("/")) return bad();
  const mime = body.mime_type;
  if (mime != null && (typeof mime !== "string" || !CONSOLE_MEDIA_MIME[kind].includes(mime))) return bad();
  const size = body.size_bytes;
  if (size != null && (!Number.isInteger(size) || size < 0 || size > 10485760)) return bad();
  const fileName = typeof body.file_name === "string" && body.file_name.trim() ? body.file_name.trim().slice(0, 200) : null;
  const label = typeof body.label === "string" && body.label.trim()
    ? body.label.trim().slice(0, 120)
    : kind === "document" ? fileName : null;
  try {
    const con = await loadConsoleRow(supabase, body.console_id);
    if (!con) return json({ error: "not_found" }, 404);
    if (await consoleMediaCount(supabase, body.console_id) >= CONSOLE_MEDIA_LIMIT) {
      return json({ error: "media_limit_reached" }, 409);
    }
    const { data, error } = await supabase.from("console_media").insert({
      id: crypto.randomUUID(), console_id: body.console_id, kind, label,
      storage_path: path, file_name: fileName, mime_type: mime ?? null,
      size_bytes: size ?? null, uploaded_by: "admin",
    }).select("*").single();
    if (error) return json({ error: error.code === "23505" ? "duplicate_media" : "database_request_failed" }, error.code === "23505" ? 409 : 503);
    return json({ ok: true, item: data });
  } catch { return failed(); }
}

async function handleAdminConsoleMediaRemove(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || typeof body.media_id !== "string" || !UUID_RE.test(body.media_id)) return bad();
  try {
    const { data: row, error } = await supabase.from("console_media").select("*").eq("id", body.media_id).maybeSingle();
    if (error) return failed();
    if (!row) return json({ error: "not_found" }, 404);
    const del = await supabase.from("console_media").delete().eq("id", row.id);
    if (del.error) return failed();
    try {
      const objectName = String(row.storage_path).replace(`${CONSOLE_ASSET_BUCKET}/`, "");
      await supabase.storage.from(CONSOLE_ASSET_BUCKET).remove([objectName]);
    } catch { /* an orphaned object is harmless */ }
    return json({ ok: true, removed: row.id });
  } catch { return failed(); }
}

// ---- Maintenance ----
async function handleAdminMaintenance(request, supabase) {
  const p = new URL(request.url).searchParams;
  const consoleId = p.get("console_id");
  if (consoleId && !UUID_RE.test(consoleId)) return bad();
  const r = await listRows(supabase, "maintenance", { order: "opened_at", filters: { status: p.get("status"), console_id: consoleId }, guards: { status: MAINT_STATUSES } });
  if (r.badInput) return bad();
  if (r.failed) return failed();
  return json({ ok: true, items: await mapMaintenance(supabase, r.data) });
}
async function handleAdminMaintenanceCreate(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || typeof body.console_id !== "string" || !UUID_RE.test(body.console_id)) return bad();
  const parsed = collectFields(body, MAINT_SPEC);
  if (parsed.error) return bad();
  const f = parsed.fields;
  if (!hasRequired(f, ["issue", "status", "priority"])) return bad();
  const { data: con, error: conErr } = await supabase.from("consoles").select("id,unit_code").eq("id", body.console_id).maybeSingle();
  if (conErr) return failed();
  if (!con) return json({ error: "console_not_found" }, 400);
  const row = {
    id: crypto.randomUUID(), console_id: body.console_id, issue: f.issue, status: f.status, priority: f.priority,
    engineer: f.engineer ?? null, cost: Number.isInteger(f.cost) ? f.cost : null, notes: f.notes ?? null,
    opened_at: f.opened_at ?? new Date().toISOString(), resolved_at: f.resolved_at ?? null,
  };
  const { data, error } = await supabase.from("maintenance").insert(row).select("*").single();
  if (error) return failed();
  const [item] = await mapMaintenance(supabase, [data]);
  return json({ ok: true, item });
}
async function handleAdminMaintenanceUpdate(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || typeof body.id !== "string" || !UUID_RE.test(body.id)) return bad();
  const parsed = collectFields(body, MAINT_SPEC);
  if (parsed.error) return bad();
  const fields = parsed.fields;
  if (Object.keys(fields).length === 0) return bad();
  const { data, error } = await supabase.from("maintenance").update(fields).eq("id", body.id).select("*").maybeSingle();
  if (error) return failed();
  if (!data) return json({ error: "not_found" }, 404);
  const [item] = await mapMaintenance(supabase, [data]);
  return json({ ok: true, item });
}

// ---- Transactions (append-only payments ledger) ----
async function handleAdminTransactions(request, supabase) {
  const p = new URL(request.url).searchParams;
  const r = await listRows(supabase, "payments", {
    order: "occurred_at", filters: { status: p.get("status"), kind: p.get("kind"), method: p.get("method") },
    guards: { status: TXN_STATUSES, kind: TXN_KINDS, method: TXN_METHODS },
  });
  if (r.badInput) return bad();
  if (r.failed) return failed();
  return json({ ok: true, items: await mapTransactions(supabase, r.data) });
}

// Resolve the customer for a ledger/incident entry from explicit id, booking, or phone.
async function resolveCustomerId(supabase, body) {
  if (typeof body.customer_id === "string" && UUID_RE.test(body.customer_id)) return body.customer_id;
  if (typeof body.booking_id === "string" && UUID_RE.test(body.booking_id)) {
    const { data } = await supabase.from("bookings").select("customer_id").eq("id", body.booking_id).maybeSingle();
    if (data?.customer_id) return data.customer_id;
  }
  const phone = normalizePhone(body.customer_phone);
  if (phone) {
    const { data } = await supabase.from("customers").select("id,auth_user_id").eq("phone", phone).order("created_at", { ascending: true });
    const hit = (data ?? [])[0];
    if (hit) return hit.id;
  }
  return null;
}

async function handleAdminTransactionCreate(request, supabase) {
  const body = await readJsonBody(request);
  if (!body) return bad();
  const customerId = await resolveCustomerId(supabase, body);
  if (!customerId) return json({ error: "customer_required", status: 400 });
  const bk = optUuid(body.booking_id);
  if (bk.invalid) return bad();
  const rl = optUuid(body.rental_id);
  if (rl.invalid) return bad();
  // A late-fee receipt linked to a rental always goes through the full-settlement
  // path so the amount is server-derived and only one settled row can exist.
  if (body.kind === "late_fee" && rl.value) {
    const feeRes = await settleLateFee(supabase, {
      rental_id: rl.value,
      method: body.method ?? "mpesa",
      external_reference: typeof body.external_reference === "string" ? body.external_reference.slice(0, 200) : null,
      notes: typeof body.notes === "string" ? body.notes.slice(0, 1000) : null,
    });
    if (feeRes.error) return json({ error: feeRes.error }, feeRes.status);
    const [item] = await mapTransactions(supabase, [feeRes.item]);
    return json({ ok: true, item, paid: feeRes.paid });
  }
  const occurred = optIso(body.occurred_at);
  if (occurred.invalid) return bad();
  const res = await appendPayment(supabase, {
    customer_id: customerId,
    booking_id: bk.value,
    rental_id: rl.value,
    amount: body.amount,
    kind: body.kind,
    method: body.method,
    status: body.status ?? "settled",
    external_reference: typeof body.external_reference === "string" ? body.external_reference.slice(0, 200) : null,
    notes: typeof body.notes === "string" ? body.notes.slice(0, 1000) : null,
    occurred_at: occurred.value ?? undefined,
    recorded_by: "admin",
  });
  if (res.error) return json({ error: res.error }, res.status);
  const [item] = await mapTransactions(supabase, [res.row]);
  return json({ ok: true, item });
}

// CONTRACT CHANGE (README §7.3): payments is append-only, so an "update" appends a
// correcting/reversing entry instead of editing the original row.
async function handleAdminTransactionUpdate(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || typeof body.id !== "string" || !UUID_RE.test(body.id)) return bad();
  const { data: original, error } = await supabase.from("payments").select("*").eq("id", body.id).maybeSingle();
  if (error) return failed();
  if (!original) return json({ error: "not_found" }, 404);
  const amount = body.amount !== undefined ? Number(body.amount) : -original.amount;
  const kind = body.kind ?? (amount < 0 ? "refund" : "adjustment");
  const occurred = optIso(body.occurred_at);
  if (occurred.invalid) return bad();
  const res = await appendPayment(supabase, {
    customer_id: original.customer_id,
    booking_id: original.booking_id,
    rental_id: original.rental_id,
    amount,
    kind,
    method: body.method ?? original.method,
    status: body.status ?? "settled",
    external_reference: original.ref,
    notes: typeof body.notes === "string" ? body.notes.slice(0, 1000) : `Correction of ${original.ref}`,
    occurred_at: occurred.value ?? undefined,
    recorded_by: "admin",
  });
  if (res.error) return json({ error: res.error }, res.status);
  const [item] = await mapTransactions(supabase, [res.row]);
  return json({ ok: true, item, reversed_ref: original.ref, appended: true });
}

async function handleAdminRefund(request, supabase) {
  const body = await readJsonBody(request);
  if (!body) return bad();
  const customerId = await resolveCustomerId(supabase, body);
  if (!customerId) return json({ error: "customer_required", status: 400 });
  const amount = Number(body.amount);
  if (!Number.isInteger(amount) || amount <= 0) return bad(); // refund given as positive magnitude
  const bk = optUuid(body.booking_id);
  if (bk.invalid) return bad();
  const res = await appendPayment(supabase, {
    customer_id: customerId, booking_id: bk.value, rental_id: optUuid(body.rental_id).value,
    amount: -amount, kind: "refund", method: body.method ?? "mpesa", status: "settled",
    notes: typeof body.notes === "string" ? body.notes.slice(0, 1000) : null, recorded_by: "admin",
  });
  if (res.error) return json({ error: res.error }, res.status);
  const [item] = await mapTransactions(supabase, [res.row]);
  return json({ ok: true, item });
}

// ---- Incidents ----
async function handleAdminIncidents(request, supabase) {
  const p = new URL(request.url).searchParams;
  const r = await listRows(supabase, "incidents", {
    order: "occurred_at", filters: { status: p.get("status"), severity: p.get("severity"), kind: p.get("kind") },
    guards: { status: INCIDENT_STATUSES, severity: INCIDENT_SEVERITIES, kind: INCIDENT_KINDS },
  });
  if (r.badInput) return bad();
  if (r.failed) return failed();
  return json({ ok: true, items: await mapIncidents(supabase, r.data) });
}
async function handleAdminIncidentCreate(request, supabase) {
  const body = await readJsonBody(request);
  if (!body) return bad();
  const bk = optUuid(body.booking_id);
  if (bk.invalid) return bad();
  const con = optUuid(body.console_id);
  if (con.invalid) return bad();
  const rl = optUuid(body.rental_id);
  if (rl.invalid) return bad();
  const parsed = collectFields(body, INCIDENT_SPEC);
  if (parsed.error) return bad();
  const f = parsed.fields;
  if (!hasRequired(f, ["kind", "severity", "status"])) return bad();
  const customerId = await resolveCustomerId(supabase, body);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const row = {
      id: crypto.randomUUID(), ref: makeIncidentRef(), customer_id: customerId,
      booking_id: bk.value, rental_id: rl.value, console_id: con.value,
      kind: f.kind, severity: f.severity, status: f.status, description: f.description ?? null,
      claim_amount: Number.isInteger(f.claim_amount) ? f.claim_amount : null,
      resolved_amount: Number.isInteger(f.resolved_amount) ? f.resolved_amount : null,
      occurred_at: f.occurred_at ?? new Date().toISOString(),
    };
    const { data, error } = await supabase.from("incidents").insert(row).select("*").single();
    if (!error && data) {
      const [item] = await mapIncidents(supabase, [data]);
      return json({ ok: true, item });
    }
    if (!error || error.code !== "23505") return failed();
  }
  return failed();
}
async function handleAdminIncidentUpdate(request, supabase) {
  const body = await readJsonBody(request);
  if (!body || typeof body.id !== "string" || !UUID_RE.test(body.id)) return bad();
  const parsed = collectFields(body, INCIDENT_SPEC);
  if (parsed.error) return bad();
  const fields = parsed.fields;
  const bk = optUuid(body.booking_id);
  if (bk.invalid) return bad();
  if (body.booking_id !== undefined) fields.booking_id = bk.value;
  const con = optUuid(body.console_id);
  if (con.invalid) return bad();
  if (body.console_id !== undefined) fields.console_id = con.value;
  const rl = optUuid(body.rental_id);
  if (rl.invalid) return bad();
  if (body.rental_id !== undefined) fields.rental_id = rl.value;
  if (body.customer_id !== undefined) {
    const cu = optUuid(body.customer_id);
    if (cu.invalid) return bad();
    fields.customer_id = cu.value;
  }
  if (Object.keys(fields).length === 0) return bad();
  const { data, error } = await supabase.from("incidents").update(fields).eq("id", body.id).select("*").maybeSingle();
  if (error) return failed();
  if (!data) return json({ error: "not_found" }, 404);
  const [item] = await mapIncidents(supabase, [data]);
  return json({ ok: true, item });
}

// ============================ ADMIN: KYC ============================

async function handleAdminKyc(request, supabase) {
  const p = new URL(request.url).searchParams;
  const status = p.get("status");
  if (status && !KYC_DOC_STATUSES.includes(status)) return bad();
  const customerId = p.get("customer_id");
  if (customerId && !UUID_RE.test(customerId)) return bad();
  const r = await listRows(supabase, "kyc_documents", { order: "created_at", filters: { verification_status: status, customer_id: customerId }, limit: 500 });
  if (r.badInput) return bad();
  if (r.failed) return failed();
  return json({ ok: true, items: await listKycDocuments(supabase, r.data) });
}
async function handleAdminKycVerify(request, supabase) {
  const body = await readJsonBody(request);
  if (!body) return bad();
  try {
    const res = await adminVerifyKyc(supabase, { ...body, verified_by: "admin" });
    return res.error ? json({ error: res.error }, res.status) : json(res);
  } catch {
    return failed();
  }
}
async function handleAdminKycUrl(request, supabase) {
  const p = new URL(request.url).searchParams;
  const documentId = p.get("document_id");
  if (!documentId || !UUID_RE.test(documentId)) return bad();
  try {
    const res = await adminKycDownloadUrl(supabase, documentId);
    return res.error ? json({ error: res.error }, res.status) : json(res);
  } catch {
    return failed();
  }
}

// ============================ ROUTER ============================

const CUSTOMER_GET = {
  my_bookings: handleMyBookings,
  auth_me: handleAuthMe,
  my_rentals: handleMyRentals,
  my_payments: handleMyPayments,
};
const CUSTOMER_POST = {
  create_booking: handleCreateBooking,
  booking_payment_complete: handleBookingPaymentComplete,
  track_booking: handleTrackBooking,
  register_customer: handleRegisterCustomer,
  update_rental_profile: handleUpdateRentalProfile,
  link_guest: handleLinkGuest,
  otp_start: handleOtpStart,
  otp_verify: handleOtpVerify,
  claim_guest_history: handleClaimGuestHistory,
  kyc_submit: handleSubmitKyc,
  kyc_upload_url: handleKycUploadUrl,
  kyc_register: handleKycRegister,
  rental_extension_quote: handleRentalExtensionQuote,
  request_rental_extension: handleRequestRentalExtension,
  tracker_status: handleTrackerStatus,
  tracker_quote: handleTrackerQuote,
  tracker_request_extension: handleTrackerRequestExtension,
};
const ADMIN_GET = {
  admin_bookings: handleAdminBookings,
  admin_stats: handleAdminStats,
  admin_customers: handleAdminCustomers,
  admin_credit_events: handleAdminCreditEvents,
  admin_links: handleAdminLinks,
  admin_rentals: handleAdminRentals,
  admin_extension_requests: handleAdminExtensionRequests,
  admin_tracking_link: handleAdminTrackingLink,
  admin_consoles: handleAdminConsoles,
  admin_console_detail: handleAdminConsoleDetail,
  admin_console_location: handleAdminConsoleLocation,
  admin_maintenance: handleAdminMaintenance,
  admin_transactions: handleAdminTransactions,
  admin_incidents: handleAdminIncidents,
  admin_kyc: handleAdminKyc,
  admin_kyc_url: handleAdminKycUrl,
  admin_totp_status: handleAdminTotpStatus,
};
const ADMIN_POST = {
  admin_booking_update: handleAdminBookingUpdate,
  admin_customer_update: handleAdminCustomerUpdate,
  admin_link_approve: handleAdminLinkApprove,
  admin_link_reject: handleAdminLinkReject,
  admin_link_resolve: handleAdminLinkResolve,
  admin_booking_confirm: handleAdminBookingConfirm,
  admin_rental_activate: handleAdminRentalActivate,
  admin_rental_return: handleAdminRentalReturn,
  admin_rental_settle_late_fee: handleAdminRentalSettleLateFee,
  admin_rental_extend: handleAdminRentalExtend,
  admin_extension_decline: handleAdminExtensionDecline,
  admin_tracking_revoke: handleAdminTrackingRevoke,
  admin_tracking_reissue: handleAdminTrackingReissue,
  admin_notifications_retry: handleAdminNotificationsRetry,
  admin_console_create: handleAdminConsoleCreate,
  admin_console_update: handleAdminConsoleUpdate,
  admin_console_retire: handleAdminConsoleRetire,
  admin_console_accessories_set: handleAdminConsoleAccessoriesSet,
  admin_console_media_upload_url: handleAdminConsoleMediaUploadUrl,
  admin_console_media_register: handleAdminConsoleMediaRegister,
  admin_console_media_remove: handleAdminConsoleMediaRemove,
  admin_maintenance_create: handleAdminMaintenanceCreate,
  admin_maintenance_update: handleAdminMaintenanceUpdate,
  admin_transaction_create: handleAdminTransactionCreate,
  admin_transaction_update: handleAdminTransactionUpdate,
  admin_refund: handleAdminRefund,
  admin_incident_create: handleAdminIncidentCreate,
  admin_incident_update: handleAdminIncidentUpdate,
  admin_kyc_verify: handleAdminKycVerify,
  admin_totp_setup: handleAdminTotpSetup,
  admin_totp_verify: handleAdminTotpVerify,
};

async function dispatch({ request, supabase, env }) {
  if (request.method === "OPTIONS") return preflight();
  const action = new URL(request.url).searchParams.get("action");
  try {
    if (action === "nextsms_webhook") {
      if (request.method === "POST") return await handleNextSmsWebhook(request, supabase, env);
      return json({ error: "method_not_allowed" }, 405);
    }
    if (action === "dispatch_notifications") {
      if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
      const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");
      const auth = request.headers.get("authorization") ?? "";
      const viaService = typeof serviceKey === "string" && serviceKey.length > 0
        && safeEqual(auth, `Bearer ${serviceKey}`);
      if (!viaService) {
        const denied = await requireAdmin(request, env);
        if (denied) return denied;
      }
      return await handleDispatchNotifications(request, supabase, env);
    }
    if (Object.hasOwn(CUSTOMER_GET, action)) {
      if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
      return await CUSTOMER_GET[action](request, supabase, env);
    }
    if (Object.hasOwn(CUSTOMER_POST, action)) {
      if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
      return await CUSTOMER_POST[action](request, supabase, env);
    }
    if (action === "admin_login") {
      if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
      return await handleAdminLogin(request, env);
    }
    if (action === "admin_recover") {
      if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
      return await handleAdminRecover(request, env, supabase);
    }
    if (typeof action === "string" && action.startsWith("admin_")) {
      const denied = await requireAdmin(request, env);
      if (denied) return denied;
      if (Object.hasOwn(ADMIN_GET, action)) {
        if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
        return await ADMIN_GET[action](request, supabase, env);
      }
      if (Object.hasOwn(ADMIN_POST, action)) {
        if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
        return await ADMIN_POST[action](request, supabase, env);
      }
    }
    return json({ error: "not_found" }, 404);
  } catch {
    return failed();
  }
}

export async function handleApi(ctx) {
  const response = await dispatch(ctx);
  for (const [name, value] of Object.entries(corsOriginHeaders(ctx.request, ctx.env))) {
    response.headers.set(name, value);
  }
  return response;
}