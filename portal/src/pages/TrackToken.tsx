import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, ApiError } from "../lib/api";
import { STATUS_LABEL } from "../lib/bookings";
import { RENTAL_STATUS_LABEL, RENTAL_STATUS_TONE, type RentalStatus } from "../lib/rentals";
import { EXTENSION_MODE_LABEL, type ExtensionOptions, type ExtensionRequest } from "../lib/extensions";
import { PACKAGE_META } from "../lib/pricing";
import { fmtTZS, fmtDateShort, fmtTime } from "../lib/format";
import { fmtStamp } from "../lib/adminLabels";
import { WHATSAPP_NUMBER } from "../config";
import { Badge, BrandLogo, Countdown, Spinner, Timer } from "../components/ui";
import { ExtendRentalDialog } from "../components/ExtendRentalDialog";

interface TrackerStatus {
  ok: true;
  customer_name: string;
  booking: {
    ref: string;
    status: keyof typeof STATUS_LABEL;
    payment_status: "unpaid" | "paid";
    package_key: string;
    days: number;
    total: number;
    start_date: string;
    start_time: string;
  } | null;
  rental: {
    status: RentalStatus;
    start_at: string | null;
    expected_return_at: string | null;
    actual_return_at: string | null;
    late_fee: number;
    late_fee_due: number;
    unit_code: string | null;
    console_name: string | null;
  };
  options: ExtensionOptions | null;
  extension_request: ExtensionRequest | null;
}

const BOOKING_TONE = {
  pending: "gold", confirmed: "cyan", delivered: "green", completed: "gray", cancelled: "red",
} as const;

function pkgName(key: string | null | undefined): string {
  return key && key in PACKAGE_META ? PACKAGE_META[key as keyof typeof PACKAGE_META].name : "PS5 rental";
}

