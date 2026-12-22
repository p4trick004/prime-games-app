import { useEffect, useState } from "react";
import { NavLink, useNavigate } from "react-router-dom";
import type { MouseEvent, ReactNode } from "react";
import { useAuth } from "../lib/auth";
import { useNotices } from "../lib/notices";
import { BrandLogo, Ic } from "./ui";
import { NotificationBell } from "./NotificationBell";

const NAV = [
  { to: "/", label: "Dashboard", icon: "grid", end: true },
  { to: "/profile", label: "Profile", icon: "user", end: false },
  { to: "/settings", label: "Settings", icon: "settings", end: false },
] as const;

const MOBILE_QUERY = "(max-width: 860px)";

function useIsMobile() {
  const [mobile, setMobile] = useState(() => window.matchMedia(MOBILE_QUERY).matches);
  useEffect(() => {
    const q = window.matchMedia(MOBILE_QUERY);
    const onChange = () => setMobile(q.matches);
    q.addEventListener("change", onChange);
    return () => q.removeEventListener("change", onChange);
  }, []);
  return mobile;
}

// Mounted only on phone layouts; the in-page dashboard bell covers desktop.
function TopbarBell() {
  const notices = useNotices();
  return <NotificationBell items={notices} />;
}

export function Shell({ children }: { children: ReactNode }) {
  const { profile, signOut } = useAuth();
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const initials = (profile?.full_name ?? "PG").split(/\s+/).map((p) => p[0]).join("").slice(0, 2).toUpperCase();
  const premium = profile?.tier === "premium";

  function handleSignOut() {
    void signOut().finally(() => navigate("/login", { replace: true }));
  }

  // Leaving for the public site ends the session so returning to the portal
  // asks for credentials again.
  function leavePortal(e: MouseEvent<HTMLAnchorElement>) {
    e.preventDefault();
    signOut().finally(() => window.location.assign("/"));
  }

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="side-brand">
          <BrandLogo h={18} />
          <span><strong>PRIME GAMES</strong><em>DAR ES SALAAM</em></span>
        </div>
        <nav className="side-nav" aria-label="Portal">
          {NAV.map((n) => (
            <NavLink key={n.to} to={n.to} end={n.end} className={({ isActive }) => `nav-item${isActive ? " active" : ""}`}>
              <Ic name={n.icon} /> {n.label}
            </NavLink>
          ))}
          <span className="side-spacer" />
          <a className="nav-item" href="/" onClick={leavePortal}>
            <Ic name="gamepad" /> Back to Site
          </a>
        </nav>
        <div className="side-user">
          <span className="avatar">{initials}{premium ? <span className="p-dot">P</span> : null}</span>
          <span style={{ minWidth: 0 }}>
            <strong>{profile?.full_name ?? "Member"}</strong>
            <em>{premium ? "PREMIUM MEMBER" : "STANDARD MEMBER"}</em>
          </span>
        </div>
      </aside>

      <header className="topbar">
        <span className="brand"><BrandLogo h={12} /><strong>PRIME</strong></span>
        <div className="topbar-actions">
          {isMobile ? <TopbarBell /> : null}
          <button className="notif-btn" type="button" onClick={handleSignOut} aria-label="Sign out" title="Sign out">
            <Ic name="logout" size={15} />
          </button>
        </div>
      </header>

      <main className="main">{children}</main>

      <nav className="mobile-nav" aria-label="Portal">
        {NAV.map((n) => (
          <NavLink
            key={n.to}
            to={n.to}
            end={n.end}
            className={({ isActive }) => `mnav-item${isActive ? " active" : ""}`}
          >
            <Ic name={n.icon} /> <span>{n.label}</span>
          </NavLink>
        ))}
      </nav>
    </div>
  );
}