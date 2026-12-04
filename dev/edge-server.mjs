// Local-only harness for the PHASE 4 backend (supabase/functions/app) against
// the in-memory Phase 3 fixture (edge-fake.mjs). Serves web/, the API and a
// test JWKS so customer JWT flows can be exercised in a browser.
// Not part of the deployment package. Never connects to a real database.
//
//   node dev/edge-server.mjs [port]        (default 4175)
//   admin password: local-test-admin       (fixture credential, local only)
//   customer token: node dev/mint-token.mjs <auth-user-uuid>
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, normalize, extname } from "node:path";
import { handleApi } from "../supabase/functions/app/handler.mjs";
import { configureAuth } from "../supabase/functions/app/lib/core.mjs";
import { createFakeSupabase, setFakeStorageOrigin } from "./edge-fake.mjs";
import { setTestIssuer, testJwksUrl, testJwksResponse } from "./test-auth.mjs";
import { createAuthStub } from "./auth-stub.mjs";

const PORT = Number(process.argv[2] || 4175);
const WEB_ROOT = join(import.meta.dirname, "..", "web");
const ENV = {
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD ?? "local-test-admin",
  // Harness only: the vite portal dev server (4175) proxies /functions here.
  CORS_ORIGINS: [PORT, 4175].flatMap((p) => [`http://127.0.0.1:${p}`, `http://localhost:${p}`]).join(","),
  // Harness only: point at a local tracker stub to exercise admin_console_location.
  TRACKER_API_URL: process.env.TRACKER_API_URL ?? "",
  TRACKER_API_KEY: process.env.TRACKER_API_KEY ?? "",
  // Harness only: fictional WhatsApp + OTP settings so the identity flow can be
  // exercised locally. Sends are captured in memory and never leave the machine.
  OTP_HASH_PEPPER: process.env.OTP_HASH_PEPPER ?? "harness-pepper-local-only",
  WHATSAPP_ACCESS_TOKEN: "harness-token",
  WHATSAPP_PHONE_NUMBER_ID: "harness-number-id",
  WHATSAPP_GRAPH_VERSION: "v21.0",
  WHATSAPP_OTP_TEMPLATE_NAME: "primegames_otp",
  WHATSAPP_OTP_TEMPLATE_LANG: "en_US",
  WHATSAPP_NOTICE_TEMPLATE_NAME: "primegames_booking_notice",
  WHATSAPP_NOTICE_TEMPLATE_LANG: "en_US",
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: "harness-webhook-token",
};

const WHATSAPP_SENT = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (String(input).startsWith("https://graph.facebook.com/")) {
    const body = JSON.parse(init?.body ?? "{}");
    WHATSAPP_SENT.push({
      to: body.to,
      template: body?.template?.name ?? null,
      code: body?.template?.components?.[0]?.parameters?.[0]?.text ?? null,
      at: new Date().toISOString(),
    });
    return Response.json({ messages: [{ id: `wamid.harness.${WHATSAPP_SENT.length}` }] });
  }
  return realFetch(input, init);
};

setTestIssuer(`http://127.0.0.1:${PORT}`);
configureAuth({ issuer: `http://127.0.0.1:${PORT}`, jwksUrl: testJwksUrl() });
setFakeStorageOrigin(`http://127.0.0.1:${PORT}`);
const supabase = createFakeSupabase();
const handleAuthStub = createAuthStub({ supabase, origin: `http://127.0.0.1:${PORT}` });

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon",
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const bodyBuffer = Buffer.concat(chunks);
  if (await handleAuthStub(req, res, url, bodyBuffer)) return;
  if (url.pathname === "/dev/backdate-rental" && req.method === "POST") {
    // Harness-only: simulate a rental that came due hours ago so the return ->
    // late fee -> settlement UI can be exercised without waiting.
    const { rental_id, hours_late } = JSON.parse(bodyBuffer.toString("utf8") || "{}");
    const rental = supabase._tables.rentals.find((r) => r.id === rental_id);
    if (!rental) { res.writeHead(404).end("rental not found"); return; }
    rental.expected_return_at = new Date(Date.now() - Number(hours_late ?? 6) * 3600000).toISOString();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, rental }));
    return;
  }
  if (url.pathname === "/dev/whatsapp") {
    // Harness-only: reveals the captured OTP codes for local UI testing.
    const phone = url.searchParams.get("phone");
    const sent = phone ? WHATSAPP_SENT.filter((m) => m.to.includes(phone.replace(/\D/g, "").replace(/^0/, "255"))) : WHATSAPP_SENT;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ sent }));
    return;
  }
  if (url.pathname === "/auth/v1/.well-known/jwks.json") {
    const jwks = await testJwksResponse();
    res.writeHead(jwks.status, Object.fromEntries(jwks.headers.entries()));
    res.end(await jwks.text());
    return;
  }
  if (url.pathname.startsWith("/functions/v1/app")) {
    const body = bodyBuffer.toString("utf8");
    const request = new Request(url.toString(), {
      method: req.method,
      headers: Object.entries(req.headers).filter(([, v]) => typeof v === "string"),
      body: ["GET", "HEAD"].includes(req.method) ? undefined : body,
    });
    const response = await handleApi({ request, supabase, env: (n) => ENV[n] });
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(await response.text());
    return;
  }
  const path = normalize(url.pathname === "/" ? "/index.html" : url.pathname).replace(/^(\.\.[/\\])+/, "");
  let file;
  try {
    file = await readFile(join(WEB_ROOT, path));
  } catch {
    res.writeHead(404).end("not found");
    return;
  }
  res.writeHead(200, { "content-type": MIME[extname(path).toLowerCase()] ?? "application/octet-stream", "cache-control": "no-store" });
  res.end(file);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Prime Games dev server: http://127.0.0.1:${PORT}/ (portal: /app/index.html, fixture password: ${ENV.ADMIN_PASSWORD})`);
});