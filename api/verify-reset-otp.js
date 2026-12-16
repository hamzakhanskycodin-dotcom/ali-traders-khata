// POST /api/verify-reset-otp  { phone, code }
// Checks the 6-digit code. On success it returns a one-time login token; the app exchanges it
// for a normal Supabase session with supabase.auth.verifyOtp({ token_hash, type: 'magiclink' }).
// The account is flagged `must_change_password` so the app asks for a new password right away.
//
// Environment variables (server only): OTP_SECRET, SUPABASE_SERVICE_ROLE_KEY (+ TEXTBEE_API_KEY for configured())
import { MAX_ATTEMPTS, normalizePhone, configured, adminClient, hashOtp, hashesMatch, findUser, readBody } from '../lib/reset-shared.js';

const BAD_CODE = { error: 'Wrong or expired code. Please try again.' };

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!configured()) {
    return res.status(503).json({ error: 'Password reset by SMS is not set up on the server yet.' });
  }

  const body = readBody(req);
  const phone = normalizePhone(body.phone);
  const code = String(body.code || '').replace(/[^0-9]/g, '');
  if (!phone) return res.status(400).json({ error: 'Please enter a correct mobile number.' });
  if (code.length !== 6) return res.status(400).json({ error: 'Please enter the 6-digit code from the SMS.' });

  try {
    const admin = adminClient();

    const { data: row, error: readErr } = await admin
      .from('password_reset_otps').select('*').eq('phone', phone.e164).maybeSingle();
    if (readErr) throw readErr;
    if (!row) return res.status(400).json(BAD_CODE);

    if (new Date(row.expires_at).getTime() < Date.now()) {
      await admin.from('password_reset_otps').delete().eq('phone', phone.e164);
      return res.status(400).json(BAD_CODE);
    }
    if (row.attempts >= MAX_ATTEMPTS) {
      return res.status(400).json({ error: 'Too many wrong tries. Please request a new code.' });
    }

    if (!hashesMatch(hashOtp(phone.e164, code), row.code_hash)) {
      // Count the wrong guess (conditional update, so parallel guesses can't dodge the counter).
      await admin.from('password_reset_otps')
        .update({ attempts: row.attempts + 1 }).eq('phone', phone.e164).eq('attempts', row.attempts);
      return res.status(400).json(BAD_CODE);
    }

    // Right code. Delete the row first: whoever deletes it is the only one who may log in with it.
    const { data: deleted, error: delErr } = await admin
      .from('password_reset_otps').delete().eq('phone', phone.e164).eq('code_hash', row.code_hash).select('phone');
    if (delErr) throw delErr;
    if (!deleted || deleted.length === 0) return res.status(400).json(BAD_CODE);

    const user = await findUser(admin, phone.loginIds);
    if (!user) return res.status(400).json(BAD_CODE);

    const { error: flagErr } = await admin.auth.admin.updateUserById(user.id, {
      user_metadata: { ...user.metadata, must_change_password: true },
    });
    if (flagErr) throw flagErr;

    // The account exists, so this "magiclink" only produces a token. Nothing is emailed.
    const { data: link, error: linkErr } = await admin.auth.admin.generateLink({ type: 'magiclink', email: user.email });
    if (linkErr || !link?.properties?.hashed_token) throw linkErr || new Error('no login token');

    return res.status(200).json({ ok: true, token_hash: link.properties.hashed_token });
  } catch (err) {
    console.error('verify-reset-otp error:', err.message || err);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
}
