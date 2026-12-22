export function buildEmergencyContactMessage({ customerName, ref, startDate, businessPhone }) {
  const who = customerName || "A Prime Games customer";
  return `Prime Games: ${who} named you as their emergency contact for PS5 rental ${ref} starting ${startDate}. `
    + `If you do not recognise this, call ${businessPhone}.`;
}

export function buildAccountNoticeMessage() {
  return "PRIME GAMES: A guest booking was made with your registered phone number. Sign in to verify your phone and claim eligible bookings.";
}
