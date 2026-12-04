import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../lib/auth";
import { useCustomer } from "../lib/customer";
import { ApiError, api } from "../lib/api";
import { supabase } from "../lib/supabase";
import { fmtTZS } from "../lib/format";
import { NIDA_ERROR, isValidNida, normalizeNida } from "../lib/nida";
import { WHATSAPP_NUMBER } from "../config";
import { Badge, Ic } from "../components/ui";
import { PersonalInfoCard, NotificationsCard, SecurityCard, AppearanceCard, DangerZoneCard } from "../components/AccountPreferences";
import { MyRecords } from "./MyRecords";

const OTP_ERROR_TEXT: Record<string, string> = {
  invalid_phone: "Enter a valid Tanzanian mobile number (07XX XXX XXX).",
  invalid_input: "Enter the 6-digit code from WhatsApp.",
  otp_not_configured: "Phone verification isn't enabled yet — contact support.",
  whatsapp_not_configured: "WhatsApp delivery isn't configured yet — contact support.",
  whatsapp_send_failed: "We couldn't send the WhatsApp code. Try again shortly.",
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

const PREMIUM_BENEFITS = [
  ["Higher credit limit", "Rent now, pay later within your approved limit"],
  ["Free deliveries & discounts", "Occasional free delivery and member pricing"],
  ["Priority rental extension", "Keep the console longer — extensions confirmed first"],
  ["Prime Games premium card", "Physical gold member card"],
  ["Multiple active rentals", "More than one console out at a time"],
  ["Higher loyalty earnings", "Earn loyalty points faster on every rental"],
] as const;

const DOC_TYPES = ["nida", "licence", "passport", "selfie", "proof_of_address", "other"] as const;
const DOC_MIME = ["image/jpeg", "image/png", "application/pdf"];

export function Settings() {
  const { profile, session, signOut, refreshProfile, accessToken } = useAuth();
  const { customer, linkPending, phoneVerified, identityCount, refresh: refreshCustomer } = useCustomer();
  const navigate = useNavigate();

  const [saveErr, setSaveErr] = useState<string | null>(null);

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

  const cleanPhone = (v: string) => v.replace(/[\s\-()]/g, "");
  const phoneLooksValid = (v: string) => /^(\+?255|0)[67]\d{8}$/.test(cleanPhone(v));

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
      setOtpMsg(`Code sent to ${cleanPhone(otpPhone)} on WhatsApp. It expires in ${Math.max(1, Math.round(res.expires_in / 60))} minutes.`);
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

  const [kycType, setKycType] = useState(profile?.kyc_id_type ?? "nida");
  const [kycNumber, setKycNumber] = useState("");
  const [kycBusy, setKycBusy] = useState(false);

  const [docType, setDocType] = useState<(typeof DOC_TYPES)[number]>("nida");
  const [docBusy, setDocBusy] = useState(false);
  const [docMsg, setDocMsg] = useState<string | null>(null);

  const [linkPhone, setLinkPhone] = useState("");
  const [linkBusy, setLinkBusy] = useState(false);
  const [linkMsg, setLinkMsg] = useState<string | null>(null);

  // Masked-ID submission goes through the backend (kyc_submit), which stores
  // only the masked number and sets kyc_status=pending for admin review.
  async function submitKyc() {
    const idNumber = kycType === "nida" ? normalizeNida(kycNumber) : kycNumber.trim();
    if (kycType === "nida" ? !isValidNida(kycNumber) : idNumber.length < 4) {
      setSaveErr(kycType === "nida" ? NIDA_ERROR : "Enter your full ID number.");
      return;
    }
    setKycBusy(true); setSaveErr(null);
    try {
      const token = await accessToken();
      await api("kyc_submit", { method: "POST", token, body: { id_type: kycType, id_number: idNumber } });
      setKycNumber("");
      await refreshProfile();
      const wa = `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(
        `Hello Prime Games! I'm ${profile?.full_name ?? "a member"} — I've submitted my ${kycType.toUpperCase()} for KYC verification on my account.`,
      )}`;
      window.open(wa, "_blank", "noopener");
    } catch (e) {
      setSaveErr(e instanceof Error && e.message === "customer_not_found"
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

  // Admin-assisted guest linking: request attaching an existing guest history
  // (by phone) to this account. Verification happens offline by the team.
  async function requestLink() {
    if (!/^(\+?255|0)[67]\d{8}$/.test(linkPhone.replace(/[\s\-()]/g, ""))) {
      setLinkMsg("Enter the Tanzanian number you used as a guest.");
      return;
    }
    setLinkBusy(true); setLinkMsg(null);
    try {
      const token = await accessToken();
      await api("link_guest", { method: "POST", token, body: { phone: linkPhone.replace(/[\s\-()]/g, "") } });
      setLinkPhone("");
      setLinkMsg("✓ Request sent — our team will verify and link your guest history.");
      await refreshCustomer();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "";
      setLinkMsg(
        msg === "guest_not_found" ? "No guest history found for that number."
        : msg === "already_linked" ? "This account already has a customer record."
        : "Could not send the request. Please try again.",
      );
    } finally {
      setLinkBusy(false);
    }
  }

  const premium = customer?.customer_tier === "premium" || (!customer && profile?.tier === "premium");

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Settings {premium ? <Badge tone="gold">★ PREMIUM MEMBER</Badge> : <Badge tone="cyan">STANDARD</Badge>}</h1>
          <p>{session?.user.email}</p>
        </div>
        <button className="btn btn-ghost btn-sm" type="button" onClick={async () => { await signOut(); navigate("/login"); }}>
          <Ic name="logout" size={14} /> Sign out
        </button>
      </div>

      {!premium ? (
        <div className="banner gold">
          <span className="ico">★</span>
          <p className="grow">
            <strong>Upgrade to Premium.</strong> Higher credit limit, free deliveries, priority extensions, the gold Prime Games card and faster loyalty points.
          </p>
          <a className="btn btn-gold btn-sm" href={`https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent("Hello Prime Games! I'd like to upgrade my account to PREMIUM membership.")}`} target="_blank" rel="noopener">Upgrade</a>
        </div>
      ) : null}

      <div className="section-head" style={{ marginBottom: 14 }}>
        <h2>Membership &amp; identity</h2>
      </div>

      <div className="grid two">
        <div className="grid" style={{ gap: 16 }}>
          <div className="card">
            <h3 style={{ display: "flex", gap: 10, alignItems: "center" }}>
              KYC verification{" "}
              {profile?.kyc_status === "verified" ? <Badge tone="green">VERIFIED</Badge>
                : profile?.kyc_status === "pending" ? <Badge tone="gold">PENDING REVIEW</Badge>
                : <Badge tone="gray">NOT SUBMITTED</Badge>}
            </h3>
            <p style={{ color: "var(--dim)", fontSize: ".88rem" }}>
              No deposit — we verify a government ID instead. Only the last 4 digits are stored on your profile; documents stay private.
            </p>
            {profile?.kyc_status === "verified" ? (
              <p style={{ fontSize: ".9rem", margin: 0 }}>
                {profile.kyc_id_type?.toUpperCase()} on file · <span className="mono">{profile.kyc_id_masked}</span>
              </p>
            ) : (
              <div style={{ marginTop: 12 }}>
                <div className="field-row">
                  <label className="field">
                    <span>ID type</span>
                    <select value={kycType} onChange={(e) => setKycType(e.target.value)} disabled={profile?.kyc_status === "pending"}>
                      <option value="nida">NIDA ID</option>
                      <option value="licence">Driver's licence</option>
                      <option value="passport">Passport</option>
                    </select>
                  </label>
                  <label className="field">
                    <span>ID number</span>
                    <input value={profile?.kyc_status === "pending" ? (profile.kyc_id_masked ?? "") : kycNumber} onChange={(e) => setKycNumber(e.target.value)} disabled={profile?.kyc_status === "pending"} />
                  </label>
                </div>
                {profile?.kyc_status === "pending" ? (
                  <p style={{ color: "var(--gold)", fontSize: ".85rem", margin: 0 }}>We're reviewing your ID — we'll confirm on WhatsApp within a day.</p>
                ) : (
                  <button className="btn btn-primary btn-sm" type="button" disabled={kycBusy} onClick={() => void submitKyc()}>
                    {kycBusy ? "Submitting…" : "Submit for verification"}
                  </button>
                )}
                {saveErr ? <p className="form-error" role="alert" style={{ marginTop: 10 }}>{saveErr}</p> : null}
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
          </div>

          <div className="card">
            <h3 style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
              Verified phone{" "}
              {phoneVerified ? <Badge tone="green">VERIFIED</Badge> : <Badge tone="gray">NOT VERIFIED</Badge>}
            </h3>
            <p style={{ color: "var(--dim)", fontSize: ".88rem" }}>
              Confirm your number on WhatsApp. Verified ownership attaches eligible guest bookings to this account —
              no records are moved, merged or deleted.
            </p>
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
                <label className="field">
                  <span>6-digit code from WhatsApp</span>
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
                  {otpBusy ? "Sending…" : cooldown > 0 ? `Retry in ${cooldown}s` : "Send WhatsApp code"}
                </button>
              </div>
            )}
            {otpMsg ? <p style={{ color: "var(--green)", fontSize: ".85rem", margin: "8px 0 0" }}>{otpMsg}</p> : null}
            {otpErr ? <p className="form-error" role="alert" style={{ margin: "8px 0 0" }}>{otpErr}</p> : null}
          </div>

          <div className="card">
            <h3>Link guest history</h3>
            <p style={{ color: "var(--dim)", fontSize: ".88rem" }}>
              Booked as a guest before? Enter that phone number and our team will verify and attach your history to this account.
            </p>
            {linkPending ? (
              <p style={{ color: "var(--gold)", fontSize: ".85rem", margin: "8px 0 0" }}>A link request is pending verification.</p>
            ) : customer ? (
              <p style={{ color: "var(--green)", fontSize: ".85rem", margin: "8px 0 0" }}>
                Your customer record is active{phoneVerified ? " — previous guest bookings under your verified number are attached." : " — verify your phone above to attach previous guest bookings."}
              </p>
            ) : (
              <div style={{ display: "flex", gap: 10, marginTop: 10, flexWrap: "wrap" }}>
                <input style={{ flex: 1, minWidth: 180 }} value={linkPhone} onChange={(e) => setLinkPhone(e.target.value)} placeholder="07XX XXX XXX" inputMode="tel" />
                <button className="btn btn-primary btn-sm" type="button" disabled={linkBusy} onClick={() => void requestLink()}>{linkBusy ? "Sending…" : "Request link"}</button>
              </div>
            )}
            {linkMsg ? <p style={{ color: linkMsg.startsWith("✓") ? "var(--green)" : "var(--gold)", fontSize: ".85rem", margin: "8px 0 0" }}>{linkMsg}</p> : null}
          </div>
        </div>

        <div className="grid" style={{ gap: 16 }}>
          <div className="card" style={premium ? { borderColor: "rgba(245,166,35,.55)" } : undefined}>
            <h3>{premium ? "Your premium benefits" : "Premium benefits"}</h3>
            <ul className="benefit-list" style={{ marginTop: 10 }}>
              {PREMIUM_BENEFITS.map(([title, desc]) => (
                <li key={title}><span><strong style={{ color: "var(--text)", fontFamily: "var(--font-body)" }}>{title}</strong><br />{desc}</span></li>
              ))}
            </ul>
            {premium && customer ? (
              <p style={{ color: "var(--dim)", fontSize: ".85rem", marginTop: 10 }}>
                Approved credit limit: <span className="mono gold">{fmtTZS(customer.credit_limit)}</span>
              </p>
            ) : null}
          </div>

          <div className="card">
            <h3>Loyalty points</h3>
            <div className="mono gold" style={{ fontSize: "1.8rem", fontWeight: 700, marginTop: 8 }}>{profile?.loyalty_points ?? 0}</div>
            <p style={{ color: "var(--dim)", fontSize: ".85rem", margin: "6px 0 0" }}>
              Earn points on every completed rental{premium ? " — premium members earn faster" : " — upgrade to premium to earn faster"}.
            </p>
          </div>
        </div>
      </div>

      <div className="section-head" style={{ margin: "22px 0 14px" }}>
        <h2>Account preferences</h2>
      </div>

      <div className="grid two">
        <div className="grid" style={{ gap: 16 }}>
          <PersonalInfoCard />
          <NotificationsCard />
          <SecurityCard />
        </div>

        <div className="grid" style={{ gap: 16 }}>
          <AppearanceCard />
          <DangerZoneCard />
        </div>
      </div>

      <div style={{ marginTop: 22 }}>
        <MyRecords />
      </div>
    </>
  );
}