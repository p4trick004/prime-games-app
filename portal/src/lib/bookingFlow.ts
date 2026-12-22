// Pure helpers for the booking wizard so the step rules stay testable and are
// shared by the modal rather than re-implemented per screen.
// Members book with their profile on file: the wizard only asks for the plan
// (with its schedule), the payment type and (optionally) a non-default address.
export const BOOKING_STEPS = [
  {
    key: "plan",
    label: "Plan & schedule",
    title: "Choose your plan",
    sub: "Every rental includes a PS5 console, two DualSense controllers and five pre-installed games. Then pick when you want it.",
  },
  {
    key: "confirm",
    label: "Payment & confirm",
    title: "Payment & confirm",
    sub: "We deliver to your saved address and use the details on your profile. Choose how to pay, then we'll reserve your console.",
  },
] as const;

// Weekend rentals may only start on a Friday.
export function isFridayDate(iso: string): boolean {
  return new Date(`${iso}T00:00:00Z`).getUTCDay() === 5;
}

export function nextFriday(fromIso: string): string {
  const d = new Date(`${fromIso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + ((5 - d.getUTCDay() + 7) % 7));
  return d.toISOString().slice(0, 10);
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface StepGate {
  pkg: string | null;
  startDate: string;
  startTime: string;
  today: string;
  customLocation: boolean;
  address: string;
}

export function canAdvance(step: number, gate: StepGate): boolean {
  switch (step) {
    case 0:
      return !!gate.pkg
        && gate.startDate >= gate.today
        && TIME_RE.test(gate.startTime)
        && (gate.pkg !== "weekend" || isFridayDate(gate.startDate));
    case 1:
      return !gate.customLocation || gate.address.trim().length >= 3;
    default:
      return false;
  }
}

export interface BookingDraft {
  pkg: string | null;
  customLocation: boolean;
  address: string;
}

// Anything the customer chose counts as data worth protecting when they close
// the modal; a pristine first step can close without a confirmation.
export function isDraftDirty(draft: BookingDraft): boolean {
  return draft.pkg !== null || draft.customLocation || draft.address.trim().length > 0;
}
