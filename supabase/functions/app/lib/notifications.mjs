// Lifecycle notifications: outbox -> NextSMS Internet SMS.
// Events are created by DB triggers/cron (transactionally). This module only
// drains them, re-validating the rental state first so a stale reminder can
// never be sent after an extension or return. Missing SMS configuration leaves
// events pending with backoff; it never marks them sent.
import { sendNextSms } from "./nextsms.mjs";
import { ensureTrackerLink, supportUrl } from "./tracker.mjs";
import { buildAccountNoticeMessage, buildEmergencyContactMessage } from "./notify.mjs";

const MAX_ATTEMPTS = 5;
const SEND_LIMIT = 20;
const PROCESSING_LEASE_MS = 15 * 60000;
const PACKAGE_LABEL = { starter: "Starter", weekend: "Weekend", night: "Night" };

function envVal(env, name) {
  return typeof env === "function" ? env(name) : env?.[name];
}

function fmtEat(iso, opts) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Dar_es_Salaam", ...opts }).format(d);
}

const fmtDay = (iso) => fmtEat(iso, { weekday: "short", day: "numeric", month: "short" });
const fmtTime = (iso) => fmtEat(iso, { hour: "2-digit", minute: "2-digit", hour12: false });
const fmtStamp = (iso) => `${fmtDay(iso)} ${fmtTime(iso)}`;
const fmtTZS = (n) => `TSh ${new Intl.NumberFormat("en-US").format(Math.round(Number(n) || 0))}`;

function portalLink(env) {
  const raw = envVal(env, "PORTAL_URL");
  return typeof raw === "string" && raw.trim() ? raw.trim() : "https://www.primegames.co.tz/portal/";
}

function messageText(ev, ctx) {
  if (ev.kind === "emergency_contact") {
    return buildEmergencyContactMessage({
      customerName: ev.payload?.customer_name || ctx.customer?.full_name,
      ref: ctx.booking?.ref,
      startDate: ctx.booking?.start_date,
      businessPhone: "255 750 389 393",
    });
  }
  if (ev.kind === "account_notice") return buildAccountNoticeMessage();
  const name = ctx.customer?.full_name || "Customer";
  const ref = ctx.booking?.ref || "—";
  const link = ctx.link;
  const due = ev.payload?.due_at || ctx.rental?.expected_return_at;
  if (ev.kind === "booking_confirmed") {
    const start = ctx.booking ? `${ctx.booking.start_date}T${ctx.booking.start_time}:00+03:00` : null;
    return [
      "PRIME GAMES",
      `Hi ${name}. Booking ${ref} confirmed.`,
      `${PACKAGE_LABEL[ctx.booking?.package_key] ?? "PS5 rental"}: ${start ? fmtDay(start) : "—"} at ${start ? fmtTime(start) : "—"}.`,
      `Total: ${fmtTZS(ctx.booking?.total ?? 0)}.`,
      `Console: ${ctx.unitCode || "assigned at handover"}.`,
      `Track: ${link}`,
    ].join("\n");
  }
  const phrase = {
    rental_started: "started — timer running",
    reminder_24h: "due within 24 hours",
    reminder_1h: "due in 1 hour",
    due: "due now",
    overdue: "overdue — late fee accruing",
    extension_confirmed: "extended",
    extension_declined: "extension declined",
    rental_returned: "returned — thank you",
  }[ev.kind] ?? ev.kind;
  const returned = ev.kind === "rental_returned";
  const stamp = returned ? fmtStamp(ev.payload?.returned_at || new Date().toISOString()) : fmtStamp(due);
  return [
    "PRIME GAMES",
    `Hi ${name}. Rental ${ref}: ${phrase}.`,
    `${returned ? "Returned" : "Due"}: ${stamp}.`,
    `Track: ${link}`,
  ].join("\n");
}

function isStale(ev, rental, booking) {
  if (["emergency_contact", "account_notice"].includes(ev.kind)) {
    return booking?.status === "cancelled" ? "booking_cancelled" : null;
  }
  if (!rental) return "rental_missing";
  const payloadDue = ev.payload?.due_at;
  const dueMatches = payloadDue && rental.expected_return_at
    && Date.parse(payloadDue) === Date.parse(rental.expected_return_at);
  if (ev.kind === "booking_confirmed") {
    return booking?.status === "cancelled" ? "booking_cancelled" : null;
  }
  if (ev.kind === "rental_returned") {
    return rental.status === "returned" ? null : "not_returned";
  }
  if (["reminder_24h", "reminder_1h", "due", "overdue", "rental_started"].includes(ev.kind)) {
    if (!["active", "overdue"].includes(rental.status)) return "rental_closed";
    return dueMatches ? null : "due_changed";
  }
  if (ev.kind === "extension_confirmed" || ev.kind === "extension_declined") {
    return dueMatches ? null : "due_changed";
  }
  return null;
}

