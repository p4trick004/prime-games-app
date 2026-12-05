import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { useAuth } from "../lib/auth";
import { useCustomer } from "../lib/customer";
import { api } from "../lib/api";
import {
  RATES, ZONES, PACKAGE_META, PREINSTALLED_GAMES, MAX_RENTAL_DAYS, NIGHT_START,
  priceBooking, type PackageKey,
} from "../lib/pricing";
import { BOOKING_STEPS, canAdvance, isDraftDirty, isFridayDate, nextFriday } from "../lib/bookingFlow";
import { fmtTZS, fmtDate, fmtTime, addDays, eatToday } from "../lib/format";
import { NIDA_ERROR, isValidNida, normalizeNida } from "../lib/nida";
import { RENTAL_RULES } from "../lib/rules";
import { Badge, GamepadMark, Ic } from "./ui";

const PHONE_RE = /^(\+?255|0)[67]\d{8}$/;
const cleanPhone = (v: string) => v.replace(/[\s\-()]/g, "");
const DAY_CHIPS = [1, 2, 3, 4, 5];

function PlanStep({ pkg, setPkg }: { pkg: PackageKey | null; setPkg: (p: PackageKey) => void }) {
  return (
    <div className="plan-grid bd-plans">
      {(Object.keys(RATES) as PackageKey[]).map((key) => {
        const meta = PACKAGE_META[key];
        return (
          <button
            key={key}
            type="button"
            className={`plan-card${pkg === key ? " selected" : ""}`}
            onClick={() => setPkg(key)}
            aria-pressed={pkg === key}
          >
            {key === "weekend" ? <span className="pop"><Badge tone="gold">POPULAR</Badge></span> : null}
            <h4>{meta.name}</h4>
            <div className="price">{fmtTZS(RATES[key])} <small>{meta.per}</small></div>
            <p style={{ color: "var(--dim)", fontSize: ".85rem", margin: 0 }}>{meta.blurb}</p>
            <ul>{meta.features.map((f) => <li key={f}>{f}</li>)}</ul>
            <span className="bd-plan-check" aria-hidden="true">{pkg === key ? <Ic name="check" size={13} /> : null}</span>
          </button>
        );
      })}
    </div>
  );
}

interface Success {
  ref: string;
  total: number;
  paymentMethod: "now" | "cod";
  merchant: { number: string; name: string } | null;
}

interface Props {
  onClose: () => void;
  onBooked?: () => void;
}

