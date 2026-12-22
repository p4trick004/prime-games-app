import { useState } from "react";
import { useAuth } from "../lib/auth";
import { useCustomer } from "../lib/customer";
import { api } from "../lib/api";
import { fmtTZS } from "../lib/format";
import { WHATSAPP_NUMBER } from "../config";
import { Badge } from "../components/ui";
import { NotificationsCard, SecurityCard, AppearanceCard, DangerZoneCard } from "../components/AccountPreferences";

const PREMIUM_BENEFITS = [
  ["Higher credit limit", "Rent now, pay later within your approved limit"],
  ["Free deliveries & discounts", "Occasional free delivery and member pricing"],
  ["Priority rental extension", "Keep the console longer — extensions confirmed first"],
  ["Prime Games premium card", "Physical gold member card"],
  ["Multiple active rentals", "More than one console out at a time"],
  ["Higher loyalty earnings", "Earn loyalty points faster on every rental"],
] as const;

export function Settings() {
  const { profile, session, accessToken } = useAuth();
  const { customer, linkPending, phoneVerified, refresh: refreshCustomer } = useCustomer();

  const [linkPhone, setLinkPhone] = useState("");
  const [linkBusy, setLinkBusy] = useState(false);
  const [linkMsg, setLinkMsg] = useState<string | null>(null);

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
        <h2>Membership</h2>
      </div>

      <div className="grid two">
        <div className="grid" style={{ gap: 16 }}>
          <div className="card">
            <h3>Link guest history</h3>
            <p style={{ color: "var(--dim)", fontSize: ".88rem" }}>
              Booked as a guest before? Enter that phone number and our team will verify and attach your history to this account.
            </p>
            {linkPending ? (
              <p style={{ color: "var(--gold)", fontSize: ".85rem", margin: "8px 0 0" }}>A link request is pending verification.</p>
            ) : customer ? (
              <p style={{ color: "var(--green)", fontSize: ".85rem", margin: "8px 0 0" }}>
                Your customer record is active{phoneVerified ? " — previous guest bookings under your verified number are attached." : " — verify your phone on your Profile page to attach previous guest bookings."}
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
        </div>
      </div>

      <div className="section-head" style={{ margin: "22px 0 14px" }}>
        <h2>Account preferences</h2>
      </div>

      <div className="grid two">
        <div className="grid" style={{ gap: 16 }}>
          <NotificationsCard />
          <SecurityCard />
        </div>

        <div className="grid" style={{ gap: 16 }}>
          <AppearanceCard />
          <DangerZoneCard />
        </div>
      </div>
    </>
  );
}
