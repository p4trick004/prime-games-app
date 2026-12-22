import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../lib/auth";
import { useCustomer } from "../lib/customer";
import { useMyBookings } from "../lib/bookings";
import { useMyRentals, RENTAL_STATUS_LABEL, RENTAL_STATUS_TONE } from "../lib/rentals";
import type { Rental } from "../lib/rentals";
import { useMyPayments } from "../lib/payments";
import { PACKAGE_META, RATES } from "../lib/pricing";
import { fmtTZS, fmtDateShort } from "../lib/format";
import { fmtStamp } from "../lib/adminLabels";
import { WHATSAPP_NUMBER } from "../config";
import { Badge, Countdown, Timer, Spinner, Ic } from "../components/ui";
import { BookingDialog } from "../components/BookingDialog";
import { ExtendRentalDialog } from "../components/ExtendRentalDialog";
import { NotificationBell } from "../components/NotificationBell";
import { buildNotices } from "../lib/notices";

const WA_LINK = `https://wa.me/${WHATSAPP_NUMBER}`;
const FROM_RATE = Math.min(RATES.starter, RATES.weekend, RATES.night);

function pkgName(key: string | null | undefined): string {
  return key && key in PACKAGE_META ? PACKAGE_META[key as keyof typeof PACKAGE_META].name : "PS5 rental";
}

