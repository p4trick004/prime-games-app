import { useEffect, useState } from "react";
import { adminApi } from "../../lib/adminApi";
import { ApiError } from "../../lib/api";
import type { Rental } from "../../lib/adminTypes";
import { EXTENSION_MODE_LABEL, extensionError } from "../../lib/extensions";
import { METHOD_LABEL, fmtStamp, titleCase } from "../../lib/adminLabels";
import { fmtTZS } from "../../lib/format";
import { Field, Modal, useToast } from "./AdminUi";

const METHODS = ["mpesa", "cod", "cash", "bank"] as const;

function modeDetail(mode: string, days: number, blocks: number): string {
  if (mode === "weekend") return "Fixed weekend rate";
  if (mode === "night") return `${blocks} × 12h block${blocks === 1 ? "" : "s"}`;
  if (mode === "starter") return `${days} day${days === 1 ? "" : "s"} at the starter rate`;
  return `${blocks} hour${blocks === 1 ? "" : "s"} at ${fmtTZS(2000)}/hour`;
}

export function ApproveExtensionModal({ rental, onClose, onDone }: { rental: Rental; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const req = rental.extension_request!;
  const [method, setMethod] = useState<(typeof METHODS)[number]>("mpesa");
  const [externalRef, setExternalRef] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const expired = Date.parse(req.current_due_at) <= now;

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  async function submit() {
    if (expired) return;
    setBusy(true); setErr(null);
    try {
      await adminApi("admin_rental_extend", {
        method: "POST",
        body: {
          request_id: req.id,
          method,
          external_reference: externalRef.trim() || undefined,
          notes: notes.trim() || undefined,
        },
      });
      toast(`${rental.booking_ref ?? "Rental"} extended to ${fmtStamp(req.requested_due_at)} — ${fmtTZS(req.amount)} recorded via ${METHOD_LABEL[method]}.`);
      onDone(); onClose();
    } catch (e) {
      setErr(e instanceof ApiError ? extensionError(e.message) : "Could not approve the extension.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title={`Approve extension — ${rental.booking_ref ?? "rental"}`}
      sub={`${rental.customer_name} · ${rental.unit_code ?? "no unit"} · requested from the ${req.requested_by === "guest" ? "guest tracker" : "customer account"}`}
      onClose={onClose}
      footer={<>
        <button className="btn btn-ghost" type="button" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" type="button" onClick={() => void submit()} disabled={busy || expired}>
          {expired ? "Request expired" : busy ? "Recording…" : `Approve & record ${fmtTZS(req.amount)}`}
        </button>
      </>}>
      <dl className="kv-list" style={{ marginBottom: 14 }}>
        <div className="kv"><dt>Current due</dt><dd className="mono">{fmtStamp(req.current_due_at)}</dd></div>
        <div className="kv"><dt>New due</dt><dd className="mono gold">{fmtStamp(req.requested_due_at)}</dd></div>
        <div className="kv"><dt>Package</dt><dd>{EXTENSION_MODE_LABEL[req.mode]} · {modeDetail(req.mode, req.days, req.blocks)}</dd></div>
        <div className="kv"><dt>Charge</dt><dd className="mono gold">{fmtTZS(req.amount)}</dd></div>
        {req.note ? <div className="kv"><dt>Customer note</dt><dd>{req.note}</dd></div> : null}
      </dl>
      <div className="field-row">
        <Field label="Payment method">
          <select value={method} onChange={(e) => setMethod(e.target.value as (typeof METHODS)[number])}>
            {METHODS.map((m) => <option key={m} value={m}>{METHOD_LABEL[m] ?? titleCase(m)}</option>)}
          </select>
        </Field>
        <Field label="External reference (optional)">
          <input value={externalRef} maxLength={200} onChange={(e) => setExternalRef(e.target.value)} placeholder="M-Pesa receipt no." />
        </Field>
      </div>
      <Field label="Notes (optional)">
        <input value={notes} maxLength={1000} onChange={(e) => setNotes(e.target.value)} placeholder="Payment received…" />
      </Field>
      <p className="hint" style={{ marginTop: 0 }}>
        Approving records a settled {METHOD_LABEL[method] ?? method} receipt, adds the charge and moves the due time in one
        transaction. This must be completed before the current due time; after that the request expires and no receipt can
        be recorded. The customer is notified by SMS.
      </p>
      {expired ? <p className="form-error" role="alert">The original due time has passed. This request can no longer be approved.</p> : null}
      {err ? <p className="form-error" role="alert">{err}</p> : null}
    </Modal>
  );
}

export function DeclineExtensionModal({ rental, onClose, onDone }: { rental: Rental; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const req = rental.extension_request!;
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function submit() {
    setBusy(true); setErr(null);
    try {
      await adminApi("admin_extension_decline", {
        method: "POST",
        body: { request_id: req.id, reason: reason.trim() || undefined },
      });
      toast(`Extension declined for ${rental.booking_ref ?? "rental"} — the customer is notified.`);
      onDone(); onClose();
    } catch (e) {
      setErr(e instanceof ApiError ? extensionError(e.message) : "Could not decline the extension.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title={`Decline extension — ${rental.booking_ref ?? "rental"}`}
      sub={`${rental.customer_name} · requested due ${fmtStamp(req.requested_due_at)} · ${fmtTZS(req.amount)}`}
      onClose={onClose}
      footer={<>
        <button className="btn btn-ghost" type="button" onClick={onClose}>Cancel</button>
        <button className="btn btn-gold" type="button" onClick={() => void submit()} disabled={busy}>
          {busy ? "Declining…" : "Decline request"}
        </button>
      </>}>
      <p className="hint" style={{ marginTop: 0 }}>
        The due time does not move and no payment is recorded. The customer gets an SMS that the extension
        was declined.
      </p>
      <Field label="Internal reason (optional)">
        <input value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder="e.g. console already reserved" />
      </Field>
      {err ? <p className="form-error" role="alert">{err}</p> : null}
    </Modal>
  );
}

interface TrackerLinkState {
  url: string | null;
  expires_at: string | null;
  revoked: boolean;
}

export function TrackerModal({ rental, onClose }: { rental: Rental; onClose: () => void }) {
  const toast = useToast();
  const [state, setState] = useState<TrackerLinkState | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let alive = true;
    adminApi<TrackerLinkState>("admin_tracking_link", { params: { rental_id: rental.id } })
      .then((d) => { if (alive) setState(d); })
      .catch((e) => {
        if (!alive) return;
        setErr(e instanceof ApiError && e.message === "not_guest"
          ? "Registered customers use their account dashboard — only guest rentals get a tracker link."
          : e instanceof ApiError ? extensionError(e.message) : "Could not load the tracker link.");
      });
    return () => { alive = false; };
  }, [rental.id]);

  async function copy() {
    if (!state?.url) return;
    try {
      await navigator.clipboard.writeText(state.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast("Copy failed — select the link and copy it manually.", "err");
    }
  }

  async function revoke() {
    setBusy(true);
    try {
      const res = await adminApi<{ revoked_at: string }>("admin_tracking_revoke", { method: "POST", body: { rental_id: rental.id } });
      setState((s) => s ? { ...s, revoked: true, url: null, expires_at: res.revoked_at } : s);
      toast("Tracker link revoked. The old URL stops working immediately.");
    } catch {
      toast("Could not revoke the link.", "err");
    } finally {
      setBusy(false);
    }
  }

  async function reissue() {
    setBusy(true);
    try {
      const res = await adminApi<TrackerLinkState>("admin_tracking_reissue", { method: "POST", body: { rental_id: rental.id } });
      setState(res);
      setCopied(false);
      toast("New tracker link issued — share it with the guest.");
    } catch {
      toast("Could not issue a new link.", "err");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title={`Guest tracker — ${rental.booking_ref ?? "rental"}`}
      sub={`${rental.customer_name} · ${rental.unit_code ?? "no unit"} · valid during the rental and 3 days after return`}
      onClose={onClose}
      footer={<button className="btn btn-ghost" type="button" onClick={onClose}>Close</button>}>
      {err ? <p className="form-error" role="alert">{err}</p> : null}
      {!state && !err ? <div className="spinner" /> : null}
      {state ? (
        <>
          {state.revoked ? (
            <p className="hint" style={{ marginTop: 0 }}>
              <strong>Revoked {fmtStamp(state.expires_at)}.</strong> Issue a new link if the guest still needs access.
            </p>
          ) : (
            <>
              <Field label="Shareable link">
                <input readOnly value={state.url ?? ""} onFocus={(e) => e.currentTarget.select()} />
              </Field>
              <p className="hint" style={{ marginTop: 0 }}>
                {rental.status === "returned" && rental.actual_return_at
                  ? `Expires ${fmtStamp(new Date(Date.parse(rental.actual_return_at) + 3 * 86400000).toISOString())} — 3 days after the return.`
                  : "Valid during the rental and 3 days after the return. The guest sees live status and can request an extension."}
              </p>
            </>
          )}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 4 }}>
            {state.url ? <button className="btn btn-primary btn-sm" type="button" onClick={() => void copy()} disabled={busy}>{copied ? "Copied ✓" : "Copy link"}</button> : null}
            {!state.revoked ? <button className="btn btn-ghost btn-sm" type="button" onClick={() => void revoke()} disabled={busy}>Revoke</button> : null}
            <button className="btn btn-ghost btn-sm" type="button" onClick={() => void reissue()} disabled={busy}>{state.revoked ? "Issue new link" : "Rotate link"}</button>
          </div>
        </>
      ) : null}
    </Modal>
  );
}
