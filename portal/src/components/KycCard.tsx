import { useEffect, useState } from "react";
import { useAuth } from "../lib/auth";
import { useCustomer } from "../lib/customer";
import { ApiError, api } from "../lib/api";
import { supabase } from "../lib/supabase";
import { NIDA_ERROR, isValidNida, normalizeNida } from "../lib/nida";
import { WHATSAPP_NUMBER } from "../config";
import { Badge } from "./ui";

const OTP_ERROR_TEXT: Record<string, string> = {
  invalid_phone: "Enter a valid Tanzanian mobile number (07XX XXX XXX).",
  invalid_input: "Enter the 6-digit code from SMS.",
  otp_not_configured: "Phone verification isn't enabled yet — contact support.",
  sms_not_configured: "SMS delivery isn't configured yet — contact support.",
  sms_send_failed: "We couldn't send the SMS code. Try again shortly.",
  otp_cooldown: "Please wait a minute before requesting another code.",
  otp_rate_limited: "Too many code requests for this number — try again in an hour.",
  otp_not_found: "No active code for this number — request a new one.",
  otp_invalid: "That code is incorrect. Check the message and try again.",
  otp_expired: "That code expired — request a new one.",
  otp_locked: "Too many incorrect attempts — request a new code.",
  phone_already_verified: "This number is already verified on another account.",
  phone_conflict: "This account already verified a different number. Contact support to change it.",
  customer_not_found: "Your member record isn't ready yet — try again in a moment.",
  verification_invalid: "That verification expired — request a new code and confirm again.",
  unauthorized: "Session expired — sign in again.",
};

function otpErrorText(e: unknown): string {
  if (e instanceof ApiError) return OTP_ERROR_TEXT[e.message] ?? "Verification failed. Please try again.";
  return "Verification failed. Please try again.";
}

const DOC_TYPES = ["nida", "licence", "passport", "selfie", "proof_of_address", "other"] as const;
const DOC_MIME = ["image/jpeg", "image/png", "application/pdf"];

const cleanPhone = (v: string) => v.replace(/[\s\-()]/g, "");
const phoneLooksValid = (v: string) => /^(\+?255|0)[67]\d{8}$/.test(cleanPhone(v));

