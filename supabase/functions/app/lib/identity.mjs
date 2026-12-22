// Verified phone ownership: OTP issuance/verification and non-destructive
// identity attachment. Codes are hashed before touching the database; the SMS
// send happens after the row exists so a failed send invalidates it.
import { normalizePhone } from "./core.mjs";
import { generateOtp, hashOtp, otpPepper, isValidOtpFormat, OTP } from "./otp.mjs";
import { nextSmsConfigured, sendNextSmsOtp } from "./nextsms.mjs";

const OTP_ERRORS = {
  invalid_input: 400,
  otp_cooldown: 429,
  otp_rate_limited: 429,
  otp_not_found: 400,
  otp_invalid: 400,
  otp_expired: 400,
  otp_locked: 429,
};

function rpcMessage(error) {
  return String(error?.message ?? "");
}

export async function startPhoneVerification(supabase, env, { rawPhone, user }) {
  if (!user?.sub) return { error: "unauthorized", status: 401 };
  const phone = normalizePhone(rawPhone);
  if (!phone) return { error: "invalid_phone", status: 400 };
  const pepper = otpPepper(env);
  if (!pepper) return { error: "otp_not_configured", status: 503 };
  if (!nextSmsConfigured(env)) return { error: "sms_not_configured", status: 503 };

  const code = generateOtp();
  const hash = await hashOtp(pepper, phone, code);
  const { data, error } = await supabase.rpc("start_phone_verification", {
    p_phone: phone,
    p_auth_user_id: user.sub,
    p_otp_hash: hash,
    p_ttl_seconds: OTP.TTL_SECONDS,
    p_cooldown_seconds: OTP.COOLDOWN_SECONDS,
    p_max_per_hour: OTP.MAX_PER_HOUR,
  });
  if (error) {
    const msg = rpcMessage(error);
    const needle = Object.keys(OTP_ERRORS).find((k) => msg.includes(k));
    return { error: needle ?? "database_request_failed", status: needle ? OTP_ERRORS[needle] : 503 };
  }
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.verification_id) return { error: "database_request_failed", status: 503 };

  const sent = await sendNextSmsOtp(env, phone, code, row.verification_id);
  if (!sent.sent) {
    const { error: cleanupError } = await supabase.rpc("fail_phone_verification", {
      p_verification_id: row.verification_id,
      p_auth_user_id: user.sub,
      p_detail: sent.error ?? "send_failed",
      p_definitive_rejection: sent.definitive_rejection === true,
    });
    if (cleanupError) return { error: "database_request_failed", status: 503 };
    return { error: sent.error === "not_configured" ? "sms_not_configured" : "sms_send_failed", status: 502 };
  }

  return {
    ok: true,
    phone,
    channel: "sms",
    expires_in: OTP.TTL_SECONDS,
    resend: Boolean(row.resend),
  };
}

export async function verifyPhoneOtp(supabase, env, { rawPhone, code, user, claim = false }) {
  if (!user?.sub) return { error: "unauthorized", status: 401 };
  const phone = normalizePhone(rawPhone);
  if (!phone) return { error: "invalid_phone", status: 400 };
  if (!isValidOtpFormat(code)) return { error: "invalid_input", status: 400 };
  const pepper = otpPepper(env);
  if (!pepper) return { error: "otp_not_configured", status: 503 };

  const hash = await hashOtp(pepper, phone, code);
  const { data, error } = await supabase.rpc("verify_phone_otp", {
    p_phone: phone,
    p_auth_user_id: user.sub,
    p_otp_hash: hash,
  });
  if (error) {
    const msg = rpcMessage(error);
    const needle = Object.keys(OTP_ERRORS).find((k) => msg.includes(k));
    return { error: needle ?? "database_request_failed", status: needle ? OTP_ERRORS[needle] : 503 };
  }
  const status = data?.status;
  if (status !== "ok") {
    const mapped = {
      not_found: "otp_not_found",
      expired: "otp_expired",
      locked: "otp_locked",
      invalid: "otp_invalid",
    }[status] ?? "database_request_failed";
    return { error: mapped, status: OTP_ERRORS[mapped] ?? 503 };
  }

  // A different verified identity already owns this phone: never take it over.
  const { data: phoneRows, error: ownerErr } = await supabase.from("customers")
    .select("id,auth_user_id,phone_verified_at").eq("phone", phone);
  if (ownerErr) return { error: "database_request_failed", status: 503 };
  if ((phoneRows ?? []).some((c) => c.phone_verified_at && c.auth_user_id && c.auth_user_id !== user.sub)) {
    return { error: "phone_already_verified", status: 409 };
  }

  // Explicit confirmation happens in a second step: verification only proves
  // the phone and reports what a claim would attach (counts, no details).
  if (!claim) {
    const { data: preview, error: pErr } = await supabase.rpc("customer_claim_preview", {
      p_auth_user_id: user.sub,
      p_phone: phone,
    });
    if (pErr) return { error: "database_request_failed", status: 503 };
    return {
      ok: true,
      phone,
      verified: true,
      claim_required: true,
      verification_id: data.verification_id,
      claimable: {
        records: Number(preview?.records ?? 0),
        bookings: Number(preview?.bookings ?? 0),
      },
      needs_review: Number(preview?.names_distinct ?? 0) > 1,
    };
  }

  const verificationId = data.verification_id;
  return claimVerifiedPhone(supabase, { phone, verificationId, user });
}

