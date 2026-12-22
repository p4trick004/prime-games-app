// Shared fixtures for the Phase 4 backend test suite (local fake DB only).
import { handleApi } from "../../supabase/functions/app/handler.mjs";
import { configureAuth } from "../../supabase/functions/app/lib/core.mjs";
import { createFakeSupabase } from "../edge-fake.mjs";
import { setTestIssuer, testJwksUrl, testKeys } from "../test-auth.mjs";
import { makeRef } from "../../supabase/functions/app/lib/pricing.mjs";

export const ADMIN_PASSWORD = "test-admin-password";
export const ORIGIN = "https://portal.test";
export const ISSUER = "https://auth.test";
export const TRACKER_STUB_URL = "https://tracker.test/devices";

export function setup(overrides = {}) {
  setTestIssuer(ISSUER);
  configureAuth({ issuer: ISSUER, jwksUrl: testJwksUrl() });
  const supabase = createFakeSupabase();
  const values = {
    ADMIN_PASSWORD, CORS_ORIGINS: ORIGIN,
    TRACKER_API_URL: TRACKER_STUB_URL, TRACKER_API_KEY: "test-tracker-key",
    NEXTSMS_API_TOKEN: "test-nextsms-token",
    NEXTSMS_SENDER_ID: "PRIMEGAMES",
    NEXTSMS_WEBHOOK_VERIFY_TOKEN: "test-nextsms-webhook-token",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
    TRACKER_LINK_BASE: "https://portal.test/#/t",
    PORTAL_URL: "https://portal.test/",
    SUPPORT_WHATSAPP_URL: "https://wa.me/255700000000",
    OTP_HASH_PEPPER: "test-pepper-0123456789",
    ...overrides,
  };
  return { supabase, env: (n) => values[n] };
}

// Serve the test JWKS through a fetch stub; `state.keys` can be swapped to
// simulate signing-key rotation, `state.fetches` counts JWKS requests.
// Also answers the tracker proxy URL so admin_console_location is exercised,
// and captures NextSMS sends (state.nextsms) for OTP and lifecycle tests.
export function installJwksStub() {
  const state = { fetches: 0, keys: null, nextsms: [] };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input) === testJwksUrl()) {
      state.fetches += 1;
      const keys = state.keys ?? [(await testKeys()).publicJwk];
      return Response.json({ keys });
    }
    if (String(input).startsWith(TRACKER_STUB_URL)) {
      return Response.json({
        data: { latitude: -6.7924, longitude: 39.2083, last_seen: "2026-11-29T10:00:00Z" },
      });
    }
    if (String(input) === "https://messaging-service.co.tz/api/sms/v2/text/single") {
      const body = JSON.parse(init?.body ?? "{}");
      state.nextsms.push({
        to: body.to, from: body.from, text: body.text, reference: body.reference ?? null,
        code: /\b\d{6}\b/.exec(body.text)?.[0] ?? null,
        authorization: init?.headers?.authorization ?? null, url: String(input),
      });
      return Response.json({
        messages: [{
          to: body.to,
          status: { groupId: 18, groupName: "PENDING", id: 51, name: "ENROUTE (SENT)" },
          messageId: `739182736451237${String(state.nextsms.length).padStart(4, "0")}`,
        }],
      });
    }
    return realFetch(input, init);
  };
  return state;
}

export async function call(ctx, action, opts = {}) {
  const { method = "GET", body, params = {}, admin, customer, origin = ORIGIN, headers = {} } = opts;
  const qs = new URLSearchParams({ action, ...params });
  const h = { ...headers };
  if (origin) h.origin = origin;
  if (body !== undefined) h["content-type"] = "application/json";
  if (admin) h["x-admin-token"] = admin;
  if (customer) h["x-supabase-token"] = customer;
  const request = new Request(`https://api.test/functions/v1/app?${qs.toString()}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await handleApi({ request, supabase: ctx.supabase, env: ctx.env });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* non-JSON (e.g. 204) */ }
  return { status: res.status, body: parsed, headers: res.headers };
}

export async function adminToken(ctx) {
  const res = await call(ctx, "admin_login", { method: "POST", body: { password: ADMIN_PASSWORD }, origin: null });
  if (!res.body?.token) throw new Error(`admin_login failed: ${res.status}`);
  return res.body.token;
}

export async function seed(ctx, table, row) {
  const { data, error } = await ctx.supabase.from(table).insert(row);
  if (error) throw new Error(`seed ${table}: ${JSON.stringify(error)}`);
  return data;
}

// Fixture dates must stay in the future relative to the run (booking rules
// reject past starts), so they are derived rather than hardcoded.
const futureDay = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

export function bookingFields(customerId, over = {}) {
  return {
    id: crypto.randomUUID(), ref: makeRef(), customer_id: customerId,
    zone_key: "goba", address: "Test address 1", package_key: "starter", days: 1,
    start_date: futureDay(7), start_time: "10:00", id_type: "nida", id_number: "12345678",
    ec_name: "Emergency Contact", ec_phone: "255712345678", payment_method: "now",
    rental_amount: 25000, discount: 0, delivery_fee: 6000, total: 31000,
    ...over,
  };
}

export const guestBookingBody = (over = {}) => ({
  package: "starter", zone: "goba", days: 1, name: "Guest Customer", phone: "0712345678",
  address: "Test address 1", start_date: futureDay(7), start_time: "10:00",
  id_type: "nida", id_number: "12345678", ec_name: "Emergency Contact", ec_phone: "0712345679",
  payment_method: "now", ...over,
});