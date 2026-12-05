import { useEffect, useState } from "react";
import { useAuth } from "./auth";
import { useCustomer } from "./customer";
import type { CustomerRow } from "./customer";
import { useMyBookings } from "./bookings";
import type { Booking } from "./bookings";
import { useMyRentals } from "./rentals";
import type { Rental } from "./rentals";
import { useMyPayments } from "./payments";
import type { Profile } from "./supabase";
import { PACKAGE_META } from "./pricing";
import { fmtTZS, fmtDateShort, fmtTime } from "./format";
import { fmtStamp } from "./adminLabels";
import type { Notice } from "../components/NotificationBell";

function pkgName(key: string | null | undefined): string {
  return key && key in PACKAGE_META ? PACKAGE_META[key as keyof typeof PACKAGE_META].name : "PS5 rental";
}

export interface NoticeData {
  bookings: Booking[] | null;
  rentals: Rental[] | null;
  outstanding: number | null;
  customer: CustomerRow | null;
  profile: Profile | null;
  linkPending: boolean;
  phoneVerified: boolean;
  now: number;
}

// Single source for the bell's items, shared by the dashboard and the mobile
// topbar bell so both always agree.
export function buildNotices(d: NoticeData): Notice[] {
  const { bookings, rentals } = d;
  if (!bookings || !rentals) return [];

  const activeRentals = rentals
    .filter((r) => r.status === "active" || r.status === "overdue")
    .sort((a, b) => (a.expected_return_at ?? "9999").localeCompare(b.expected_return_at ?? "9999"));
  const next = bookings
    .filter((b) => b.status === "pending" || b.status === "confirmed")
    .sort((a, b) => `${a.start_date}${a.start_time}`.localeCompare(`${b.start_date}${b.start_time}`))[0] ?? null;
  const debt = d.outstanding ?? 0;
  const lateFeeRentals = rentals.filter((r) => (r.late_fee_due ?? 0) > 0);
  const lateFeeDue = lateFeeRentals.reduce((s, r) => s + (r.late_fee_due ?? 0), 0);
  const premium = d.customer?.customer_tier === "premium" || (!d.customer && d.profile?.tier === "premium");

  const notices: Notice[] = [];
  for (const r of activeRentals.slice(0, 2)) {
    const overdue = r.status === "overdue"
      || (r.expected_return_at ? new Date(r.expected_return_at).getTime() <= d.now : false);
    notices.push({
      id: `rental-${r.id}`,
      title: `${r.unit_code ?? r.booking_ref ?? "PS5"} ${overdue ? "return overdue" : "is with you"}`,
      sub: r.expected_return_at ? `Due ${fmtStamp(r.expected_return_at)}` : undefined,
      tone: overdue ? "red" : "cyan",
    });
  }
  if (debt > 0) {
    notices.push({ id: "balance", title: `Outstanding balance ${fmtTZS(debt)}`, sub: "Settle with M-Pesa or at return", tone: "gold" });
  }
  if (lateFeeDue > 0) {
    notices.push({
      id: "late-fee",
      title: `Late fee due ${fmtTZS(lateFeeDue)}`,
      sub: `Across ${lateFeeRentals.length} returned rental${lateFeeRentals.length === 1 ? "" : "s"}`,
      tone: "gold",
    });
  }
  if (next) {
    notices.push({
      id: `next-${next.id}`,
      title: `Next: ${pkgName(next.package_key)} · ${fmtDateShort(next.start_date)}`,
      sub: `Starts ${fmtTime(next.start_time)} · ${next.ref}`,
      tone: "green",
    });
  }
  if (d.linkPending) {
    notices.push({ id: "link", title: "Account link pending verification", sub: "Eligible history appears after verification", tone: "gold", to: "/settings" });
  }
  if (d.customer && !d.phoneVerified) {
    notices.push({ id: "verify-phone", title: "Verify your phone on WhatsApp", sub: "Attach previous guest bookings to this account", tone: "gold", to: "/settings" });
  }
  if (!premium) {
    notices.push({ id: "upgrade", title: "Upgrade to Premium", sub: "Priority delivery and higher credit limits", tone: "gold", to: "/settings" });
  }
  return notices;
}

export function useNotices(): Notice[] {
  const { profile } = useAuth();
  const { customer, linkPending, phoneVerified } = useCustomer();
  const { bookings } = useMyBookings();
  const { rentals } = useMyRentals();
  const { outstanding } = useMyPayments();
  const [now, setNow] = useState(() => Date.now());

  const hasActive = Boolean(rentals?.some((r) => r.status === "active" || r.status === "overdue"));
  useEffect(() => {
    if (!hasActive) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasActive]);

  return buildNotices({ bookings, rentals, outstanding, customer, profile, linkPending, phoneVerified, now });
}
