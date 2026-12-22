import test from "node:test";
import assert from "node:assert/strict";
import { nextSmsConfigured, sendNextSms } from "../../supabase/functions/app/lib/nextsms.mjs";

const URL = "https://messaging-service.co.tz/api/sms/v2/text/single";
const env = (name) => ({ NEXTSMS_API_TOKEN: "secret-token", NEXTSMS_SENDER_ID: "PRIMEGAMES" })[name];

async function withResponse(response, run) {
  const prior = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ input: String(input), init });
    return typeof response === "function" ? response(input, init) : response;
  };
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = prior;
  }
}

const accepted = (messageId = '"7391827364512378881"') => new Response(
  `{"messages":[{"to":"255712345678","status":{"groupId":18,"groupName":"PENDING","id":51,"name":"ENROUTE (SENT)"},"messageId":${messageId}}]}`,
  { status: 200 },
);

const rejected = (name, id = 69) => Response.json({
  messages: [{ to: "25571234", status: { groupId: 19, groupName: "REJECTED", id, name } }],
});

test("NextSMS requires both server-side token and sender ID", async () => {
  assert.equal(nextSmsConfigured(() => undefined), false);
  assert.equal(nextSmsConfigured(env), true);
  const result = await sendNextSms(() => undefined, "255712345678", "Test");
  assert.deepEqual(result, { sent: false, error: "not_configured" });
});

test("NextSMS sends the documented Internet SMS request and preserves a large ID", async () => {
  await withResponse(accepted("7391827364512378881"), async (calls) => {
    const result = await sendNextSms(env, "255712345678", "Booking confirmed", "pg-booking-1");
    assert.equal(result.sent, true);
    assert.equal(result.messageId, "7391827364512378881");
    assert.equal(result.delivered, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].input, URL);
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.headers.authorization, "Bearer secret-token");
    assert.equal(calls[0].init.headers.accept, "application/json");
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      from: "PRIMEGAMES", to: "255712345678", text: "Booking confirmed", reference: "pg-booking-1",
    });
  });
});

test("NextSMS handles a quoted provider ID without changing it", async () => {
  await withResponse(accepted(), async () => {
    const result = await sendNextSms(env, "255712345678", "Test");
    assert.equal(result.messageId, "7391827364512378881");
  });
});

test("NextSMS classifies every documented provider response status", async () => {
  const cases = [
    ["PENDING", "PENDING_WAITING_DELIVERY", true, false, false, false],
    ["PENDING", "ENROUTE (SENT)", true, false, false, false],
    ["PENDING", "ACCEPTED", true, false, false, false],
    ["PENDING", "DISPATCHED", true, false, false, false],
    ["PENDING", "DISCARDED", false, true, false, true],
    ["DELIVERY", "DELIVERED", true, false, true, false],
    ["DELIVERY", "EXPIRED", false, true, false, false],
    ["DELIVERY", "DELETED", false, false, false, false],
    ["DELIVERY", "UNDELIVERABLE", false, false, false, false],
    ["DELIVERY", "ACCEPTED", true, false, false, false],
    ["DELIVERY", "UNKNOWN", true, false, false, false],
    ["DELIVERY", "REJECTED", false, false, false, false],
    ["DELIVERY", "SKIPPED", false, true, false, false],
    ["DELIVERY", "READ", false, false, false, false],
    ["DELIVERY", "SENT", false, false, false, false],
    ["DELIVERY", "SPAM_RATE_LIMIT", false, false, false, false],
    ["DELIVERY", "FAILED", false, false, false, false],
    ["FAILED", "FAILED_NOT_ENOUGH_CREDITS", false, true, false, true],
    ["FAILED", "FAILED_SENDER", false, false, false, true],
    ...[
      "REJECTED_NETWORK", "REJECTED_PREFIX_MISSING", "REJECTED_DND", "REJECTED_SOURCE",
      "REJECTED_DESTINATION", "REJECTED_PREPAID_PACKAGE_EXPIRED", "REJECTED_DESTINATION_NOT_REGISTERED",
      "REJECTED_ROUTE_NOT_AVAILABLE", "REJECTED_FLOODING_FILTER", "REJECTED_SYSTEM_ERROR",
      "REJECTED_DUPLICATE_MESSAGE_ID", "REJECTED_INVALID_UDH", "REJECTED_MESSAGE_TOO_LONG", "MISSING_TO",
      "REJECTED_INVALID_DESTINATION", "REJECTED_PRICE_NOT_DEFINED", "REJECTED_EXCEEDED_MESSAGE_LIMIT",
      "REJECTED_MISSING_OUTLET",
    ].map((name) => ["REJECTED", name, false, [
      "REJECTED_PREPAID_PACKAGE_EXPIRED", "REJECTED_FLOODING_FILTER", "REJECTED_SYSTEM_ERROR",
      "REJECTED_EXCEEDED_MESSAGE_LIMIT",
    ].includes(name), false, true]),
  ];
  for (const [groupName, name, sent, retryable, delivered, definitive] of cases) {
    const response = Response.json({ messages: [{
      to: "255712345678", status: { groupName, name, id: 1 }, messageId: "7391827364512378881",
    }] });
    await withResponse(response, async () => {
      const result = await sendNextSms(env, "255712345678", "Test");
      assert.equal(result.sent, sent, name);
      assert.equal(result.retryable ?? false, retryable, name);
      assert.equal(result.delivered ?? false, delivered, name);
      assert.equal(result.uncertain ?? false, false, name);
      assert.equal(result.definitive_rejection ?? false, definitive, name);
      if (sent) assert.equal(result.messageId, "7391827364512378881", name);
    });
  }
});

