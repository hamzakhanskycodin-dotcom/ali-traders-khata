// POST /api/send-reset-otp  { phone }
// Sends a 6-digit code by SMS (TextBee) if, and only if, the number has an account.
// The reply is the same either way so nobody can find out which numbers are registered.
//
// Environment variables (server only): TEXTBEE_API_KEY, OTP_SECRET, SUPABASE_SERVICE_ROLE_KEY
// Optional: SUPABASE_URL, TEXTBEE_DEVICE_ID
import crypto from 'node:crypto';
import {
  OTP_TTL_MS, RESEND_COOLDOWN_MS, MAX_SENDS_PER_HOUR,
  normalizePhone, configured, adminClient, hashOtp, findUser, readBody,
} from '../lib/reset-shared.js';

const GENERIC_OK = { ok: true, message: 'If this number has an account, a code has been sent by SMS.' };

async function sendSms(e164, otp) {
  const payload = {
    recipients: [e164],
    message: `Hamza's Khata login code: ${otp} (10 minute tak valid hai).`,
  };
  if (process.env.TEXTBEE_DEVICE_ID) payload.deviceId = process.env.TEXTBEE_DEVICE_ID;
  const resp = await fetch('https://api.textbee.dev/api/v1/gateway/send-sms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.TEXTBEE_API_KEY },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`TextBee ${resp.status}: ${text.slice(0, 200)}`);
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!configured()) {
    return res.status(503).json({ error: 'Password reset by SMS is not set up on the server yet.' });
  }

  const phone = normalizePhone(readBody(req).phone);
  if (!phone) return res.status(400).json({ error: 'Please enter a correct mobile number (e.g. 03703917066).' });

  try {
    const admin = adminClient();

    const user = await findUser(admin, phone.loginIds);
    if (!user) return res.status(200).json(GENERIC_OK);

    const now = Date.now();
    const { data: row, error: readErr } = await admin
      .from('password_reset_otps').select('*').eq('phone', phone.e164).maybeSingle();
    if (readErr) throw readErr;

    // 60 second cooldown and an hourly cap. Both answer "ok" so they reveal nothing; the app shows its own timer.
    if (row && now - new Date(row.last_sent_at).getTime() < RESEND_COOLDOWN_MS) return res.status(200).json(GENERIC_OK);
    let sendCount = 1;
    let windowStart = new Date(now).toISOString();
    if (row && now - new Date(row.send_window_start).getTime() < 60 * 60 * 1000) {
      if (row.send_count >= MAX_SENDS_PER_HOUR) return res.status(200).json(GENERIC_OK);
      sendCount = row.send_count + 1;
      windowStart = row.send_window_start;
    }

    const otp = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const { error: saveErr } = await admin.from('password_reset_otps').upsert({
      phone: phone.e164,
      code_hash: hashOtp(phone.e164, otp),
      expires_at: new Date(now + OTP_TTL_MS).toISOString(),
      attempts: 0,
      last_sent_at: new Date(now).toISOString(),
      send_count: sendCount,
      send_window_start: windowStart,
    });
    if (saveErr) throw saveErr;

    try {
      await sendSms(phone.e164, otp);
    } catch (smsErr) {
      // Could not deliver: drop the code so a stale one can't be guessed, and log for you.
      console.error('send-reset-otp: SMS failed:', smsErr.message);
      await admin.from('password_reset_otps').delete().eq('phone', phone.e164);
    }
    return res.status(200).json(GENERIC_OK);
  } catch (err) {
    console.error('send-reset-otp error:', err.message || err);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
}
