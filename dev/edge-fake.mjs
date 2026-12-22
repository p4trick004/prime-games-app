// In-memory fake of the Phase 3 Supabase schema for LOCAL testing only.
// Emulates the constraints/triggers/RPCs the Edge Function relies on:
//   * append-only payments (deny_mutation)
//   * rentals handover credit gate (assert_credit_available) + one-active-console
//   * customers non-premium-no-credit CHECK + unique auth_user_id + audit triggers
//   * unique refs/unit_code/storage_path, link_customer_auth verified-only semantics
//   * customer_outstanding() derivation
// NOT part of the deployment package. Never connects to a real database.

const now = () => new Date().toISOString();

const TABLES = [
  "customers", "customer_links", "customer_contact_history", "customer_credit_events",
  "bookings", "booking_games", "rentals", "payments", "consoles", "games",
  "maintenance", "incidents", "kyc_documents", "kyc_audit", "profiles",
  "admin_settings", "console_accessories", "console_media",
  "phone_verifications", "otp_events", "rental_return_audit",
  "notification_events", "guest_tracking_links", "extension_requests",
];

// Nullable unique columns only enforced when the value is non-null.
const UNIQUE = {
  customers: [["id"], ["auth_user_id"]],
  customer_links: [["id"]],
  customer_contact_history: [["id"]],
  customer_credit_events: [["id"]],
  bookings: [["id"], ["ref"]],
  booking_games: [["booking_id", "game_id"]],
  rentals: [["id"]],
  payments: [["id"], ["ref"]],
  consoles: [["id"], ["unit_code"], ["serial_number"]],
  games: [["id"]],
  maintenance: [["id"]],
  incidents: [["id"], ["ref"]],
  kyc_documents: [["id"], ["storage_path"]],
  kyc_audit: [["id"]],
  console_accessories: [["id"]],
  console_media: [["id"], ["storage_path"]],
  profiles: [["id"]],
  admin_settings: [["id"]],
  phone_verifications: [["id"]],
  otp_events: [["id"]],
  rental_return_audit: [["id"]],
  notification_events: [["id"], ["event_key"], ["provider_message_id"]],
  guest_tracking_links: [["id"], ["rental_id"], ["token_hash"]],
  extension_requests: [["id"]],
};

const LIABILITY = ["damage", "loss", "theft", "late_return"];
const err = (code, message) => ({ code, message });

// Harness browser tests serve signed storage URLs from the local dev server.
let storageOrigin = "https://fake.storage";
export const setFakeStorageOrigin = (origin) => { storageOrigin = origin; };

