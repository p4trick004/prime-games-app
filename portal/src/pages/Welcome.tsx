import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../lib/auth";
import { useCustomer } from "../lib/customer";
import { BrandLogo } from "../components/ui";

type Phase = "loading" | "finishing" | "invalid";

export function Welcome() {
  const { adoptSignup, session, loading, signOut } = useAuth();
  const { refresh } = useCustomer();
  const navigate = useNavigate();
  const [phase, setPhase] = useState<Phase>("loading");
  const started = useRef(false);
  const finished = useRef(false);

  useEffect(() => {
    if (loading || started.current) return;
    started.current = true;
    // Revisiting the page while already signed in: nothing to confirm.
    if (session) { navigate("/", { replace: true }); return; }
    adoptSignup().then((ok) => setPhase(ok ? "finishing" : "invalid"));
  }, [adoptSignup, session, loading, navigate]);

  useEffect(() => {
    if (phase !== "finishing" || !session || finished.current) return;
    finished.current = true;
    void (async () => {
      // Register the customer row while the confirmation session is still valid,
      // then hand the user to the normal password sign-in.
      await Promise.race([
        refresh().catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 4000)),
      ]);
      await signOut();
      navigate("/login", { replace: true });
    })();
  }, [phase, session, refresh, signOut, navigate]);

  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <div className="brand"><BrandLogo h={20} /><span><strong style={{ fontFamily: "var(--font-display)" }}>PRIME GAMES</strong></span></div>
        {phase === "invalid" ? (
          <>
            <h1>Link not valid</h1>
            <p className="sub">This confirmation link is invalid or has expired. Sign in if you already confirmed your email, or create a new account.</p>
            <button className="btn btn-primary btn-block" type="button" onClick={() => navigate("/login")}>Go to sign in</button>
            <p className="auth-alt"><button type="button" className="link-button" onClick={() => navigate("/register")}>Create an account</button></p>
          </>
        ) : phase === "finishing" ? (
          <>
            <h1>Email confirmed</h1>
            <p className="sub">Your account is active. Taking you to sign in…</p>
            <div className="spinner" />
          </>
        ) : (
          <>
            <h1>Confirming your email</h1>
            <p className="sub">One moment while we activate your account…</p>
            <div className="spinner" />
          </>
        )}
      </div>
    </div>
  );
}
