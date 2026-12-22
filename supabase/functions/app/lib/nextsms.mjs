// NextSMS Internet SMS v2. Provider acceptance is `sent`, never `delivered`.
// https://nextsms.co.tz/api-docs
const SEND_URL = "https://messaging-service.co.tz/api/sms/v2/text/single";
const ACCEPTED_STATUSES = new Set([
  "PENDING_WAITING_DELIVERY",
  "ENROUTE (SENT)",
  "ACCEPTED",
  "DISPATCHED",
]);
const RETRYABLE_STATUSES = new Set([
  "DISCARDED",
  "EXPIRED",
  "SKIPPED",
  "FAILED_NOT_ENOUGH_CREDITS",
  "REJECTED_PREPAID_PACKAGE_EXPIRED",
  "REJECTED_FLOODING_FILTER",
  "REJECTED_SYSTEM_ERROR",
  "REJECTED_EXCEEDED_MESSAGE_LIMIT",
]);
const KNOWN_STATUSES = new Set([
  ...ACCEPTED_STATUSES,
  ...RETRYABLE_STATUSES,
  "DELIVERED", "DELETED", "UNDELIVERABLE", "UNKNOWN", "REJECTED", "READ", "SENT",
  "SPAM_RATE_LIMIT", "FAILED", "FAILED_SENDER", "REJECTED_NETWORK", "REJECTED_PREFIX_MISSING",
  "REJECTED_DND", "REJECTED_SOURCE", "REJECTED_DESTINATION", "REJECTED_DESTINATION_NOT_REGISTERED",
  "REJECTED_ROUTE_NOT_AVAILABLE", "REJECTED_DUPLICATE_MESSAGE_ID", "REJECTED_INVALID_UDH",
  "REJECTED_MESSAGE_TOO_LONG", "MISSING_TO", "REJECTED_INVALID_DESTINATION", "REJECTED_PRICE_NOT_DEFINED",
  "REJECTED_MISSING_OUTLET",
]);
const PROVIDER_GROUPS = new Set(["PENDING", "DELIVERY", "FAILED", "REJECTED"]);

function envVal(env, name) {
  return typeof env === "function" ? env(name) : env?.[name];
}

export function nextSmsConfigured(env) {
  return Boolean(envVal(env, "NEXTSMS_API_TOKEN") && envVal(env, "NEXTSMS_SENDER_ID"));
}

function exactMessageId(raw) {
  const match = /"messageId"\s*:\s*(?:"([0-9]+)"|([0-9]+))/.exec(raw);
  return match?.[1] ?? match?.[2] ?? null;
}

export async function sendNextSms(env, phone, text, reference) {
  const token = envVal(env, "NEXTSMS_API_TOKEN");
  const senderId = envVal(env, "NEXTSMS_SENDER_ID");
  if (!token || !senderId) return { sent: false, error: "not_configured" };
  if (!phone || !text) return { sent: false, error: "invalid_input" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(SEND_URL, {
      method: "POST",
      signal: controller.signal,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: senderId,
        to: phone,
        text,
        ...(reference ? { reference: String(reference).replace(/\s/g, "-").slice(0, 50) } : {}),
      }),
    });
    const raw = await res.text();
    let data;
    try { data = JSON.parse(raw); } catch { data = null; }
    if (!res.ok) {
      return {
        sent: false,
        retryable: res.status === 425 || res.status === 429 || res.status >= 500,
        uncertain: res.status === 408,
        definitive_rejection: res.status >= 400 && res.status < 500 && ![408, 409, 425, 429].includes(res.status),
        error: "send_failed",
        provider_status: res.status,
        provider_code: data?.status ?? res.status,
      };
    }

    const message = Array.isArray(data?.messages) && data.messages.length === 1 ? data.messages[0] : null;
    const groupName = message?.status?.groupName;
    const statusName = message?.status?.name;
    const messageId = exactMessageId(raw);
    if (messageId && groupName === "PENDING" && ACCEPTED_STATUSES.has(statusName)) {
      return { sent: true, delivered: false, messageId, provider_status: statusName };
    }
    if (messageId && groupName === "DELIVERY" && ["DELIVERED", "ACCEPTED", "UNKNOWN"].includes(statusName)) {
      return { sent: true, delivered: statusName === "DELIVERED", messageId, provider_status: statusName };
    }
    if (PROVIDER_GROUPS.has(groupName) && KNOWN_STATUSES.has(statusName)) {
      return {
        sent: false,
        retryable: RETRYABLE_STATUSES.has(statusName),
        uncertain: false,
        definitive_rejection: ["FAILED", "REJECTED"].includes(groupName) || statusName === "DISCARDED",
        error: statusName,
        provider_status: res.status,
        provider_code: message.status.id ?? null,
      };
    }
    return { sent: false, retryable: false, uncertain: true, error: "invalid_provider_response", provider_status: res.status };
  } catch {
    return { sent: false, retryable: false, uncertain: true, error: "send_failed" };
  } finally {
    clearTimeout(timer);
  }
}

export function sendNextSmsOtp(env, phone, code, verificationId) {
  return sendNextSms(
    env,
    phone,
    `PRIME GAMES: Your verification code is ${code}. It expires in 5 minutes. Do not share this code.`,
    `pg-otp-${verificationId}`,
  );
}