export function createFakeSupabase() {
  const tables = {};
  for (const t of TABLES) tables[t] = [];
  // Test-only failure injection: consumed once by the next matching operation.
  const faults = [];
  const rpcFaults = [];

  // Emulates the app.actor GUC set by 0013 RPCs (audit triggers read it).
  let actorGuc = "system";

  // Model C (0013): only delivered/completed bookings are debt; pending and
  // confirmed reservations are commitments, not outstanding.
  function outstanding(customerId) {
    let charges = 0;
    for (const b of tables.bookings) if (b.customer_id === customerId && ["delivered", "completed"].includes(b.status)) charges += b.total ?? 0;
    for (const r of tables.rentals) if (r.customer_id === customerId && r.status !== "cancelled") charges += (r.late_fee ?? 0) + (r.extension_fee ?? 0);
    for (const i of tables.incidents) {
      if (i.customer_id === customerId && ["open", "investigating", "resolved"].includes(i.status) && LIABILITY.includes(i.kind)) {
        charges += i.resolved_amount ?? i.claim_amount ?? 0;
      }
    }
    let credits = 0;
    for (const p of tables.payments) if (p.customer_id === customerId && p.status === "settled") credits += p.amount ?? 0;
    return charges - credits;
  }

  // 0022: identity group = member row + guest rows attached via 'linked' links.
  function identityIds(customerId) {
    const c = tables.customers.find((x) => x.id === customerId);
    let auth = c?.auth_user_id ?? null;
    if (!auth) {
      const link = tables.customer_links
        .filter((l) => l.customer_id === customerId && l.status === "linked")
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
      auth = link?.auth_user_id ?? null;
    }
    if (!auth) return [customerId];
    const ids = new Set([customerId]);
    for (const row of tables.customers) if (row.auth_user_id === auth) ids.add(row.id);
    for (const l of tables.customer_links) if (l.auth_user_id === auth && l.status === "linked") ids.add(l.customer_id);
    return [...ids];
  }

  function groupOutstanding(customerId) {
    return identityIds(customerId).reduce((s, id) => s + outstanding(id), 0);
  }

  // 0025: canonical identity anchor (the auth-linked row, else the oldest id).
  function identityAnchor(customerId) {
    const ids = identityIds(customerId);
    const authRow = tables.customers.find((c) => ids.includes(c.id) && c.auth_user_id);
    return authRow?.id ?? [...ids].sort()[0];
  }

  function identityMapRows() {
    return tables.customers.map((c) => ({
      customer_id: c.id,
      anchor_id: identityAnchor(c.id),
      alias_count: identityIds(c.id).length,
    }));
  }

  function identityStatsRow() {
    const anchors = new Set(tables.customers.map((c) => identityAnchor(c.id)));
    return {
      unique_identities: anchors.size,
      total_records: tables.customers.length,
      registered: new Set(tables.customers.filter((c) => c.auth_user_id).map((c) => c.auth_user_id)).size,
      guest: tables.customers.filter((c) => !c.auth_user_id).length,
      conflicts: tables.customer_links.filter((l) => ["pending", "conflict"].includes(l.status)).length,
    };
  }

  function assertCredit(customerId, additional = 0) {
    const c = tables.customers.find((x) => x.id === customerId);
    if (!c) throw err("P0002", "customer_not_found");
    if (c.customer_status !== "active") throw err("P0001", "customer_not_active");
    const out = groupOutstanding(customerId) + (additional ?? 0);
    if (out > c.credit_limit) throw err("P0001", `credit_limit_exceeded: outstanding=${out} credit_limit=${c.credit_limit}`);
  }

  function checkCustomer(row) {
    if (row.customer_tier !== "premium" && row.credit_limit !== 0) {
      throw err("23514", "customers_nonpremium_no_credit");
    }
  }

  function checkRentalActive(row, ignoreId) {
    if (["active", "overdue"].includes(row.status) && row.console_id) {
      const clash = tables.rentals.find((r) => r.id !== ignoreId && r.console_id === row.console_id && ["active", "overdue"].includes(r.status));
      if (clash) throw err("23505", "rentals_one_active_console");
    }
    if (row.status === "active") {
      // 0013 gate: the booking's own total counts until it is delivered.
      const b = tables.bookings.find((x) => x.id === row.booking_id);
      const additional = b && ["pending", "confirmed"].includes(b.status) ? b.total ?? 0 : 0;
      assertCredit(row.customer_id, additional);
    }
  }

  function checkPayment(row) {
    if (!Number.isInteger(row.amount) || row.amount === 0) throw err("23514", "payments_amount_check");
    if (row.kind === "refund" && row.amount >= 0) throw err("23514", "payments_refund_sign_check");
    if (["rental", "deposit", "late_fee", "damage_fee", "extension"].includes(row.kind) && row.amount <= 0) throw err("23514", "payments_receipt_sign_check");
  }

  function auditCustomer(oldRow, newRow) {
    for (const field of ["full_name", "phone", "email"]) {
      if (oldRow[field] !== newRow[field]) {
        tables.customer_contact_history.push({ id: crypto.randomUUID(), customer_id: newRow.id, field, old_value: oldRow[field] ?? null, new_value: newRow[field] ?? null, changed_by: actorGuc, created_at: now() });
      }
    }
    const tierChanged = oldRow.customer_tier !== newRow.customer_tier;
    const limitChanged = oldRow.credit_limit !== newRow.credit_limit;
    const statusChanged = oldRow.customer_status !== newRow.customer_status;
    if (tierChanged || limitChanged || statusChanged) {
      const event_type = tierChanged && limitChanged ? "tier_and_credit_change" : tierChanged ? "tier_change" : limitChanged ? "credit_limit_change" : "status_change";
      tables.customer_credit_events.push({
        id: crypto.randomUUID(), customer_id: newRow.id, event_type,
        old_tier: oldRow.customer_tier, new_tier: newRow.customer_tier,
        old_credit_limit: oldRow.credit_limit, new_credit_limit: newRow.credit_limit,
        old_status: oldRow.customer_status, new_status: newRow.customer_status, changed_by: actorGuc, created_at: now(),
      });
    }
  }

  function pushEvent(fields) {
    if (!fields || tables.notification_events.some((e) => e.event_key === fields.event_key)) return;
    ins("notification_events", { ...fields, id: crypto.randomUUID() });
  }

  function emitBookingCreated(booking) {
    const customer = tables.customers.find((c) => c.id === booking.customer_id);
    pushEvent({
      event_key: `emergency_contact:${booking.id}`, rental_id: null, booking_id: booking.id,
      customer_id: booking.customer_id, kind: "emergency_contact", phone: booking.ec_phone,
      payload: { customer_name: customer?.full_name, booking_ref: booking.ref, start_date: booking.start_date },
    });
    if (!customer || customer.auth_user_id) return;
    for (const member of tables.customers.filter((c) => c.phone === customer.phone && c.auth_user_id)) {
      pushEvent({
        event_key: `account_notice:${booking.id}:${member.id}`, rental_id: null, booking_id: booking.id,
        customer_id: member.id, kind: "account_notice", phone: member.phone,
        payload: { booking_ref: booking.ref },
      });
    }
  }

  function emitBookingConfirmed(booking) {
    const rental = tables.rentals
      .filter((r) => r.booking_id === booking.id && ["scheduled", "active", "overdue"].includes(r.status))
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
    const customer = tables.customers.find((c) => c.id === booking.customer_id);
    if (!rental || !customer?.phone) return;
    pushEvent({
      event_key: `booking_confirmed:${booking.id}`, rental_id: rental.id, booking_id: booking.id,
      customer_id: booking.customer_id, kind: "booking_confirmed", phone: customer.phone,
      payload: {
        due_at: rental.expected_return_at, start_date: booking.start_date, start_time: booking.start_time,
        package_key: booking.package_key, total: booking.total, booking_ref: booking.ref,
      },
    });
  }

  function emitRentalLifecycle(oldRow, newRow) {
    const customer = tables.customers.find((c) => c.id === newRow.customer_id);
    if (newRow.status === "active" && oldRow.status === "scheduled" && customer?.phone) {
      pushEvent({
        event_key: `rental_started:${newRow.id}`, rental_id: newRow.id, booking_id: newRow.booking_id,
        customer_id: newRow.customer_id, kind: "rental_started", phone: customer.phone,
        payload: { due_at: newRow.expected_return_at, started_at: newRow.start_at },
      });
    }
    if (newRow.status === "returned" && oldRow.status !== "returned") {
      for (const l of tables.guest_tracking_links) {
        if (l.rental_id === newRow.id) {
          l.expires_at = new Date(Date.parse(newRow.actual_return_at ?? now()) + 3 * 86400000).toISOString();
        }
      }
      if (customer?.phone) {
        pushEvent({
          event_key: `rental_returned:${newRow.id}`, rental_id: newRow.id, booking_id: newRow.booking_id,
          customer_id: newRow.customer_id, kind: "rental_returned", phone: customer.phone,
          payload: { returned_at: newRow.actual_return_at, late_fee: newRow.late_fee },
        });
      }
    }
  }

  // Mirrors 0027 public.extension_amount (EAT = UTC+3).
  const EXT_PACKAGES = ["auto", "hourly", "night", "starter", "weekend"];
  function extensionAmount(currentDueIso, requestedIso, packageArg) {
    const cur = Date.parse(currentDueIso);
    const req = Date.parse(requestedIso);
    if (!Number.isFinite(cur) || !Number.isFinite(req) || req <= cur) fail("P0001", "invalid_input");
    if (req - cur > 30 * 86400000) fail("P0001", "invalid_input");
    const hours = Math.floor((req - cur) / 60000) / 60;
    const pkg = packageArg || "auto";
    if (!EXT_PACKAGES.includes(pkg)) fail("P0001", "invalid_input");
    const dueEat = new Date(cur + 3 * 3600000);
    const dow = dueEat.getUTCDay();
    const hhmm = `${String(dueEat.getUTCHours()).padStart(2, "0")}:${String(dueEat.getUTCMinutes()).padStart(2, "0")}`;
    const newDue = new Date(req).toISOString();
    const starter = () => {
      const days = Math.ceil(hours / 24);
      const discount = days >= 4 ? 7000 : days === 3 ? 5000 : 0;
      return { mode: "starter", days, blocks: 0, amount: 25000 * days - discount, new_due_at: newDue };
    };
    const hourly = () => {
      const blocks = Math.max(1, Math.floor(hours + 0.5));
      return { mode: "hourly", days: 0, blocks, amount: 2000 * blocks, new_due_at: newDue };
    };
    if (pkg === "weekend") {
      if (dow !== 5) fail("P0001", "not_eligible");
      const end = Date.UTC(dueEat.getUTCFullYear(), dueEat.getUTCMonth(), dueEat.getUTCDate() + 2, 23, 59, 59, 999) - 3 * 3600000;
      if (req > end) fail("P0001", "not_eligible");
      return { mode: "weekend", days: 0, blocks: 1, amount: 50000, new_due_at: newDue };
    }
    if (pkg === "night") {
      if (hhmm !== "21:00") fail("P0001", "not_eligible");
      const blocks = Math.max(1, Math.ceil(hours / 12));
      return { mode: "night", days: 0, blocks, amount: 15000 * blocks, new_due_at: newDue };
    }
    if (pkg === "starter") {
      if (hours < 24) fail("P0001", "not_eligible");
      return starter();
    }
    if (pkg === "hourly") {
      if (hours >= 24) fail("P0001", "not_eligible");
      return hourly();
    }
    return hours >= 24 ? starter() : hourly();
  }

  function defaults(table, row) {
    const r = { ...row };
    if (r.created_at === undefined) r.created_at = now();
    if (["customers", "bookings", "rentals", "consoles", "games", "maintenance", "incidents", "kyc_documents"].includes(table) && r.updated_at === undefined) r.updated_at = now();
    if (table === "customers") { r.customer_tier ??= "basic"; r.credit_limit ??= 0; r.customer_status ??= "active"; r.auth_user_id ??= null; }
    if (table === "bookings") { r.status ??= "pending"; r.payment_status ??= "unpaid"; r.discount ??= 0; }
    if (table === "rentals") { r.status ??= "scheduled"; r.late_fee ??= 0; r.extension_fee ??= 0; }
    if (table === "payments") { r.status ??= "settled"; r.currency ??= "TZS"; }
    if (table === "consoles") { r.status ??= "available"; r.condition_grade ??= "good"; }
    if (table === "games") { r.status ??= "available"; }
    if (table === "maintenance") { r.status ??= "open"; r.priority ??= "medium"; }
    if (table === "kyc_documents") { r.verification_status ??= "pending"; }
    if (table === "phone_verifications") { r.attempts ??= 0; r.max_attempts ??= 5; r.consumed_at ??= null; r.claimed_at ??= null; }
    if (table === "otp_events") { r.created_at ??= now(); r.quota_released_at ??= null; }
    if (table === "rental_return_audit") { r.recorded_at ??= now(); }
    if (table === "notification_events") {
      r.status ??= "pending"; r.attempts ??= 0; r.next_attempt_at ??= now(); r.payload ??= {};
      r.updated_at ??= now();
    }
    if (table === "extension_requests") { r.status ??= "pending"; r.days ??= 0; r.blocks ??= 0; }
    return r;
  }

  function uniqueViolation(table, row, ignoreId) {
    for (const keys of UNIQUE[table] ?? [["id"]]) {
      if (keys.some((k) => row[k] === undefined || row[k] === null)) continue;
      const dup = tables[table].some((r) => r.id !== ignoreId && keys.every((k) => r[k] === row[k]));
      if (dup) return err("23505", `duplicate ${table}.${keys.join(",")}`);
    }
    if (table === "customer_links" && row.status === "linked"
      && tables[table].some((r) => r.id !== ignoreId && r.customer_id === row.customer_id && r.status === "linked")) {
      return err("23505", "duplicate customer_links_one_linked_identity_uidx");
    }
    return null;
  }

  class Builder {
    constructor(table, mode) {
      this.table = table; this.mode = mode;
      this.filters = []; this.inFilters = []; this.orders = [];
      this.rangeSpec = null; this.limitN = null; this.countExact = false;
      this.insertRow = null; this.updateFields = null; this.singleMode = null;
    }
    select(_cols, opts) { if (opts?.count === "exact") this.countExact = true; return this; }
    eq(col, val) { this.filters.push([col, val, "eq"]); return this; }
    neq(col, val) { this.filters.push([col, val, "neq"]); return this; }
    gt(col, val) { this.filters.push([col, val, "gt"]); return this; }
    lt(col, val) { this.filters.push([col, val, "lt"]); return this; }
    lte(col, val) { this.filters.push([col, val, "lte"]); return this; }
    in(col, vals) { this.inFilters.push([col, vals]); return this; }
    order(col, opts) { this.orders.push([col, opts?.ascending !== false]); return this; }
    range(a, b) { this.rangeSpec = [a, b]; return this; }
    limit(n) { this.limitN = n; return this; }
    insert(row) { this.insertRow = row; return this; }
    update(fields) { this.updateFields = fields; return this; }
    single() { this.singleMode = "single"; return this; }
    maybeSingle() { this.singleMode = "maybe"; return this; }
    matches(row) {
      return this.filters.every(([c, v, op]) => {
        if (op === "neq") return row[c] !== v;
        if (op === "gt") return row[c] > v;
        if (op === "lt") return row[c] < v;
        if (op === "lte") return row[c] <= v;
        return row[c] === v;
      }) && this.inFilters.every(([c, vals]) => vals.includes(row[c]));
    }
    run() {
      const t = this.table;
      const faultIdx = faults.findIndex((f) => f.table === t && f.mode === this.mode);
      if (faultIdx >= 0) {
        faults.splice(faultIdx, 1);
        return { data: null, error: err("F0000", "injected_failure") };
      }
      if (this.mode === "insert") {
        if (t === "payments") checkPayment(this.insertRow);
        const row = defaults(t, this.insertRow);
        if (t === "customers") checkCustomer(row);
        const dup = uniqueViolation(t, row, null);
        if (dup) return { data: null, error: dup };
        // 0023: one settled late-fee receipt per rental.
        if (t === "payments" && row.kind === "late_fee" && row.status === "settled" && row.rental_id
          && tables.payments.some((p) => p.rental_id === row.rental_id && p.kind === "late_fee" && p.status === "settled")) {
          return { data: null, error: err("23505", "duplicate payments_late_fee_settled_once") };
        }
        if (t === "rentals") { try { checkRentalActive(row, null); } catch (e) { return { data: null, error: e }; } }
        if (t === "extension_requests" && row.status === "pending"
          && tables.extension_requests.some((x) => x.rental_id === row.rental_id && x.status === "pending")) {
          return { data: null, error: err("23505", "duplicate extension_requests_one_pending") };
        }
        if (t === "bookings") {
          const eventsBefore = tables.notification_events.length;
          try { emitBookingCreated(row); } catch (e) {
            tables.bookings.splice(tables.bookings.indexOf(row), 1);
            tables.notification_events.length = eventsBefore;
            return { data: null, error: e?.code ? e : err("P0001", String(e?.message ?? e)) };
          }
        }
        tables[t].push(row);
        return { data: { ...row }, error: null };
      }
      if (this.mode === "delete") {
        if (t === "payments") return { data: null, error: err("P0001", "append_only_violation: DELETE on payments is not permitted") };
        const keep = tables[t].filter((r) => !this.matches(r));
        tables[t].length = 0;
        tables[t].push(...keep);
        return { data: null, error: null };
      }
      if (this.mode === "update") {
        if (t === "payments") return { data: null, error: err("P0001", "append_only_violation: UPDATE on payments is not permitted") };
        const hit = tables[t].find((r) => this.matches(r));
        if (!hit) return { data: null, error: null };
        const oldRow = { ...hit };
        const next = { ...hit, ...this.updateFields };
        if (t === "customers") { try { checkCustomer(next); } catch (e) { return { data: null, error: e }; } }
        if (t === "rentals") { try { checkRentalActive(next, hit.id); } catch (e) { return { data: null, error: e }; } }
        const dup = uniqueViolation(t, next, hit.id);
        if (dup) return { data: null, error: dup };
        Object.assign(hit, this.updateFields);
        if (["customers", "bookings", "rentals", "consoles", "games", "maintenance", "incidents", "kyc_documents", "notification_events"].includes(t)) hit.updated_at = now();
        if (t === "customers") auditCustomer(oldRow, hit);
        if (t === "bookings" && oldRow.status !== hit.status && hit.status === "confirmed") {
          const eventsBefore = tables.notification_events.length;
          try { emitBookingConfirmed(hit); } catch (e) {
            Object.assign(hit, oldRow);
            tables.notification_events.length = eventsBefore;
            return { data: null, error: e?.code ? e : err("P0001", String(e?.message ?? e)) };
          }
        }
        if (t === "rentals" && oldRow.status !== hit.status) {
          const eventsBefore = tables.notification_events.length;
          const linksBefore = tables.guest_tracking_links.map((l) => ({ ...l }));
          try { emitRentalLifecycle(oldRow, hit); } catch (e) {
            Object.assign(hit, oldRow);
            tables.notification_events.length = eventsBefore;
            tables.guest_tracking_links.length = 0;
            tables.guest_tracking_links.push(...linksBefore);
            return { data: null, error: e?.code ? e : err("P0001", String(e?.message ?? e)) };
          }
        }
        return { data: { ...hit }, error: null };
      }
      let rows = tables[t].filter((r) => this.matches(r));
      for (const [col, asc] of [...this.orders].reverse()) {
        rows = rows.sort((a, b) => (a[col] > b[col] ? 1 : a[col] < b[col] ? -1 : 0) * (asc ? 1 : -1));
      }
      const count = rows.length;
      if (this.rangeSpec) rows = rows.slice(this.rangeSpec[0], this.rangeSpec[1] + 1);
      if (this.limitN !== null) rows = rows.slice(0, this.limitN);
      return { data: rows.map((r) => ({ ...r })), error: null, count };
    }
    then(resolve, reject) {
      try {
        const result = this.run();
        if (this.singleMode && Array.isArray(result.data)) {
          const row = result.data[0] ?? null;
          if (!row && this.singleMode === "single") resolve({ data: null, error: result.error ?? err("PGRST116", "no rows") });
          else resolve({ data: row, error: result.error, count: result.count });
          return;
        }
        if (this.singleMode === "single" && (!result.data || result.error)) {
          resolve({ data: null, error: result.error ?? err("PGRST116", "no rows") });
        } else if (this.countExact) {
          resolve({ data: result.data, error: result.error, count: result.count });
        } else {
          resolve(result);
        }
      } catch (e) { reject(e); }
    }
  }

  // ---- 0013 RPC emulation: atomic via snapshot rollback, actor GUC set ----
  function atomic(fn) {
    const snap = {};
    for (const t of TABLES) snap[t] = tables[t].map((r) => ({ ...r }));
    try {
      return fn();
    } catch (e) {
      for (const t of TABLES) { tables[t].length = 0; tables[t].push(...snap[t]); }
      throw e;
    }
  }
  const must = (result) => { if (result.error) throw result.error; return result.data; };
  const upd = (t, id, fields) => must(new Builder(t, "update").eq("id", id).update(fields).run());
  const ins = (t, row) => must(new Builder(t, "insert").insert(row).run());
  const byId = (t, id) => tables[t].find((r) => r.id === id);
  const fail = (code, message) => { throw err(code, message); };
  const CONDITIONS = ["excellent", "good", "fair", "poor"];

  function ledgerRef() {
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    return "TXN-" + [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
  }

  function rpcResolveGuest(a) {
    if (typeof a.p_phone !== "string" || !/^255[67][0-9]{8}$/.test(a.p_phone)) fail("P0001", "invalid_input");
    const name = typeof a.p_name === "string" ? a.p_name.trim() : "";
    if (name.length < 2 || name.length > 120) fail("P0001", "invalid_input");
    const guests = tables.customers
      .filter((c) => c.phone === a.p_phone && c.auth_user_id === null)
      .sort((x, y) => String(x.created_at).localeCompare(String(y.created_at)) || String(x.id).localeCompare(String(y.id)));
    if (guests[0]) {
      if (guests[0].full_name !== name) return upd("customers", guests[0].id, { full_name: name });
      return { ...guests[0] };
    }
    return ins("customers", {
      id: crypto.randomUUID(), auth_user_id: null, full_name: name, phone: a.p_phone,
      email: null, customer_tier: "basic", credit_limit: 0, customer_status: "active",
    });
  }

  

  // 0018: confirm + reserve a console (scheduled rental, no timer yet).
  function rpcAssign(a) {
    const booking = byId("bookings", a.p_booking_id);
    if (!booking) fail("P0002", "booking_not_found");
    if (!["pending", "confirmed"].includes(booking.status)) fail("P0001", "booking_not_assignable");
    const consoleRow = byId("consoles", a.p_console_id);
    if (!consoleRow) fail("P0002", "console_not_found");
    if (consoleRow.status !== "available") fail("P0001", "console_not_available");
    if (tables.maintenance.some((m) => m.console_id === consoleRow.id && ["open", "in_progress"].includes(m.status))) {
      fail("P0001", "console_in_maintenance");
    }
    if (tables.rentals.some((r) => r.console_id === consoleRow.id && ["active", "overdue"].includes(r.status) && r.booking_id !== booking.id)) {
      fail("P0001", "console_not_available");
    }
    const existing = tables.rentals.filter((r) => r.booking_id === booking.id);
    if (existing.some((r) => ["active", "overdue", "returned"].includes(r.status))) fail("P0001", "rental_already_exists");
    const expected = a.p_expected_return_at ?? new Date(Date.now() + booking.days * 86400000).toISOString();
    if (!(Date.parse(expected) > Date.now())) fail("P0001", "invalid_input");
    const condition = CONDITIONS.includes(a.p_condition_out) ? a.p_condition_out : consoleRow.condition_grade;
    const scheduled = existing.filter((r) => r.status === "scheduled")
      .sort((x, y) => String(x.created_at).localeCompare(String(y.created_at)))[0];
    let rental;
    if (scheduled) {
      rental = upd("rentals", scheduled.id, {
        console_id: consoleRow.id, expected_return_at: expected,
        condition_out: condition, notes: a.p_notes ?? scheduled.notes ?? null,
      });
    } else {
      rental = ins("rentals", {
        id: crypto.randomUUID(), customer_id: booking.customer_id, booking_id: booking.id,
        console_id: consoleRow.id, status: "scheduled", expected_return_at: expected,
        condition_out: condition, notes: a.p_notes ?? null,
      });
    }
    upd("bookings", booking.id, { status: "confirmed" });
    return rental;
  }

  // 0018: handover = settle (optional) + activate the reserved rental (timer start).
  function rpcActivate(a) {
    const booking = byId("bookings", a.p_booking_id);
    if (!booking) fail("P0002", "booking_not_found");
    if (booking.status !== "confirmed") fail("P0001", "booking_not_confirmed");
    const existing = tables.rentals.filter((r) => r.booking_id === booking.id);
    if (existing.some((r) => ["active", "overdue", "returned"].includes(r.status))) fail("P0001", "rental_already_exists");
    const rental = existing.filter((r) => r.status === "scheduled")
      .sort((x, y) => String(x.created_at).localeCompare(String(y.created_at)))[0];
    if (!rental || !rental.console_id) fail("P0001", "rental_not_assigned");
    const consoleRow = byId("consoles", rental.console_id);
    if (!consoleRow) fail("P0002", "console_not_found");
    if (consoleRow.status !== "available") fail("P0001", "console_not_available");
    if (tables.maintenance.some((m) => m.console_id === consoleRow.id && ["open", "in_progress"].includes(m.status))) {
      fail("P0001", "console_in_maintenance");
    }
    if (a.p_settle !== false) rpcSettle({ p_booking_id: booking.id }, 1);
    const start = now();
    let expected = rental.expected_return_at ?? new Date(Date.now() + booking.days * 86400000).toISOString();
    if (Date.parse(expected) <= Date.parse(start)) expected = new Date(Date.now() + booking.days * 86400000).toISOString();
    const updated = upd("rentals", rental.id, { status: "active", start_at: start, expected_return_at: expected });
    upd("consoles", consoleRow.id, { status: "rented" });
    upd("bookings", booking.id, { status: "delivered" });
    return updated;
  }

  // 0021: idempotent return; server fee = floor(complete hours late) × 2000.
  function rpcReturn(a) {
    const rental = byId("rentals", a.p_rental_id);
    if (!rental) fail("P0002", "rental_not_found");
    if (rental.status === "returned") return { ...rental };
    if (!["active", "overdue"].includes(rental.status)) fail("P0001", "rental_not_active");
    const actual = a.p_actual_return_at ?? now();
    const actualMs = Date.parse(actual);
    if (Number.isNaN(actualMs) || actualMs > Date.now() + 120000) fail("P0001", "invalid_input");
    if (rental.start_at && actualMs < Date.parse(rental.start_at)) fail("P0001", "invalid_input");
    const reason = typeof a.p_backdate_reason === "string" ? a.p_backdate_reason.trim() : "";
    const backdated = actualMs < Date.now() - 120000;
    if (backdated && reason.length < 3) fail("P0001", "backdate_reason_required");
    let fee = 0;
    if (rental.expected_return_at) {
      const lateMs = actualMs - Date.parse(rental.expected_return_at);
      if (lateMs > 0) fee = Math.floor(lateMs / 3600000) * 2000;
    }
    const condition = CONDITIONS.includes(a.p_condition_in) ? a.p_condition_in : null;
    const updated = upd("rentals", rental.id, {
      status: "returned", actual_return_at: actual, late_fee: fee,
      condition_in: condition ?? rental.condition_in ?? null, notes: a.p_notes ?? rental.notes ?? null,
    });
    if (rental.console_id) {
      const con = byId("consoles", rental.console_id);
      const inMaint = tables.maintenance.some((m) => m.console_id === rental.console_id && ["open", "in_progress"].includes(m.status));
      upd("consoles", rental.console_id, { status: inMaint ? "maintenance" : "available", condition_grade: condition ?? con.condition_grade });
    }
    if (rental.booking_id) upd("bookings", rental.booking_id, { status: "completed" });
    if (backdated) {
      ins("rental_return_audit", {
        id: crypto.randomUUID(), rental_id: rental.id, entered_return_at: actual,
        recorded_at: now(), actor: actorGuc, reason, late_fee: fee,
      });
    }
    if (fee > 0 && !tables.payments.some((p) => p.rental_id === rental.id && p.kind === "late_fee" && p.status === "pending")) {
      ins("payments", {
        id: crypto.randomUUID(), ref: ledgerRef(), customer_id: rental.customer_id,
        booking_id: rental.booking_id ?? null, rental_id: rental.id, amount: fee,
        kind: "late_fee", method: "cash", status: "pending",
        notes: "Late fee: complete hours past due (server-calculated on return)",
        recorded_by: actorGuc,
      });
    }
    return updated;
  }

  function rpcSettle(a, sign) {
    const booking = byId("bookings", a.p_booking_id);
    if (!booking) fail("P0002", "booking_not_found");
    const settled = tables.payments
      .filter((p) => p.booking_id === booking.id && p.status === "settled")
      .reduce((s, p) => s + p.amount, 0);
    const amount = sign > 0 ? booking.total - settled : -settled;
    const flag = sign > 0 ? "paid" : "unpaid";
    if (sign > 0 ? amount <= 0 : settled <= 0) {
      if (booking.payment_status !== flag) upd("bookings", booking.id, { payment_status: flag });
      return null;
    }
    let payment = null;
    for (let i = 0; i < 3 && !payment; i += 1) {
      const result = new Builder("payments", "insert").insert({
        id: crypto.randomUUID(), ref: ledgerRef(), customer_id: booking.customer_id, booking_id: booking.id,
        amount, kind: sign > 0 ? "rental" : "adjustment",
        method: booking.payment_method === "cod" ? "cod" : "mpesa", status: "settled",
        notes: sign > 0 ? "Booking marked paid" : "Reversal: booking marked unpaid", recorded_by: actorGuc,
      }).run();
      if (!result.error) payment = result.data;
      else if (result.error.code !== "23505") throw result.error;
    }
    if (!payment) fail("23505", "duplicate payments.ref");
    upd("bookings", booking.id, { payment_status: flag });
    return payment;
  }

  function rpcAdminUpdateBooking(a) {
    if (a.p_status != null && !["pending", "confirmed", "delivered", "completed", "cancelled"].includes(a.p_status)) fail("P0001", "invalid_input");
    if (a.p_payment_status != null && !["unpaid", "paid"].includes(a.p_payment_status)) fail("P0001", "invalid_input");
    if (a.p_notes != null && String(a.p_notes).length > 1000) fail("P0001", "invalid_input");
    if (a.p_status == null && a.p_payment_status == null && a.p_notes == null && !a.p_clear_notes) fail("P0001", "invalid_input");
    const booking = byId("bookings", a.p_booking_id);
    if (!booking) fail("P0002", "booking_not_found");
    if (a.p_payment_status === "paid" && (a.p_status ?? booking.status) === "cancelled") fail("P0001", "booking_cancelled");
    if (a.p_payment_status != null && a.p_payment_status !== booking.payment_status) {
      rpcSettle({ p_booking_id: booking.id }, a.p_payment_status === "paid" ? 1 : -1);
    }
    const updated = upd("bookings", booking.id, {
      status: a.p_status ?? booking.status,
      notes: a.p_clear_notes ? null : (a.p_notes ?? booking.notes ?? null),
    });
    // 0018: a booking that is no longer confirmed releases its reserved unit.
    if (["pending", "cancelled"].includes(updated.status)) {
      for (const r of tables.rentals) {
        if (r.booking_id === booking.id && r.status === "scheduled") upd("rentals", r.id, { status: "cancelled" });
      }
    }
    return updated;
  }

  function rpcAdminUpdateCustomer(a) {
    if (a.p_customer_tier != null && !["basic", "standard", "premium"].includes(a.p_customer_tier)) fail("P0001", "invalid_input");
    if (a.p_customer_status != null && !["active", "suspended", "blacklisted"].includes(a.p_customer_status)) fail("P0001", "invalid_input");
    if (a.p_credit_limit != null && (!Number.isInteger(a.p_credit_limit) || a.p_credit_limit < 0 || a.p_credit_limit > 100000000)) fail("P0001", "invalid_input");
    if (a.p_notes != null && String(a.p_notes).length > 1000) fail("P0001", "invalid_input");
    if (a.p_customer_tier == null && a.p_credit_limit == null && a.p_customer_status == null && a.p_notes == null && !a.p_clear_notes) fail("P0001", "invalid_input");
    const customer = byId("customers", a.p_customer_id);
    if (!customer) fail("P0002", "customer_not_found");
    // 0025: admins may only move tiers standard <-> premium.
    if (a.p_customer_tier != null && a.p_customer_tier !== customer.customer_tier
      && (!["standard", "premium"].includes(customer.customer_tier)
        || !["standard", "premium"].includes(a.p_customer_tier))) {
      fail("P0001", "tier_change_not_allowed");
    }
    const tier = a.p_customer_tier ?? customer.customer_tier;
    let limit = a.p_credit_limit ?? customer.credit_limit;
    if (tier !== "premium") limit = 0;
    const updated = upd("customers", customer.id, {
      customer_tier: tier, credit_limit: limit,
      customer_status: a.p_customer_status ?? customer.customer_status,
      notes: a.p_clear_notes ? null : (a.p_notes ?? customer.notes ?? null),
    });
    if (updated.auth_user_id && byId("profiles", updated.auth_user_id)) {
      upd("profiles", updated.auth_user_id, { tier: tier === "premium" ? "premium" : "standard" });
    }
    return updated;
  }

  function rpcCustomerSummaries() {
    return tables.customers.map((c) => {
      const bs = tables.bookings.filter((b) => b.customer_id === c.id);
      const newest = [...bs].sort((x, y) => String(y.created_at).localeCompare(String(x.created_at)) || String(y.id).localeCompare(String(x.id)))[0];
      const spend = tables.payments
        .filter((p) => p.customer_id === c.id && p.status === "settled" && p.amount > 0)
        .reduce((s, p) => s + p.amount, 0);
      const lastBooking = bs.reduce((m, b) => (String(b.created_at) > m ? String(b.created_at) : m), "");
      return {
        customer_id: c.id, bookings: bs.length, spend,
        open: bs.filter((b) => ["pending", "confirmed", "delivered"].includes(b.status)).length,
        zone_key: newest?.zone_key ?? null,
        last_at: lastBooking > String(c.created_at) ? lastBooking : c.created_at,
      };
    });
  }

  function rpcRevenueStats() {
    const eatDate = (iso) => new Date(Date.parse(iso) + 3 * 3600000).toISOString().slice(0, 10);
    const today = eatDate(now());
    const settled = tables.payments.filter((p) => p.status === "settled");
    return [{
      revenue: settled.reduce((s, p) => s + p.amount, 0),
      revenue_today: settled.filter((p) => eatDate(p.occurred_at ?? p.created_at) === today).reduce((s, p) => s + p.amount, 0),
    }];
  }

  function eatParts(iso) {
    const d = new Date(Date.parse(iso) + 3 * 3600000);
    return {
      dow: d.getUTCDay(),
      hhmm: `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`,
      y: d.getUTCFullYear(), m: d.getUTCMonth(), day: d.getUTCDate(),
    };
  }

  function activeRentalFor(id) {
    const rental = byId("rentals", id);
    if (!rental) fail("P0002", "rental_not_found");
    if (rental.status !== "active" || !rental.expected_return_at
      || Date.parse(rental.expected_return_at) <= Date.now()) fail("P0001", "rental_not_active");
    return rental;
  }

  function rpcRentalExtensionOptions(a) {
    const rental = activeRentalFor(a.p_rental_id);
    const p = eatParts(rental.expected_return_at);
    const weekendEligible = p.dow === 5;
    return [{
      current_due_at: rental.expected_return_at,
      weekend_eligible: weekendEligible,
      weekend_max_due: weekendEligible
        ? new Date(Date.UTC(p.y, p.m, p.day + 2, 23, 59, 59, 999) - 3 * 3600000).toISOString()
        : null,
      night_eligible: p.hhmm === "21:00",
      starter_available_at: new Date(Date.parse(rental.expected_return_at) + 24 * 3600000).toISOString(),
    }];
  }

  function rpcExtensionQuote(a) {
    const rental = activeRentalFor(a.p_rental_id);
    const q = extensionAmount(rental.expected_return_at, a.p_requested_due, a.p_package ?? "auto");
    return [{ ...q, current_due_at: rental.expected_return_at }];
  }

  function rpcCreateExtensionRequest(a) {
    const requestedBy = a.p_requested_by ?? "customer";
    if (!["customer", "guest"].includes(requestedBy)) fail("P0001", "invalid_input");
    const note = typeof a.p_note === "string" ? a.p_note.trim() : null;
    if (note && note.length > 500) fail("P0001", "invalid_input");
    const rental = activeRentalFor(a.p_rental_id);
    if (tables.extension_requests.some((x) => x.rental_id === rental.id && x.status === "pending")) {
      fail("23505", "duplicate extension_requests_one_pending");
    }
    const q = extensionAmount(rental.expected_return_at, a.p_requested_due, a.p_package ?? "auto");
    return ins("extension_requests", {
      id: crypto.randomUUID(), rental_id: rental.id, customer_id: rental.customer_id,
      requested_by: requestedBy,
      current_due_at: rental.expected_return_at,
      requested_due_at: new Date(a.p_requested_due).toISOString(),
      mode: q.mode, days: q.days, blocks: q.blocks, amount: q.amount, note,
    });
  }

  function rpcExtendRental(a) {
    if (!["mpesa", "cod", "cash", "bank"].includes(a.p_method)) fail("P0001", "invalid_input");
    if (a.p_external_reference != null && String(a.p_external_reference).length > 200) fail("P0001", "invalid_input");
    if (a.p_notes != null && String(a.p_notes).length > 1000) fail("P0001", "invalid_input");
    const req = byId("extension_requests", a.p_request_id);
    if (!req) fail("P0002", "request_not_found");
    if (req.status === "expired") fail("P0001", "request_expired");
    if (req.status !== "pending") fail("P0001", "request_not_pending");
    const rental = byId("rentals", req.rental_id);
    if (!rental) fail("P0002", "rental_not_found");
    if (Date.now() >= Date.parse(req.current_due_at)) fail("P0001", "request_expired");
    if (rental.status !== "active") fail("P0001", "rental_not_active");
    if (!rental.expected_return_at
      || Date.parse(rental.expected_return_at) !== Date.parse(req.current_due_at)) {
      fail("P0001", "request_stale");
    }
    const q = extensionAmount(req.current_due_at, req.requested_due_at, req.mode);
    if (q.mode !== req.mode || q.amount !== req.amount) fail("P0001", "request_stale");
    ins("payments", {
      id: crypto.randomUUID(), ref: ledgerRef(), customer_id: rental.customer_id,
      booking_id: rental.booking_id ?? null, rental_id: rental.id, amount: req.amount,
      kind: "extension", method: a.p_method, status: "settled",
      external_reference: a.p_external_reference ?? null,
      notes: a.p_notes ?? `Rental extension (${req.mode})`, recorded_by: actorGuc,
    });
    const updatedRental = upd("rentals", rental.id, {
      extension_fee: (rental.extension_fee ?? 0) + req.amount,
      expected_return_at: req.requested_due_at,
    });
    const updatedRequest = upd("extension_requests", req.id, {
      status: "approved", decided_at: now(), decided_by: actorGuc,
      payment_method: a.p_method, external_reference: a.p_external_reference ?? null,
    });
    const customer = tables.customers.find((c) => c.id === rental.customer_id);
    if (customer?.phone) {
      pushEvent({
        event_key: `extension_confirmed:${req.id}`, rental_id: rental.id, booking_id: rental.booking_id ?? null,
        customer_id: rental.customer_id, kind: "extension_confirmed", phone: customer.phone,
        payload: { due_at: updatedRental.expected_return_at, amount: req.amount, mode: req.mode },
      });
    }
    return { rental: updatedRental, request: updatedRequest };
  }

  function rpcDeclineExtensionRequest(a) {
    const reason = typeof a.p_reason === "string" ? a.p_reason.trim() : "";
    if (reason.length > 500) fail("P0001", "invalid_input");
    const req = byId("extension_requests", a.p_request_id);
    if (!req) fail("P0002", "request_not_found");
    if (req.status === "expired") fail("P0001", "request_expired");
    if (req.status !== "pending") fail("P0001", "request_not_pending");
    if (Date.now() >= Date.parse(req.current_due_at)) fail("P0001", "request_expired");
    const updated = upd("extension_requests", req.id, {
      status: "declined", decided_at: now(), decided_by: actorGuc, note: reason || req.note || null,
    });
    const rental = byId("rentals", req.rental_id);
    const customer = tables.customers.find((c) => c.id === req.customer_id);
    if (rental && customer?.phone) {
      pushEvent({
        event_key: `extension_declined:${req.id}`, rental_id: rental.id,
        booking_id: rental.booking_id ?? null,
        customer_id: req.customer_id, kind: "extension_declined", phone: customer.phone,
        payload: { due_at: rental.expected_return_at },
      });
    }
    return updated;
  }

  function rpcExpireExtensionRequests() {
    let count = 0;
    for (const req of tables.extension_requests) {
      if (req.status !== "pending" || Date.parse(req.current_due_at) > Date.now()) continue;
      upd("extension_requests", req.id, { status: "expired", decided_at: now(), decided_by: "system" });
      count += 1;
    }
    return count;
  }

  function rpcSweepOverdueRentals() {
    let count = 0;
    for (const rental of tables.rentals) {
      if (rental.status !== "active" || !rental.expected_return_at
        || Date.parse(rental.expected_return_at) > Date.now()) continue;
      upd("rentals", rental.id, { status: "overdue" });
      count += 1;
    }
    return count;
  }

  function rpcEnqueueDueNotifications() {
    const ms = Date.now();
    let added = 0;
    for (const rental of tables.rentals) {
      if (!["active", "overdue"].includes(rental.status) || !rental.expected_return_at) continue;
      const customer = tables.customers.find((c) => c.id === rental.customer_id);
      if (!customer?.phone) continue;
      const dueMs = Date.parse(rental.expected_return_at);
      const payload = { due_at: new Date(dueMs).toISOString() };
      const emit = (kind) => {
        const before = tables.notification_events.length;
        pushEvent({
          event_key: `${kind}:${rental.id}:${Math.floor(dueMs / 1000)}`,
          rental_id: rental.id, booking_id: rental.booking_id ?? null,
          customer_id: rental.customer_id, kind, phone: customer.phone, payload,
        });
        if (tables.notification_events.length > before) added += 1;
      };
      if (ms >= dueMs - 24 * 3600000 && ms < dueMs - 3600000) emit("reminder_24h");
      if (ms >= dueMs - 3600000 && ms < dueMs) emit("reminder_1h");
      if (ms >= dueMs) emit("due");
      if (ms >= dueMs + 3600000) emit("overdue");
    }
    return added;
  }

  const ATOMIC_RPCS = {
    resolve_guest_customer: rpcResolveGuest,
    assign_rental: rpcAssign,
    activate_rental: rpcActivate,
    return_rental: rpcReturn,
    settle_booking: (a) => rpcSettle(a, 1),
    unsettle_booking: (a) => rpcSettle(a, -1),
    admin_update_booking: rpcAdminUpdateBooking,
    admin_update_customer: rpcAdminUpdateCustomer,
    start_phone_verification: rpcStartPhoneVerification,
    verify_phone_otp: rpcVerifyPhoneOtp,
    fail_phone_verification: rpcFailPhoneVerification,
    link_verified_phone: rpcLinkVerifiedPhone,
    resolve_identity_conflict: rpcResolveIdentityConflict,
    rental_extension_options: rpcRentalExtensionOptions,
    extension_amount: (a) => [extensionAmount(a.p_current_due, a.p_requested_due, a.p_package ?? "auto")],
    extension_quote: rpcExtensionQuote,
    create_extension_request: rpcCreateExtensionRequest,
    extend_rental: rpcExtendRental,
    decline_extension_request: rpcDeclineExtensionRequest,
    expire_extension_requests: rpcExpireExtensionRequests,
    sweep_overdue_rentals: rpcSweepOverdueRentals,
    enqueue_due_rental_notifications: rpcEnqueueDueNotifications,
  };

  // ---- 0022/0028 OTP emulation ----
  function rpcStartPhoneVerification(a) {
    if (typeof a.p_phone !== "string" || !/^255[67][0-9]{8}$/.test(a.p_phone)) fail("P0001", "invalid_input");
    if (!a.p_auth_user_id) fail("P0001", "unauthorized");
    if (typeof a.p_otp_hash !== "string" || a.p_otp_hash.length < 32) fail("P0001", "invalid_input");
    const cooldown = Number(a.p_cooldown_seconds ?? 60);
    const maxPerHour = Number(a.p_max_per_hour ?? 5);
    const sends = tables.otp_events.filter((e) => e.phone === a.p_phone
      && ["requested", "resent"].includes(e.event) && !e.quota_released_at);
    const last = sends.map((e) => e.created_at).sort().at(-1);
    if (last && Date.parse(last) > Date.now() - Math.max(cooldown, 0) * 1000) fail("P0001", "otp_cooldown");
    const hourAgo = Date.now() - 3600000;
    if (sends.filter((e) => Date.parse(e.created_at) > hourAgo).length >= Math.max(maxPerHour, 1)) fail("P0001", "otp_rate_limited");
    const authSends = tables.otp_events.filter((e) => e.auth_user_id === a.p_auth_user_id
      && ["requested", "resent"].includes(e.event) && !e.quota_released_at && Date.parse(e.created_at) > hourAgo);
    if (authSends.length >= Math.max(maxPerHour, 1) * 2) fail("P0001", "otp_rate_limited");
    for (const v of tables.phone_verifications) {
      if (v.phone === a.p_phone && v.auth_user_id === a.p_auth_user_id && !v.consumed_at) v.consumed_at = now();
    }
    const resend = sends.length > 0;
    const expires = new Date(Date.now() + Number(a.p_ttl_seconds ?? 300) * 1000).toISOString();
    ins("phone_verifications", {
      id: crypto.randomUUID(), phone: a.p_phone, auth_user_id: a.p_auth_user_id,
      otp_hash: a.p_otp_hash, expires_at: expires, last_sent_at: now(),
    });
    const vId = tables.phone_verifications.at(-1).id;
    ins("otp_events", {
      id: crypto.randomUUID(), phone: a.p_phone, auth_user_id: a.p_auth_user_id,
      event: resend ? "resent" : "requested", verification_id: vId,
    });
    return [{ verification_id: vId, expires_at: expires, resend }];
  }

  function activeVerification(phone, authUserId) {
    return tables.phone_verifications
      .filter((v) => v.phone === phone && v.auth_user_id === authUserId && !v.consumed_at)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
  }

  function rpcVerifyPhoneOtp(a) {
    if (!a.p_phone || !a.p_auth_user_id || !a.p_otp_hash) fail("P0001", "invalid_input");
    const row = activeVerification(a.p_phone, a.p_auth_user_id);
    if (!row) return { status: "not_found" };
    if (Date.parse(row.expires_at) <= Date.now()) {
      row.consumed_at = now();
      ins("otp_events", { id: crypto.randomUUID(), phone: a.p_phone, auth_user_id: a.p_auth_user_id, event: "expired" });
      return { status: "expired" };
    }
    if (row.attempts >= row.max_attempts) {
      row.consumed_at = now();
      ins("otp_events", { id: crypto.randomUUID(), phone: a.p_phone, auth_user_id: a.p_auth_user_id, event: "locked" });
      return { status: "locked" };
    }
    if (row.otp_hash !== a.p_otp_hash) {
      row.attempts += 1;
      if (row.attempts >= row.max_attempts) row.consumed_at = now();
      ins("otp_events", { id: crypto.randomUUID(), phone: a.p_phone, auth_user_id: a.p_auth_user_id, event: "failed" });
      return { status: "invalid", attempts_left: Math.max(row.max_attempts - row.attempts, 0) };
    }
    row.consumed_at = now();
    row.verified_at = now();
    ins("otp_events", { id: crypto.randomUUID(), phone: a.p_phone, auth_user_id: a.p_auth_user_id, event: "verified" });
    return { status: "ok", verification_id: row.id, expires_at: row.expires_at };
  }

  function rpcFailPhoneVerification(a) {
    const row = tables.phone_verifications.find((v) => v.id === a.p_verification_id);
    if (!row) fail("P0002", "verification_not_found");
    if (row.auth_user_id !== a.p_auth_user_id) fail("P0001", "unauthorized");
    if (row.verified_at) fail("P0001", "verification_already_verified");
    if (tables.otp_events.some((e) => e.verification_id === row.id && e.event === "send_failed")) {
      return { status: "already_failed" };
    }
    row.consumed_at = now();
    ins("otp_events", {
      id: crypto.randomUUID(), phone: row.phone, auth_user_id: a.p_auth_user_id,
      event: "send_failed", detail: String(a.p_detail ?? "send_failed").slice(0, 200),
      verification_id: row.id,
    });
    if (a.p_definitive_rejection === true) {
      for (const e of tables.otp_events) {
        if (e.verification_id === row.id && ["requested", "resent"].includes(e.event)) e.quota_released_at = now();
      }
    }
    return { status: "ok" };
  }

  function rpcLinkVerifiedPhone(a) {
    // 0028: validate and claim the caller-owned fresh verification before any
    // customer attachment; a claimed verification replays read-only.
    const ver = tables.phone_verifications.find((v) => v.id === a.p_verification_id);
    if (!ver || ver.auth_user_id !== a.p_auth_user_id || ver.phone !== a.p_phone
      || !ver.verified_at || Date.parse(ver.verified_at) > Date.now()
      || Date.parse(ver.verified_at) < Date.now() - 15 * 60000) {
      fail("P0001", "verification_invalid");
    }
    if (ver.claimed_at) {
      const samePhone = tables.customer_links.filter((l) => l.auth_user_id === a.p_auth_user_id
        && ["linked", "conflict"].includes(l.status)
        && tables.customers.find((c) => c.id === l.customer_id)?.phone === a.p_phone);
      return [{
        linked_customer_ids: samePhone.filter((l) => l.status === "linked").map((l) => l.customer_id),
        conflict_count: samePhone.filter((l) => l.status === "conflict").length,
      }];
    }
    if (tables.customers.some((c) => c.phone === a.p_phone && c.phone_verified_at
      && (!c.auth_user_id || c.auth_user_id !== a.p_auth_user_id))) {
      fail("P0001", "phone_already_verified");
    }
    let member = tables.customers.find((c) => c.auth_user_id === a.p_auth_user_id);
    if (member && member.phone !== a.p_phone) {
      if (member.phone_verified_at) fail("P0001", "phone_conflict");
      const oldRow = { ...member };
      member.phone = a.p_phone;
      auditCustomer(oldRow, member);
    }

    let guests = tables.customers
      .filter((c) => c.auth_user_id === null && c.phone === a.p_phone && c.id !== member?.id
        && !tables.customer_links.some((l) => l.customer_id === c.id && l.status === "linked" && l.auth_user_id !== a.p_auth_user_id))
      .sort((x, y) => String(x.created_at).localeCompare(String(y.created_at)) || String(x.id).localeCompare(String(y.id)));

    if (!member) {
      if (guests.length > 0) {
        member = guests[0];
        const oldRow = { ...member };
        member.auth_user_id = a.p_auth_user_id;
        if (member.customer_tier === "basic") member.customer_tier = "standard";
        member.phone_verified_at = now();
        member.updated_at = now();
        auditCustomer(oldRow, member);
        ins("customer_links", {
          id: crypto.randomUUID(), customer_id: member.id, auth_user_id: a.p_auth_user_id,
          link_method: "otp", verified: true, evidence: `otp:${a.p_verification_id}`,
          status: "linked", resolved_at: now(),
        });
        guests = guests.slice(1);
      } else {
        const profile = tables.profiles.find((p) => p.id === a.p_auth_user_id);
        member = ins("customers", {
          id: crypto.randomUUID(), full_name: profile?.full_name || "Member", phone: a.p_phone,
          email: profile?.email ?? null, customer_tier: "standard", credit_limit: 0,
          customer_status: "active", auth_user_id: a.p_auth_user_id, phone_verified_at: now(),
        });
      }
    } else if (!member.phone_verified_at) {
      member.phone_verified_at = now();
      member.updated_at = now();
    }

    const linked = [];
    if (guests.length > 0) {
      const names = new Set(guests.map((g) => g.full_name));
      if (names.size > 1) {
        let conflicts = 0;
        for (const g of guests) {
          if (!tables.customer_links.some((l) => l.customer_id === g.id && l.auth_user_id === a.p_auth_user_id && ["linked", "conflict"].includes(l.status))) {
            ins("customer_links", {
              id: crypto.randomUUID(), customer_id: g.id, auth_user_id: a.p_auth_user_id,
              link_method: "otp", verified: true, evidence: `otp:${a.p_verification_id}`,
              status: "conflict", resolved_at: now(),
            });
          }
          conflicts += 1;
        }
        ver.claimed_at = now();
        return [{ linked_customer_ids: [], conflict_count: conflicts }];
      }
      for (const g of guests) {
        if (!tables.customer_links.some((l) => l.customer_id === g.id && l.auth_user_id === a.p_auth_user_id && l.status === "linked")) {
          ins("customer_links", {
            id: crypto.randomUUID(), customer_id: g.id, auth_user_id: a.p_auth_user_id,
            link_method: "otp", verified: true, evidence: `otp:${a.p_verification_id}`,
            status: "linked", resolved_at: now(),
          });
        }
        linked.push(g.id);
      }
    }
    ver.claimed_at = now();
    return [{ linked_customer_ids: linked, conflict_count: 0 }];
  }

  function rpcResolveIdentityConflict(a) {
    if (!["link", "reject"].includes(a.p_action)) fail("P0001", "invalid_input");
    const link = tables.customer_links.find((l) => l.id === a.p_link_id);
    if (!link) fail("P0002", "link_not_found");
    if (link.status !== "conflict") fail("P0001", "link_not_conflict");
    if (a.p_action === "link" && tables.customer_links.some((l) => l.id !== link.id
      && l.customer_id === link.customer_id && l.status === "linked")) {
      fail("23505", "customer_links_one_linked_identity_uidx");
    }
    link.status = a.p_action === "link" ? "linked" : "rejected";
    link.resolved_at = now();
    return { ...link };
  }

  function rpcRiskSummary() {
    const seen = new Set();
    const out = [];
    for (const c of tables.customers) {
      const ids = identityIds(c.id);
      const anchor = ids.find((id) => tables.customers.find((x) => x.id === id)?.auth_user_id) ?? ids.slice().sort()[0];
      if (seen.has(anchor)) continue;
      seen.add(anchor);
      const a = tables.customers.find((x) => x.id === anchor);
      out.push({
        customer_id: anchor, full_name: a.full_name, phone: a.phone,
        customer_tier: a.customer_tier, customer_status: a.customer_status,
        credit_limit: a.credit_limit,
        outstanding: ids.reduce((s, id) => s + outstanding(id), 0),
        commitments: ids.reduce((s, id) => s + tables.bookings.filter((b) => b.customer_id === id && ["pending", "confirmed"].includes(b.status)).reduce((x, b) => x + (b.total ?? 0), 0), 0),
        alias_count: ids.length,
      });
    }
    return out.sort((x, y) => y.outstanding - x.outstanding || String(x.full_name).localeCompare(String(y.full_name)));
  }

  const supabase = {
    _failNext(table, mode) { faults.push({ table, mode }); },
    _failNextRpc(fn) { rpcFaults.push(fn); },
    from(table) {
      if (!Object.hasOwn(tables, table)) throw new Error(`unexpected table ${table}`);
      return {
        select: (cols, opts) => new Builder(table, "select").select(cols, opts),
        insert: (row) => new Builder(table, "insert").insert(row),
        update: (fields) => new Builder(table, "update").update(fields),
        delete: () => new Builder(table, "delete"),
      };
    },
    async rpc(fn, args = {}) {
      try {
        const rpcFaultIdx = rpcFaults.indexOf(fn);
        if (rpcFaultIdx >= 0) {
          rpcFaults.splice(rpcFaultIdx, 1);
          return { data: null, error: err("F0000", "injected_failure") };
        }
        if (Object.hasOwn(ATOMIC_RPCS, fn)) {
          actorGuc = args.p_actor ?? "system";
          try { return { data: atomic(() => ATOMIC_RPCS[fn](args)), error: null }; }
          finally { actorGuc = "system"; }
        }
        if (fn === "outstanding_by_customer") {
          return { data: tables.customers.map((c) => ({ customer_id: c.id, outstanding: outstanding(c.id) })), error: null };
        }
        if (fn === "customer_summaries") return { data: rpcCustomerSummaries(), error: null };
        if (fn === "revenue_stats") return { data: rpcRevenueStats(), error: null };
        if (fn === "customer_commitments") {
          return { data: tables.bookings.filter((b) => b.customer_id === args.p_customer_id && ["pending", "confirmed"].includes(b.status)).reduce((s, b) => s + (b.total ?? 0), 0), error: null };
        }
        if (fn === "customer_outstanding") return { data: outstanding(args.p_customer_id), error: null };
        if (fn === "customer_identity_ids") return { data: identityIds(args.p_customer_id), error: null };
        if (fn === "customer_group_outstanding") return { data: groupOutstanding(args.p_customer_id), error: null };
        if (fn === "customer_group_commitments") {
          return { data: identityIds(args.p_customer_id).reduce((s, id) => s + tables.bookings.filter((b) => b.customer_id === id && ["pending", "confirmed"].includes(b.status)).reduce((x, b) => x + (b.total ?? 0), 0), 0), error: null };
        }
        if (fn === "customer_risk_summary") return { data: rpcRiskSummary(), error: null };
        if (fn === "customer_identity_map") return { data: identityMapRows(), error: null };
        if (fn === "customer_identity_stats") return { data: [identityStatsRow()], error: null };
        if (fn === "customer_claim_preview") {
          const eligible = tables.customers.filter((c) => c.auth_user_id === null && c.phone === args.p_phone
            && !tables.customer_links.some((l) => l.customer_id === c.id && l.auth_user_id === args.p_auth_user_id && l.status === "linked"));
          const ids = new Set(eligible.map((c) => c.id));
          return {
            data: {
              records: eligible.length,
              bookings: tables.bookings.filter((b) => ids.has(b.customer_id)).length,
              names_distinct: new Set(eligible.map((c) => c.full_name)).size,
            },
            error: null,
          };
        }
        if (fn === "assert_credit_available") { assertCredit(args.p_customer_id, args.p_additional_charge ?? 0); return { data: null, error: null }; }
        if (fn === "link_customer_auth") {
          const { p_customer_id, p_auth_user_id, p_method, p_evidence } = args;
          if (p_method !== "admin_assisted") return { data: null, error: err("P0001", "unverified_link_method") };
          if (!p_evidence || String(p_evidence).trim().length < 3) return { data: null, error: err("P0001", "link_evidence_required") };
          const existing = tables.customers.find((c) => c.auth_user_id === p_auth_user_id);
          if (existing && existing.id !== p_customer_id) {
            tables.customer_links.push({ id: crypto.randomUUID(), customer_id: p_customer_id, auth_user_id: p_auth_user_id, link_method: p_method, verified: true, evidence: p_evidence, status: "conflict", created_at: now(), resolved_at: now() });
            return { data: null, error: err("P0001", "auth_user_already_linked") };
          }
          const customer = tables.customers.find((c) => c.id === p_customer_id);
          if (!customer) return { data: null, error: err("P0002", "customer_not_found") };
          const oldRow = { ...customer };
          customer.auth_user_id = p_auth_user_id;
          if (customer.customer_tier === "basic") customer.customer_tier = "standard";
          customer.updated_at = now();
          auditCustomer(oldRow, customer);
          tables.customer_links.push({ id: crypto.randomUUID(), customer_id: p_customer_id, auth_user_id: p_auth_user_id, link_method: p_method, verified: true, evidence: p_evidence, status: "linked", created_at: now(), resolved_at: now() });
          return { data: p_customer_id, error: null };
        }
        return { data: null, error: err("PGRST202", `unknown rpc ${fn}`) };
      } catch (e) {
        return { data: null, error: e.code ? e : err("P0001", String(e.message ?? e)) };
      }
    },
    storage: {
      from(bucket) {
        return {
          async createSignedUploadUrl(path) { return { data: { signedUrl: `${storageOrigin}/storage/v1/object/upload/sign/${bucket}/${path}?token=fake`, token: "fake", path }, error: null }; },
          async createSignedUrl(path, expires) { return { data: { signedUrl: `${storageOrigin}/storage/v1/object/sign/${bucket}/${path}?token=fake&expires=${expires}` }, error: null }; },
          async upload() { return { data: { path: "fake" }, error: null }; },
            async remove() { return { data: [], error: null }; },
        };
      },
    },
    // Test introspection helpers (not part of the real client).
    _tables: tables,
    _outstanding: outstanding,
  };
  return supabase;
}