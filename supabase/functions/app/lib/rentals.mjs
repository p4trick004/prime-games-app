// Rental lifecycle: confirming a booking reserves a console (scheduled rental),
// handover settles payment and starts the timer, and returns close the rental.
// Each step runs as a single-transaction DB RPC (0013/0018): the credit gate,
// console and booking updates commit or roll back together.
import { CONSOLE_CONDITIONS, TXN_METHODS, rpcFailure } from "./core.mjs";
import { appendPayment } from "./ledger.mjs";
import { mapById } from "./mapping.mjs";

function validIsoOrNull(v) {
  if (typeof v === "string") {
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return new Date(t).toISOString();
  }
  return null;
}

// Settled late-fee receipts per rental (0023). Only the rentals that carry a
// fee are queried, so the id list stays small.
async function settledLateFees(supabase, rentalIds) {
  const ids = [...new Set(rentalIds.filter(Boolean))];
  const out = new Map();
  if (ids.length === 0) return out;
  const { data, error } = await supabase.from("payments")
    .select("rental_id,amount").in("rental_id", ids).eq("kind", "late_fee").eq("status", "settled");
  if (error || !Array.isArray(data)) throw new Error("database_request_failed");
  for (const p of data) out.set(p.rental_id, (out.get(p.rental_id) ?? 0) + Number(p.amount ?? 0));
  return out;
}

// rentals -> view with customer_name, booking_ref, unit_code (for admin/customer).
export async function mapRentals(supabase, rows) {
  if (rows.length === 0) return [];
  const customers = await mapById(supabase, "customers", rows.map((r) => r.customer_id), "id,full_name,phone");
  const bookings = await mapById(supabase, "bookings", rows.map((r) => r.booking_id), "id,ref,package_key,days");
  const consoles = await mapById(supabase, "consoles", rows.map((r) => r.console_id), "id,unit_code");
  const settled = await settledLateFees(supabase, rows.filter((r) => Number(r.late_fee ?? 0) > 0).map((r) => r.id));
  return rows.map((r) => {
    const c = customers.get(r.customer_id);
    const b = bookings.get(r.booking_id);
    const fee = Number(r.late_fee ?? 0);
    const paid = settled.get(r.id) ?? 0;
    return {
      ...r,
      customer_name: c?.full_name ?? "",
      customer_phone: c?.phone ?? null,
      booking_ref: b?.ref ?? null,
      package_key: b?.package_key ?? null,
      days: b?.days ?? null,
      unit_code: r.console_id ? (consoles.get(r.console_id)?.unit_code ?? null) : null,
      late_fee_settled: paid,
      late_fee_due: Math.max(0, fee - paid),
    };
  });
}

// Confirm a booking and reserve a console: creates/updates the scheduled rental
// that handover later activates. No timer starts yet.
export async function assignRental(supabase, input) {
  const { data, error } = await supabase.rpc("assign_rental", {
    p_booking_id: input.booking_id,
    p_console_id: input.console_id,
    p_expected_return_at: validIsoOrNull(input.expected_return_at),
    p_condition_out: CONSOLE_CONDITIONS.includes(input.condition_out) ? input.condition_out : null,
    p_notes: typeof input.notes === "string" ? input.notes : null,
    p_actor: "admin",
  });
  if (error) {
    return rpcFailure(error, {
      booking_not_assignable: 409,
      console_not_available: 409,
      console_in_maintenance: 409,
      rental_already_exists: 409,
    });
  }
  if (!data) return { error: "database_request_failed", status: 503 };
  const [view] = await mapRentals(supabase, [data]);
  return { ok: true, rental: view };
}

// Handover: optionally record the remaining balance, then activate the reserved
// rental (start_at = now, the shared timer's anchor) through the credit gate.
export async function activateRental(supabase, input) {
  const { data, error } = await supabase.rpc("activate_rental", {
    p_booking_id: input.booking_id,
    p_settle: input.settle !== false,
    p_actor: "admin",
  });
  if (error) {
    return rpcFailure(error, {
      booking_not_confirmed: 409,
      rental_not_assigned: 409,
      console_not_available: 409,
      console_in_maintenance: 409,
      rental_already_exists: 409,
    });
  }
  if (!data) return { error: "database_request_failed", status: 503 };
  const [view] = await mapRentals(supabase, [data]);
  return { ok: true, rental: view };
}

