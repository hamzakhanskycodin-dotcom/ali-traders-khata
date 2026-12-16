// Helpers shared by the password-reset API functions in /api.
// This file lives outside /api on purpose: every file in /api becomes its own public endpoint.
// Server-side only. Never import it from /src.
import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

export const DEFAULT_SUPABASE_URL = 'https://tzkjogakzxozqhwybpxz.supabase.co';

export const OTP_TTL_MS = 10 * 60 * 1000; // code valid for 10 minutes
export const RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds between codes
export const MAX_ATTEMPTS = 5; // wrong guesses allowed per code
export const MAX_SENDS_PER_HOUR = 5; // codes per phone per hour (limits SMS spam / quota use)

// "03XXXXXXXXX", "923XXXXXXXXX", "+92 3XX XXXXXXX", "3XXXXXXXXX"  ->  { national, e164, loginIds }
// Pakistani mobile numbers only (10 digits after the country code, starting with 3).
export function normalizePhone(input) {
  let digits = String(input || '').replace(/[^0-9]/g, '');
  if (digits.startsWith('0092')) digits = digits.slice(2);
  let national = null;
  if (digits.length === 12 && digits.startsWith('92')) national = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) national = digits.slice(1);
  else if (digits.length === 10) national = digits;
  if (!national || !/^3\d{9}$/.test(national)) return null;
  return {
    national,
    e164: `+92${national}`,
    // The app logs in as `<digits typed>@khata.app` (see handleAuthSubmit in src/App.jsx),
    // so an account may have been created with any of these spellings of the same number.
    loginIds: [`0${national}`, `92${national}`, national].map((d) => `${d}@khata.app`),
  };
}

export function configured() {
  return Boolean(
    process.env.TEXTBEE_API_KEY && process.env.OTP_SECRET && process.env.SUPABASE_SERVICE_ROLE_KEY,
  );
}

export function adminClient() {
  return createClient(process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

// Keyed hash of the code. The phone is mixed in so a hash can't be reused for another number.
export function hashOtp(e164, code) {
  return crypto.createHmac('sha256', process.env.OTP_SECRET).update(`${e164}:${code}`).digest('hex');
}

export function hashesMatch(aHex, bHex) {
  const a = Buffer.from(String(aHex), 'hex');
  const b = Buffer.from(String(bHex), 'hex');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

// Find the Supabase user for a phone number. Uses a "recovery" link purely as a lookup:
// it never sends an email and never creates a user (a "magiclink" would create one).
export async function findUser(admin, loginIds) {
  for (const email of loginIds) {
    const { data, error } = await admin.auth.admin.generateLink({ type: 'recovery', email });
    if (!error && data?.user?.id) return { id: data.user.id, email: data.user.email || email, metadata: data.user.user_metadata || {} };
  }
  return null;
}

export function readBody(req) {
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  return req.body || {};
}
