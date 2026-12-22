import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAuth } from "../lib/auth";
import { useCustomer, type IdDefaults } from "../lib/customer";
import { api, ApiError } from "../lib/api";
import { demoMode, type Profile } from "../lib/supabase";
import { ZONES } from "../lib/pricing";
import { fmtTZS } from "../lib/format";
import { NIDA_ERROR, isValidNida, normalizeNida } from "../lib/nida";
import {
  ID_TYPE_LABELS, PHONE_RE, RENTAL_PROFILE_FIELD_LABELS, cleanPhone, missingProfileFields,
  type RentalProfileField,
} from "../lib/profile";
import { Badge, Ic } from "../components/ui";

interface FormState {
  fullName: string;
  phone: string;
  zone: string;
  address: string;
  idType: string;
  idNumber: string;
  ecName: string;
  ecPhone: string;
}

const FIELD_ORDER: RentalProfileField[] = [
  "full_name", "phone", "zone_key", "address", "id_type", "id_number", "ec_name", "ec_phone",
];

function valuesFrom(profile: Profile | null, idDefaults: IdDefaults | null): FormState {
  const zone = profile?.zone_key && Object.hasOwn(ZONES, profile.zone_key) ? profile.zone_key : "";
  const savedType = profile?.id_type ?? profile?.kyc_id_type ?? idDefaults?.id_type ?? "";
  const idType = Object.hasOwn(ID_TYPE_LABELS, savedType) ? savedType : "nida";
  return {
    fullName: profile?.full_name ?? "",
    phone: profile?.phone ?? "",
    zone,
    address: profile?.address ?? "",
    idType,
    idNumber: profile?.id_number ?? idDefaults?.id_number ?? "",
    ecName: profile?.ec_name ?? "",
    ecPhone: profile?.ec_phone ?? "",
  };
}

const HINT = { color: "var(--dim)", fontSize: ".88rem" } as const;

