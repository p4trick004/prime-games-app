// Official WhatsApp Business Platform (Cloud API) sender for one-time codes.
// Configuration is server-side only (env): token, phone number ID, Graph
// version, template name/language. Missing configuration NEVER pretends the
// message was sent.

function cfg(env) {
  const e = (n) => (typeof env === "function" ? env(n) : env?.[n]);
  return {
    token: e("WHATSAPP_ACCESS_TOKEN") ?? "",
    phoneNumberId: e("WHATSAPP_PHONE_NUMBER_ID") ?? "",
    version: e("WHATSAPP_GRAPH_VERSION") || "v21.0",
    templateName: e("WHATSAPP_OTP_TEMPLATE_NAME") || "",
    templateLang: e("WHATSAPP_OTP_TEMPLATE_LANG") || "en_US",
    noticeTemplateName: e("WHATSAPP_NOTICE_TEMPLATE_NAME") || "",
    noticeTemplateLang: e("WHATSAPP_NOTICE_TEMPLATE_LANG") || "en_US",
    webhookVerifyToken: e("WHATSAPP_WEBHOOK_VERIFY_TOKEN") ?? "",
  };
}

export function whatsappConfigured(env) {
  const c = cfg(env);
  return Boolean(c.token && c.phoneNumberId && c.templateName);
}

export function whatsappWebhookChallenge(env, params) {
  const c = cfg(env);
  const mode = params.get("hub.mode");
  const token = params.get("hub.verify_token");
  const challenge = params.get("hub.challenge");
  if (mode === "subscribe" && c.webhookVerifyToken && token === c.webhookVerifyToken && challenge) {
    return { ok: true, challenge };
  }
  return { ok: false };
}

// Scenario A notice: a guest booking used a registered number. The template is
// fixed text with no parameters (no ref, amounts or account details), and the
// message is skipped entirely unless a notice template is configured.
export async function sendWhatsappNotice(env, phone) {
  const c = cfg(env);
  if (!whatsappConfigured(env) || !c.noticeTemplateName) return { sent: false, skipped: true };
  const url = `https://graph.facebook.com/${c.version}/${encodeURIComponent(c.phoneNumberId)}/messages`;
  try {
    const res = await fetch(url, {
      method: "POST",
      signal: AbortSignal.timeout(10000),
      headers: {
        authorization: `Bearer ${c.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: phone,
        type: "template",
        template: {
          name: c.noticeTemplateName,
          language: { code: c.noticeTemplateLang },
        },
      }),
    });
    if (!res.ok) return { sent: false, error: "send_failed", provider_status: res.status };
    return { sent: true };
  } catch {
    return { sent: false, error: "send_failed" };
  }
}

// Sends the OTP through an approved template with a single body parameter.
// Returns {sent, messageId} or {sent:false, error}. The code is never logged.
export async function sendWhatsappOtp(env, phone, code) {
  const c = cfg(env);
  if (!whatsappConfigured(env)) return { sent: false, error: "not_configured" };
  const url = `https://graph.facebook.com/${c.version}/${encodeURIComponent(c.phoneNumberId)}/messages`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url, {
      method: "POST",
      signal: controller.signal,
      headers: {
        authorization: `Bearer ${c.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: phone,
        type: "template",
        template: {
          name: c.templateName,
          language: { code: c.templateLang },
          components: [{ type: "body", parameters: [{ type: "text", text: code }] }],
        },
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const errCode = data?.error?.code ?? res.status;
      return { sent: false, error: "send_failed", provider_status: res.status, provider_code: errCode };
    }
    const messageId = data?.messages?.[0]?.id ?? null;
    return { sent: true, messageId };
  } catch {
    return { sent: false, error: "send_failed" };
  } finally {
    clearTimeout(timer);
  }
}
