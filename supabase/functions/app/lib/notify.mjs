// Outbound SMS for the emergency-contact notice. The provider is configured at
// deploy time with SMS_API_URL (POST JSON {to,message,sender}) and SMS_API_KEY;
// when it is absent the message is skipped so a booking never fails on messaging.
const SENDER = "PRIMEGAMES";

export function buildEmergencyContactMessage({ customerName, ref, startDate, businessPhone }) {
  const who = customerName || "A Prime Games customer";
  return `Prime Games: ${who} named you as their emergency contact for PS5 rental ${ref} starting ${startDate}. `
    + `If you do not recognise this, call ${businessPhone}.`;
}

export async function sendEmergencyContactSms(env, { to, message }) {
  const url = env?.("SMS_API_URL");
  if (!url || !to) return { sent: false, skipped: true };
  const key = env?.("SMS_API_KEY");
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ to, message, sender: env?.("SMS_SENDER") || SENDER }),
      signal: AbortSignal.timeout(8000),
    });
    return { sent: res.ok, status: res.status };
  } catch {
    return { sent: false, error: true };
  }
}