import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../lib/auth";
import { BrandLogo } from "../components/ui";

type Phase = "loading" | "done" | "invalid";

export function Welcome() {
  const { adoptSignup, session, loading } = useAuth();
  const navigate = useNavigate();
  const [phase, setPhase] = useState<Phase>("loading");
  const started = useRef(false);

  useEffect(() => {
    if (loading || started.current) return;
    started.current = true;
    if (session) { setPhase("done"); return; }
    adoptSignup().then((ok) => setPhase(ok ? "done" : "invalid"));
  }, [adoptSignup, session, loading]);

  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <div className="brand"><BrandLogo h={20} /><span><strong style={{ fontFamily: "var(--font-display)" }}>PRIME GAMES</strong></span></div>
        {phase === "loading" ? (
          <>
            <h1>Confirming your email</h1>
            <p className="sub">One moment while we activate your account…</p>
            <div className="spinner" />
          </>
        ) : phase === "done" ? (
          <>
            <h1>Email confirmed</h1>
            <p className="sub">Your Prime Games account is active and signed in. Continue to your dashboard to start renting.</p>
            <button className="btn btn-primary btn-block" type="button" onClick={() => navigate("/", { replace: true })}>Continue</button>
          </>
        ) : (
          <>
            <h1>Link not valid</h1>
            <p className="sub">This confirmation link is invalid or has expired. Sign in if you already confirmed your email, or create a new account.</p>
            <button className="btn btn-primary btn-block" type="button" onClick={() => navigate("/login")}>Go to sign in</button>
            <p className="auth-alt"><button type="button" className="link-button" onClick={() => navigate("/register")}>Create an account</button></p>
          </>
        )}
      </div>
    </div>
  );
}
