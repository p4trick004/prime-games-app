// Harness-only: after setup-harness.mjs, create one returned late-fee rental
// (Amina) and one live rental (guest) so the End rental / Settle late fee UI
// can be exercised locally. Usage: node dev/seed-late-fee.mjs [port]
const PORT = Number(process.argv[2] || 4175);
const ORIGIN = `http://127.0.0.1:${PORT}`;

const call = async (action, { method = "POST", body, admin, params } = {}) => {
  const url = new URL(`${ORIGIN}/functions/v1/app`);
  url.searchParams.set("action", action);
  for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, v);
  const headers = { "content-type": "application/json" };
  if (admin) headers["x-admin-token"] = admin;
  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${action} -> ${res.status} ${JSON.stringify(j)}`);
  return j;
};

const { token: admin } = await call("admin_login", { body: { password: "local-test-admin" } });

const consoles = (await call("admin_consoles", { method: "GET", admin })).items;
const bookings = (await call("admin_bookings", { method: "GET", admin })).items;
const later = new Date(Date.now() + 86400000).toISOString();

const amina = bookings.find((b) => b.customer_name === "Amina Test");
const guest = bookings.find((b) => b.customer_name === "Guest Baraka");
if (!amina || !guest) throw new Error("run dev/setup-harness.mjs first");

const confirm = async (booking, unitCode) => {
  const unit = consoles.find((c) => c.unit_code === unitCode);
  const r = await call("admin_booking_confirm", {
    admin, body: { booking_id: booking.id, console_id: unit.id, expected_return_at: later, condition_out: "good" },
  });
  await call("admin_rental_activate", { admin, body: { booking_id: booking.id, settle: true } });
  return r.rental.id;
};

const aminaRental = await confirm(amina, "PG-001");
await fetch(`${ORIGIN}/dev/backdate-rental`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ rental_id: aminaRental, hours_late: 6 }),
});
const returned = await call("admin_rental_return", { admin, body: { rental_id: aminaRental, condition_in: "good" } });
console.log("amina rental returned:", returned.rental.status, "late_fee", returned.rental.late_fee, "due", returned.rental.late_fee_due);

await confirm(guest, "PG-002");
console.log("guest rental active (End rental button target)");