function overdueBy(iso: string, now: number): string {
  let s = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 1000));
  const days = Math.floor(s / 86400); s %= 86400;
  const hours = Math.floor(s / 3600); s %= 3600;
  const mins = Math.floor(s / 60); const secs = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${days > 0 ? `${days}d ` : ""}${pad(hours)}:${pad(mins)}:${pad(secs)}`;
}

export function Dashboard() {
  const { profile } = useAuth();
  const { customer, linkPending, phoneVerified, refresh: refreshCustomer } = useCustomer();
  const { bookings, error: bookingsError, reload: reloadBookings } = useMyBookings();
  const { rentals, error: rentalsError, reload: reloadRentals } = useMyRentals();
  const { payments, outstanding, error: paymentsError, reload: reloadPayments } = useMyPayments();
  const location = useLocation();
  const navigate = useNavigate();
  const [bookingOpen, setBookingOpen] = useState(() =>
    Boolean((location.state as { openBooking?: boolean } | null)?.openBooking),
  );
  const [extendFor, setExtendFor] = useState<Rental | null>(null);

  useEffect(() => {
    if ((location.state as { openBooking?: boolean } | null)?.openBooking) {
      navigate(location.pathname, { replace: true, state: null });
    }
  }, [location, navigate]);

  function afterBooked() {
    void Promise.all([reloadBookings(), reloadRentals(), reloadPayments(), refreshCustomer()]);
  }

  // A single tick drives the zero crossing: at due time the card switches from
  // "time remaining" to counting overtime, even before the overdue sweep runs.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!rentals || !rentals.some((r) => r.status === "active" || r.status === "overdue")) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [rentals]);

  if (!bookings || !rentals || !payments) return <Spinner />;

  const errors = [bookingsError, rentalsError, paymentsError].filter(Boolean);
  const activeRentals = rentals
    .filter((r) => r.status === "active" || r.status === "overdue")
    .sort((a, b) => (a.expected_return_at ?? "9999").localeCompare(b.expected_return_at ?? "9999"));
  const primary = activeRentals[0] ?? null;
  const others = activeRentals.slice(1);

  const bookedById = new Map(bookings.map((b) => [b.id, b]));
  const paidByBooking = new Map<string, number>();
  for (const p of payments) {
    if (p.status !== "settled" || !p.booking_id) continue;
    paidByBooking.set(p.booking_id, (paidByBooking.get(p.booking_id) ?? 0) + p.amount);
  }
  function balanceFor(rental: Rental) {
    const booking = bookedById.get(rental.booking_id) ?? null;
    return { booking, balance: booking ? Math.max(0, booking.total - (paidByBooking.get(booking.id) ?? 0)) : 0 };
  }

  const debt = outstanding ?? 0;
  // Late fees live inside the aggregate balance; itemize them so the customer
  // can see which returned rental produced the charge and what is still due.
  const lateFeeRentals = rentals.filter((r) => (r.late_fee_due ?? 0) > 0);
  const lateFeeDue = lateFeeRentals.reduce((s, r) => s + (r.late_fee_due ?? 0), 0);
  const lateFeeBreakdown = lateFeeRentals
    .map((r) => `${r.booking_ref ?? "Rental"} · ${r.unit_code ?? "unit"} · ${fmtTZS(r.late_fee_due)}`)
    .join(" — ");
  // Unpaid future bookings are commitments, not debt (Model C); they are
  // surfaced separately so nothing owed is ever hidden.
  const commitments = bookings.filter(
    (b) => b.payment_status === "unpaid" && (b.status === "pending" || b.status === "confirmed"),
  );

  const premium = customer?.customer_tier === "premium" || (!customer && profile?.tier === "premium");
  const firstName = (profile?.full_name ?? "Member").split(/\s+/)[0];
  const notices = buildNotices({ bookings, rentals, outstanding, customer, profile, linkPending, phoneVerified, now });

  const primaryInfo = primary ? balanceFor(primary) : null;
  const primaryBalance = primaryInfo?.balance ?? 0;
  const primaryLate = primary
    ? primary.status === "overdue" || (primary.expected_return_at ? new Date(primary.expected_return_at).getTime() <= now : false)
    : false;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>
            Welcome back, {firstName}{" "}
            {premium ? <Badge tone="gold">★ PREMIUM</Badge> : <Badge tone="cyan">STANDARD</Badge>}
          </h1>
          <p>Your rental, balance and quick actions at a glance.</p>
        </div>
        <div className="page-actions">
          <NotificationBell items={notices} />
          <button type="button" className="btn btn-primary" onClick={() => setBookingOpen(true)}><Ic name="plus" size={15} /> Rent Now</button>
        </div>
      </div>

      {errors.length ? (
        <div className="banner warn">
          <span className="ico">!</span>
          <p className="grow">
            We couldn't refresh some of your details.{" "}
            <button
              className="btn btn-ghost btn-sm"
              type="button"
              onClick={() => void Promise.all([reloadBookings(), reloadRentals(), reloadPayments()])}
            >
              Retry
            </button>
          </p>
        </div>
      ) : null}

      {linkPending ? (
        <div className="banner gold">
          <span className="ico">!</span>
          <p className="grow"><strong>Account link pending.</strong> Our team verifies ownership before eligible history appears here — nothing is merged or changed until then.</p>
        </div>
      ) : null}

      {debt > 0 ? (
        <div className="banner gold">
          <span className="ico">!</span>
          <p className="grow">
            <strong>Outstanding balance: {fmtTZS(debt)}.</strong>{" "}
            {lateFeeDue > 0 ? `Includes late fee ${fmtTZS(lateFeeDue)} (${lateFeeBreakdown}). ` : ""}
            Settle with M-Pesa or <a href={WA_LINK} target="_blank" rel="noopener">message us on WhatsApp</a>.
          </p>
        </div>
      ) : lateFeeDue > 0 ? (
        <div className="banner gold">
          <span className="ico">!</span>
          <p className="grow">
            <strong>Late fee due: {fmtTZS(lateFeeDue)}.</strong> {lateFeeBreakdown}. Settle with M-Pesa or{" "}
            <a href={WA_LINK} target="_blank" rel="noopener">message us on WhatsApp</a>.
          </p>
        </div>
      ) : null}

      {commitments.length > 0 ? (
        <div className="banner gold">
          <span className="ico">!</span>
          <p className="grow">
            <strong>{commitments.length} unpaid upcoming booking{commitments.length === 1 ? "" : "s"}:</strong>{" "}
            {commitments.map((b) => `${b.ref} · ${pkgName(b.package_key)} · ${fmtDateShort(b.start_date)} · ${fmtTZS(b.total)}`).join(" — ")}.{" "}
            Pay before handover or <a href={WA_LINK} target="_blank" rel="noopener">message us on WhatsApp</a> to arrange payment or change a booking.
          </p>
        </div>
      ) : null}

      {primary ? (
        <section className={`dash-hero${primaryLate ? " is-overdue" : ""}`} aria-labelledby="hero-title">
          <div className="dash-hero-copy">
            <p className="dash-eyebrow">01 / Active rental</p>
            <h2 className="dash-hero-title" id="hero-title">
              {primary.unit_code ?? "Your PS5"} is with you{" "}
              {primaryLate ? (
                <Badge tone="red">OVERDUE</Badge>
              ) : (
                <Badge tone={RENTAL_STATUS_TONE[primary.status]}>{RENTAL_STATUS_LABEL[primary.status].toUpperCase()}</Badge>
              )}
            </h2>
            <p className="dash-hero-sub">
              {pkgName(primary.package_key)} · <span className="mono cyan">{primary.booking_ref ?? "—"}</span>
            </p>
            <div className="dash-hero-ctas">
              {primaryLate ? (
                <a className="btn btn-primary" href={WA_LINK} target="_blank" rel="noopener">Message us on WhatsApp</a>
              ) : primary.extension_request ? (
                <a className="btn btn-ghost" href={WA_LINK} target="_blank" rel="noopener">WhatsApp us</a>
              ) : (
                <>
                  <button type="button" className="btn btn-primary" onClick={() => setExtendFor(primary)}>Extend rental</button>
                  <a className="btn btn-ghost" href={WA_LINK} target="_blank" rel="noopener">WhatsApp us</a>
                </>
              )}
            </div>
            <p className="dash-hero-fine">
              {primaryLate
                ? "The original due time has passed — extensions are closed. Please return the console."
                : "Priced by package · approval and payment must be completed before the current due time."}
            </p>
          </div>

          <div className="dash-hero-timer">
            <span className="mini-label">{primaryLate ? "Overdue by" : "Time remaining to return"}</span>
            {primary.expected_return_at ? (
              primaryLate
                ? <span className="dash-hero-overdue mono" role="timer">{overdueBy(primary.expected_return_at, now)}</span>
                : <Countdown to={new Date(primary.expected_return_at)} />
            ) : <span className="mono">—</span>}
            <span className="dash-hero-timer-cap">Due back <strong>{fmtStamp(primary.expected_return_at)}</strong></span>
          </div>

          <div className="dash-hero-facts">
            <div>
              <span className="mini-label">Out since</span>
              <strong className="mono">{fmtStamp(primary.start_at)}</strong>
            </div>
            <div>
              <span className="mini-label">Booking total</span>
              <strong className="mono">{primaryInfo?.booking ? fmtTZS(primaryInfo.booking.total) : "—"}</strong>
            </div>
            <div>
              <span className="mini-label">Outstanding balance</span>
              {primaryBalance > 0 ? (
                <Badge tone="gold">{fmtTZS(primaryBalance)} unpaid</Badge>
              ) : (
                <Badge tone="green">PAID</Badge>
              )}
            </div>
          </div>

          <div className="dash-hero-notes">
            {primaryLate ? (
              <p>
                <Badge tone="gray">EXTENSIONS CLOSED</Badge> The original due time has passed. Please return the
                console; any pending request expires without moving the due time or recording a payment.
              </p>
            ) : primary.extension_request ? (
              <p>
                <Badge tone="gold">EXTENSION PENDING</Badge>{" "}
                Requested due {fmtStamp(primary.extension_request.requested_due_at)} ·{" "}
                <span className="mono">{fmtTZS(primary.extension_request.amount)}</span> — awaiting approval. Your due
                time stays {fmtStamp(primary.expected_return_at)} until then. The request expires at that deadline.
              </p>
            ) : null}
            {(primary.extension_fee ?? 0) > 0 ? (
              <p>
                Extensions charged so far: <span className="mono gold">{fmtTZS(primary.extension_fee)}</span> — included
                in your outstanding balance.
              </p>
            ) : null}
            <p>
              <strong>Return:</strong> our rider collects the console from your delivery address when your period ends.
              {primaryLate ? " This rental is overdue — late fees may apply." : ""}
            </p>
          </div>
        </section>
      ) : (
        <section className="dash-hero is-idle" aria-labelledby="hero-title">
          <div className="dash-hero-copy">
            <p className="dash-eyebrow">01 / PlayStation 5 rental</p>
            <h2 className="dash-hero-title" id="hero-title">Game on.</h2>
            <p className="dash-hero-sub">A PS5, delivered to your door.</p>
            <p className="dash-hero-desc">Choose your dates, pay by mobile money and get ready to play.</p>
            <div className="dash-hero-ctas">
              <button type="button" className="btn btn-primary" onClick={() => setBookingOpen(true)}>Book PS5</button>
            </div>
            <p className="dash-hero-fine">Packages from {fmtTZS(FROM_RATE)} · Delivery extra</p>
          </div>

          <div className="dash-hero-timer is-idle">
            <span className="mini-label">Your return timer</span>
            <div className="countdown is-placeholder" aria-hidden="true">
              <div className="unit"><span className="num">--</span><span className="cap">days</span></div>
              <span className="sep">:</span>
              <div className="unit"><span className="num">--</span><span className="cap">hours</span></div>
              <span className="sep">:</span>
              <div className="unit"><span className="num">--</span><span className="cap">minutes</span></div>
              <span className="sep">:</span>
              <div className="unit gold"><span className="num">--</span><span className="cap">seconds</span></div>
            </div>
            <span className="dash-hero-timer-cap">Starts ticking the moment a PS5 is out with you.</span>
          </div>
        </section>
      )}

      {!primary ? (
        <div className="dash-facts">
          <div className="dash-fact">
            <span className="ico" aria-hidden="true"><Ic name="gamepad" size={17} /></span>
            <span><strong>Ready to play</strong><em>PS5 console + two DualSense controllers</em></span>
          </div>
          <div className="dash-fact">
            <span className="ico" aria-hidden="true"><Ic name="box" size={17} /></span>
            <span><strong>Delivered to you</strong><em>To your saved profile address</em></span>
          </div>
          <div className="dash-fact">
            <span className="ico" aria-hidden="true"><Ic name="wallet" size={17} /></span>
            <span>
              <strong>Pay before handover</strong>
              <em>{premium ? "Mobile money, or on your approved credit line" : "Full payment by mobile money"}</em>
            </span>
          </div>
        </div>
      ) : null}

      {others.length ? (
        <section style={{ marginTop: 16 }} aria-labelledby="other-rentals-title">
          <div className="section-head">
            <h2 id="other-rentals-title">Other active rentals</h2>
            <Badge tone="cyan">{others.length} out</Badge>
          </div>
          <div className="dash-rentals">
            {others.map((rental) => {
              const { booking, balance } = balanceFor(rental);
              const late = rental.status === "overdue"
                || (rental.expected_return_at ? new Date(rental.expected_return_at).getTime() <= now : false);
              return (
                <article className="card rental-card" key={rental.id} aria-label={`Rental ${rental.booking_ref ?? ""}`}>
                  <div className="rental-top">
                    <div>
                      <h3>
                        {rental.unit_code ?? pkgName(rental.package_key)}{" "}
                        <Badge tone={RENTAL_STATUS_TONE[rental.status]}>{RENTAL_STATUS_LABEL[rental.status].toUpperCase()}</Badge>
                      </h3>
                      <p className="rental-sub">
                        <span className="mono cyan">{rental.booking_ref ?? "—"}</span> · {pkgName(rental.package_key)} · out since {fmtStamp(rental.start_at)}
                      </p>
                    </div>
                  </div>

                  <div className="rental-timer">
                    <span className="mini-label">{late ? "Overdue by" : "Time remaining to return"}</span>
                    {rental.expected_return_at ? (
                      late
                        ? <Timer to={new Date(rental.expected_return_at)} />
                        : <Countdown to={new Date(rental.expected_return_at)} />
                    ) : <span className="mono">—</span>}
                  </div>

                  <div className="rental-grid">
                    <div>
                      <span className="mini-label">Due back</span>
                      <strong className="mono gold">{fmtStamp(rental.expected_return_at)}</strong>
                    </div>
                    <div>
                      <span className="mini-label">Booking total</span>
                      <strong className="mono">{booking ? fmtTZS(booking.total) : "—"}</strong>
                    </div>
                    <div>
                      <span className="mini-label">Outstanding balance</span>
                      {balance > 0 ? (
                        <Badge tone="gold">{fmtTZS(balance)} unpaid</Badge>
                      ) : (
                        <Badge tone="green">PAID</Badge>
                      )}
                    </div>
                  </div>

                  <div className="rental-ext">
                    {late ? (
                      <p className="rental-note" style={{ margin: 0 }}>
                        <Badge tone="gray">EXTENSIONS CLOSED</Badge> The original due time has passed. Please return the
                        console; any pending request expires without moving the due time or recording a payment.
                      </p>
                    ) : rental.extension_request ? (
                      <p className="rental-note" style={{ margin: 0 }}>
                        <Badge tone="gold">EXTENSION PENDING</Badge>{" "}
                        Requested due {fmtStamp(rental.extension_request.requested_due_at)} ·{" "}
                        <span className="mono">{fmtTZS(rental.extension_request.amount)}</span> — awaiting approval. Your due
                        time stays {fmtStamp(rental.expected_return_at)} until then. The request expires at that deadline.
                      </p>
                    ) : (
                      <>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setExtendFor(rental)}>
                          Extend rental
                        </button>
                        <span className="hint">Priced by package · approval and payment must be completed before the current due time.</span>
                      </>
                    )}
                  </div>

                  {(rental.extension_fee ?? 0) > 0 ? (
                    <p className="rental-note">
                      Extensions charged so far: <span className="mono gold">{fmtTZS(rental.extension_fee)}</span> — included
                      in your outstanding balance.
                    </p>
                  ) : null}

                  <p className="rental-note">
                    <strong>Return:</strong> our rider collects the console from your delivery address when your period ends.
                    {late ? " This rental is overdue — late fees may apply." : ""}
                  </p>
                </article>
              );
            })}
          </div>
        </section>
      ) : null}

      <section className="card dash-support" aria-labelledby="help-title">
        <div>
          <p className="dash-eyebrow">Support</p>
          <h3 id="help-title">Need a hand?</h3>
          <p className="section-sub">Extensions, swaps or support — we reply within 30 minutes (8:00–22:00 EAT).</p>
        </div>
        <div className="dash-support-actions">
          <a className="btn btn-gold btn-sm" href={WA_LINK} target="_blank" rel="noopener">WhatsApp us</a>
          <Link to="/settings" className="btn btn-ghost btn-sm">My settings</Link>
        </div>
      </section>

      {bookingOpen ? (
        <BookingDialog onClose={() => setBookingOpen(false)} onBooked={afterBooked} />
      ) : null}

      {extendFor && extendFor.expected_return_at ? (
        <ExtendRentalDialog
          target={{ kind: "member", rentalId: extendFor.id }}
          targetLabel={`${extendFor.unit_code ?? pkgName(extendFor.package_key)} · ${extendFor.booking_ref ?? "rental"}`}
          currentDue={extendFor.expected_return_at}
          options={null}
          onClose={() => setExtendFor(null)}
          onRequested={() => void reloadRentals()}
        />
      ) : null}
    </>
  );
}
