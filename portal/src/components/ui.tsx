import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import brandLogo from "../assets/brand-logo.png";

export const Icon = {
  grid: <path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z" />,
  search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>,
  calendar: <><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M8 3v4M16 3v4M3 10h18" /></>,
  box: <><path d="M3 8l9-5 9 5v8l-9 5-9-5z" /><path d="M3 8l9 5 9-5M12 13v8" /></>,
  card: <><rect x="2" y="5" width="20" height="14" rx="2" /><path d="M2 10h20" /></>,
  user: <><circle cx="12" cy="8" r="4" /><path d="M4 21c0-4 3.6-6 8-6s8 2 8 6" /></>,
  gamepad: <><rect x="2" y="7" width="20" height="11" rx="5" /><path d="M7 11v3M5.5 12.5h3M15.5 11h.01M18 13h.01" /></>,
  bell: <><path d="M6 9a6 6 0 1 1 12 0c0 5 2 6 2 6H4s2-1 2-6" /><path d="M10 20a2 2 0 0 0 4 0" /></>,
  plus: <path d="M12 5v14M5 12h14" />,
  wallet: <><rect x="3" y="6" width="18" height="13" rx="2" /><path d="M16 12h.01M3 10h18" /></>,
  history: <><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5M12 7v5l3 3" /></>,
  logout: <><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><path d="m16 17 5-5-5-5M21 12H9" /></>,
  dots: <path d="M6 12h.01M12 12h.01M18 12h.01" />,
  shield: <><path d="M12 3l7 3v5c0 4.4-2.9 7.4-7 9-4.1-1.6-7-4.6-7-9V6z" /><path d="m9.5 12 1.8 1.8L15 10" /></>,
  settings: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></>,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  check: <path d="m5 13 4 4L19 7" />,
};

export function Ic({ name, size = 17 }: { name: keyof typeof Icon; size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {Icon[name]}
    </svg>
  );
}

export function GamepadMark({ size = 20 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <rect x="2" y="7" width="20" height="11" rx="5" />
      <path d="M7 11v3M5.5 12.5h3M15.5 11h.01M18 13h.01" />
    </svg>
  );
}

// The artwork sits on an opaque black frame, so it lives on a dark plate that
// reads identically in both themes instead of fighting the light palette.
export function BrandLogo({ h = 18 }: { h?: number }) {
  return (
    <span className="brand-logo">
      <img src={brandLogo} height={155} width={560} alt="" style={{ height: h }} />
    </span>
  );
}

export function StatCard({ label, value, sub, tone, alert, border }: {
  label: string; value: ReactNode; sub?: string;
  tone?: "cyan" | "gold" | "green" | "red" | "gray";
  alert?: boolean; border?: "gold" | "green" | "red";
}) {
  const borderClass = border === "green" ? " ok" : border === "red" ? " danger" : (border === "gold" || alert) ? " alert" : "";
  return (
    <div className={`stat-card${borderClass}`}>
      <div className="label">{label}</div>
      <div className={`value ${tone ?? "cyan"}`}>{value}</div>
      {sub ? <div className="sub">{sub}</div> : null}
    </div>
  );
}

export function Badge({ tone, children }: { tone: "gold" | "cyan" | "green" | "red" | "gray"; children: ReactNode }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

export function Countdown({ to }: { to: Date }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  let diff = Math.max(0, Math.floor((to.getTime() - now) / 1000));
  const days = Math.floor(diff / 86400); diff %= 86400;
  const hours = Math.floor(diff / 3600); diff %= 3600;
  const mins = Math.floor(diff / 60);
  const secs = diff % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    <div className="countdown" role="timer" aria-label="Time remaining">
      <div className="unit"><span className="num">{pad(days)}</span><span className="cap">days</span></div>
      <span className="sep">:</span>
      <div className="unit"><span className="num">{pad(hours)}</span><span className="cap">hours</span></div>
      <span className="sep">:</span>
      <div className="unit"><span className="num">{pad(mins)}</span><span className="cap">minutes</span></div>
      <span className="sep">:</span>
      <div className="unit gold"><span className="num">{pad(secs)}</span><span className="cap">seconds</span></div>
    </div>
  );
}

// Compact live timer for tables: remaining time to the due date, or how long
// it is overdue. Same source timestamp as the customer Countdown.
export function Timer({ to }: { to: Date }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const diff = to.getTime() - now;
  const late = diff < 0;
  let s = Math.floor(Math.abs(diff) / 1000);
  const days = Math.floor(s / 86400); s %= 86400;
  const hours = Math.floor(s / 3600); s %= 3600;
  const mins = Math.floor(s / 60); s %= 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    <span className="mono" role="timer" style={{ color: late ? "var(--red)" : "var(--cyan)", whiteSpace: "nowrap" }}>
      {late ? "overdue " : ""}{days > 0 ? `${days}d ` : ""}{pad(hours)}:{pad(mins)}:{pad(s)}
    </span>
  );
}

export function Spinner() {
  return <div className="spinner" role="status" aria-label="Loading" />;
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <strong>{title}</strong>
      {children}
    </div>
  );
}
