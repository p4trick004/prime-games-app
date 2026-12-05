export const RATES = { starter: 25000, weekend: 50000, night: 15000 } as const;
export type PackageKey = keyof typeof RATES;

export const ZONES: Record<string, { label: string; fee: number | null }> = {
  goba: { label: "Goba / Kimara / Ubungo", fee: 6000 },
  sinza: { label: "Sinza / Mwenge / Makumbusho / Kijitonyama", fee: 8000 },
  mbezi: { label: "Mbezi Beach / Kawe / Tegeta", fee: 8000 },
  kigamboni: { label: "Kigamboni", fee: 10000 },
  magomeni: { label: "Magomeni / Kariakoo / Kinondoni / Morocco", fee: 10000 },
  oyster: { label: "Oyster Bay / Mikocheni / Masaki", fee: 10000 },
  other: { label: "Other area (not listed)", fee: null },
};

export const MAX_RENTAL_DAYS = 4;
export const NIGHT_START = "21:00";
export const NIGHT_END = "09:00";

export function starterDiscount(days: number): number {
  if (days >= 4) return 7000;
  if (days === 3) return 5000;
  return 0;
}

export interface Price {
  rental: number;
  discount: number;
  delivery: number | null;
  freeDelivery: boolean;
  total: number;
}

export function priceBooking(pkg: PackageKey, days: number, zoneKey: string): Price {
  let base: number;
  let discount = 0;
  let freeDelivery = false;
  if (pkg === "starter") {
    base = RATES.starter * days;
    discount = starterDiscount(days);
  } else if (pkg === "weekend") {
    base = RATES.weekend;
    freeDelivery = true;
  } else {
    base = RATES.night * days;
  }
  const rental = base - discount;
  const delivery = freeDelivery ? 0 : (ZONES[zoneKey]?.fee ?? null);
  return { rental, discount, delivery, freeDelivery, total: rental + (delivery ?? 0) };
}

export const PACKAGE_META: Record<PackageKey, { name: string; per: string; blurb: string; features: string[] }> = {
  starter: {
    name: "Starter Package",
    per: "/ day",
    blurb: "Flexible day rentals, up to five days at a time.",
    features: ["1 PS5 console + 2 DualSense controllers", "Five pre-installed games", "3 days: TSh 5,000 off · 4+ days: TSh 7,000 off"],
  },
  weekend: {
    name: "Weekend Package",
    per: "/ weekend",
    blurb: "Friday to Sunday at a fixed price, delivered free.",
    features: ["1 PS5 console + 2 DualSense controllers", "Five pre-installed games", "Free delivery and pickup"],
  },
  night: {
    name: "Night Package",
    per: "/ night",
    blurb: "Overnight sessions, delivered at 9:00 PM.",
    features: ["1 PS5 console + 2 DualSense controllers", "Five pre-installed games", "9:00 PM to 9:00 AM overnight"],
  },
};

export const PREINSTALLED_GAMES = [
  "EA SPORTS FC 27",
  "Call of Duty: Modern Warfare III",
  "GTA 6",
  "NBA 2K27",
  "Spider-Man 2",
];
