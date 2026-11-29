// Pure helpers for the booking wizard so the step rules stay testable and are
// shared by the modal rather than re-implemented per screen.
export const BOOKING_STEPS = [
  {
    key: "plan",
    label: "Choose plan",
    title: "Choose your plan",
    sub: "Every rental includes a PS5 console, two DualSense controllers and five pre-installed games.",
  },
  {
    key: "schedule",
    label: "Schedule & delivery",
    title: "Schedule & delivery",
    sub: "Weekends run Friday to Sunday. Nights run 9:00 PM to 9:00 AM.",
  },
  {
    key: "review",
    label: "Review & confirm",
    title: "Review & confirm",
    sub: "Check your details and rental agreement, then we'll reserve your console.",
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

export interface StepGate {
  pkg: string | null;
  startDate: string;
  address: string;
  today: string;
}

export function canAdvance(step: number, gate: StepGate): boolean {
  switch (step) {
    case 0:
      return gate.pkg !== null;
    case 1:
      return !!gate.pkg
        && gate.startDate >= gate.today
        && gate.address.trim().length >= 3
        && (gate.pkg !== "weekend" || isFridayDate(gate.startDate));
    case 2:
      return true;
    default:
      return false;
  }
}

export interface BookingDraft {
  pkg: string | null;
  idNumber: string;
  ecName: string;
  ecPhone: string;
}

// Anything the customer typed counts as data worth protecting when they close
// the modal; a pristine first step can close without a confirmation.
export function isDraftDirty(draft: BookingDraft): boolean {
  return (
    draft.pkg !== null ||
    draft.idNumber.trim().length > 0 ||
    draft.ecName.trim().length > 0 ||
    draft.ecPhone.trim().length > 0
  );
}