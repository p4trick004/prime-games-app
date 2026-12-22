// Charged rental extensions (server-priced in migration 0027). The browser
// never sends a price; it posts a requested due time and renders the quote.

export type ExtensionMode = "hourly" | "night" | "starter" | "weekend";
export type ExtensionRequestStatus = "pending" | "approved" | "declined" | "expired" | "cancelled";
export type NotificationStatus =
  | "pending" | "processing" | "sent" | "delivered" | "failed" | "cancelled" | "stale";

export interface ExtensionOptions {
  current_due_at: string;
  weekend_eligible: boolean;
  weekend_max_due: string | null;
  night_eligible: boolean;
  starter_available_at: string;
}

export interface ExtensionQuote {
  mode: ExtensionMode;
  days: number;
  blocks: number;
  amount: number;
  new_due_at: string;
  current_due_at: string;
}

export interface ExtensionRequest {
  id: string;
  rental_id: string;
  customer_id: string;
  requested_by: "customer" | "guest";
  current_due_at: string;
  requested_due_at: string;
  mode: ExtensionMode;
  days: number;
  blocks: number;
  amount: number;
  note: string | null;
  status: ExtensionRequestStatus;
  decided_by: string | null;
  decided_at: string | null;
  decision_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface NotificationDigest {
  rental_id: string;
  kind: string;
  status: NotificationStatus;
  created_at: string;
  last_error: string | null;
}

export const EXTENSION_MODE_LABEL: Record<ExtensionMode, string> = {
  hourly: "Hourly",
  night: "Night package",
  starter: "Starter package",
  weekend: "Weekend package",
};

export const NOTIFICATION_KIND_LABEL: Record<string, string> = {
  booking_confirmed: "Booking confirmed",
  rental_started: "Rental started",
  reminder_24h: "24h reminder",
  reminder_1h: "1h reminder",
  due: "Due now",
  overdue: "Overdue",
  extension_confirmed: "Extension confirmed",
  extension_declined: "Extension declined",
  rental_returned: "Returned",
};

export const NOTIFICATION_STATUS_TONE: Record<NotificationStatus, "gold" | "cyan" | "green" | "red" | "gray"> = {
  pending: "gold", processing: "cyan", sent: "green", delivered: "green",
  failed: "red", cancelled: "gray", stale: "gray",
};

const EXTENSION_ERRORS: Record<string, string> = {
  not_eligible: "That date isn't eligible for the chosen package — pick another option.",
  invalid_input: "Check the requested return time — it must be after your current due time.",
  rental_not_active: "The original due time has passed or this rental is no longer active, so it can't be extended.",
  extension_pending: "You already have an extension request waiting for approval on this rental.",
  request_stale: "Your due time changed since this request was made. Refresh and review the new quote.",
  request_expired: "The original due time passed before approval. This request expired; no extension payment can be recorded.",
  request_not_pending: "This request has already been decided or cancelled.",
  request_not_found: "This extension request no longer exists.",
  tracker_not_found: "This tracking link is invalid or has expired.",
  not_guest: "Registered customers extend from their account dashboard, not the guest tracker.",
};

export function extensionError(code: string): string {
  return EXTENSION_ERRORS[code] ?? "Something went wrong. Please try again.";
}

// Package choices offered next to the server quote. "auto" is the default:
// starter at 24h+, hourly below that. Weekend and night are explicit opt-ins
// and only appear when the server says the current due time qualifies.
export type ExtensionPackageChoice = "auto" | "starter" | "night" | "weekend";

export function packageChoices(options: ExtensionOptions | null): ExtensionPackageChoice[] {
  const out: ExtensionPackageChoice[] = ["auto"];
  if (options?.weekend_eligible) out.push("weekend");
  if (options?.night_eligible) out.push("night");
  out.push("starter");
  return out;
}
