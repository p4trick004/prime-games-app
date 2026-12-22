// Guest tracker links. The raw token is derived (HMAC-SHA256 with the
// service-role key over "tracker:<rental_id>:<nonce>") and never stored; the
// database keeps only the nonce and the SHA-256 hash of the token. Rotating the
// nonce revokes every previously issued link for that rental.
const enc = new TextEncoder();

function b64url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function hex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function serviceKey(env) {
  const key = typeof env === "function" ? env("SUPABASE_SERVICE_ROLE_KEY") : env?.SUPABASE_SERVICE_ROLE_KEY;
  return typeof key === "string" && key.length > 0 ? key : null;
}

async function hmacKey(env) {
  const secret = serviceKey(env);
  if (!secret) throw new Error("tracker_not_configured");
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

export async function trackerToken(env, rentalId, nonce) {
  const key = await hmacKey(env);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`tracker:${rentalId}:${nonce}`));
  return b64url(new Uint8Array(sig));
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return hex(new Uint8Array(digest));
}

export function trackerBase(env) {
  const raw = typeof env === "function" ? env("TRACKER_LINK_BASE") : env?.TRACKER_LINK_BASE;
  const base = typeof raw === "string" && raw.trim() ? raw.trim() : "https://www.primegames.co.tz/portal/#/t";
  return base.replace(/\/+$/, "");
}

export function trackerUrl(env, token) {
  return `${trackerBase(env)}/${encodeURIComponent(token)}`;
}

export function supportUrl(env) {
  const raw = typeof env === "function" ? env("SUPPORT_WHATSAPP_URL") : env?.SUPPORT_WHATSAPP_URL;
  return typeof raw === "string" && raw.trim() ? raw.trim() : "https://wa.me/255750389393";
}

function newNonce() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return hex(bytes);
}

function linkExpiry(rental) {
  if (rental?.status === "returned" && rental.actual_return_at) {
    return new Date(Date.parse(rental.actual_return_at) + 3 * 86400000).toISOString();
  }
  return new Date(Date.now() + 365 * 86400000).toISOString();
}

// Returns the guest's link for a rental, creating it when absent. A revoked
// link is never re-issued automatically; only an explicit admin reissue does.
export async function ensureTrackerLink(supabase, env, { rentalId, customerId, rental = null }) {
  const { data: existing, error } = await supabase.from("guest_tracking_links")
    .select("*").eq("rental_id", rentalId).maybeSingle();
  if (error) throw new Error("database_request_failed");
  if (existing) {
    if (existing.revoked_at) return { row: existing, token: null, url: null };
    const token = await trackerToken(env, rentalId, existing.nonce);
    return { row: existing, token, url: trackerUrl(env, token) };
  }

  const nonce = newNonce();
  const token = await trackerToken(env, rentalId, nonce);
  const tokenHash = await sha256Hex(token);
  const row = {
    id: crypto.randomUUID(),
    rental_id: rentalId,
    customer_id: customerId,
    token_hash: tokenHash,
    nonce,
    expires_at: linkExpiry(rental),
  };
  const ins = await supabase.from("guest_tracking_links").insert(row).select("*").single();
  if (ins.error) {
    if (ins.error.code === "23505") {
      const again = await supabase.from("guest_tracking_links").select("*").eq("rental_id", rentalId).maybeSingle();
      if (again.data && !again.data.revoked_at) {
        const t = await trackerToken(env, rentalId, again.data.nonce);
        return { row: again.data, token: t, url: trackerUrl(env, t) };
      }
      return { row: again.data ?? null, token: null, url: null };
    }
    throw new Error("database_request_failed");
  }
  return { row: ins.data, token, url: trackerUrl(env, token) };
}

export async function reissueTrackerLink(supabase, env, { rentalId, customerId, rental }) {
  const nonce = newNonce();
  const token = await trackerToken(env, rentalId, nonce);
  const tokenHash = await sha256Hex(token);
  const expiresAt = linkExpiry(rental);
  const { data: existing } = await supabase.from("guest_tracking_links")
    .select("*").eq("rental_id", rentalId).maybeSingle();
  if (existing) {
    const { data, error } = await supabase.from("guest_tracking_links")
      .update({ nonce, token_hash: tokenHash, expires_at: expiresAt, revoked_at: null })
      .eq("id", existing.id).select("*").single();
    if (error || !data) throw new Error("database_request_failed");
    return { row: data, token, url: trackerUrl(env, token) };
  }
  return ensureTrackerLink(supabase, env, { rentalId, customerId, rental });
}

export async function revokeTrackerLink(supabase, rentalId) {
  const { data, error } = await supabase.from("guest_tracking_links")
    .update({ revoked_at: new Date().toISOString() })
    .eq("rental_id", rentalId).select("*").maybeSingle();
  if (error || !data) return null;
  return data;
}

// Resolve a raw token to its (unrevoked, unexpired) link + rental context.
export async function resolveTrackerLink(supabase, token) {
  if (typeof token !== "string" || token.length < 20 || token.length > 200) return null;
  const tokenHash = await sha256Hex(token);
  const { data: link, error } = await supabase.from("guest_tracking_links")
    .select("*").eq("token_hash", tokenHash).maybeSingle();
  if (error || !link) return null;
  if (link.revoked_at) return null;
  if (Date.parse(link.expires_at) <= Date.now()) return null;

  const { data: rental } = await supabase.from("rentals").select("*").eq("id", link.rental_id).maybeSingle();
  if (!rental || !["scheduled", "active", "overdue", "returned"].includes(rental.status)) return null;
  // Links minted while active carry a far-future expiry; the real cutoff is
  // 3 days after the return, enforced here.
  if (rental.status === "returned" && rental.actual_return_at
    && Date.parse(rental.actual_return_at) + 3 * 86400000 <= Date.now()) return null;
  const { data: booking } = await supabase.from("bookings").select("*").eq("id", rental.booking_id).maybeSingle();
  const { data: customer } = await supabase.from("customers").select("id,full_name,phone,auth_user_id").eq("id", rental.customer_id).maybeSingle();
  let consoleRow = null;
  if (rental.console_id) {
    const { data } = await supabase.from("consoles").select("id,unit_code,name").eq("id", rental.console_id).maybeSingle();
    consoleRow = data ?? null;
  }
  const { data: settledRows } = await supabase.from("payments")
    .select("amount").eq("rental_id", rental.id).eq("kind", "late_fee").eq("status", "settled");
  const settledLate = Array.isArray(settledRows) ? settledRows.reduce((s, p) => s + Number(p.amount ?? 0), 0) : 0;
  const lateFeeDue = Math.max(0, Number(rental.late_fee ?? 0) - settledLate);
  return { link, rental, booking: booking ?? null, customer: customer ?? null, console: consoleRow, lateFeeDue };
}
