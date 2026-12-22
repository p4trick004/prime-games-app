import type { Profile } from "./supabase";
import { ZONES } from "./pricing";

// Rental-essential details a member saves once on their profile; the booking
// wizard then only asks for the plan, payment type and (if different) address.
export const PHONE_RE = /^(\+?255|0)[67]\d{8}$/;
export const cleanPhone = (v: string) => v.replace(/[\s\-()]/g, "");

export const ID_TYPE_LABELS: Record<string, string> = {
  nida: "NIDA ID",
  licence: "Driver's licence",
  passport: "Passport",
};
const ID_NUMBER_RE = /^[\w\-/. ]+$/;

export type RentalProfileField =
  | "full_name" | "phone" | "address" | "zone_key" | "id_type" | "id_number" | "ec_name" | "ec_phone";

export const RENTAL_PROFILE_FIELD_LABELS: Record<RentalProfileField, string> = {
  full_name: "Full name",
  phone: "Phone (SMS)",
  address: "Delivery address",
  zone_key: "Delivery zone",
  id_type: "ID type",
  id_number: "ID number",
  ec_name: "Emergency contact name",
  ec_phone: "Emergency contact phone",
};

const ALL_FIELDS: RentalProfileField[] = [
  "full_name", "phone", "address", "zone_key", "id_type", "id_number", "ec_name", "ec_phone",
];

// Mirrors the server's rental-profile rule so the UI can prompt before booking.
export function missingProfileFields(p: Partial<Profile> | null | undefined): RentalProfileField[] {
  if (!p) return [...ALL_FIELDS];
  const missing: RentalProfileField[] = [];
  if (typeof p.full_name !== "string" || p.full_name.trim().length < 2) missing.push("full_name");
  if (typeof p.phone !== "string" || !PHONE_RE.test(cleanPhone(p.phone))) missing.push("phone");
  if (typeof p.address !== "string" || p.address.trim().length < 3) missing.push("address");
  if (typeof p.zone_key !== "string" || !Object.hasOwn(ZONES, p.zone_key)) missing.push("zone_key");
  if (typeof p.id_type !== "string" || !Object.hasOwn(ID_TYPE_LABELS, p.id_type)) missing.push("id_type");
  const idNumber = typeof p.id_number === "string" ? p.id_number.trim() : "";
  if (idNumber.length < 4 || idNumber.length > 64 || !ID_NUMBER_RE.test(idNumber)) missing.push("id_number");
  if (typeof p.ec_name !== "string" || p.ec_name.trim().length < 2) missing.push("ec_name");
  if (typeof p.ec_phone !== "string" || !PHONE_RE.test(cleanPhone(p.ec_phone))) missing.push("ec_phone");
  return missing;
}

export function isRentalProfileComplete(p: Partial<Profile> | null | undefined): boolean {
  return missingProfileFields(p).length === 0;
}
