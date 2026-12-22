import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, ApiError } from "../lib/api";
import { useAuth } from "../lib/auth";
import { fmtTZS, toDateTimeInput } from "../lib/format";
import { fmtStamp } from "../lib/adminLabels";
import { Badge, Ic } from "./ui";
import {
  EXTENSION_MODE_LABEL, extensionError, packageChoices,
  type ExtensionOptions, type ExtensionPackageChoice, type ExtensionQuote,
} from "../lib/extensions";

export type ExtensionTarget =
  | { kind: "member"; rentalId: string }
  | { kind: "guest"; token: string };

interface Props {
  target: ExtensionTarget;
  targetLabel: string;
  currentDue: string;
  options: ExtensionOptions | null;
  onClose: () => void;
  onRequested?: () => void;
}

const DAY = 24 * 3600 * 1000;

const CHOICE_META: Record<ExtensionPackageChoice, { label: string; sub: string }> = {
  auto: { label: "Best price", sub: "Starter for 24h+, hourly below" },
  weekend: { label: "Weekend", sub: `${fmtTZS(50000)} flat, to Sunday 23:59` },
  night: { label: "Night", sub: `${fmtTZS(15000)} per 12h block` },
  starter: { label: "Starter", sub: `${fmtTZS(25000)} per day` },
};