// KYC verification (government ID + private documents) and SMS phone
// verification live together on the profile page.
export function KycCard({ idType, idNumber }: { idType: string; idNumber: string }) {
  const { profile, refreshProfile, accessToken } = useAuth();
  const { customer, phoneVerified, identityCount, refresh: refreshCustomer } = useCustomer();

  const [kycBusy, setKycBusy] = useState(false);
  const [kycErr, setKycErr] = useState<string | null>(null);

  const [docType, setDocType] = useState<(typeof DOC_TYPES)[number]>("nida");
  const [docBusy, setDocBusy] = useState(false);
  const [docMsg, setDocMsg] = useState<string | null>(null);

  const [otpPhone, setOtpPhone] = useState(profile?.phone ?? customer?.phone ?? "");
  const [otpSent, setOtpSent] = useState(false);
  const [otpCode, setOtpCode] = useState("");
  const [otpBusy, setOtpBusy] = useState(false);
  const [otpMsg, setOtpMsg] = useState<string | null>(null);
  const [otpErr, setOtpErr] = useState<string | null>(null);
  const [claimPreview, setClaimPreview] = useState<{ id: string; records: number; bookings: number; needsReview: boolean } | null>(null);
  const [resendAt, setResendAt] = useState(0);
  const [tick, setTick] = useState(() => Date.now());

  useEffect(() => {
    if (!resendAt) return;
    const id = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [resendAt]);
  const cooldown = Math.max(0, Math.ceil((resendAt - tick) / 1000));

  // Masked-ID submission goes through the backend (kyc_submit), which stores
  // only the masked number and sets kyc_status=pending for admin review.
  async function submitKyc() {
    const type = idType || "nida";
    if (type === "nida" ? !isValidNida(idNumber) : idNumber.trim().length < 4) {
      setKycErr(type === "nida" ? NIDA_ERROR : "Enter your full ID number.");
      return;
    }
    setKycBusy(true); setKycErr(null);
    try {
      const token = await accessToken();
      await api("kyc_submit", {
        method: "POST", token,
        body: { id_type: type, id_number: type === "nida" ? normalizeNida(idNumber) : idNumber.trim() },
      });
      await refreshProfile();
      const wa = `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(
        `Hello Prime Games! I'm ${profile?.full_name ?? "a member"} — I've submitted my ${type.toUpperCase()} for KYC verification on my account.`,
      )}`;
      window.open(wa, "_blank", "noopener");
    } catch (e) {
      setKycErr(e instanceof Error && e.message === "customer_not_found"
        ? "Your member record isn't ready yet — place a booking or try again in a moment."
        : "Could not submit your ID. Please try again.");
    } finally {
      setKycBusy(false);
    }
  }

  // Private document upload: signed URL into kyc-private/<customer_id>/…, then
  // kyc_register. Documents are never publicly readable; admins view via
  // short-lived audited signed URLs.
  async function uploadDoc(file: File | null) {
    if (!file) return;
    if (!DOC_MIME.includes(file.type)) { setDocMsg("Use a JPEG, PNG or PDF file."); return; }
    if (file.size > 10 * 1024 * 1024) { setDocMsg("File too large (max 10 MB)."); return; }
    setDocBusy(true); setDocMsg(null);
    try {
      const token = await accessToken();
      const up = await api<{ bucket: string; path: string; storage_path: string; token: string }>("kyc_upload_url", {
        method: "POST", token, body: { doc_type: docType, mime_type: file.type },
      });
      const { error } = await supabase.storage.from(up.bucket).uploadToSignedUrl(up.path, up.token, file);
      if (error) throw new Error("upload_failed");
      await api("kyc_register", {
        method: "POST", token,
        body: { storage_path: up.storage_path, doc_type: docType, mime_type: file.type, file_name: file.name, size_bytes: file.size },
      });
      await refreshProfile();
      setDocMsg("✓ Document uploaded privately — pending review.");
    } catch (e) {
      setDocMsg(e instanceof Error && e.message === "customer_not_found"
        ? "Your member record isn't ready yet — try again in a moment."
        : "Upload failed. Please try again.");
    } finally {
      setDocBusy(false);
    }
  }

  async function sendOtp() {
    if (!phoneLooksValid(otpPhone)) { setOtpErr(OTP_ERROR_TEXT.invalid_phone); return; }
    setOtpBusy(true); setOtpErr(null); setOtpMsg(null); setClaimPreview(null);
    try {
      const token = await accessToken();
      const res = await api<{ ok: boolean; expires_in: number; resend: boolean }>("otp_start", {
        method: "POST", token, body: { phone: cleanPhone(otpPhone) },
      });
      setOtpSent(true);
      setOtpCode("");
      setOtpMsg(`Code sent to ${cleanPhone(otpPhone)} by SMS. It expires in ${Math.max(1, Math.round(res.expires_in / 60))} minutes.`);
      setResendAt(Date.now() + 60000);
    } catch (e) {
      setOtpErr(otpErrorText(e));
      setResendAt(Date.now() + 60000);
    } finally {
      setOtpBusy(false);
    }
  }

  async function verifyOtp() {
    if (!/^\d{6}$/.test(otpCode.trim())) { setOtpErr(OTP_ERROR_TEXT.invalid_input); return; }
    setOtpBusy(true); setOtpErr(null);
    try {
      const token = await accessToken();
      // Verifying proves ownership only; nothing is attached until the customer
      // reviews the preview and explicitly confirms the claim below.
      const res = await api<{
        ok: boolean; verified: boolean; verification_id: string;
        claimable: { records: number; bookings: number }; needs_review: boolean;
      }>("otp_verify", {
        method: "POST", token, body: { phone: cleanPhone(otpPhone), code: otpCode.trim(), claim: false },
      });
      setOtpSent(false);
      setOtpCode("");
      setClaimPreview({
        id: res.verification_id,
        records: res.claimable?.records ?? 0,
        bookings: res.claimable?.bookings ?? 0,
        needsReview: res.needs_review,
      });
    } catch (e) {
      setOtpErr(otpErrorText(e));
    } finally {
      setOtpBusy(false);
    }
  }

  async function claimHistory() {
    if (!claimPreview) return;
    setOtpBusy(true); setOtpErr(null);
    try {
      const token = await accessToken();
      const res = await api<{ ok: boolean; linked_customer_ids: string[]; needs_review: boolean }>("claim_guest_history", {
        method: "POST", token, body: { phone: cleanPhone(otpPhone), verification_id: claimPreview.id },
      });
      setClaimPreview(null);
      setOtpMsg(
        res.needs_review
          ? "Phone verified. More than one guest record matches this number — our team will review and attach the correct one before it appears in your history."
          : res.linked_customer_ids.length > 0
            ? `Phone verified. ${res.linked_customer_ids.length} previous guest record${res.linked_customer_ids.length === 1 ? "" : "s"} attached — your bookings and rentals now appear in this account.`
            : "Phone verified. Future bookings under this number attach to your account automatically.",
      );
      await refreshCustomer();
    } catch (e) {
      if (e instanceof ApiError && e.message === "verification_invalid") setClaimPreview(null);
      setOtpErr(otpErrorText(e));
    } finally {
      setOtpBusy(false);
    }
  }

  return (
    <div className="card">
      <h3 style={{ display: "flex", gap: 10, alignItems: "center" }}>
        KYC verification{" "}
        {profile?.kyc_status === "verified" ? <Badge tone="green">VERIFIED</Badge>
          : profile?.kyc_status === "pending" ? <Badge tone="gold">PENDING REVIEW</Badge>
          : <Badge tone="gray">NOT SUBMITTED</Badge>}
      </h3>

      {profile?.kyc_status === "verified" ? (
        <p style={{ fontSize: ".9rem", margin: "8px 0 0" }}>
          {profile.kyc_id_type?.toUpperCase()} on file · <span className="mono">{profile.kyc_id_masked}</span>
        </p>
      ) : (
        <div style={{ marginTop: 12 }}>
          {profile?.kyc_status === "pending" ? (
            <p style={{ color: "var(--gold)", fontSize: ".85rem", margin: 0 }}>We're reviewing your ID — we'll confirm by SMS within a day.</p>
          ) : (
            <button className="btn btn-primary btn-sm" type="button" disabled={kycBusy} onClick={() => void submitKyc()}>
              {kycBusy ? "Submitting…" : "Submit for verification"}
            </button>
          )}
          {kycErr ? <p className="form-error" role="alert" style={{ marginTop: 10 }}>{kycErr}</p> : null}
          <div style={{ marginTop: 14, borderTop: "1px solid var(--line)", paddingTop: 12 }}>
            <div className="field-row">
              <label className="field">
                <span>Document type</span>
                <select value={docType} onChange={(e) => setDocType(e.target.value as (typeof DOC_TYPES)[number])}>
                  {DOC_TYPES.map((t) => <option key={t} value={t}>{t.replace(/_/g, " ").toUpperCase()}</option>)}
                </select>
              </label>
              <label className="field">
                <span>Upload document (JPEG / PNG / PDF)</span>
                <input type="file" accept={DOC_MIME.join(",")} disabled={docBusy} onChange={(e) => void uploadDoc(e.target.files?.[0] ?? null)} />
              </label>
            </div>
            {docBusy ? <p style={{ color: "var(--dim)", fontSize: ".85rem", margin: 0 }}>Uploading privately…</p> : null}
            {docMsg ? <p style={{ color: docMsg.startsWith("✓") ? "var(--green)" : "var(--gold)", fontSize: ".85rem", margin: 0 }}>{docMsg}</p> : null}
          </div>
        </div>
      )}

      <div style={{ marginTop: 16, borderTop: "1px solid var(--line)", paddingTop: 14 }}>
        <h4 style={{ display: "flex", gap: 10, alignItems: "center", margin: 0 }}>
          Verified phone{" "}
          {phoneVerified ? <Badge tone="green">VERIFIED</Badge> : <Badge tone="gray">NOT VERIFIED</Badge>}
        </h4>

        {phoneVerified ? (
          <p style={{ color: "var(--green)", fontSize: ".88rem", margin: "8px 0 0" }}>
            Number verified{customer?.phone ? ` · ${customer.phone}` : ""}
            {identityCount > 1 ? ` · ${identityCount} linked records` : ""}
          </p>
        ) : claimPreview ? (
          <div style={{ marginTop: 10 }}>
            <p style={{ fontSize: ".9rem", margin: 0 }}>
              <strong>{claimPreview.records}</strong> guest record{claimPreview.records === 1 ? "" : "s"} found under{" "}
              <span className="mono">{cleanPhone(otpPhone)}</span>
              {claimPreview.bookings > 0 ? <> · {claimPreview.bookings} booking{claimPreview.bookings === 1 ? "" : "s"}</> : null}.
            </p>
            <p style={{ color: "var(--dim)", fontSize: ".85rem", margin: "6px 0 10px" }}>
              {claimPreview.needsReview
                ? "Several names share this number. Claiming attaches the records to your account and flags the mismatch for our team to review — nothing is merged or deleted."
                : claimPreview.records > 0
                  ? "Claiming attaches these past bookings and rentals to your account. References, amounts and documents stay exactly as they are."
                  : "No previous guest bookings were found. Confirming verifies your number so future bookings under it attach to this account automatically."}
            </p>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              <button className="btn btn-primary btn-sm" type="button" disabled={otpBusy} onClick={() => void claimHistory()}>
                {otpBusy ? "Attaching…" : claimPreview.records > 0 ? `Confirm & attach ${claimPreview.records} record${claimPreview.records === 1 ? "" : "s"}` : "Confirm number"}
              </button>
              <button className="btn btn-ghost btn-sm" type="button" disabled={otpBusy}
                onClick={() => { setClaimPreview(null); setOtpMsg(null); setOtpErr(null); }}>
                Cancel
              </button>
            </div>
          </div>
        ) : otpSent ? (
          <>
            <label className="field" style={{ marginTop: 10 }}>
              <span>6-digit code from SMS</span>
              <input
                value={otpCode}
                onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                placeholder="123456"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
              />
            </label>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 10 }}>
              <button className="btn btn-primary btn-sm" type="button" disabled={otpBusy} onClick={() => void verifyOtp()}>
                {otpBusy ? "Verifying…" : "Verify code"}
              </button>
              <button className="btn btn-ghost btn-sm" type="button" disabled={otpBusy || cooldown > 0} onClick={() => void sendOtp()}>
                {cooldown > 0 ? `Resend in ${cooldown}s` : "Resend code"}
              </button>
              <button className="btn btn-ghost btn-sm" type="button" disabled={otpBusy}
                onClick={() => { setOtpSent(false); setOtpMsg(null); setOtpErr(null); setOtpCode(""); }}>
                Change number
              </button>
            </div>
          </>
        ) : (
          <div style={{ display: "flex", gap: 10, marginTop: 10, flexWrap: "wrap" }}>
            <input style={{ flex: 1, minWidth: 180 }} value={otpPhone} onChange={(e) => setOtpPhone(e.target.value)}
              placeholder="07XX XXX XXX" inputMode="tel" autoComplete="tel" />
            <button className="btn btn-primary btn-sm" type="button" disabled={otpBusy || cooldown > 0} onClick={() => void sendOtp()}>
              {otpBusy ? "Sending…" : cooldown > 0 ? `Retry in ${cooldown}s` : "Send SMS code"}
            </button>
          </div>
        )}
        {otpMsg ? <p style={{ color: "var(--green)", fontSize: ".85rem", margin: "8px 0 0" }}>{otpMsg}</p> : null}
        {otpErr ? <p className="form-error" role="alert" style={{ margin: "8px 0 0" }}>{otpErr}</p> : null}
      </div>
    </div>
  );
}
