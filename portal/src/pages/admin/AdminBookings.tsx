import { useEffect, useMemo, useRef, useState } from "react";
import { adminApi } from "../../lib/adminApi";
import { ApiError } from "../../lib/api";
import type { Booking, BookingStatus, ConsoleUnit, Rental, RentalStatus } from "../../lib/adminTypes";
import {
  BOOKING_STATUS_TONE, CONDITION_LABEL, fmtDay, fmtStamp, PACKAGE_LABEL,
  PAYMENT_STATUS_TONE, RENTAL_STATUS_LABEL, RENTAL_STATUS_TONE, titleCase, ZONE_LABEL,
} from "../../lib/adminLabels";
import { Badge, Timer } from "../../components/ui";
import { Field, Modal, pingAlerts, useAsync, useToast } from "../../components/admin/AdminUi";
import { SettleLateFeeModal, type LateFeeTarget } from "../../components/admin/SettleLateFeeModal";
import { ApproveExtensionModal, DeclineExtensionModal, TrackerModal } from "../../components/admin/ExtensionModals";
import { NOTIFICATION_KIND_LABEL, NOTIFICATION_STATUS_TONE } from "../../lib/extensions";
import { fmtTZS, returnDateTime, toDateTimeInput } from "../../lib/format";

const TABS: ("all" | BookingStatus)[] = ["all", "pending", "confirmed", "delivered", "completed", "cancelled"];
const CONDITIONS = ["excellent", "good", "fair", "poor"] as const;
const RENTAL_TABS: ("all" | RentalStatus)[] = ["all", "active", "overdue", "returned", "scheduled", "cancelled"];

function assignError(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.message === "booking_not_assignable") return "Only pending or confirmed bookings can be assigned.";
    if (e.message === "console_not_available") return "That console is not available — pick another unit.";
    if (e.message === "console_in_maintenance") return "That console has an open repair ticket — pick another unit.";
    if (e.message === "rental_already_exists") return "This booking already has an active or returned rental.";
    if (e.message === "invalid_input") return "Check the expected return date — it must be in the future.";
  }
  return e instanceof Error ? e.message : "Could not assign the console.";
}

function activateError(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.message === "credit_limit_exceeded") return "Credit gate: this customer must settle the balance (Basic/Standard) or is over their premium credit limit. Tick \"Payment received\" to record it, or take payment first.";
    if (e.message === "customer_not_active") return "Customer is suspended or blacklisted — handover blocked.";
    if (e.message === "rental_not_assigned") return "No console is assigned to this booking — confirm it with a unit first.";
    if (e.message === "booking_not_confirmed") return "Only confirmed bookings can be handed over.";
    if (e.message === "console_not_available") return "The reserved console is no longer available — reassign a unit.";
    if (e.message === "console_in_maintenance") return "The reserved console has an open repair ticket — reassign a unit.";
    if (e.message === "rental_already_exists") return "This booking already has an active rental.";
  }
  return e instanceof Error ? e.message : "Handover failed.";
}

function defaultReturnFor(booking: Booking): Date {
  return returnDateTime(
    booking.start_date,
    booking.start_time,
    booking.package_key === "weekend" ? 2 : booking.days,
    booking.package_key,
  );
}