function backoffIso(attempts) {
  const minutes = Math.min(60, Math.max(2, 2 ** Math.max(1, attempts)));
  return new Date(Date.now() + minutes * 60000).toISOString();
}

async function finishClaim(supabase, ev, fields, outcome) {
  const { data, error } = await supabase.from("notification_events").update(fields)
    .eq("id", ev.id).eq("status", "processing").eq("claim_token", ev.claim_token)
    .select("id").maybeSingle();
  if (error) throw new Error("database_request_failed");
  return { outcome: data ? outcome : "skipped" };
}

async function releasePending(supabase, ev, error) {
  const attempts = Number(ev.attempts ?? 0);
  const failed = attempts >= MAX_ATTEMPTS;
  return finishClaim(supabase, ev, {
    status: failed ? "failed" : "pending",
    next_attempt_at: backoffIso(attempts),
    last_error: String(error ?? "dispatcher_error").slice(0, 500),
  }, failed ? "failed" : "pending");
}

async function dispatchOne(supabase, env, ev) {
  const claimToken = crypto.randomUUID();
  const claim = await supabase.from("notification_events")
    .update({
      status: "processing", claim_token: claimToken,
      attempts: Number(ev.attempts ?? 0) + 1, updated_at: new Date().toISOString(),
    }).eq("id", ev.id).eq("status", "pending")
    .select("*").maybeSingle();
  if (claim.error) throw new Error("database_request_failed");
  if (!claim.data) return { outcome: "skipped" };
  const claimed = claim.data;

  const [rentalResult, bookingResult, customerResult] = await Promise.all([
    ev.rental_id
      ? supabase.from("rentals").select("*").eq("id", ev.rental_id).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    supabase.from("bookings").select("*").eq("id", ev.booking_id).maybeSingle(),
    supabase.from("customers").select("*").eq("id", ev.customer_id).maybeSingle(),
  ]);
  if (rentalResult.error || bookingResult.error || customerResult.error) {
    return releasePending(supabase, claimed, "database_request_failed");
  }
  const rental = rentalResult.data;
  const booking = bookingResult.data;
  const customer = customerResult.data;

  const stale = isStale(claimed, rental, booking);
  if (stale) return finishClaim(supabase, claimed, { status: "stale", last_error: `stale:${stale}` }, "stale");
  if (!booking) return finishClaim(supabase, claimed, { status: "failed", last_error: "booking_missing" }, "failed");
  if (!customer) return finishClaim(supabase, claimed, { status: "failed", last_error: "customer_missing" }, "failed");
  const phone = claimed.phone || customer.phone;
  if (!phone) return finishClaim(supabase, claimed, { status: "failed", last_error: "no_phone" }, "failed");

  let unitCode = null;
  if (rental?.console_id) {
    const { data: consoleRow, error } = await supabase.from("consoles").select("unit_code").eq("id", rental.console_id).maybeSingle();
    if (error) return releasePending(supabase, claimed, "database_request_failed");
    unitCode = consoleRow?.unit_code ?? null;
  }

  let link = portalLink(env);
  if (claimed.rental_id && !customer.auth_user_id) {
    try {
      const tracker = await ensureTrackerLink(supabase, env, {
        rentalId: claimed.rental_id, customerId: claimed.customer_id, rental,
      });
      link = tracker.url || supportUrl(env);
    } catch {
      return releasePending(supabase, claimed, "tracker_not_configured");
    }
  }

  const message = messageText(claimed, { customer, booking, rental, unitCode, link });
  const res = await sendNextSms(env, phone, message, `pg-${claimed.id}`);
  if (res.sent) {
    const now = new Date().toISOString();
    return finishClaim(supabase, claimed, {
      status: res.delivered ? "delivered" : "sent", sent_at: now,
      delivered_at: res.delivered ? now : null,
      provider_message_id: res.messageId ?? null, last_error: null,
    }, res.delivered ? "delivered" : "sent");
  }
  if (res.error === "not_configured") return releasePending(supabase, claimed, "not_configured");
  if (res.uncertain) {
    return finishClaim(supabase, claimed, {
      status: "failed", last_error: `provider_uncertain:${res.error ?? "send_failed"}`,
    }, "failed");
  }
  if (res.retryable) return releasePending(supabase, claimed, res.error);
  return finishClaim(supabase, claimed, {
    status: "failed", last_error: `${res.error}:${res.provider_status ?? "?"}`,
  }, "failed");
}