export function ExtendRentalDialog({ target, targetLabel, currentDue, options: preloaded, onClose, onRequested }: Props) {
  const { accessToken } = useAuth();
  const [options, setOptions] = useState<ExtensionOptions | null>(preloaded);
  const [optionsErr, setOptionsErr] = useState<string | null>(null);
  const [pkg, setPkg] = useState<ExtensionPackageChoice>("auto");
  const [requested, setRequested] = useState(() => defaultRequested(currentDue));
  const [quote, setQuote] = useState<ExtensionQuote | null>(null);
  const [quoteErr, setQuoteErr] = useState<string | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [submitErr, setSubmitErr] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const seq = useRef(0);
  const targetKind = target.kind;
  const targetRef = target.kind === "member" ? target.rentalId : target.token;

  useEffect(() => {
    if (preloaded) { setOptions(preloaded); return; }
    if (targetKind !== "member") return;
    let alive = true;
    (async () => {
      try {
        const token = await accessToken();
        const d = await api<{ options: ExtensionOptions | null }>("rental_extension_quote", {
          method: "POST", body: { rental_id: targetRef }, token,
        });
        if (alive) setOptions(d.options);
      } catch (e) {
        if (alive) setOptionsErr(e instanceof ApiError ? extensionError(e.message) : "Couldn't load extension options.");
      }
    })();
    return () => { alive = false; };
  }, [preloaded, targetKind, targetRef, accessToken]);

  useEffect(() => {
    const h = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) onClose(); };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [busy, onClose]);

  const requestedDate = useMemo(() => parseInput(requested), [requested]);
  const dueDate = useMemo(() => new Date(currentDue), [currentDue]);

  const allowed = useMemo(() => {
    const base = packageChoices(options);
    if (!requestedDate) return base;
    if (requestedDate.getTime() < new Date(options?.starter_available_at ?? 0).getTime()) {
      return base.filter((c) => c !== "starter");
    }
    return base;
  }, [options, requestedDate]);

  // Server quote on every change (debounced). The browser never computes a price.
  useEffect(() => {
    if (done) return;
    if (!requestedDate || !dueDate || requestedDate.getTime() <= dueDate.getTime()) {
      setQuote(null);
      setQuoting(false);
      setQuoteErr(requestedDate && dueDate && requestedDate.getTime() <= dueDate.getTime()
        ? "Choose a time after your current due time." : null);
      return;
    }
    if (pkg === "weekend" && options?.weekend_max_due
      && requestedDate.getTime() > new Date(options.weekend_max_due).getTime()) {
      setQuote(null);
      setQuoteErr("Weekend extensions end on Sunday at 23:59 — pick an earlier time or another package.");
      return;
    }
    setQuoting(true);
    setQuoteErr(null);
    const id = ++seq.current;
    const body = { requested_due: requestedDate.toISOString(), package: pkg };
    const t = setTimeout(() => {
      (async () => {
        try {
          const d = targetKind === "member"
            ? await api<{ quote: ExtensionQuote }>("rental_extension_quote", {
                method: "POST", body: { rental_id: targetRef, ...body }, token: await accessToken(),
              })
            : await api<{ quote: ExtensionQuote }>("tracker_quote", { method: "POST", body: { token: targetRef, ...body } });
          if (seq.current === id) { setQuote(d.quote); setQuoting(false); }
        } catch (e) {
          if (seq.current !== id) return;
          setQuote(null);
          setQuoting(false);
          setQuoteErr(e instanceof ApiError ? extensionError(e.message) : "Couldn't price that extension.");
        }
      })();
    }, 350);
    return () => clearTimeout(t);
  }, [done, requestedDate, dueDate, pkg, options, targetKind, targetRef, accessToken]);

  function pickPackage(next: ExtensionPackageChoice) {
    setPkg(next);
    setSubmitErr(null);
  }

  const choices: ExtensionPackageChoice[] = options ? packageChoices(options) : ["auto"];

  async function submit() {
    if (!quote || busy) return;
    setBusy(true); setSubmitErr(null);
    try {
      const body = { requested_due: quote.new_due_at, package: pkg, note: note.trim() || undefined };
      if (target.kind === "member") {
        await api("request_rental_extension", { method: "POST", body: { rental_id: target.rentalId, ...body }, token: await accessToken() });
      } else {
        await api("tracker_request_extension", { method: "POST", body: { token: target.token, ...body } });
      }
      setDone(true);
      onRequested?.();
    } catch (e) {
      setSubmitErr(e instanceof ApiError ? extensionError(e.message) : "Couldn't send the request. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return createPortal(
    <div className="bd-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="bd-dialog ext-dialog" role="dialog" aria-modal="true" aria-labelledby="ext-title">
        <div className="bd-aurora" aria-hidden="true" />
        <div className="bd-head">
          <div>
            <span className="mini-label">Extend rental</span>
            <h2 id="ext-title" style={{ margin: "4px 0 0", fontSize: "1.15rem" }}>{done ? "Request sent" : targetLabel}</h2>
          </div>
          <button className="bd-close" type="button" onClick={onClose} disabled={busy} aria-label="Close">
            <Ic name="close" size={16} />
          </button>
        </div>

        <div className="bd-body">
          {done ? (
            <div className="ext-done">
              <span className="bd-success-mark" aria-hidden="true"><Ic name="check" size={30} /></span>
              <p style={{ margin: "14px 0 6px" }}>
                Your extension request is with our team. Approval and payment must be completed before your current due
                time; otherwise the request expires and the rental becomes overdue normally.
              </p>
              {quote ? (
                <div className="ext-quote">
                  <div><span className="mini-label">New due (after approval)</span><strong className="mono gold">{fmtStamp(quote.new_due_at)}</strong></div>
                  <div><span className="mini-label">{EXTENSION_MODE_LABEL[quote.mode]} · to pay</span><strong className="mono">{fmtTZS(quote.amount)}</strong></div>
                </div>
              ) : null}
              <button className="btn btn-primary btn-block" type="button" style={{ marginTop: 16 }} onClick={onClose}>Done</button>
            </div>
          ) : (
            <>
              <p className="hint" style={{ marginTop: 0 }}>
                Your current due time is <strong className="mono gold">{fmtStamp(currentDue)}</strong>. Choose when you want the
                rental to end — we'll price it on the server and send it for approval.
              </p>

              <span className="mini-label">Package</span>
              <div className="ext-pkgs" role="group" aria-label="Extension package">
                {(choices).map((choice) => {
                  const disabled = !allowed.includes(choice);
                  return (
                    <button
                      key={choice}
                      type="button"
                      className={`ext-pkg${pkg === choice ? " selected" : ""}`}
                      disabled={disabled || busy}
                      aria-pressed={pkg === choice}
                      onClick={() => pickPackage(choice)}
                    >
                      <strong>{CHOICE_META[choice].label}</strong>
                      <span>{CHOICE_META[choice].sub}</span>
                    </button>
                  );
                })}
              </div>

              <label className="field"><span>New return time</span>
                <input
                  type="datetime-local"
                  value={requested}
                  min={toDateTimeInput(dueDate)}
                  max={pkg === "weekend" && options?.weekend_max_due ? toDateTimeInput(new Date(options.weekend_max_due)) : undefined}
                  onChange={(e) => {
                    setRequested(e.target.value);
                    setSubmitErr(null);
                    if (pkg !== "auto" && !allowed.includes(pkg)) setPkg("auto");
                  }}
                  disabled={busy}
                />
              </label>

              {optionsErr ? <p className="form-error" role="alert">{optionsErr}</p> : null}

              <div className={`ext-quote${quoting ? " quoting" : ""}`} aria-live="polite">
                {quoting ? (
                  <span className="hint">Pricing…</span>
                ) : quote ? (
                  <>
                    <div>
                      <span className="mini-label">New due</span>
                      <strong className="mono gold">{fmtStamp(quote.new_due_at)}</strong>
                      <span className="hint">{quoteSummary(quote)}</span>
                    </div>
                    <div style={{ textAlign: "right" }}>
                      <span className="mini-label">Extension charge</span>
                      <strong className="mono" style={{ fontSize: "1.05rem" }}>{fmtTZS(quote.amount)}</strong>
                      <span className="hint">Paid before the new due time</span>
                    </div>
                  </>
                ) : (
                  <span className="hint">{quoteErr ?? "Pick a new return time to see the price."}</span>
                )}
              </div>

              {quote && quote.mode === "hourly" && options && requestedDate
                && new Date(options.starter_available_at).getTime() - requestedDate.getTime() <= 3600e3 ? (
                <p className="hint" style={{ marginTop: 8 }}>
                  Tip: move the return time a little later to qualify for the starter day rate ({fmtTZS(25000)}).
                </p>
              ) : null}

              <label className="field" style={{ marginTop: 14 }}><span>Note to the team (optional)</span>
                <input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="Anything we should know?" disabled={busy} />
              </label>

              {submitErr ? <p className="form-error" role="alert">{submitErr}</p> : null}

              <div className="ext-actions">
                <button className="btn btn-ghost" type="button" onClick={onClose} disabled={busy}>Cancel</button>
                <button className="btn btn-primary" type="button" onClick={() => void submit()} disabled={!quote || busy}>
                  {busy ? "Sending…" : quote ? `Request extension · ${fmtTZS(quote.amount)}` : "Request extension"}
                </button>
              </div>
              <p className="records-note" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Badge tone="gold">APPROVAL</Badge> No charge is taken here. Approval and payment must be completed before
                the current due time; only then does the due time move.
              </p>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function parseInput(value: string): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Default to exactly +24h, rounded up to the next minute so a due time with
// seconds still lands in the starter band (>= 24h) instead of hourly.
function defaultRequested(dueIso: string): string {
  const target = new Date(dueIso).getTime() + DAY;
  return toDateTimeInput(new Date(Math.ceil(target / 60000) * 60000));
}

function quoteSummary(q: ExtensionQuote): string {
  if (q.mode === "weekend") return "Fixed weekend rate";
  if (q.mode === "night") return `${q.blocks} × 12h block${q.blocks === 1 ? "" : "s"}`;
  if (q.mode === "starter") return `${q.days} day${q.days === 1 ? "" : "s"} at the starter rate`;
  return `${q.blocks} hour${q.blocks === 1 ? "" : "s"} at ${fmtTZS(2000)}/hour`;
}
