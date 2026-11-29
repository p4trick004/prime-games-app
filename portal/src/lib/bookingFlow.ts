// Pure helpers for the booking wizard so the step rules stay testable and are
// shared by the modal rather than re-implemented per screen.
export const BOOKING_STEPS = [
  {
    key: "plan",
    label: "Choose plan",
    title: "Choose your plan",
    sub: "Every rental includes a PS5 console and two DualSense controllers, delivered to your door.",
  },
  {
    key: "schedule",
    label: "Schedule & delivery",
    title: "Schedule & delivery",
    sub: "Pick when the console arrives and where we should bring it.",
  },
  {
    key: "games",
    label: "Games",
    title: "Choose your games",
    sub: "We install your picks before the rider leaves — no downloads on the day.",
  },
  {
    key: "review",
    label: "Review & confirm",
    title: "Review & confirm",
    sub: "Check your details and rental agreement, then we'll reserve your console.",
  },
] as const;

export interface StepGate {
  pkg: string | null;
  startDate: string;
  address: string;
  gameCount: number;
  today: string;
}

export function canAdvance(step: number, gate: StepGate): boolean {
  switch (step) {
    case 0:
      return gate.pkg !== null;
    case 1:
      return !!gate.pkg && gate.startDate >= gate.today && gate.address.trim().length >= 3;
    case 2:
      return !!gate.pkg && (gate.pkg === "starter" || gate.gameCount > 0);
    case 3:
      return true;
    default:
      return false;
  }
}

export interface BookingDraft {
  pkg: string | null;
  gameCount: number;
  idNumber: string;
  ecName: string;
  ecPhone: string;
}

// Anything the customer typed counts as data worth protecting when they close
// the modal; a pristine first step can close without a confirmation.
export function isDraftDirty(draft: BookingDraft): boolean {
  return (
    draft.pkg !== null ||
    draft.gameCount > 0 ||
    draft.idNumber.trim().length > 0 ||
    draft.ecName.trim().length > 0 ||
    draft.ecPhone.trim().length > 0
  );
}