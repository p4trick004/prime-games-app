// One-time codes: CSPRNG generation and keyed SHA-256 digest at rest.
// The plaintext code exists only in memory between generation and the WhatsApp
// send call; it is never stored, returned to the browser, or logged.

const OTP_DIGITS = 6;
const OTP_TTL_SECONDS = 300;
const OTP_COOLDOWN_SECONDS = 60;
const OTP_MAX_PER_HOUR = 5;
const OTP_MAX_ATTEMPTS = 5;

// Unbiased digits via rejection sampling (bytes >= 250 are discarded).
export function generateOtp() {
  let out = "";
  const buf = new Uint8Array(16);
  while (out.length < OTP_DIGITS) {
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b >= 250) continue;
      out += String(b % 10);
      if (out.length === OTP_DIGITS) break;
    }
  }
  return out;
}

export function otpPepper(env) {
  const p = typeof env === "function" ? env("OTP_HASH_PEPPER") : env?.OTP_HASH_PEPPER;
  return typeof p === "string" && p.length >= 16 ? p : null;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Digest binds the code to the phone and a server-held pepper, so a leaked
// database row cannot be replayed or brute-forced offline without the secret.
export async function hashOtp(pepper, phone, code) {
  return sha256Hex(`${pepper}:${phone}:${code}`);
}

export function isValidOtpFormat(code) {
  return typeof code === "string" && /^[0-9]{6}$/.test(code);
}

export const OTP = {
  TTL_SECONDS: OTP_TTL_SECONDS,
  COOLDOWN_SECONDS: OTP_COOLDOWN_SECONDS,
  MAX_PER_HOUR: OTP_MAX_PER_HOUR,
  MAX_ATTEMPTS: OTP_MAX_ATTEMPTS,
};
