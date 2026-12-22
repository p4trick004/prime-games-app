// Shared shapes returned by the admin_* endpoints. Mirrors the managed-DB columns.
import type { ExtensionRequest, NotificationDigest } from "./extensions";

export type ConsoleStatus = "available" | "rented" | "maintenance" | "retired";
export type ConditionGrade = "excellent" | "good" | "fair" | "poor";
export type MaintStatus = "open" | "in_progress" | "resolved";
export type MaintPriority = "low" | "medium" | "high" | "critical";
export type TxnStatus = "settled" | "pending" | "failed" | "refunded";
export type IncidentStatus = "open" | "investigating" | "resolved" | "waived";
export type IncidentSeverity = "low" | "medium" | "high" | "critical";
export type BookingStatus = "pending" | "confirmed" | "delivered" | "completed" | "cancelled";
export type PaymentStatus = "unpaid" | "paid";

export interface ConsoleUnit {
  id: string;
  unit_code: string;
  name: string | null;
  model: string;
  serial_number: string | null;
  status: ConsoleStatus;
  condition_grade: ConditionGrade;
  tracker_id: string | null;
  current_renter: string | null;
  rentals_count: number;
  last_audit_at: string | null;
  purchased_at: string | null;
  notes: string | null;
  created_at: string;
}

export interface ConsoleLocation {
  lat: number;
  lng: number;
  last_seen: string | null;
  tracker_id: string;
  unit_code: string;
}

export interface ConsoleAccessory {
  id: string;
  console_id: string;
  name: string;
  quantity: number;
  notes: string | null;
  created_at: string;
}

export interface ConsoleMedia {
  id: string;
  console_id: string;
  kind: "photo" | "document";
  label: string | null;
  storage_path: string;
  file_name: string | null;
  mime_type: string | null;
  size_bytes: number | null;
  created_at: string;
  url: string | null;
}

export interface ConsoleDetail {
  item: ConsoleUnit;
  accessories: ConsoleAccessory[];
  media: ConsoleMedia[];
}

export interface MaintenanceRecord {
  id: string;
  console_id: string;
  unit_code: string;
  issue: string;
  status: MaintStatus;
  priority: MaintPriority;
  engineer: string | null;
  cost: number | null;
  notes: string | null;
  opened_at: string;
  resolved_at: string | null;
  created_at: string;
}

export interface Transaction {
  id: string;
  ref: string;
  booking_id: string | null;
  booking_ref: string | null;
  rental_id: string | null;
  rental_ref: string | null;
  customer_name: string;
  customer_phone: string | null;
  amount: number;
  method: string;
  kind: string;
  status: TxnStatus;
  notes: string | null;
  occurred_at: string;
  created_at: string;
}

export interface Incident {
  id: string;
  ref: string;
  booking_id: string | null;
  booking_ref: string | null;
  console_id: string | null;
  unit_code: string | null;
  customer_name: string;
  customer_phone: string | null;
  kind: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  description: string | null;
  claim_amount: number | null;
  resolved_amount: number | null;
  occurred_at: string;
  created_at: string;
}

export interface Booking {
  id: string;
  ref: string;
  customer_name: string;
  customer_phone: string;
  zone_key: string;
  address: string;
  package_key: string;
  days: number;
  start_date: string;
  start_time: string;
  id_type: string;
  id_number: string;
  ec_name: string;
  ec_phone: string;
  payment_method: string;
  rental_amount: number;
  discount: number;
  delivery_fee: number | null;
  total: number;
  status: BookingStatus;
  payment_status: PaymentStatus;
  payment_claimed_at: string | null;
  notes: string | null;
  console_id: string | null;
  unit_code: string | null;
  rental_id: string | null;
  rental_status: RentalStatus | null;
  rental_start_at: string | null;
  rental_expected_return_at: string | null;
  rental_condition_out: ConditionGrade | null;
  created_at: string;
}

export type CustomerTier = "basic" | "standard" | "premium";
export type CustomerStatus = "active" | "suspended" | "blacklisted";
export type RentalStatus = "scheduled" | "active" | "returned" | "overdue" | "cancelled";
export type LinkStatus = "pending" | "linked" | "rejected" | "conflict";
export type KycDocStatus = "pending" | "verified" | "rejected" | "expired";

export interface CustomerAgg {
  id: string;
  name: string;
  phone: string;
  zone_key: string;
  bookings: number;
  spend: number;
  open: number;
  last_at: string;
  email: string | null;
  customer_tier: CustomerTier;
  credit_limit: number;
  customer_status: CustomerStatus;
  auth_user_id: string | null;
  outstanding: number;
  anchor_id: string;
  alias_count: number;
}

export interface Rental {
  id: string;
  booking_id: string;
  customer_id: string;
  console_id: string | null;
  status: RentalStatus;
  start_at: string | null;
  expected_return_at: string | null;
  actual_return_at: string | null;
  condition_out: string | null;
  condition_in: string | null;
  late_fee: number | null;
  late_fee_settled: number;
  late_fee_due: number;
  extension_fee: number;
  is_guest: boolean;
  extension_request: ExtensionRequest | null;
  last_notification: NotificationDigest | null;
  tracker_active: boolean;
  notes: string | null;
  created_at: string;
  customer_name: string;
  customer_phone: string | null;
  booking_ref: string | null;
  package_key: string | null;
  days: number | null;
  unit_code: string | null;
}

export interface CustomerLink {
  id: string;
  customer_id: string;
  auth_user_id: string;
  link_method: string;
  verified: boolean;
  evidence: string | null;
  status: LinkStatus;
  resolved_at: string | null;
  created_at: string;
  customer_name: string;
  customer_phone: string | null;
}

export interface KycDocument {
  id: string;
  customer_id: string;
  doc_type: string;
  storage_path: string;
  file_name: string | null;
  mime_type: string | null;
  size_bytes: number | null;
  id_number_masked: string | null;
  verification_status: KycDocStatus;
  verified_by: string | null;
  verified_at: string | null;
  rejection_reason: string | null;
  created_at: string;
  customer_name: string;
  customer_phone: string | null;
}

export interface AdminStats {
  pending: number;
  confirmed: number;
  active: number;
  unpaid: number;
  total_bookings: number;
  revenue: number;
  revenue_today: number;
  outstanding: number;
  consoles_total: number;
  consoles_available: number;
  consoles_rented: number;
  consoles_maintenance: number;
  consoles_retired: number;
  rentals_overdue: number;
  maintenance_open: number;
  incidents_open: number;
  customers_unique: number;
  customers_records: number;
  customers_registered: number;
  customers_guest: number;
  customer_conflicts: number;
  risk: RiskSummaryRow[];
  refund_due: RefundDueItem[];
  refund_liability: number;
}

export interface RiskSummaryRow {
  customer_id: string;
  name: string;
  phone: string | null;
  tier: string;
  status: string;
  credit_limit: number;
  outstanding: number;
  commitments: number;
  aliases: number;
}

export interface RefundDueItem {
  booking_id: string;
  ref: string;
  amount: number;
}
