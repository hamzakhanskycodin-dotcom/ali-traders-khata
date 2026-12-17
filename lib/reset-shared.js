// Helpers shared by the password-reset API functions in /api.
// This file lives outside /api on purpose: every file in /api becomes its own public endpoint.
// Server-side only. Never import it from /src.
import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

export const OTP_TTL_MS = 10 * 60 * 1000; // code valid for 10 minutes
export const RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds between codes
export const MAX_ATTEMPTS = 5; // wrong guesses allowed per code
export const MAX_SENDS_PER_HOUR = 5; // codes per Recovery Email per hour (limits email spam / quota use)

// "03XXXXXXXXX", "923XXXXXXXXX", "+92 3XX XXXXXXX", "3XXXXXXXXX"  ->  { national, e164, loginIds }
// Pakistani mobile numbers only (10 digits after the country code, starting with 3).
// The reset flow no longer requires or matches on this: it is accepted purely as an optional,
// informational field and never used to find an account or gate sending a code.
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

export function normalizeEmail(input) {
  const email = String(input || '').trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? email : null;
}

export const RESET_ENV = ['BREVO_API_KEY', 'BREVO_SENDER_EMAIL', 'OTP_SECRET', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'];

// Names of required server environment variables that are not set (names only, never values).
export function missingEnv(names = RESET_ENV) {
  return names.filter((n) => !process.env[n]);
}

export function setupError(missing) {
  return `Server setup incomplete. Missing environment variables: ${missing.join(', ')}. Add them in Vercel (Settings -> Environment Variables) or in .env.local, then redeploy/restart.`;
}

// Turn a Supabase/PostgREST error into a clear setup message (or null if it is some other error).
export function diagnoseDbError(err) {
  if (!err) return null;
  const text = `${err.code || ''} ${err.message || ''} ${err.hint || ''}`;
  if (/PGRST205|42P01|password_reset_otps.*(not|does not)|schema cache/i.test(text)) {
    return 'The database table "password_reset_otps" was not found. Run supabase/password_reset_otps.sql in the Supabase SQL Editor.';
  }
  if (/invalid api key|invalid jwt|jwt|PGRST301|apikey/i.test(text) || err.status === 401) {
    return 'Supabase rejected SUPABASE_SERVICE_ROLE_KEY. Copy the "service_role" key from Supabase -> Settings -> API (not the anon key) and check SUPABASE_URL.';
  }
  return null;
}

export function adminClient() {
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

// Fails fast with a clear message if the table is missing or the key/URL is wrong.
export async function checkDatabase(admin) {
  const { error } = await admin.from('password_reset_otps').select('identifier').limit(1);
  return diagnoseDbError(error) || (error ? `Database error: ${error.message}` : null);
}

// True if `password` is the account's current password (checked with a throw-away client).
export async function verifyPassword(email, password) {
  const { error } = await adminClient().auth.signInWithPassword({ email, password });
  return !error;
}

// Keyed hash of the code. The identifier (the Recovery Email) is mixed in so a hash can't be
// reused for another address.
export function hashOtp(identifier, code) {
  return crypto.createHmac('sha256', process.env.OTP_SECRET).update(`${identifier}:${code}`).digest('hex');
}

export function hashesMatch(aHex, bHex) {
  const a = Buffer.from(String(aHex), 'hex');
  const b = Buffer.from(String(bHex), 'hex');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

// Find the Supabase user for a phone number. Uses a "recovery" link purely as a lookup:
// it never sends an email and never creates a user (a "magiclink" would create one).
// app_metadata can only be written by the server, so flags and the recovery email live there.
export async function findUser(admin, loginIds) {
  for (const email of loginIds) {
    const { data, error } = await admin.auth.admin.generateLink({ type: 'recovery', email });
    if (!error && data?.user?.id) {
      return {
        id: data.user.id,
        email: data.user.email || email,
        appMetadata: data.user.app_metadata || {},
      };
    }
  }
  return null;
}

// Finds the account whose SAVED Recovery Email (app_metadata.recovery_email, server-written only)
// matches the given, already-normalized email. This is the only way an account is found for the
// password-reset-by-email flow: there is no phone lookup and no listUsers filter for metadata, so
// every account is paged through and compared. Never matches on user_metadata (client-editable) or
// on the account's login id, which is not a real email address.
export async function findUserByRecoveryEmail(admin, normalizedEmail) {
  let page = 1;
  for (;;) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    const match = data.users.find((u) => normalizeEmail(u.app_metadata?.recovery_email) === normalizedEmail);
    if (match) return { id: match.id, email: match.email, appMetadata: match.app_metadata || {} };
    if (data.users.length < 200) return null;
    page++;
  }
}

export function readBody(req) {
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  return req.body || {};
}