export function BookingDialog({ onClose, onBooked }: Props) {
  const { profile, accessToken } = useAuth();
  const { idDefaults } = useCustomer();

  const [step, setStep] = useState(0);
  const [pkg, setPkgState] = useState<PackageKey | null>(null);
  const [days, setDays] = useState(1);
  const [startDate, setStartDate] = useState(eatToday());
  const [startTime, setStartTime] = useState("10:00");
  const [zone, setZone] = useState("goba");
  const [address, setAddress] = useState(profile?.address ?? "");

  const [name, setName] = useState(profile?.full_name ?? "");
  const [phone, setPhone] = useState(profile?.phone ?? "");
  const [idType, setIdType] = useState(profile?.kyc_id_type ?? "nida");
  const [idNumber, setIdNumber] = useState("");
  const [ecName, setEcName] = useState("");
  const [ecPhone, setEcPhone] = useState("");
  const [paymentMethod, setPaymentMethod] = useState<"now" | "cod">("now");
  const [agreed, setAgreed] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [success, setSuccess] = useState<Success | null>(null);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [claimed, setClaimed] = useState(false);
  const [payBusy, setPayBusy] = useState(false);
  const [payError, setPayError] = useState<string | null>(null);

  const overlayRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const rulesLinkRef = useRef<HTMLAnchorElement>(null);
  const openerRef = useRef<Element | null>(null);
  const submittingRef = useRef(false);
  const prefilledRef = useRef(false);

  const setPkg = (p: PackageKey) => {
    setPkgState(p);
    setError(null);
    if (p === "weekend") {
      setDays(1);
      setStartDate((current) => (current >= eatToday() && isFridayDate(current) ? current : nextFriday(eatToday())));
      setStartTime("10:00");
    } else if (p === "night") {
      setDays((d) => Math.min(d, MAX_RENTAL_DAYS));
      setStartTime(NIGHT_START);
    }
  };

  // Verified customers get their saved ID filled in instead of retyping it.
  useEffect(() => {
    if (prefilledRef.current || !idDefaults || profile?.kyc_status !== "verified") return;
    prefilledRef.current = true;
    setIdType(idDefaults.id_type);
    setIdNumber(idDefaults.id_number);
  }, [idDefaults, profile?.kyc_status]);

  const price = useMemo(() => (pkg ? priceBooking(pkg, days, zone) : null), [pkg, days, zone]);
  const endDate = pkg ? addDays(startDate, pkg === "weekend" ? 2 : days) : startDate;

  const today = eatToday();
  const canNext = canAdvance(step, { pkg, startDate, address, today });
  const draftDirty = isDraftDirty({ pkg, idNumber, ecName, ecPhone });

  // Lock the page behind the dialog: no scroll, and the app subtree (which is
  // outside this portal) is hidden from pointer, keyboard and screen readers.
  useEffect(() => {
    openerRef.current = document.activeElement;
    const root = document.getElementById("root");
    const prevAria = root?.getAttribute("aria-hidden") ?? null;
    const prevInert = root?.hasAttribute("inert") ?? false;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    root?.setAttribute("aria-hidden", "true");
    root?.setAttribute("inert", "");
    bodyRef.current?.focus({ preventScroll: true });
    return () => {
      document.body.style.overflow = prevOverflow;
      if (root) {
        if (prevAria === null) root.removeAttribute("aria-hidden");
        else root.setAttribute("aria-hidden", prevAria);
        if (!prevInert) root.removeAttribute("inert");
      }
      if (openerRef.current instanceof HTMLElement) openerRef.current.focus({ preventScroll: true });
    };
  }, []);

  // Each step starts at the top of the scroll area and receives focus so the
  // step change is announced without hunting for the content.
  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0, behavior: "auto" });
    if (confirmLeave) {
      dialogRef.current?.querySelector<HTMLElement>(".bd-confirm .btn-primary")?.focus({ preventScroll: true });
      return;
    }
    bodyRef.current?.focus({ preventScroll: true });
  }, [step, confirmLeave, success]);

  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(t);
  }, [copied]);

  // The rules sheet sits above the wizard; the wizard behind it is inert so
  // keyboard and screen-reader focus cannot wander into the paused form.
  // Focus returns to the rules link only after inert is lifted.
  const rulesWasOpen = useRef(false);
  useEffect(() => {
    const el = overlayRef.current;
    if (!el) return;
    if (rulesOpen) {
      rulesWasOpen.current = true;
      el.setAttribute("inert", "");
      el.setAttribute("aria-hidden", "true");
      sheetRef.current?.focus({ preventScroll: true });
    } else {
      el.removeAttribute("inert");
      el.removeAttribute("aria-hidden");
      if (rulesWasOpen.current) {
        rulesWasOpen.current = false;
        rulesLinkRef.current?.focus({ preventScroll: true });
      }
    }
  }, [rulesOpen]);

  function closeRules() {
    setRulesOpen(false);
  }

  function close() {
    if (submittingRef.current) return;
    onClose();
  }

  function requestClose() {
    if (submittingRef.current || busy) return;
    if (success || !draftDirty) { close(); return; }
    setConfirmLeave(true);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape") {
      e.stopPropagation();
      if (confirmLeave) { setConfirmLeave(false); return; }
      requestClose();
      return;
    }
    if (e.key !== "Tab") return;
    const root = dialogRef.current;
    if (!root) return;
    const nodes = root.querySelectorAll<HTMLElement>(
      'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    const list = Array.from(nodes);
    if (!list.length) return;
    const first = list[0];
    const last = list[list.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  async function submit() {
    if (!pkg || !price || submittingRef.current) return;
    setError(null);
    if (pkg === "weekend" && !isFridayDate(startDate)) { setError("Weekend rentals must start on a Friday."); return; }
    if (!PHONE_RE.test(cleanPhone(phone))) { setError("Enter a valid Tanzanian phone number (e.g. 0750389393)."); return; }
    if (!PHONE_RE.test(cleanPhone(ecPhone))) { setError("Enter a valid emergency contact phone number."); return; }
    if (idType === "nida" ? !isValidNida(idNumber) : idNumber.trim().length < 4) {
      setError(idType === "nida" ? NIDA_ERROR : "Enter your full ID number — we verify it before delivery.");
      return;
    }
    if (name.trim().length < 2) { setError("Enter your full name."); return; }
    if (ecName.trim().length < 2) { setError("Enter an emergency contact name."); return; }
    if (!agreed) { setError("Please accept the rental rules to continue."); return; }

    submittingRef.current = true;
    setBusy(true);
    try {
      const token = await accessToken();
      const res = await api<{ booking: { ref: string; total: number }; pay_to?: { mpesa_number: string; name: string } }>("create_booking", {
        method: "POST",
        token,
        body: {
          package: pkg,
          zone,
          days: pkg === "weekend" ? 1 : days,
          name: name.trim(),
          phone: cleanPhone(phone),
          address: address.trim(),
          start_date: startDate,
          start_time: pkg === "night" ? NIGHT_START : startTime,
          id_type: idType,
          id_number: idType === "nida" ? normalizeNida(idNumber) : idNumber.trim(),
          ec_name: ecName.trim(),
          ec_phone: cleanPhone(ecPhone),
          payment_method: paymentMethod,
          notes: `Games: ${PREINSTALLED_GAMES.join("; ")}`.slice(0, 400),
        },
      });
      setSuccess({
        ref: res.booking.ref,
        total: res.booking.total,
        paymentMethod,
        merchant: res.pay_to ? { number: res.pay_to.mpesa_number, name: res.pay_to.name } : null,
      });
      onBooked?.();
    } catch (e) {
      setError(e instanceof Error && e.message === "invalid_input"
        ? "Some details look off — check the highlighted fields and try again."
        : "We couldn't send your booking. Check your connection and try again.");
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  }

  async function copyRef() {
    if (!success) return;
    try {
      await navigator.clipboard.writeText(success.ref);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  async function completePayment() {
    if (!success || payBusy || claimed) return;
    setPayBusy(true);
    setPayError(null);
    try {
      const token = await accessToken();
      const res = await api<{ booking: { payment_status: string; payment_claimed_at?: string | null } }>("booking_payment_complete", {
        method: "POST",
        token,
        body: { ref: success.ref, phone: cleanPhone(phone) },
      });
      if (res.booking?.payment_status === "paid" || res.booking?.payment_claimed_at) setClaimed(true);
    } catch {
      setPayError("We couldn't record your payment. Try again, or message us on WhatsApp and we'll match it.");
    } finally {
      setPayBusy(false);
    }
  }

  const headline = BOOKING_STEPS[step];
  const firstName = (profile?.full_name ?? "").split(/\s+/)[0];
  const zoneShort = ZONES[zone]?.label.split(" /")[0] ?? zone;
  const recap = pkg === null
    ? "Pick a plan to unlock live pricing"
    : pkg === "weekend"
      ? `Weekend · Fri–Sun · ${zoneShort}`
      : `${PACKAGE_META[pkg].name.replace(" Package", "")} · ${days} ${days === 1 ? (pkg === "night" ? "night" : "day") : (pkg === "night" ? "nights" : "days")} · ${zoneShort}`;

  const header = (
    <header className="bd-head">
      <div className="bd-brand">
        <span className="bd-mark"><GamepadMark size={19} /></span>
        <span className="bd-brand-text">
          <em>PRIME GAMES</em>
          <strong>Booking Studio</strong>
        </span>
      </div>
      <div className="bd-head-tools">
        {!success ? <span className="bd-counter" aria-hidden="true">{String(step + 1).padStart(2, "0")}<i>/03</i></span> : null}
        <button
          type="button"
          className="bd-close"
          onClick={requestClose}
          disabled={busy}
          aria-label="Close booking"
        >
          <Ic name="close" size={17} />
        </button>
      </div>
    </header>
  );

  return createPortal(
    <>
    <div
      className="bd-overlay"
      ref={overlayRef}
      onMouseDown={(e) => { if (e.target === e.currentTarget) requestClose(); }}
      onKeyDown={handleKeyDown}
    >
      <div className="bd-dialog" role="dialog" aria-modal="true" aria-labelledby="bd-heading" ref={dialogRef}>
        <div className="bd-aurora" aria-hidden="true" />
        {header}

        {!success && !confirmLeave ? (
          <div className="bd-progress">
            <div className="bd-rail" aria-hidden="true">
              {BOOKING_STEPS.map((s, i) => (
                <span key={s.key} className={`bd-rail-seg${i <= step ? " on" : ""}${i === step ? " current" : ""}`} />
              ))}
            </div>
            <ol className="bd-steps" aria-label={`Step ${step + 1} of ${BOOKING_STEPS.length}`}>
              {BOOKING_STEPS.map((s, i) => (
                <li key={s.key} className={`bd-step${i === step ? " is-current" : ""}${i < step ? " is-done" : ""}`} aria-current={i === step ? "step" : undefined}>
                  <span className="bd-step-dot">{i < step ? <Ic name="check" size={11} /> : i + 1}</span>
                  <span className="bd-step-label">{s.label}</span>
                </li>
              ))}
            </ol>
          </div>
        ) : null}

        {success ? (
          <div className="bd-body" ref={bodyRef} tabIndex={-1}>
            <div className="bd-success">
              <span className="bd-success-mark" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="34" height="34" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="m5 13 4 4L19 7" /></svg>
              </span>
              <p className="bd-eyebrow">BOOKING RECEIVED</p>
              <h2 id="bd-heading">You're booked{firstName ? `, ${firstName}` : ""}.</h2>
              <p className="bd-success-sub">
                Your reference is <span className="mono cyan">{success.ref}</span> — keep it for any questions.
              </p>
              <div className="bd-success-card">
                <Badge tone={claimed ? "gold" : "green"}>{claimed ? "PAYMENT NOTED" : "PENDING APPROVAL"}</Badge>
                <p>
                  We've received your booking and will review and confirm it within 30 minutes (8:00–22:00 EAT).
                  Your emergency contact has been notified that you listed them.
                </p>
                <div className="kv"><dt>Payment</dt><dd>{success.paymentMethod === "cod" ? "Cash on delivery" : "Pay now · M-Pesa"}</dd></div>
                <div className="kv"><dt>Total to pay</dt><dd className="mono gold">{fmtTZS(success.total)}</dd></div>
              </div>
              {success.paymentMethod === "now" && success.merchant ? (
                <div className="bd-paynow">
                  <p className="bd-eyebrow">{claimed ? "PAYMENT NOTED" : "PAY NOW WITH M-PESA"}</p>
                  <p className="bd-paynow-inst">
                    {claimed
                      ? "Thanks — we've noted your payment. We'll confirm it when we hand over your console."
                      : "Open M-Pesa → Lipa kwa M-Pesa and pay the total into this merchant till, then tap Payment complete."}
                  </p>
                  <dl className="bd-paynow-rows">
                    <div><dt>Merchant number</dt><dd className="mono">{success.merchant.number}</dd></div>
                    <div><dt>Registered name</dt><dd>{success.merchant.name}</dd></div>
                    <div><dt>Amount</dt><dd className="mono gold">{fmtTZS(success.total)}</dd></div>
                  </dl>
                  {claimed ? null : (
                    <button className="btn btn-primary btn-block" type="button" onClick={() => void completePayment()} disabled={payBusy}>
                      {payBusy ? "Noting payment…" : "I've completed payment"}
                    </button>
                  )}
                  {payError ? <p className="field-error" role="alert">{payError}</p> : null}
                </div>
              ) : null}
              <div className="bd-success-actions">
                <button className="btn btn-primary" type="button" onClick={onClose}>Back to dashboard</button>
                <button className="btn btn-ghost" type="button" onClick={() => void copyRef()}>
                  {copied ? "Copied ✓" : "Copy reference"}
                </button>
              </div>
            </div>
          </div>
        ) : confirmLeave ? (
          <div className="bd-body" ref={bodyRef} tabIndex={-1}>
            <div className="bd-confirm">
              <span className="bd-confirm-ico"><Ic name="shield" size={22} /></span>
              <p className="bd-eyebrow">UNSAVED BOOKING</p>
              <h2 id="bd-heading">Leave this booking?</h2>
              <p>Your plan and details will be discarded. Nothing has been booked or charged yet.</p>
              <div className="bd-confirm-actions">
                <button className="btn btn-primary" type="button" onClick={() => setConfirmLeave(false)} autoFocus>Keep editing</button>
                <button className="btn btn-ghost bd-danger" type="button" onClick={close}>Discard booking</button>
              </div>
            </div>
          </div>
        ) : (
          <>
            <div className="bd-body" ref={bodyRef} tabIndex={-1}>
              <div className="bd-stepwrap" key={step}>
                <div className="bd-title">
                  <p className="bd-eyebrow">STEP {step + 1} OF {BOOKING_STEPS.length}</p>
                  <h2 id="bd-heading">{headline.title}</h2>
                  <p className="bd-sub">{headline.sub}</p>
                </div>

                {step === 0 ? <PlanStep pkg={pkg} setPkg={setPkg} /> : null}

                {step === 1 && pkg ? (
                  <div className="bd-two">
                    <div className="bd-panel">
                      <h3>Schedule</h3>
                      {pkg === "weekend" ? (
                        <p className="bd-note">
                          The Weekend Package runs Friday → Sunday at a fixed {fmtTZS(RATES.weekend)}. Pick a Friday start date.
                        </p>
                      ) : pkg === "night" ? (
                        <div className="field">
                          <span>Nights</span>
                          <div className="bd-chips">
                            {DAY_CHIPS.map((d) => (
                              <button key={d} type="button" className={`btn btn-sm ${days === d ? "btn-primary" : "btn-ghost"}`} onClick={() => setDays(d)}>
                                {d} {d === 1 ? "night" : "nights"}
                              </button>
                            ))}
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="field"><span>Days</span>
                            <div className="bd-chips">
                              {DAY_CHIPS.map((d) => (
                                <button key={d} type="button" className={`btn btn-sm ${days === d ? "btn-primary" : "btn-ghost"}`} onClick={() => setDays(d)}>
                                  {d} {d === 1 ? "day" : "days"}{d >= 3 ? ` · −${fmtTZS(d >= 4 ? 7000 : 5000)}` : ""}
                                </button>
                              ))}
                            </div>
                          </div>
                          <p className="bd-hint">Maximum 5 days per rental · 3 days −TSh 5,000 · 4+ days −TSh 7,000</p>
                        </>
                      )}
                      <div className="field-row">
                        <label className="field">
                          <span>{pkg === "night" ? "Start night" : "Start date"}</span>
                          <input
                            type="date"
                            min={today}
                            value={startDate}
                            onChange={(e) => {
                              const v = e.target.value;
                              setStartDate(!v ? v : pkg === "weekend" ? nextFriday(v) : v);
                            }}
                          />
                        </label>
                        {pkg === "night" ? (
                          <label className="field">
                            <span>Time</span>
                            <input value={`${fmtTime(NIGHT_START)} → 9:00 AM`} readOnly />
                          </label>
                        ) : (
                          <label className="field">
                            <span>Preferred time</span>
                            <input type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} />
                          </label>
                        )}
                      </div>
                      {pkg === "weekend" ? (
                        <p className="bd-hint">
                          {fmtDate(startDate)} → {fmtDate(addDays(startDate, 2))} · returns Sunday.
                        </p>
                      ) : pkg === "night" ? (
                        <p className="bd-hint">Every night runs 9:00 PM to 9:00 AM the next morning.</p>
                      ) : null}
                    </div>

                    <div className="bd-panel">
                      <h3>Delivery</h3>
                      <label className="field">
                        <span>Zone</span>
                        <select value={zone} onChange={(e) => setZone(e.target.value)}>
                          {Object.entries(ZONES).map(([k, z]) => (
                            <option key={k} value={k}>{z.label}{z.fee === null ? " — fee agreed with rider" : ` — ${fmtTZS(z.fee)}`}</option>
                          ))}
                        </select>
                      </label>
                      <label className="field">
                        <span>Street address / landmark</span>
                        <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="e.g. Goba, near Kimara Corner" />
                      </label>
                      {price?.freeDelivery ? <p className="bd-free">✓ Free delivery applies to the Weekend Package.</p> : <p className="bd-hint">Delivery is charged once (round trip) for this package.</p>}
                    </div>
                  </div>
                ) : null}

                {step === 2 && pkg && price ? (
                  <div className="bd-two bd-review">
                    <div className="bd-panel">
                      <h3>Your details</h3>
                      <div className="field-row">
                        <label className="field"><span>Full name</span><input value={name} onChange={(e) => setName(e.target.value)} /></label>
                        <label className="field"><span>Phone (WhatsApp)</span><input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="0750389393" inputMode="tel" /></label>
                      </div>
                      <div className="field-row">
                        <label className="field">
                          <span>ID type</span>
                          <select value={idType} onChange={(e) => setIdType(e.target.value)}>
                            <option value="nida">NIDA ID</option>
                            <option value="licence">Driver's licence</option>
                            <option value="passport">Passport</option>
                          </select>
                        </label>
                        <label className="field"><span>ID number</span><input value={idNumber} onChange={(e) => setIdNumber(e.target.value)} /></label>
                      </div>
                      {profile?.kyc_status === "verified" && idNumber ? (
                        <p className="bd-free">✓ ID auto-filled from your verified account — edit it if it has changed.</p>
                      ) : null}
                      <div className="field-row">
                        <label className="field"><span>Emergency contact</span><input value={ecName} onChange={(e) => setEcName(e.target.value)} /></label>
                        <label className="field"><span>Their phone</span><input value={ecPhone} onChange={(e) => setEcPhone(e.target.value)} inputMode="tel" /></label>
                      </div>
                      <p className="bd-hint">We message your emergency contact to let them know you listed them.</p>
                      <div className="field">
                        <span>Payment</span>
                        <div className="bd-chips">
                          <button type="button" className={`btn btn-sm ${paymentMethod === "now" ? "btn-primary" : "btn-ghost"}`} onClick={() => setPaymentMethod("now")}>Pay now</button>
                          <button type="button" className={`btn btn-sm ${paymentMethod === "cod" ? "btn-primary" : "btn-ghost"}`} onClick={() => setPaymentMethod("cod")}>Cash on delivery</button>
                        </div>
                      </div>
                    </div>

                    <div className="bd-panel bd-summary">
                      <h3>Review your booking</h3>
                      <dl>
                        <div className="kv"><dt>Package</dt><dd>{PACKAGE_META[pkg].name}</dd></div>
                        <div className="kv">
                          <dt>Schedule</dt>
                          <dd>
                            {pkg === "weekend"
                              ? `${fmtDate(startDate)} → ${fmtDate(addDays(startDate, 2))}`
                              : `${fmtDate(startDate)}${days > 1 ? ` → ${fmtDate(endDate)}` : ""} · ${fmtTime(pkg === "night" ? NIGHT_START : startTime)}`}
                          </dd>
                        </div>
                        <div className="kv"><dt>Games</dt><dd>5 pre-installed</dd></div>
                        <div className="kv"><dt>Rental</dt><dd className="mono">{fmtTZS(price.rental + price.discount)}</dd></div>
                        {price.discount > 0 ? <div className="kv"><dt>Multi-day discount</dt><dd className="mono" style={{ color: "var(--green)" }}>−{fmtTZS(price.discount)}</dd></div> : null}
                        <div className="kv">
                          <dt>Delivery ({ZONES[zone]?.label.split(" /")[0]})</dt>
                          <dd className="mono">{price.freeDelivery ? <span style={{ color: "var(--green)" }}>FREE</span> : price.delivery === null ? "Agreed with rider" : fmtTZS(price.delivery)}</dd>
                        </div>
                        <div className="kv bd-total-row"><dt>Total</dt><dd className="mono gold bd-total">{fmtTZS(price.total)}</dd></div>
                      </dl>
                      <ul className="bd-terms">
                        <li>No deposit — we verify your ID instead.</li>
                        <li>Maximum 5 days per rental; book again for a longer stay.</li>
                        <li>Weekends run Friday to Sunday; nights run 9:00 PM to 9:00 AM.</li>
                        <li>Late returns are charged an extra day at the daily rate.</li>
                        <li>Damage beyond normal wear is charged at repair/replacement cost.</li>
                      </ul>
                      <label className="check-row">
                        <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
                        <span>
                          I accept the{" "}
                          <a
                            ref={rulesLinkRef}
                            href="#/rules?from=booking"
                            className="link-button"
                            aria-haspopup="dialog"
                            onClick={(e) => {
                              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                              e.preventDefault();
                              setRulesOpen(true);
                            }}
                          >
                            rental rules &amp; principles
                          </a>{" "}
                          and confirm my details are correct.
                        </span>
                      </label>
                    </div>
                  </div>
                ) : null}

                {error ? <p className="form-error bd-error" role="alert">{error}</p> : null}
              </div>
            </div>

            <footer className="bd-foot">
              <div className="bd-recap">
                <span className="mini-label">Running total</span>
                <strong className="mono">{price ? fmtTZS(price.total) : "—"}</strong>
                <span className="bd-recap-sub">{recap}</span>
              </div>
              <div className="bd-actions">
                {step > 0 ? (
                  <button className="btn btn-ghost" type="button" onClick={() => setStep(step - 1)} disabled={busy}>Back</button>
                ) : null}
                {step < BOOKING_STEPS.length - 1 ? (
                  <button className="btn btn-primary" type="button" disabled={!canNext} onClick={() => setStep(step + 1)}>
                    Continue
                  </button>
                ) : (
                  <button
                    className="btn btn-primary"
                    type="button"
                    disabled={busy || !agreed}
                    onClick={() => void submit()}
                    aria-busy={busy}
                  >
                    {busy ? "Sending…" : `Confirm booking · ${price ? fmtTZS(price.total) : ""}`}
                  </button>
                )}
              </div>
            </footer>
          </>
        )}
      </div>
    </div>

    {rulesOpen ? (
      <div
        className="bd-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="bd-rules-heading"
        ref={sheetRef}
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === "Escape") { e.stopPropagation(); closeRules(); }
        }}
      >
        <div className="bd-sheet-card">
          <header className="bd-sheet-head">
            <div className="bd-brand">
              <span className="bd-mark"><GamepadMark size={19} /></span>
              <span className="bd-brand-text">
                <em>PRIME GAMES</em>
                <strong>Rental rules &amp; principles</strong>
              </span>
            </div>
            <button type="button" className="bd-close" aria-label="Close rules" onClick={closeRules}>
              <Ic name="close" size={17} />
            </button>
          </header>
          <div className="bd-sheet-body">
            <p className="bd-sub">
              These terms apply to every PS5 rental booked with Prime Games in Dar es Salaam. Your booking is waiting exactly where you left it.
            </p>
            {RENTAL_RULES.map((r) => (
              <section key={r.title}>
                <h3>{r.title}</h3>
                <p>{r.body}</p>
              </section>
            ))}
          </div>
          <footer className="bd-sheet-foot">
            <button className="btn btn-primary btn-block" type="button" onClick={closeRules}>
              Back to booking
            </button>
          </footer>
        </div>
      </div>
    ) : null}
    </>,
    document.body,
  );
}