async function recoverProcessing(supabase) {
  const cutoff = new Date(Date.now() - PROCESSING_LEASE_MS).toISOString();
  const { data, error } = await supabase.from("notification_events")
    .select("*").eq("status", "processing").lt("updated_at", cutoff)
    .order("updated_at", { ascending: true }).limit(200);
  if (error || !Array.isArray(data)) throw new Error("database_request_failed");
  let recovered = 0;
  for (const ev of data) {
    const failed = Number(ev.attempts ?? 0) >= MAX_ATTEMPTS;
    const { data: row, error: updateError } = await supabase.from("notification_events")
      .update({
        status: failed ? "failed" : "pending",
        next_attempt_at: new Date().toISOString(), last_error: "processing_timeout",
      })
      .eq("id", ev.id).eq("status", "processing").eq("claim_token", ev.claim_token)
      .select("id").maybeSingle();
    if (updateError) throw new Error("database_request_failed");
    if (row) recovered += 1;
  }
  return recovered;
}

export async function dispatchNotifications(supabase, env, { limit = SEND_LIMIT } = {}) {
  const recovered = await recoverProcessing(supabase);
  const now = new Date().toISOString();
  const { data, error } = await supabase.from("notification_events")
    .select("*").eq("status", "pending").lte("next_attempt_at", now)
    .order("created_at", { ascending: true }).limit(limit);
  if (error || !Array.isArray(data)) throw new Error("database_request_failed");

  const counts = { processed: 0, sent: 0, delivered: 0, pending: 0, failed: 0, stale: 0, skipped: 0, errors: 0, recovered };
  for (const ev of data) {
    counts.processed += 1;
    let outcome = "skipped";
    try {
      outcome = (await dispatchOne(supabase, env, ev)).outcome;
    } catch {
      outcome = "errors";
    }
    counts[outcome] = (counts[outcome] ?? 0) + 1;
  }
  return counts;
}

// Only failed/stale events are manually requeueable. Sent/delivered events are
// never replayed, and fresh processing claims are left to the lease recovery.
export async function retryNotifications(supabase, env, { eventId = null, rentalId = null } = {}) {
  let rows = [];
  if (eventId) {
    const { data, error } = await supabase.from("notification_events").select("*").eq("id", eventId).limit(1);
    if (error || !Array.isArray(data)) throw new Error("database_request_failed");
    rows = data.filter((e) => ["failed", "stale"].includes(e.status));
  } else if (rentalId) {
    const { data, error } = await supabase.from("notification_events").select("*").eq("rental_id", rentalId).limit(200);
    if (error || !Array.isArray(data)) throw new Error("database_request_failed");
    rows = data.filter((e) => ["failed", "stale"].includes(e.status));
  } else {
    return { reset: 0, ...(await dispatchNotifications(supabase, env)) };
  }
  let reset = 0;
  for (const ev of rows) {
    const { data, error } = await supabase.from("notification_events").update({
      status: "pending", attempts: 0, next_attempt_at: new Date().toISOString(), last_error: null, claim_token: null,
    }).eq("id", ev.id).in("status", ["failed", "stale"]).select("id").maybeSingle();
    if (error) throw new Error("database_request_failed");
    if (data) reset += 1;
  }
  return { reset, ...(await dispatchNotifications(supabase, env)) };
}

// Attach pending extension request, latest notification and tracker state to
// mapped rentals for the admin/customer tables. Read-only and best-effort.
export async function decorateRentals(supabase, rentals) {
  if (!Array.isArray(rentals) || rentals.length === 0) return rentals;
  const ids = rentals.map((r) => r.id);
  try {
    const [{ data: requests }, { data: events }, { data: customers }, { data: links }] = await Promise.all([
      supabase.from("extension_requests").select("*").in("rental_id", ids).eq("status", "pending")
        .gt("current_due_at", new Date().toISOString()),
      supabase.from("notification_events").select("rental_id,kind,status,created_at,last_error")
        .in("rental_id", ids).order("created_at", { ascending: false }).limit(300),
      supabase.from("customers").select("id,auth_user_id").in("id", [...new Set(rentals.map((r) => r.customer_id).filter(Boolean))]),
      supabase.from("guest_tracking_links").select("rental_id,expires_at,revoked_at").in("rental_id", ids),
    ]);
    const reqMap = new Map((requests ?? []).map((r) => [r.rental_id, r]));
    const eventMap = new Map();
    for (const ev of events ?? []) if (!eventMap.has(ev.rental_id)) eventMap.set(ev.rental_id, ev);
    const guestMap = new Map((customers ?? []).map((c) => [c.id, c.auth_user_id == null]));
    const linkMap = new Map((links ?? []).map((l) => [l.rental_id, l]));
    return rentals.map((r) => {
      const link = linkMap.get(r.id);
      return {
        ...r,
        is_guest: guestMap.get(r.customer_id) ?? false,
        extension_request: reqMap.get(r.id) ?? null,
        last_notification: eventMap.get(r.id) ?? null,
        tracker_active: Boolean(link && !link.revoked_at && Date.parse(link.expires_at) > Date.now()),
      };
    });
  } catch {
    return rentals;
  }
}