test("NextSMS never accepts unknown provider statuses", async () => {
  const response = Response.json({ messages: [{
    to: "255712345678", status: { groupName: "PENDING", name: "FUTURE_STATUS" }, messageId: "7391827364512378881",
  }] });
  await withResponse(response, async () => {
    const result = await sendNextSms(env, "255712345678", "Test");
    assert.deepEqual(result, {
      sent: false, retryable: false, uncertain: true, error: "invalid_provider_response", provider_status: 200,
    });
  });
});

test("NextSMS classifies invalid destinations and sender errors as permanent", async () => {
  for (const name of ["REJECTED_INVALID_DESTINATION", "REJECTED_PREFIX_MISSING", "REJECTED_SOURCE", "REJECTED_DND"]) {
    await withResponse(rejected(name), async () => {
      const result = await sendNextSms(env, "25571234", "Test");
      assert.equal(result.sent, false);
      assert.equal(result.error, name);
      assert.equal(result.retryable, false);
    });
  }
});

test("NextSMS classifies exhausted credits and temporary provider statuses as retryable", async () => {
  for (const [name, id] of [["FAILED_NOT_ENOUGH_CREDITS", 57], ["REJECTED_FLOODING_FILTER", 63], ["REJECTED_SYSTEM_ERROR", 64]]) {
    await withResponse(rejected(name, id), async () => {
      const result = await sendNextSms(env, "255712345678", "Test");
      assert.equal(result.sent, false);
      assert.equal(result.error, name);
      assert.equal(result.retryable, true);
      assert.equal(result.provider_code, id);
    });
  }
});

test("NextSMS handles authentication, validation, throttling and server HTTP errors", async () => {
  for (const [status, retryable, uncertain, definitive] of [
    [401, false, false, true], [403, false, false, true], [422, false, false, true],
    [408, false, true, false], [409, false, false, false], [425, true, false, false],
    [429, true, false, false], [500, true, false, false], [503, true, false, false],
  ]) {
    await withResponse(Response.json({ success: false, status, message: "provider error" }, { status }), async () => {
      const result = await sendNextSms(env, "255712345678", "Test");
      assert.equal(result.sent, false, status);
      assert.equal(result.retryable, retryable, status);
      assert.equal(result.uncertain ?? false, uncertain, status);
      assert.equal(result.definitive_rejection ?? false, definitive, status);
      assert.equal(result.provider_status, status);
      assert.equal(result.error, "send_failed");
    });
  }
});

test("NextSMS treats malformed success responses as uncertain instead of blindly retrying", async () => {
  for (const raw of ["not json", "{}", JSON.stringify({ messages: [] }), JSON.stringify({ messages: [{ status: { groupName: "PENDING" } }] })]) {
    await withResponse(new Response(raw, { status: 200 }), async () => {
      const result = await sendNextSms(env, "255712345678", "Test");
      assert.equal(result.sent, false);
      assert.equal(result.retryable, false);
      assert.equal(result.uncertain, true);
      assert.equal(result.error, "invalid_provider_response");
    });
  }
});

test("NextSMS network and timeout aborts are uncertain and never automatically retried", async () => {
  const prior = globalThis.fetch;
  globalThis.fetch = async () => { throw new DOMException("The operation was aborted", "AbortError"); };
  try {
    const result = await sendNextSms(env, "255712345678", "Test");
    assert.deepEqual(result, { sent: false, retryable: false, uncertain: true, error: "send_failed" });
  } finally {
    globalThis.fetch = prior;
  }
});
