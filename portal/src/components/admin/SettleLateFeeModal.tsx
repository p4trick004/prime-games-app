import { useState } from "react";
import { adminApi } from "../../lib/adminApi";
import { ApiError } from "../../lib/api";
import { METHOD_LABEL } from "../../lib/adminLabels";
import { fmtTZS } from "../../lib/format";
import { Field, Modal, useToast } from "./AdminUi";

const METHODS = ["mpesa", "cod", "cash", "bank"] as const;

export type LateFeeTarget = {
  id: string;
  booking_ref: string | null;
  customer_name: string;
  unit_code: string | null;
  late_fee: number | null;
  late_fee_settled: number;
  late_fee_due: number;
};

function settleError(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.message === "late_fee_settled") return "This late fee is already settled.";
    if (e.message === "late_fee_none") return "This rental has no late fee to settle.";
    if (e.message === "rental_not_found") return "The rental no longer exists.";
    if (e.message === "invalid_input") return "Pick a valid payment method.";
  }
  return e instanceof Error ? e.message : "Could not settle the late fee.";
}

// Full settlement only: the server derives the amount and appends one settled
// receipt linked to the rental (so the receipt matches the returned cycle).
export function SettleLateFeeModal({ rental, onClose, onDone }: {
  rental: LateFeeTarget; onClose: () => void; onDone: () => void;
}) {
  const toast = useToast();
  const [method, setMethod] = useState<(typeof METHODS)[number]>("mpesa");
  const [extRef, setExtRef] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const due = Math.max(0, rental.late_fee_due ?? 0);

  async function submit() {
    setBusy(true); setErr(null);
    try {
      await adminApi("admin_rental_settle_late_fee", {
        method: "POST",
        body: {
          rental_id: rental.id,
          method,
          external_reference: extRef.trim() || undefined,
          notes: notes.trim() || undefined,
        },
      });
      toast(`${rental.booking_ref ?? "Rental"} late fee settled — ${fmtTZS(due)} receipt recorded.`);
      onDone(); onClose();
    } catch (e) {
      setErr(settleError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title={`Settle late fee — ${rental.booking_ref ?? rental.id.slice(0, 8)}`}
      sub={`${rental.customer_name} · unit ${rental.unit_code ?? "—"}`} onClose={onClose}
      footer={<>
        <button className="btn btn-ghost" type="button" onClick={onClose} disabled={busy}>Cancel</button>
        <button className="btn btn-primary" type="button" onClick={submit} disabled={busy || due <= 0}>{busy ? "Recording…" : `Settle ${fmtTZS(due)}`}</button>
      </>}>
      <dl className="kv">
        <dt>Late fee</dt>
        <dd className="mono">{fmtTZS(rental.late_fee ?? 0)}</dd>
        <dt>Already settled</dt>
        <dd className="mono">{fmtTZS(rental.late_fee_settled ?? 0)}</dd>
        <dt>Outstanding</dt>
        <dd className="mono gold">{fmtTZS(due)}</dd>
      </dl>
      <p className="hint" style={{ marginTop: 0 }}>
        Records one settled receipt for the full outstanding fee, linked to this rental. The customer's balance clears by exactly this amount.
      </p>
      <div className="field-row">
        <Field label="Method">
          <select value={method} onChange={(e) => setMethod(e.target.value as (typeof METHODS)[number])}>
            {METHODS.map((m) => <option key={m} value={m}>{METHOD_LABEL[m] ?? m}</option>)}
          </select>
        </Field>
        <Field label="External reference (optional)">
          <input value={extRef} onChange={(e) => setExtRef(e.target.value)} placeholder="M-Pesa code" />
        </Field>
      </div>
      <Field label="Notes (optional)"><input value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
      {err ? <p className="form-error" role="alert">{err}</p> : null}
    </Modal>
  );
}
