import { useEffect, useState, type FormEvent } from "react";
import { Link, useLocation } from "react-router-dom";
import { api, ApiError } from "../lib/api";
import { STATUS_LABEL } from "../lib/bookings";
import { RENTAL_STATUS_LABEL, RENTAL_STATUS_TONE, type Rental } from "../lib/rentals";
import { PACKAGE_META } from "../lib/pricing";
import { fmtTZS, fmtDateShort, fmtTime } from "../lib/format";
import { fmtStamp } from "../lib/adminLabels";
import { Badge, BrandLogo, Countdown, Timer } from "../components/ui";

interface TrackResult {
  ok: true;
  booking: {
    ref: string;
    status: keyof typeof STATUS_LABEL;
    payment_status: "unpaid" | "paid";
    package_key: string;
    days: number;
    total: number;
    start_date: string;
    start_time: string;
  };
  rental: {
    status: Rental["status"];
    start_at: string | null;
    expected_return_at: string | null;
    actual_return_at: string | null;
    unit_code: string | null;
    console_name: string | null;
  } | null;
}

const BOOKING_TONE = {
  pending: "gold", confirmed: "cyan", delivered: "green", completed: "gray", cancelled: "red",
} as const;

function pkgName(key: string): string {
  return key in PACKAGE_META ? PACKAGE_META[key as keyof typeof PACKAGE_META].name : "PS5 rental";
}

export function Track() {
  const location = useLocation();
  const prefilled = new URLSearchParams(location.search).get("ref") ?? "";
  const [ref, setRef] = useState(prefilled.toUpperCase());
  const [phone, setPhone] = useState("");
  const [result, setResult] = useState<TrackResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const r = result?.rental ?? null;
  const late = Boolean(r && r.expected_return_at
    && (r.status === "overdue" || new Date(r.expected_return_at).getTime() <= now));

  useEffect(() => {
    if (!r || !r.expected_return_at || (r.status !== "active" && r.status !== "overdue")) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [r]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true); setError(null); setResult(null);
    try {
      const data = await api<TrackResult>("track_booking", { method: "POST", body: { ref: ref.trim().toUpperCase(), phone } });
      setResult(data);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 404
        ? "We couldn't find a rental with that reference and phone number. Check both and try again."
        : err instanceof Error ? err.message : "Couldn't look up that rental. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-wrap track-wrap">
      <div className="auth-card track-card">
        <div className="brand">
          <BrandLogo h={20} />
          <span><strong style={{ fontFamily: "var(--font-display)" }}>PRIME GAMES</strong></span>
        </div>
        <h1>Track your rental</h1>
        <p className="sub">Enter your booking reference and the phone number you booked with — no account needed.</p>

        <form onSubmit={onSubmit} noValidate>
          <label className="field"><span>Booking reference</span>
            <input required value={ref} onChange={(e) => setRef(e.target.value.toUpperCase())} placeholder="PG-XXXXXX" autoCapitalize="characters" />
          </label>
          <label className="field"><span>Phone number</span>
            <input required value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="0712 345 678" inputMode="tel" autoComplete="tel" />
          </label>
          {error ? <p className="form-error" role="alert">{error}</p> : null}
          <button className="btn btn-primary btn-block" type="submit" disabled={busy}>{busy ? "Looking up…" : "Track rental"}</button>
        </form>

        {result ? (
          <div className="track-result">
            <div className="next-row">
              <span className="mono cyan">{result.booking.ref}</span>
              <Badge tone={BOOKING_TONE[result.booking.status]}>{STATUS_LABEL[result.booking.status].toUpperCase()}</Badge>
            </div>
            <p className="next-when" style={{ margin: "8px 0 0" }}>
              <strong>{pkgName(result.booking.package_key)} · {result.booking.days} day{result.booking.days === 1 ? "" : "s"}</strong>
              <span>Starts {fmtDateShort(result.booking.start_date)} at {fmtTime(result.booking.start_time)} · {fmtTZS(result.booking.total)}</span>
            </p>

            {r && (r.status === "active" || r.status === "overdue") && r.expected_return_at ? (
              <div className="rental-timer" style={{ marginTop: 16 }}>
                <span className="mini-label">{late ? "Overdue by" : "Time remaining to return"}</span>
                {late ? <Timer to={new Date(r.expected_return_at)} /> : <Countdown to={new Date(r.expected_return_at)} />}
              </div>
            ) : null}

            {r ? (
              <dl className="kv" style={{ marginTop: 12 }}>
                <dt>Console</dt>
                <dd className="mono">{r.unit_code ?? "—"}{r.console_name ? ` · ${r.console_name}` : ""}</dd>
                <dt>Rental status</dt>
                <dd><Badge tone={RENTAL_STATUS_TONE[r.status]}>{RENTAL_STATUS_LABEL[r.status]}</Badge></dd>
                <dt>Out since</dt>
                <dd className="mono">{fmtStamp(r.start_at)}</dd>
                <dt>Due back</dt>
                <dd className="mono gold">{fmtStamp(r.expected_return_at)}</dd>
                {r.actual_return_at ? (<><dt>Returned</dt><dd className="mono">{fmtStamp(r.actual_return_at)}</dd></>) : null}
                <dt>Payment</dt>
                <dd>
                  {result.booking.status === "cancelled" ? (
                    <Badge tone="gray">CANCELLED — nothing due</Badge>
                  ) : (
                    <Badge tone={result.booking.payment_status === "paid" ? "green" : "gold"}>
                      {result.booking.payment_status === "paid" ? "PAID" : "PAYMENT DUE"}
                    </Badge>
                  )}
                </dd>
              </dl>
            ) : result.booking.status === "cancelled" ? (
              <>
                <dl className="kv" style={{ marginTop: 12 }}>
                  <dt>Payment</dt>
                  <dd><Badge tone="gray">CANCELLED — nothing due</Badge></dd>
                </dl>
                <p className="records-note" style={{ marginTop: 14 }}>
                  This booking was cancelled — no console is out and nothing is due.
                </p>
              </>
            ) : (
              <p className="records-note" style={{ marginTop: 14 }}>
                No console has been handed over yet. The timer starts at handover — we confirm and deliver first.
              </p>
            )}
          </div>
        ) : null}

        <p className="auth-alt"><Link to="/login">Sign in</Link> to see all your rentals at once.</p>
      </div>
    </div>
  );
}