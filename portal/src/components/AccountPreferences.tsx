import { useState } from "react";
import { useAuth } from "../lib/auth";
import { WHATSAPP_NUMBER } from "../config";
import { applyTheme, getTheme, type Theme } from "../lib/theme";

export function NotificationsCard() {
  const { profile, updateProfile } = useAuth();
  return (
    <div className="card">
      <h3>Notifications</h3>
      <div style={{ display: "flex", alignItems: "center", gap: 14, marginTop: 14 }}>
        <label className="toggle">
          <input
            type="checkbox"
            checked={profile?.sms_confirmations ?? false}
            onChange={(e) => void updateProfile({ sms_confirmations: e.target.checked })}
          />
          <span className="track" />
        </label>
        <span style={{ fontSize: ".9rem" }}>SMS confirmations for booking updates</span>
      </div>
    </div>
  );
}

export function SecurityCard() {
  const { session, requestPasswordReset } = useAuth();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function sendReset() {
    const email = session?.user.email;
    if (!email) return;
    setBusy(true); setMsg(null);
    const err = await requestPasswordReset(email);
    setBusy(false);
    setMsg(err ?? "Password reset link sent — check your inbox.");
  }

  return (
    <div className="card">
      <h3>Password &amp; security</h3>
      <p style={{ color: "var(--dim)", fontSize: ".88rem" }}>
        Send yourself a secure link to change the password for {session?.user.email ?? "your account"}.
      </p>
      <button className="btn btn-ghost btn-sm" type="button" disabled={busy} onClick={() => void sendReset()}>
        {busy ? "Sending…" : "Send password reset link"}
      </button>
      {msg ? (
        <p style={{ color: /sent/i.test(msg) ? "var(--green)" : "var(--gold)", fontSize: ".85rem", margin: "10px 0 0" }}>{msg}</p>
      ) : null}
    </div>
  );
}

export function AppearanceCard() {
  const [theme, setTheme] = useState<Theme>(getTheme);

  function choose(next: Theme) {
    setTheme(next);
    applyTheme(next);
  }

  return (
    <div className="card">
      <h3>Appearance</h3>
      <p style={{ color: "var(--dim)", fontSize: ".88rem" }}>
        Choose how the portal looks. Applies instantly and is remembered on this device.
      </p>
      <div className="theme-options" role="group" aria-label="Theme">
        {([
          ["dark", "Dark", "Midnight arcade"],
          ["light", "Light", "Daylight"],
        ] as const).map(([value, label, sub]) => (
          <button
            key={value}
            type="button"
            className={`theme-option${theme === value ? " selected" : ""}`}
            aria-pressed={theme === value}
            onClick={() => choose(value)}
          >
            <span className={`theme-swatch ${value}`} aria-hidden="true" />
            <span>{label}<em>{sub}</em></span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function DangerZoneCard() {
  return (
    <div className="card" style={{ borderColor: "rgba(240,86,74,.4)" }}>
      <h3 style={{ color: "var(--red)" }}>Danger zone</h3>
      <p style={{ color: "var(--dim)", fontSize: ".86rem" }}>
        Want to delete your account and personal data? Message us and we'll handle it within 48 hours.
      </p>
      <a className="btn btn-ghost btn-sm" href={`https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent("Hello Prime Games! I'd like to request deletion of my account and personal data.")}`} target="_blank" rel="noopener">
        Request account deletion
      </a>
    </div>
  );
}