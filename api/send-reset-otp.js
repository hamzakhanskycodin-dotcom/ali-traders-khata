// POST /api/send-reset-otp  { email, phone? }
// Emails a 6-digit code (Brevo) to the typed email, if and only if that email is some account's
// saved Recovery Email. The phone field is optional and purely informational: it is never used to
// find an account or to gate sending a code. The reply is the same whether or not the email
// matches, so nobody can find out which emails are registered, and nobody can use this endpoint to
// mail an arbitrary address: a code is only ever sent to an email already saved on an account.
//
// Environment variables (server only):
//   BREVO_API_KEY, BREVO_SENDER_EMAIL, OTP_SECRET, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
import crypto from 'node:crypto';
import {
  OTP_TTL_MS, RESEND_COOLDOWN_MS, MAX_SENDS_PER_HOUR,
  normalizeEmail, missingEnv, setupError, adminClient, hashOtp, findUserByRecoveryEmail, readBody,
  checkDatabase, diagnoseDbError,
} from '../lib/reset-shared.js';

const GENERIC_OK = {
  ok: true,
  message: 'If this email matches an account\'s saved Recovery Email, a code has been sent to it.',
};

// Sends through Brevo. Throws an Error whose message says exactly what Brevo answered.
async function sendEmail(toEmail, otp) {
  let resp;
  try {
    resp = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': process.env.BREVO_API_KEY,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        sender: { name: "Hamza's Khata App", email: process.env.BREVO_SENDER_EMAIL },
        to: [{ email: toEmail }],
        subject: "Hamza's Khata Login Code",
        textContent: `Aapka Hamza's Khata login code hai: ${otp} (10 minute tak valid hai).`,
      }),
    });
  } catch (e) {
    throw new Error(`Could not reach Brevo (${e.message}).`);
  }
  if (!resp.ok) {
    const data = await resp.json().catch(() => ({}));
    const why = data?.message || data?.error || 'no details';
    const hint = resp.status === 401 ? ' Check BREVO_API_KEY (use an API key from Brevo -> SMTP & API -> API Keys, not an SMTP password).'
      : /sender/i.test(String(why)) ? ' BREVO_SENDER_EMAIL must be a verified sender in Brevo (Senders, Domains & Dedicated IPs -> Senders).'
      : /not.*activated|smtp account/i.test(String(why)) ? ' Your Brevo transactional email account still needs activation; contact Brevo support.'
      : resp.status === 429 ? ' Brevo free limit reached (300 emails per day).'
      : '';
    throw new Error(`Brevo could not send the email (HTTP ${resp.status}: ${why}).${hint}`);
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const missing = missingEnv();
  if (missing.length) return res.status(503).json({ error: setupError(missing) });

  const body = readBody(req);
  const typedEmail = normalizeEmail(body.email);
  if (!typedEmail) return res.status(400).json({ error: 'Please enter a valid Recovery Email.' });

  try {
    const admin = adminClient();

    // Setup problems (missing table, wrong key) are reported clearly and never depend on the user's input.
    const dbProblem = await checkDatabase(admin);
    if (dbProblem) return res.status(503).json({ error: dbProblem });

    // Only app_metadata is trusted: the logged-in browser can edit user_metadata, but never app_metadata.
    // No match -> generic reply, nothing stored, nothing sent. This is what stops the endpoint from
    // being used to mail an arbitrary address, and what keeps it from revealing which emails exist.
    const user = await findUserByRecoveryEmail(admin, typedEmail);
    if (!user) return res.status(200).json(GENERIC_OK);

    const now = Date.now();
    const { data: row, error: readErr } = await admin
      .from('password_reset_otps').select('*').eq('identifier', typedEmail).maybeSingle();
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
      identifier: typedEmail,
      code_hash: hashOtp(typedEmail, otp),
      expires_at: new Date(now + OTP_TTL_MS).toISOString(),
      attempts: 0,
      last_sent_at: new Date(now).toISOString(),
      send_count: sendCount,
      send_window_start: windowStart,
    });
    if (saveErr) throw saveErr;

    try {
      await sendEmail(typedEmail, otp);
    } catch (mailErr) {
      // Could not deliver: drop the code (so it can't be guessed) and the cooldown, and say why.
      console.error('send-reset-otp: email failed:', mailErr.message);
      await admin.from('password_reset_otps').delete().eq('identifier', typedEmail);
      return res.status(502).json({ error: mailErr.message });
    }
    return res.status(200).json(GENERIC_OK);
  } catch (err) {
    console.error('send-reset-otp error:', err.message || err);
    return res.status(500).json({ error: diagnoseDbError(err) || `Server error: ${err.message || 'unknown'}` });
  }
}
