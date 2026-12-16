// Password reset by SMS code.
//
//   POST /api/reset-password  { action: 'send',    phone }
//   POST /api/reset-password  { action: 'confirm', phone, code, password }
//
// Codes are generated and checked by Twilio Verify. The password is changed
// with the Supabase admin API, so the service-role key must only ever live in
// server environment variables (never in the browser bundle).
//
// Required environment variables (Vercel -> Project -> Settings -> Environment Variables):
//   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_VERIFY_SERVICE_SID
//   SUPABASE_SERVICE_ROLE_KEY
// Optional:
//   SUPABASE_URL (defaults to this project's URL)
//   DEFAULT_COUNTRY_CODE (defaults to 92, Pakistan)
import { createClient } from '@supabase/supabase-js';

const DEFAULT_SUPABASE_URL = 'https://tzkjogakzxozqhwybpxz.supabase.co';

// The app logs users in as `<digits of number>@khata.app` (see handleAuthSubmit in App.jsx).
export function loginIdFor(phone) {
  const digits = String(phone || '').replace(/[^0-9]/g, '');
  return digits.length >= 10 ? `${digits}@khata.app` : null;
}

// Convert what the user typed (e.g. 03703917066) to E.164 (+923703917066) for SMS.
export function toE164(phone, countryCode = process.env.DEFAULT_COUNTRY_CODE || '92') {
  const digits = String(phone || '').replace(/[^0-9]/g, '');
  if (digits.length < 10) return null;
  if (digits.startsWith('0')) return `+${countryCode}${digits.slice(1)}`;
  return `+${digits}`;
}

function twilioConfig() {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const service = process.env.TWILIO_VERIFY_SERVICE_SID;
  if (!sid || !token || !service) return null;
  return { service, auth: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64') };
}

async function twilioVerify(cfg, path, params) {
  const resp = await fetch(`https://verify.twilio.com/v2/Services/${cfg.service}/${path}`, {
    method: 'POST',
    headers: { Authorization: cfg.auth, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  const data = await resp.json().catch(() => ({}));
  return { ok: resp.ok, data };
}

function adminClient() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) return null;
  return createClient(process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

// Look up the Supabase user for an email without sending any email.
async function findUserId(admin, email) {
  const { data, error } = await admin.auth.admin.generateLink({ type: 'recovery', email });
  if (error || !data?.user?.id) return null;
  return data.user.id;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const body = typeof req.body === 'string' ? safeParse(req.body) : req.body || {};
  const { action, phone, code, password } = body;

  const twilio = twilioConfig();
  const admin = adminClient();
  if (!twilio || !admin) {
    return res.status(503).json({ error: 'Password reset by SMS is not set up on the server yet.' });
  }

  const email = loginIdFor(phone);
  const e164 = toE164(phone);
  if (!email || !e164) return res.status(400).json({ error: 'Please enter a correct mobile number.' });

  try {
    if (action === 'send') {
      // Only text numbers that really have an account, so nobody can run up the SMS bill.
      const userId = await findUserId(admin, email);
      if (userId) {
        const sent = await twilioVerify(twilio, 'Verifications', { To: e164, Channel: 'sms' });
        if (!sent.ok) {
          console.error('Twilio send failed', sent.data?.code, sent.data?.message);
          return res.status(502).json({ error: 'Could not send the SMS. Please try again later.' });
        }
      }
      // Same answer whether or not the account exists, so numbers can't be probed.
      return res.status(200).json({ ok: true });
    }

    if (action === 'confirm') {
      const cleanCode = String(code || '').replace(/[^0-9]/g, '');
      if (cleanCode.length < 4) return res.status(400).json({ error: 'Please enter the code from the SMS.' });
      if (typeof password !== 'string' || password.length < 6) {
        return res.status(400).json({ error: 'New password must be at least 6 characters.' });
      }

      const check = await twilioVerify(twilio, 'VerificationCheck', { To: e164, Code: cleanCode });
      if (!check.ok || check.data?.status !== 'approved') {
        return res.status(400).json({ error: 'Wrong or expired code. Please try again.' });
      }

      const userId = await findUserId(admin, email);
      if (!userId) return res.status(400).json({ error: 'Wrong or expired code. Please try again.' });

      const { error } = await admin.auth.admin.updateUserById(userId, { password });
      if (error) {
        console.error('Supabase password update failed', error.message);
        return res.status(500).json({ error: 'Could not change the password. Please try again.' });
      }
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: 'Unknown action.' });
  } catch (err) {
    console.error('reset-password error', err);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
}

function safeParse(text) {
  try { return JSON.parse(text); } catch { return {}; }
}