async function claimVerifiedPhone(supabase, { phone, verificationId, user }) {
  const { data, error } = await supabase.rpc("link_verified_phone", {
    p_auth_user_id: user.sub,
    p_phone: phone,
    p_verification_id: verificationId,
    p_actor: `customer:${user.sub}`,
  });
  if (error) return linkError(error);
  const { data: member, error: memberError } = await supabase.from("customers").select("id")
    .eq("auth_user_id", user.sub).maybeSingle();
  if (memberError || !member) return { error: "database_request_failed", status: 503 };
  const row = Array.isArray(data) ? data[0] : data;
  return {
    ok: true,
    phone,
    verified: true,
    customer_id: member.id,
    linked_customer_ids: row?.linked_customer_ids ?? [],
    needs_review: Number(row?.conflict_count ?? 0) > 0,
  };
}

function linkError(error) {
  const msg = rpcMessage(error);
  if (msg.includes("verification_invalid")) return { error: "verification_invalid", status: 409 };
  if (msg.includes("phone_conflict")) return { error: "phone_conflict", status: 409 };
  if (msg.includes("phone_already_verified") || error?.code === "23505") {
    return { error: "phone_already_verified", status: 409 };
  }
  if (msg.includes("customer_not_found")) return { error: "customer_not_found", status: 409 };
  return { error: "database_request_failed", status: 503 };
}

const LINK_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Second step of the claim: the customer confirms they want the verified phone's
// guest records attached. Idempotent — repeating with the same verification is
// safe while it is fresh (15 minutes); clients should request a new code after.
export async function claimGuestHistory(supabase, { rawPhone, verificationId, user }) {
  if (!user?.sub) return { error: "unauthorized", status: 401 };
  const phone = normalizePhone(rawPhone);
  if (!phone) return { error: "invalid_phone", status: 400 };
  if (typeof verificationId !== "string" || !LINK_UUID_RE.test(verificationId)) {
    return { error: "invalid_input", status: 400 };
  }

  return claimVerifiedPhone(supabase, { phone, verificationId, user });
}

export async function identityGroup(supabase, customerId) {
  const { data, error } = await supabase.rpc("customer_identity_ids", { p_customer_id: customerId });
  if (error || !Array.isArray(data)) return [customerId];
  return data;
}

export async function resolveConflict(supabase, linkId, action) {
  if (!["link", "reject"].includes(action)) return { error: "invalid_input", status: 400 };
  const { data, error } = await supabase.rpc("resolve_identity_conflict", {
    p_link_id: linkId,
    p_action: action,
    p_actor: "admin",
  });
  if (error) {
    const msg = rpcMessage(error);
    if (msg.includes("link_not_found")) return { error: "link_not_found", status: 404 };
    if (msg.includes("link_not_conflict")) return { error: "link_not_conflict", status: 409 };
    return { error: "database_request_failed", status: 503 };
  }
  return { ok: true, item: data };
}