// Mark a rental returned via the atomic return_rental RPC (0021): the server
// derives the late fee from expected_return_at, frees the console, completes the
// booking and appends the late-fee ledger row in one transaction.
export async function returnRental(supabase, input) {
  const reason = typeof input.reason === "string" && input.reason.trim().length > 0
    ? input.reason.trim() : null;
  const { data, error } = await supabase.rpc("return_rental", {
    p_rental_id: input.rental_id,
    p_actual_return_at: validIsoOrNull(input.actual_return_at),
    p_condition_in: CONSOLE_CONDITIONS.includes(input.condition_in) ? input.condition_in : null,
    p_notes: typeof input.notes === "string" ? input.notes : null,
    p_backdate_reason: reason,
    p_actor: "admin",
  });
  if (error) {
    return rpcFailure(error, {
      rental_not_active: 409,
      backdate_reason_required: 422,
      invalid_input: 422,
    });
  }
  if (!data) return { error: "database_request_failed", status: 503 };
  const [view] = await mapRentals(supabase, [data]);
  return { ok: true, rental: view };
}

// Settle a returned rental's late fee in full: appends one settled late_fee
// receipt linked to the rental (0023 index makes a concurrent second attempt
// fail instead of double-crediting). The pending obligation row stays as the
// historical trace; only settled receipts offset customer_outstanding().
export async function settleLateFee(supabase, input) {
  const { data: rental, error } = await supabase.from("rentals").select("*").eq("id", input.rental_id).maybeSingle();
  if (error) return { error: "database_request_failed", status: 503 };
  if (!rental) return { error: "rental_not_found", status: 404 };
  if (!TXN_METHODS.includes(input.method)) return { error: "invalid_input", status: 400 };

  const fee = Number(rental.late_fee ?? 0);
  if (!(fee > 0)) return { error: "late_fee_none", status: 409 };

  let settled;
  try { settled = (await settledLateFees(supabase, [rental.id])).get(rental.id) ?? 0; }
  catch { return { error: "database_request_failed", status: 503 }; }
  const due = fee - settled;
  if (due <= 0) return { error: "late_fee_settled", status: 409 };

  const res = await appendPayment(supabase, {
    customer_id: rental.customer_id,
    booking_id: rental.booking_id,
    rental_id: rental.id,
    amount: due,
    kind: "late_fee",
    method: input.method,
    status: "settled",
    external_reference: input.external_reference ?? null,
    notes: input.notes ?? `Late fee settled in full (${due} TZS)`,
    recorded_by: "admin",
  });
  if (res.error) {
    // A concurrent settle wins the unique index; report it as already settled.
    let after = settled;
    try { after = (await settledLateFees(supabase, [rental.id])).get(rental.id) ?? settled; } catch { /* keep */ }
    if (fee - after <= 0) return { error: "late_fee_settled", status: 409 };
    return res;
  }
  const [view] = await mapRentals(supabase, [rental]);
  return { ok: true, rental: view, item: res.row, paid: due };
}

export async function markOverdue(supabase, rentalId) {  const { data: rental, error } = await supabase.from("rentals").select("*").eq("id", rentalId).maybeSingle();
  if (error) throw new Error("database_request_failed");
  if (!rental) return { error: "rental_not_found", status: 404 };
  if (rental.status !== "active") return { error: "rental_not_active", status: 409 };
  const { data, error: upErr } = await supabase.from("rentals").update({ status: "overdue" }).eq("id", rentalId).select("*").maybeSingle();
  if (upErr || !data) return { error: "database_request_failed", status: 503 };
  const [view] = await mapRentals(supabase, [data]);
  return { ok: true, rental: view };
}