function AssignModal({ booking, onClose, onDone }: { booking: Booking; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const consoles = useAsync(() => adminApi<{ items: ConsoleUnit[] }>("admin_consoles", { params: { status: "available" } }).then((r) => r.items), []);
  const [consoleId, setConsoleId] = useState(booking.console_id ?? "");
  const [condition, setCondition] = useState<(typeof CONDITIONS)[number]>(booking.rental_condition_out ?? "excellent");
  const [returnAt, setReturnAt] = useState(() =>
    toDateTimeInput(booking.rental_expected_return_at ? new Date(booking.rental_expected_return_at) : defaultReturnFor(booking)));
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const editing = booking.status === "confirmed";

  async function submit() {
    setBusy(true); setErr(null);
    try {
      await adminApi("admin_booking_confirm", {
        method: "POST",
        body: {
          booking_id: booking.id,
          console_id: consoleId,
          expected_return_at: new Date(returnAt).toISOString(),
          condition_out: condition,
          notes: notes.trim() || undefined,
        },
      });
      toast(`${booking.ref} ${editing ? "assignment updated" : "confirmed"} — console reserved.`);
      onDone(); onClose();
    } catch (e) {
      setErr(assignError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title={`${editing ? "Change console" : "Confirm & assign"} — ${booking.ref}`}
      sub={`${booking.customer_name} · ${PACKAGE_LABEL[booking.package_key] ?? booking.package_key} · ${fmtTZS(booking.total)} (${booking.payment_status})`}
      onClose={onClose}
      footer={<>
        <button className="btn btn-ghost" type="button" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" type="button" onClick={submit} disabled={busy || !consoleId}>
          {busy ? "Saving…" : editing ? "Update assignment" : "Confirm & assign"}
        </button>
      </>}>
      <p className="hint" style={{ margin: "0 0 10px" }}>
        Confirming reserves the console and sets the rental window. Payment is confirmed and the timer starts at handover.
      </p>
      {consoles.loading ? <div className="spinner" /> : (
        <Field label="Console unit (available only)">
          <select value={consoleId} onChange={(e) => setConsoleId(e.target.value)}>
            <option value="">Select a unit…</option>
            {(consoles.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.unit_code} — {c.model} ({CONDITION_LABEL[c.condition_grade]})</option>)}
          </select>
        </Field>
      )}
      <div className="field-row">
        <Field label="Condition out">
          <select value={condition} onChange={(e) => setCondition(e.target.value as (typeof CONDITIONS)[number])}>
            {CONDITIONS.map((c) => <option key={c} value={c}>{CONDITION_LABEL[c]}</option>)}
          </select>
        </Field>
        <Field label="Expected return">
          <input type="datetime-local" value={returnAt} onChange={(e) => setReturnAt(e.target.value)} />
        </Field>
      </div>
      <Field label="Notes (optional)"><input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Accessories handed over…" /></Field>
      {err ? <p className="form-error" role="alert">{err}</p> : null}
    </Modal>
  );
}

function ActivateModal({ booking, onClose, onDone }: { booking: Booking; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const paid = booking.payment_status === "paid";
  const [settle, setSettle] = useState(!paid);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function submit() {
    setBusy(true); setErr(null);
    try {
      await adminApi("admin_rental_activate", {
        method: "POST",
        body: { booking_id: booking.id, settle },
      });
      toast(`${booking.ref} handed over — timer started${settle ? ", payment recorded" : ""}.`);
      onDone(); onClose();
    } catch (e) {
      setErr(activateError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title={`Hand over — ${booking.ref}`} sub={`${booking.customer_name} · ${PACKAGE_LABEL[booking.package_key] ?? booking.package_key} · ${fmtTZS(booking.total)}`}
      onClose={onClose}
      footer={<>
        <button className="btn btn-ghost" type="button" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" type="button" onClick={submit} disabled={busy}>{busy ? "Activating…" : "Confirm payment & start timer"}</button>
      </>}>
      <dl className="kv">
        <dt>Console</dt>
        <dd className="mono cyan">{booking.unit_code ?? "—"}</dd>
        <dt>Due back</dt>
        <dd className="mono gold">{booking.rental_expected_return_at ? fmtStamp(booking.rental_expected_return_at) : "—"}</dd>
        <dt>Payment method</dt>
        <dd>{booking.payment_method === "cod" ? "Cash on delivery" : "M-Pesa (pay now)"}</dd>
        <dt>Payment status</dt>
        <dd>
          <Badge tone={PAYMENT_STATUS_TONE[booking.payment_status]}>{titleCase(booking.payment_status)}</Badge>
          {booking.payment_status !== "paid" && booking.payment_claimed_at ? (
            <div className="hint" style={{ marginTop: 3 }}>Customer says they paid via M-Pesa at {fmtStamp(booking.payment_claimed_at)} — match it before ticking below.</div>
          ) : null}
        </dd>
      </dl>
      {!paid ? (
        <label style={{ display: "flex", gap: 8, alignItems: "flex-start", margin: "12px 0" }}>
          <input type="checkbox" checked={settle} onChange={(e) => setSettle(e.target.checked)} style={{ marginTop: 3 }} />
          <span>
            <strong>Payment received — record {fmtTZS(booking.total)} now.</strong>
            <span className="hint" style={{ display: "block" }}>
              Adds a receipt to the ledger and clears the credit gate. Leave unticked only for premium customers paying on credit.
            </span>
          </span>
        </label>
      ) : (
        <p className="hint" style={{ margin: "12px 0" }}>Already marked paid — the balance is on the ledger.</p>
      )}
      <p className="hint" style={{ margin: 0 }}>
        Activating sets the rental start to now; the countdown to the expected return is the same timer the customer sees on their dashboard (or on the guest tracking page).
      </p>
      {err ? <p className="form-error" role="alert">{err}</p> : null}
    </Modal>
  );
}

const LATE_FEE_PER_HOUR = 2000;

// Mirrors the server rule (0021): complete hours late × 2,000. Shown as a
// preview only — the database computes and stores the authoritative amount.
function lateFeePreview(dueIso: string | null, at: number): number {
  if (!dueIso) return 0;
  const due = new Date(dueIso).getTime();
  if (!Number.isFinite(due) || at <= due) return 0;
  return Math.floor((at - due) / 3600000) * LATE_FEE_PER_HOUR;
}

function extensionActionable(rental: Rental): boolean {
  return Boolean(rental.extension_request && rental.status === "active"
    && Date.parse(rental.extension_request.current_due_at) > Date.now());
}

function returnError(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.message === "rental_not_active") return "This rental is already closed — nothing to change.";
    if (e.message === "backdate_reason_required") return "An earlier return time needs a reason (at least 3 characters).";
    if (e.message === "invalid_input") return "Check the return time — it cannot be in the future or before the rental started.";
  }
  return e instanceof Error ? e.message : "Return failed.";
}

// The end-rental dialog works from either row source: the Rentals tab (full
// rental) or a delivered/overdue booking row (rental fields mapped on the booking).
type ReturnTarget = {
  id: string;
  booking_ref: string | null;
  customer_name: string;
  unit_code: string | null;
  expected_return_at: string | null;
  status: RentalStatus;
};

function ReturnModal({ rental, onClose, onDone }: { rental: ReturnTarget; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  // Blank means "use server time at confirmation" — the default path.
  const [entered, setEntered] = useState("");
  const [reason, setReason] = useState("");
  const [condition, setCondition] = useState<(typeof CONDITIONS)[number]>("good");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(id);
  }, []);

  const enteredMs = entered ? new Date(entered).getTime() : null;
  const backdated = enteredMs !== null && enteredMs < now - 120000;
  const fee = lateFeePreview(rental.expected_return_at, enteredMs ?? now);
  const reasonMissing = backdated && reason.trim().length < 3;

  async function submit() {
    if (reasonMissing) { setErr("An earlier return time needs a reason (at least 3 characters)."); return; }
    setBusy(true); setErr(null);
    try {
      await adminApi("admin_rental_return", {
        method: "POST",
        body: {
          rental_id: rental.id,
          actual_return_at: entered ? new Date(entered).toISOString() : undefined,
          reason: backdated ? reason.trim() : undefined,
          condition_in: condition,
          notes: notes.trim() || undefined,
        },
      });
      toast(`${rental.booking_ref ?? "Rental"} closed — console freed, booking completed${fee > 0 ? `, ${fmtTZS(fee)} late fee pending` : ""}.`);
      onDone(); onClose();
    } catch (e) {
      setErr(returnError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title={`End rental — ${rental.booking_ref ?? rental.id}`} sub={`${rental.customer_name} · unit ${rental.unit_code ?? "—"}`}
      onClose={onClose}
      footer={<>
        <button className="btn btn-ghost" type="button" onClick={onClose} disabled={busy}>Cancel</button>
        <button className="btn btn-primary" type="button" onClick={submit} disabled={busy || reasonMissing}>{busy ? "Processing…" : "Confirm return"}</button>
      </>}>
      <dl className="kv">
        <dt>Rental</dt>
        <dd className="mono cyan">{rental.booking_ref ?? rental.id.slice(0, 8)}</dd>
        <dt>Console</dt>
        <dd className="mono">{rental.unit_code ?? "—"}</dd>
        <dt>Due back</dt>
        <dd className="mono gold">{rental.expected_return_at ? fmtStamp(rental.expected_return_at) : "—"}</dd>
        <dt>Late fee</dt>
        <dd className="mono" style={{ color: fee > 0 ? "var(--gold)" : "var(--green)" }}>{fmtTZS(fee)}</dd>
      </dl>
      <p className="hint" style={{ marginTop: 0 }}>
        Calculated on the server as complete hours late × {fmtTZS(LATE_FEE_PER_HOUR)}. Closing a rental does not cancel an outstanding balance.
      </p>
      <div className="field-row">
        <Field label="Condition in">
          <select value={condition} onChange={(e) => setCondition(e.target.value as (typeof CONDITIONS)[number])}>
            {CONDITIONS.map((c) => <option key={c} value={c}>{CONDITION_LABEL[c]}</option>)}
          </select>
        </Field>
        <Field label="Returned at (optional backdate)">
          <input type="datetime-local" value={entered} max={toDateTimeInput(new Date(now))} onChange={(e) => setEntered(e.target.value)} />
        </Field>
      </div>
      <p className="hint" style={{ marginTop: 0 }}>
        {entered ? "Using the time you entered." : "Using the server time when you confirm."} Earlier times than the current moment are audited with a reason.
      </p>
      {backdated ? (
        <Field label="Reason for earlier return time (required)">
          <input value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder="Why is the return being recorded earlier than now?" />
        </Field>
      ) : null}
      <Field label="Notes (optional)"><input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Damage check, accessories returned…" /></Field>
      {err ? <p className="form-error" role="alert">{err}</p> : null}
    </Modal>
  );
}

export function AdminBookings() {
  const toast = useToast();
  const [tab, setTab] = useState<"all" | BookingStatus | "rentals">("all");
  const [rentalTab, setRentalTab] = useState<"all" | RentalStatus>("all");
  const [nonce, setNonce] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [assignFor, setAssignFor] = useState<Booking | null>(null);
  const [activateFor, setActivateFor] = useState<Booking | null>(null);
  const [returnFor, setReturnFor] = useState<ReturnTarget | null>(null);
  const [settleFor, setSettleFor] = useState<LateFeeTarget | null>(null);
  const [approveFor, setApproveFor] = useState<Rental | null>(null);
  const [declineFor, setDeclineFor] = useState<Rental | null>(null);
  const [trackFor, setTrackFor] = useState<Rental | null>(null);
  const [offset, setOffset] = useState(0);
  const [pages, setPages] = useState<Booking[][]>([]);

  const isRentals = tab === "rentals";
  const statusParam = tab === "all" || isRentals ? undefined : tab;

  const bookings = useAsync(async () => {
    const r = await adminApi<{ items: Booking[]; hasMore: boolean; nextOffset: number }>("admin_bookings", {
      params: { status: statusParam, offset: offset || undefined },
    });
    return r;
  }, [nonce, tab, offset]);

  const rentals = useAsync(() => adminApi<{ items: Rental[] }>("admin_rentals", {
    params: { status: rentalTab === "all" ? undefined : rentalTab },
  }).then((r) => r.items), [nonce, rentalTab]);

  // Accumulate pages for the current filter; reset when the filter changes.
  const rows = useMemo(() => {
    const items = bookings.data?.items ?? [];
    if (offset === 0) return items;
    return [...pages.flat(), ...items];
  }, [bookings.data, offset, pages]);

  const reload = () => { setOffset(0); setPages([]); setNonce((n) => n + 1); pingAlerts(); };

  // Pop a toast the moment a rental on screen crosses its due time. Rentals
  // already late when the page opens stay quiet here — the bell covers them.
  const prevNow = useRef(Date.now());
  const announced = useRef(new Set<string>());
  useEffect(() => {
    const id = setInterval(() => {
      const now = Date.now();
      const prev = prevNow.current;
      prevNow.current = now;
      for (const r of rentals.data ?? []) {
        if (!r.expected_return_at || (r.status !== "active" && r.status !== "overdue")) continue;
        const due = new Date(r.expected_return_at).getTime();
        if (prev < due && due <= now && !announced.current.has(r.id)) {
          announced.current.add(r.id);
          toast(`${r.unit_code ?? "Unit"} · ${r.booking_ref ?? "rental"} hit its return time — timer is now counting overtime.`);
          pingAlerts();
        }
      }
    }, 1000);
    return () => clearInterval(id);
  }, [rentals.data, toast]);

  function loadMore() {
    if (!bookings.data?.hasMore) return;
    setPages((p) => [...p, bookings.data!.items]);
    setOffset(bookings.data!.nextOffset);
  }

  async function setStatus(b: Booking, status: BookingStatus) {
    if (busy) return;
    setBusy(b.id);
    try {
      await adminApi("admin_booking_update", { method: "POST", body: { id: b.id, status } });
      toast(`${b.ref} → ${titleCase(status)}.${status === "cancelled" ? " Reserved console released — no payment is due." : ""}`);
      reload();
    } catch (e) { toast(e instanceof Error ? e.message : "Update failed.", "err"); }
    finally { setBusy(null); }
  }

  async function togglePaid(b: Booking) {
    if (busy) return;
    setBusy(b.id);
    try {
      await adminApi("admin_booking_update", { method: "POST", body: { id: b.id, payment_status: b.payment_status === "paid" ? "unpaid" : "paid" } });
      toast(`${b.ref} marked ${b.payment_status === "paid" ? "unpaid" : "paid"}.`);
      reload();
    } catch (e) { toast(e instanceof Error ? e.message : "Update failed.", "err"); }
    finally { setBusy(null); }
  }

  function notificationToast(res: { sent?: number; pending?: number; failed?: number; stale?: number; reset?: number; recovered?: number }) {
    const parts = [`${res.sent ?? 0} sent`];
    if (res.recovered) parts.push(`${res.recovered} recovered`);
    if (res.pending) parts.push(`${res.pending} waiting`);
    if (res.failed) parts.push(`${res.failed} failed`);
    if (res.stale) parts.push(`${res.stale} stale`);
    if (res.reset) parts.push(`${res.reset} requeued`);
    toast(`Notifications: ${parts.join(" · ")}.`, res.failed ? "err" : "ok");
  }

  async function retryNotification(r: Rental) {
    if (busy) return;
    setBusy(r.id);
    try {
      const res = await adminApi<{ sent: number; pending: number; failed: number; stale: number; reset: number }>(
        "admin_notifications_retry", { method: "POST", body: { rental_id: r.id } });
      notificationToast(res);
      reload();
    } catch (e) { toast(e instanceof Error ? e.message : "Retry failed.", "err"); }
    finally { setBusy(null); }
  }

  async function sendQueued() {
    if (busy) return;
    setBusy("dispatch");
    try {
      const res = await adminApi<{ sent: number; pending: number; failed: number; stale: number }>(
        "admin_notifications_retry", { method: "POST", body: {} });
      notificationToast(res);
      reload();
    } catch (e) { toast(e instanceof Error ? e.message : "Dispatch failed.", "err"); }
    finally { setBusy(null); }
  }

  if (bookings.loading && offset === 0 && !isRentals) return <div className="spinner" />;
  if (bookings.error && !isRentals) return <p className="form-error">{bookings.error}</p>;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Bookings &amp; Rentals</h1>
          <p>Confirm and assign a console, hand over by confirming payment, then follow every timer and process returns.</p>
        </div>
      </div>

      <div className="adm-tabs" style={{ marginTop: 8 }}>
        {TABS.map((t) => (
          <button key={t} type="button" className={`adm-tab${tab === t ? " active" : ""}`} onClick={() => { setTab(t); setOffset(0); setPages([]); }}>
            {t === "all" ? "All" : titleCase(t)}
          </button>
        ))}
        <button type="button" className={`adm-tab${isRentals ? " active" : ""}`} onClick={() => setTab("rentals")}>Rentals</button>
      </div>

      {!isRentals ? (
        rows.length === 0 ? (
          <div className="empty"><strong>No bookings here</strong>Nothing matches this filter yet.</div>
        ) : (
          <>
            <div className="table-wrap">
              <table className="data">
                <thead><tr><th>Ref</th><th>Customer</th><th>Package</th><th>Unit</th><th>Timer</th><th>Window</th><th>Total</th><th>Payment</th><th>Status</th><th>Actions</th></tr></thead>
                <tbody>
                  {rows.map((b) => (
                    <tr key={b.id}>
                      <td className="mono cyan">{b.ref}</td>
                      <td><strong>{b.customer_name}</strong><div style={{ color: "var(--dim)", fontSize: ".78rem" }}>{ZONE_LABEL[b.zone_key] ?? b.zone_key}</div></td>
                      <td>{PACKAGE_LABEL[b.package_key] ?? titleCase(b.package_key)} · {b.days}d</td>
                      <td className="mono">{b.unit_code ?? "—"}</td>
                      <td>
                        {b.rental_status === "active" || b.rental_status === "overdue" ? (
                          b.rental_expected_return_at ? <Timer to={new Date(b.rental_expected_return_at)} /> : <span className="hint">—</span>
                        ) : b.rental_status === "scheduled" ? (
                          <span className="hint">starts at handover</span>
                        ) : (
                          <span className="hint">—</span>
                        )}
                      </td>
                      <td className="mono">{fmtDay(b.start_date)}<div style={{ color: "var(--dim)", fontSize: ".78rem" }}>{fmtStamp(b.created_at)}</div></td>
                      <td className="mono">{fmtTZS(b.total)}</td>
                      <td>
                        {b.status === "cancelled"
                          ? <span className="hint">—</span>
                          : <>
                              <Badge tone={PAYMENT_STATUS_TONE[b.payment_status]}>{titleCase(b.payment_status)}</Badge>
                              {b.payment_status !== "paid" && b.payment_claimed_at ? (
                                <div className="hint" style={{ fontSize: ".72rem", marginTop: 3 }}>claims paid · {fmtStamp(b.payment_claimed_at)}</div>
                              ) : null}
                            </>}
                      </td>
                      <td><Badge tone={BOOKING_STATUS_TONE[b.status]}>{titleCase(b.status)}</Badge></td>
                      <td>
                        <span style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                          {b.status === "pending" ? <button className="btn btn-primary btn-sm" disabled={!!busy} onClick={() => setAssignFor(b)}>Confirm &amp; assign</button> : null}
                          {b.status === "confirmed" && !b.unit_code ? <button className="btn btn-primary btn-sm" disabled={!!busy} onClick={() => setAssignFor(b)}>Assign unit</button> : null}
                          {b.status === "confirmed" && b.unit_code ? <button className="btn btn-primary btn-sm" disabled={!!busy} onClick={() => setActivateFor(b)}>Hand over</button> : null}
                          {b.status === "confirmed" && b.unit_code ? <button className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => setAssignFor(b)}>Change unit</button> : null}
                          {b.rental_id && (b.rental_status === "active" || b.rental_status === "overdue") ? (
                            <button className="btn btn-primary btn-sm" disabled={!!busy} onClick={() => setReturnFor({
                              id: b.rental_id!, booking_ref: b.ref, customer_name: b.customer_name,
                              unit_code: b.unit_code, expected_return_at: b.rental_expected_return_at,
                              status: b.rental_status!,
                            })}>End rental</button>
                          ) : null}
                          {b.status === "pending" || b.status === "confirmed" ? <button className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => setStatus(b, "cancelled")}>Cancel</button> : null}
                          {b.status !== "cancelled" ? <button className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => togglePaid(b)}>{b.payment_status === "paid" ? "Unpay" : "Mark paid"}</button> : null}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div style={{ display: "flex", gap: 10, marginTop: 12, alignItems: "center" }}>
              {bookings.data?.hasMore ? <button className="btn btn-ghost btn-sm" type="button" onClick={loadMore} disabled={bookings.loading}>Load more</button> : null}
              <span className="hint">{rows.length} shown</span>
            </div>
          </>
        )
      ) : (
        <>
          <div style={{ display: "flex", gap: 12, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", marginTop: 14 }}>
            <div className="adm-tabs">
              {RENTAL_TABS.map((t) => (
                <button key={t} type="button" className={`adm-tab${rentalTab === t ? " active" : ""}`} onClick={() => setRentalTab(t)}>
                  {t === "all" ? "All" : RENTAL_STATUS_LABEL[t]}
                </button>
              ))}
            </div>
            <button className="btn btn-ghost btn-sm" type="button" disabled={!!busy} onClick={() => void sendQueued()}>
              Send queued notifications
            </button>
          </div>
          {rentals.loading ? <div className="spinner" /> : null}
          {rentals.error ? <p className="form-error">{rentals.error}</p> : null}
          {!rentals.loading && (rentals.data ?? []).length === 0 ? (
            <div className="empty"><strong>No rentals here</strong>Confirming a booking reserves a unit; handover starts its timer.</div>
          ) : null}
          {!rentals.loading && (rentals.data ?? []).length > 0 ? (
            <div className="table-wrap">
              <table className="data">
                <thead><tr><th>Booking</th><th>Customer</th><th>Unit</th><th>Out</th><th>Due back</th><th>Timer</th><th>Returned</th><th>Late fee</th><th>Extension</th><th>Notify</th><th>Status</th><th></th></tr></thead>
                <tbody>
                  {rentals.data!.map((r) => (
                    <tr key={r.id}>
                      <td className="mono cyan">{r.booking_ref ?? "—"}</td>
                      <td><strong>{r.customer_name}</strong></td>
                      <td className="mono">{r.unit_code ?? "—"}</td>
                      <td className="mono">{fmtStamp(r.start_at)}</td>
                      <td className="mono gold">{fmtStamp(r.expected_return_at)}</td>
                      <td>
                        {r.status === "active" || r.status === "overdue" ? (
                          r.expected_return_at ? <Timer to={new Date(r.expected_return_at)} /> : <span className="hint">—</span>
                        ) : r.status === "scheduled" ? (
                          <span className="hint">starts at handover</span>
                        ) : (
                          <span className="hint">—</span>
                        )}
                      </td>
                      <td className="mono">{fmtStamp(r.actual_return_at)}</td>
                      <td className="mono">
                        {r.late_fee ? fmtTZS(r.late_fee) : "—"}
                        {r.late_fee_due > 0 ? (
                          <div><Badge tone="gold">{fmtTZS(r.late_fee_due)} due</Badge></div>
                        ) : r.late_fee ? (
                          <div><Badge tone="green">Settled</Badge></div>
                        ) : null}
                      </td>
                      <td className="mono">
                        {r.extension_fee > 0 ? <div>+{fmtTZS(r.extension_fee)}</div> : <span className="hint">—</span>}
                        {extensionActionable(r) ? (
                          <div><Badge tone="gold">+{fmtTZS(r.extension_request!.amount)} pending</Badge></div>
                        ) : null}
                      </td>
                      <td>
                        {r.last_notification ? (
                          <div style={{ display: "flex", flexDirection: "column", gap: 3, alignItems: "flex-start" }}>
                            <Badge tone={NOTIFICATION_STATUS_TONE[r.last_notification.status]}>
                              {titleCase(r.last_notification.status).toUpperCase()}
                            </Badge>
                            <span className="hint" style={{ fontSize: ".72rem" }}>
                              {NOTIFICATION_KIND_LABEL[r.last_notification.kind] ?? titleCase(r.last_notification.kind)}
                            </span>
                            {r.last_notification.status === "failed" || r.last_notification.status === "stale" ? (
                              <button className="btn btn-ghost btn-sm" type="button" disabled={!!busy} onClick={() => void retryNotification(r)}>Retry</button>
                            ) : null}
                          </div>
                        ) : <span className="hint">—</span>}
                      </td>
                      <td><Badge tone={RENTAL_STATUS_TONE[r.status]}>{RENTAL_STATUS_LABEL[r.status]}</Badge></td>
                      <td>
                        <span style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                          {extensionActionable(r) ? (
                            <>
                              <button className="btn btn-primary btn-sm" disabled={!!busy} onClick={() => setApproveFor(r)}>
                                Approve +{fmtTZS(r.extension_request!.amount)}
                              </button>
                              <button className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => setDeclineFor(r)}>Decline</button>
                            </>
                          ) : null}
                          {r.is_guest ? <button className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => setTrackFor(r)}>Track link</button> : null}
                          {r.status === "active" || r.status === "overdue" ? <button className="btn btn-primary btn-sm" disabled={!!busy} onClick={() => setReturnFor(r)}>End rental</button> : null}
                          {(r.late_fee_due ?? 0) > 0 ? <button className="btn btn-gold btn-sm" disabled={!!busy} onClick={() => setSettleFor(r)}>Settle late fee</button> : null}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </>
      )}

      {assignFor ? <AssignModal booking={assignFor} onClose={() => setAssignFor(null)} onDone={reload} /> : null}
      {activateFor ? <ActivateModal booking={activateFor} onClose={() => setActivateFor(null)} onDone={reload} /> : null}
      {returnFor ? <ReturnModal rental={returnFor} onClose={() => setReturnFor(null)} onDone={reload} /> : null}
      {settleFor ? <SettleLateFeeModal rental={settleFor} onClose={() => setSettleFor(null)} onDone={reload} /> : null}
      {approveFor?.extension_request ? <ApproveExtensionModal rental={approveFor} onClose={() => setApproveFor(null)} onDone={reload} /> : null}
      {declineFor?.extension_request ? <DeclineExtensionModal rental={declineFor} onClose={() => setDeclineFor(null)} onDone={reload} /> : null}
      {trackFor ? <TrackerModal rental={trackFor} onClose={() => setTrackFor(null)} /> : null}
    </>
  );
}