export function ProfilePage() {
  const { profile, session, signOut, accessToken, updateProfile, refreshProfile } = useAuth();
  const { idDefaults, linkPending, refresh: refreshCustomer } = useCustomer();
  const navigate = useNavigate();

  const [form, setForm] = useState<FormState>(() => valuesFrom(profile, idDefaults));
  // The profile row can arrive a moment after sign-in; only sync the form
  // while the member hasn't started typing.
  const touched = useRef(false);
  useEffect(() => {
    if (!touched.current && profile) setForm(valuesFrom(profile, idDefaults));
  }, [profile, idDefaults]);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const missing = missingProfileFields(profile);
  const complete = missing.length === 0;

  function update<K extends keyof FormState>(key: K, value: FormState[K]) {
    touched.current = true;
    setSaved(false);
    setForm((f) => ({ ...f, [key]: value }));
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaved(false);

    const name = form.fullName.trim();
    const phone = cleanPhone(form.phone);
    const address = form.address.trim();
    const idNumber = form.idType === "nida" ? normalizeNida(form.idNumber) : form.idNumber.trim();
    const ecName = form.ecName.trim();
    const ecPhone = cleanPhone(form.ecPhone);

    if (name.length < 2) { setError("Enter your full name."); return; }
    if (!PHONE_RE.test(phone)) { setError("Enter a valid Tanzanian mobile number, e.g. 0750 389 393."); return; }
    if (!Object.hasOwn(ZONES, form.zone)) { setError("Choose your delivery zone."); return; }
    if (address.length < 3) { setError("Enter your default delivery address or nearest landmark."); return; }
    if (form.idType === "nida" ? !isValidNida(form.idNumber) : idNumber.length < 4) {
      setError(form.idType === "nida" ? NIDA_ERROR : "Enter the full ID number on your document.");
      return;
    }
    if (ecName.length < 2) { setError("Enter your emergency contact's name."); return; }
    if (!PHONE_RE.test(ecPhone)) { setError("Enter a valid phone number for your emergency contact."); return; }

    const wasComplete = complete;
    setBusy(true);
    try {
      if (demoMode) {
        const err = await updateProfile({
          full_name: name, phone, address, zone_key: form.zone,
          id_type: form.idType, id_number: idNumber, ec_name: ecName, ec_phone: ecPhone,
        });
        if (err) throw new Error(err);
      } else {
        const token = await accessToken();
        await api("update_rental_profile", {
          method: "POST", token,
          body: {
            full_name: name, phone, address, zone: form.zone,
            id_type: form.idType, id_number: idNumber, ec_name: ecName, ec_phone: ecPhone,
          },
        });
        await refreshProfile();
      }
      await refreshCustomer();
      if (!wasComplete) {
        navigate("/", { replace: true });
      } else {
        touched.current = false;
        setSaved(true);
      }
    } catch (err) {
      const code = err instanceof ApiError || err instanceof Error ? err.message : "";
      setError(
        code === "profile_not_found" ? "Your profile record isn't ready yet — sign out and back in, then save again."
        : code === "invalid_input" ? "Some details look off — check each field and try again."
        : "We couldn't save your profile. Check your connection and try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Your profile {complete ? <Badge tone="green">READY TO RENT</Badge> : <Badge tone="gold">NEEDS DETAILS</Badge>}</h1>
          <p>Saved once and reused on every booking — when you rent you'll only pick a plan, how to pay and (if different) where to deliver.</p>
        </div>
        <button
          className="btn btn-ghost btn-sm"
          type="button"
          onClick={async () => { await signOut(); navigate("/login", { replace: true }); }}
        >
          <Ic name="logout" size={14} /> Sign out
        </button>
      </div>

      {!complete ? (
        <div className="banner gold">
          <span className="ico">!</span>
          <p className="grow">
            <strong>Complete your profile to start renting.</strong>{" "}
            Still needed: {missing.map((f) => RENTAL_PROFILE_FIELD_LABELS[f]).join(", ")}.
          </p>
        </div>
      ) : null}
      {linkPending ? (
        <div className="banner gold">
          <span className="ico">!</span>
          <p className="grow">
            <strong>Account link pending.</strong> Our team is reviewing a guest-history link for this account. You can keep using your account while we review.
          </p>
        </div>
      ) : null}

      <form onSubmit={(e) => void onSubmit(e)} noValidate>
        <div className="grid two">
          <div className="grid" style={{ gap: 16 }}>
            <div className="card">
              <h3>Contact details</h3>
              <div style={{ marginTop: 14 }}>
                <label className="field">
                  <span>Full name</span>
                  <input value={form.fullName} onChange={(e) => update("fullName", e.target.value)} autoComplete="name" />
                </label>
                <div className="field-row">
                  <label className="field">
                    <span>Phone (SMS)</span>
                    <input value={form.phone} onChange={(e) => update("phone", e.target.value)} inputMode="tel" autoComplete="tel" placeholder="0750 389 393" />
                  </label>
                  <label className="field">
                    <span>Email</span>
                    <input value={session?.user.email ?? profile?.email ?? ""} disabled />
                  </label>
                </div>
              </div>
            </div>

            <div className="card">
              <h3>Default delivery location</h3>
              <p style={{ ...HINT, marginTop: 6 }}>
                Every booking is delivered here. At checkout you can still choose a different address for that rental.
              </p>
              <div style={{ marginTop: 12 }}>
                <label className="field">
                  <span>Zone</span>
                  <select value={form.zone} onChange={(e) => update("zone", e.target.value)}>
                    <option value="" disabled>Choose your zone</option>
                    {Object.entries(ZONES).map(([key, z]) => (
                      <option key={key} value={key}>
                        {z.label}{z.fee === null ? " — delivery fee agreed with rider" : ` — ${fmtTZS(z.fee)}`}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>Street address / landmark</span>
                  <input value={form.address} onChange={(e) => update("address", e.target.value)} placeholder="e.g. Goba, near Kimara Corner" />
                </label>
              </div>
            </div>

            <div className="card">
              <h3>Identity</h3>
              <p style={{ ...HINT, marginTop: 6 }}>
                Printed on your rental agreement and checked at delivery and handover.
                {profile?.kyc_status === "verified" && profile.kyc_id_masked
                  ? ` KYC verified (${profile.kyc_id_type?.toUpperCase() ?? "ID"} · ${profile.kyc_id_masked}).`
                  : ` To verify your ID for KYC, upload a document in Settings.`}
              </p>
              <div className="field-row" style={{ marginTop: 12 }}>
                <label className="field">
                  <span>ID type</span>
                  <select value={form.idType} onChange={(e) => update("idType", e.target.value)}>
                    {Object.entries(ID_TYPE_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                  </select>
                </label>
                <label className="field">
                  <span>ID number</span>
                  <input
                    value={form.idNumber}
                    onChange={(e) => update("idNumber", e.target.value)}
                    placeholder={form.idType === "nida" ? "XXXXXXXX-XXXXX-XXXXX-XX" : ""}
                    autoComplete="off"
                  />
                </label>
              </div>
            </div>

            <div className="card">
              <h3>Emergency contact</h3>
              <p style={{ ...HINT, marginTop: 6 }}>
                Someone we can reach if we can't get hold of you during a rental. We send them one SMS to let them know you listed them.
              </p>
              <div className="field-row" style={{ marginTop: 12 }}>
                <label className="field">
                  <span>Full name</span>
                  <input value={form.ecName} onChange={(e) => update("ecName", e.target.value)} />
                </label>
                <label className="field">
                  <span>Phone</span>
                  <input value={form.ecPhone} onChange={(e) => update("ecPhone", e.target.value)} inputMode="tel" placeholder="07XX XXX XXX" />
                </label>
              </div>
            </div>
          </div>

          <div className="grid" style={{ gap: 16 }}>
            <div className="card">
              <h3>Profile checklist</h3>
              <ul className="benefit-list" style={{ marginTop: 10 }}>
                {FIELD_ORDER.map((f) => {
                  const ok = !missing.includes(f);
                  return (
                    <li key={f} className={ok ? undefined : "todo"} style={ok ? undefined : { color: "var(--text)" }}>
                      <span>
                        <strong style={ok ? undefined : { color: "var(--gold)", fontFamily: "var(--font-body)" }}>
                          {ok ? RENTAL_PROFILE_FIELD_LABELS[f] : `Needed · ${RENTAL_PROFILE_FIELD_LABELS[f]}`}
                        </strong>
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>

            <div className="card">
              <h3>Booking will only ask</h3>
              <ul className="benefit-list" style={{ marginTop: 10 }}>
                <li><span><strong style={{ color: "var(--text)", fontFamily: "var(--font-body)" }}>Plan &amp; schedule</strong><br />Starter, Weekend or Night package and when you want it.</span></li>
                <li><span><strong style={{ color: "var(--text)", fontFamily: "var(--font-body)" }}>Payment type</strong><br />Pay now via M-Pesa or cash on delivery.</span></li>
                <li><span><strong style={{ color: "var(--text)", fontFamily: "var(--font-body)" }}>A different address</strong><br />Optional — only when this rental goes somewhere other than your default.</span></li>
              </ul>
              <p style={{ ...HINT, marginTop: 10 }}>
                Name, phone, ID, emergency contact and your default address come from this profile. Manage KYC documents and phone verification in <Link to="/settings">Settings</Link>.
              </p>
            </div>
          </div>
        </div>

        {error ? <p className="form-error" role="alert" style={{ marginTop: 14 }}>{error}</p> : null}
        {saved ? <p style={{ color: "var(--green)", fontSize: ".88rem", margin: "14px 0 0" }}>✓ Profile saved.</p> : null}
        <div style={{ display: "flex", gap: 10, marginTop: 16, alignItems: "center", flexWrap: "wrap" }}>
          <button className="btn btn-primary" type="submit" disabled={busy}>
            {busy ? "Saving…" : complete ? "Save changes" : "Save & start renting"}
          </button>
        </div>
      </form>
    </>
  );
}
