import { Link, useSearchParams } from "react-router-dom";
import { BrandLogo } from "../components/ui";
import { RENTAL_RULES } from "../lib/rules";

export function Rules() {
  const [params] = useSearchParams();
  const fromBooking = params.get("from") === "booking";

  // Opened from the booking wizard: closing returns to the untouched review
  // step. If the browser refuses to close the tab, fall back to the app root.
  const backToBooking = () => {
    window.close();
    setTimeout(() => {
      if (!window.closed) window.location.replace("#/");
    }, 150);
  };

  return (
    <div className="auth-wrap rules-wrap">
      <div className="auth-card rules-card">
        <div className="brand"><BrandLogo h={20} /><span><strong style={{ fontFamily: "var(--font-display)" }}>PRIME GAMES</strong></span></div>
        <h1>Rental rules &amp; principles</h1>
        <p className="sub">These terms apply to every PS5 rental booked with Prime Games in Dar es Salaam.</p>
        {RENTAL_RULES.map((r) => (
          <section key={r.title}>
            <h2>{r.title}</h2>
            <p>{r.body}</p>
          </section>
        ))}
        {fromBooking ? (
          <button className="btn btn-primary btn-block" type="button" onClick={backToBooking}>
            Back to booking
          </button>
        ) : (
          <Link className="btn btn-primary btn-block" to="/">Back to my account</Link>
        )}
      </div>
    </div>
  );
}