export function TrackToken() {
  const { token = "" } = useParams();
  const [data, setData] = useState<TrackerStatus | null>(null);
  const [error, setError] = useState<"not_found" | "failed" | null>(null);
  const [extendOpen, setExtendOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async () => {
    try {
      const res = await api<TrackerStatus>("tracker_status", { method: "POST", body: { token } });
      setData(res);
      setError(null);
    } catch (e) {
      setData(null);
      setError(e instanceof ApiError && (e.status === 404 || e.status === 400) ? "not_found" : "failed");
    }
  }, [token]);

  useEffect(() => {
    if (token.length < 20) { setError("not_found"); return; }
    void load();
  }, [load, token]);

  const r = data?.rental ?? null;

  useEffect(() => {
    if (!r || !r.expected_return_at || (r.status !== "active" && r.status !== "overdue")) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [r]);

  if (error) {
    return (
      <div className="auth-wrap track-wrap">
        <div className="auth-card track-card">
          <div className="brand">
            <BrandLogo h={20} />
            <span><strong style={{ fontFamily: "var(--font-display)" }}>PRIME GAMES</strong></span>
          </div>
          <h1>{error === "not_found" ? "Link not available" : "Couldn't load your rental"}</h1>
          <p className="sub">
            {error === "not_found"
              ? "This tracking link is invalid or has expired. Links stay active during your rental and for 3 days after return."
              : "Something went wrong on our side. Check your connection and try again."}
          </p>
          <div className="dash-actions">
            {error === "failed" ? <button className="btn btn-primary btn-sm" type="button" onClick={() => void load()}>Try again</button> : null}
            <a className="btn btn-gold btn-sm" href={`https://wa.me/${WHATSAPP_NUMBER}`} target="_blank" rel="noopener">WhatsApp us</a>
            <Link to="/login" className="btn btn-ghost btn-sm">Sign in</Link>
          </div>
        </div>
      </div>
    );
  }

  if (!data || !r) {
    return (
      <div className="auth-wrap track-wrap">
        <div className="auth-card track-card">
          <div className="brand">
            <BrandLogo h={20} />
            <span><strong style={{ fontFamily: "var(--font-display)" }}>PRIME GAMES</strong></span>
          </div>
          <Spinner />
        </div>
      </div>
    );
  }

  const b = data.booking;
  const active = r.status === "active" || r.status === "overdue";
  const late = Boolean(r.expected_return_at && (r.status === "overdue" || new Date(r.expected_return_at).getTime() <= now));
  const canExtend = r.status === "active" && !late && Boolean(data.options) && !data.extension_request && Boolean(r.expected_return_at);

  return (
    <div className="auth-wrap track-wrap">
      <div className="auth-card track-card">
        <div className="brand">
          <BrandLogo h={20} />
          <span><strong style={{ fontFamily: "var(--font-display)" }}>PRIME GAMES</strong></span>
        </div>
        <h1>Your rental</h1>
        <p className="sub">
          Private live status — this link stays valid during the rental and 3 days after return.
        </p>

        {b ? (
          <div className="next-row">
            <span className="mono cyan">{b.ref}</span>
            <Badge tone={BOOKING_TONE[b.status]}>{STATUS_LABEL[b.status].toUpperCase()}</Badge>
          </div>
        ) : null}
        {b ? (
          <p className="next-when" style={{ margin: "8px 0 0" }}>
            <strong>{pkgName(b.package_key)} · {b.days} day{b.days === 1 ? "" : "s"}</strong>
            <span>Starts {fmtDateShort(b.start_date)} at {fmtTime(b.start_time)} · {fmtTZS(b.total)}</span>
          </p>
        ) : null}

        {active && r.expected_return_at ? (
          <div className="rental-timer" style={{ marginTop: 18 }}>
            <span className="mini-label">{late ? "Overdue by" : "Time remaining to return"}</span>
            {late ? <Timer to={new Date(r.expected_return_at)} /> : <Countdown to={new Date(r.expected_return_at)} />}
          </div>
        ) : null}

        <dl className="kv" style={{ marginTop: 14 }}>
          <dt>Console</dt>
          <dd className="mono">{r.unit_code ?? "—"}{r.console_name ? ` · ${r.console_name}` : ""}</dd>
          <dt>Rental status</dt>
          <dd><Badge tone={RENTAL_STATUS_TONE[r.status]}>{RENTAL_STATUS_LABEL[r.status]}</Badge></dd>
          <dt>Out since</dt>
          <dd className="mono">{fmtStamp(r.start_at)}</dd>
          <dt>Due back</dt>
          <dd className="mono gold">{fmtStamp(r.expected_return_at)}</dd>
          {r.actual_return_at ? (<><dt>Returned</dt><dd className="mono">{fmtStamp(r.actual_return_at)}</dd></>) : null}
          {r.late_fee_due > 0 ? (
            <><dt>Late fee due</dt><dd><Badge tone="gold">{fmtTZS(r.late_fee_due)}</Badge></dd></>
          ) : null}
          {b ? (
            <>
              <dt>Payment</dt>
              <dd>
                {b.status === "cancelled" ? (
                  <Badge tone="gray">CANCELLED — nothing due</Badge>
                ) : (
                  <Badge tone={b.payment_status === "paid" ? "green" : "gold"}>
                    {b.payment_status === "paid" ? "PAID" : "PAYMENT DUE"}
                  </Badge>
                )}
              </dd>
            </>
          ) : null}
        </dl>

        {data.extension_request && !late ? (
          <div className="banner gold" style={{ margin: "16px 0 0" }}>
            <span className="ico">!</span>
            <p className="grow">
              <strong>Extension requested.</strong> Due {fmtStamp(data.extension_request.requested_due_at)} ·{" "}
              {EXTENSION_MODE_LABEL[data.extension_request.mode]} · {fmtTZS(data.extension_request.amount)} — awaiting
              approval. Your due time stays {fmtStamp(r.expected_return_at)} until we confirm the payment. The request
              expires at that deadline.
            </p>
          </div>
        ) : late ? (
          <p className="records-note" style={{ marginTop: 16 }}>
            Extensions are closed because the original due time has passed. Please return the console; the normal overdue
            return and late-fee process applies.
          </p>
        ) : r.status === "active" ? (
          <div className="rental-ext" style={{ marginTop: 16 }}>
            {canExtend ? (
              <>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setExtendOpen(true)}>Extend rental</button>
                <span className="hint">Approval and payment must be completed before the current due time.</span>
              </>
            ) : (
              <span className="hint">Extensions aren't available for this rental right now.</span>
            )}
          </div>
        ) : r.status === "returned" ? (
          <p className="records-note" style={{ marginTop: 16 }}>
            Returned — thank you! This link stops working 3 days after the return time.
          </p>
        ) : null}

        <p className="auth-alt" style={{ marginTop: 22 }}>
          Need a hand? <a href={`https://wa.me/${WHATSAPP_NUMBER}`} target="_blank" rel="noopener">Message us on WhatsApp</a>
          {" · "}<Link to="/login">Sign in</Link> to see all your rentals.
        </p>
      </div>

      {extendOpen && r.expected_return_at ? (
        <ExtendRentalDialog
          target={{ kind: "guest", token }}
          targetLabel={`${r.unit_code ?? pkgName(b?.package_key)} · ${b?.ref ?? "rental"}`}
          currentDue={r.expected_return_at}
          options={data.options}
          onClose={() => setExtendOpen(false)}
          onRequested={() => void load()}
        />
      ) : null}
    </div>
  );
}
