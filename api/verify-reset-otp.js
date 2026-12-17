// POST /api/verify-reset-otp  { email, code, phone? }
// Checks the 6-digit code sent to `email`. On success it returns a one-time login token; the app
// exchanges it for a normal Supabase session with supabase.auth.verifyOtp({ token_hash, type:
// 'magiclink' }). The account is flagged `app_metadata.must_change_password` (server-writable
// only) so the app asks for a new password right away. `phone` is accepted but never used: the
// account is the one whose saved Recovery Email equals `email`, nothing else.
//
// Environment variables (server only): OTP_SECRET, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
import {
  MAX_ATTEMPTS, normalizeEmail, missingEnv, setupError, adminClient, hashOtp, hashesMatch,
  findUserByRecoveryEmail, readBody, checkDatabase, diagnoseDbError,
} from '../lib/reset-shared.js';

const BAD_CODE = { error: 'Wrong or expired code. Please try again.' };

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const missing = missingEnv(['OTP_SECRET', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']);
  if (missing.length) return res.status(503).json({ error: setupError(missing) });

  const body = readBody(req);
  const typedEmail = normalizeEmail(body.email);
  const code = String(body.code || '').replace(/[^0-9]/g, '');
  if (!typedEmail) return res.status(400).json({ error: 'Please enter your Recovery Email.' });
  if (code.length !== 6) return res.status(400).json({ error: 'Please enter the 6-digit code from the email.' });

  try {
    const admin = adminClient();

    const dbProblem = await checkDatabase(admin);
    if (dbProblem) return res.status(503).json({ error: dbProblem });

    const { data: row, error: readErr } = await admin
      .from('password_reset_otps').select('*').eq('identifier', typedEmail).maybeSingle();
    if (readErr) throw readErr;
    if (!row) return res.status(400).json(BAD_CODE);

    if (new Date(row.expires_at).getTime() < Date.now()) {
      await admin.from('password_reset_otps').delete().eq('identifier', typedEmail);
      return res.status(400).json(BAD_CODE);
    }
    if (row.attempts >= MAX_ATTEMPTS) {
      return res.status(400).json({ error: 'Too many wrong tries. Please request a new code.' });
    }

    if (!hashesMatch(hashOtp(typedEmail, code), row.code_hash)) {
      // Count the wrong guess (conditional update, so parallel guesses can't dodge the counter).
      await admin.from('password_reset_otps')
        .update({ attempts: row.attempts + 1 }).eq('identifier', typedEmail).eq('attempts', row.attempts);
      return res.status(400).json(BAD_CODE);
    }

    // Right code. Delete the row first: whoever deletes it is the only one who may log in with it.
    const { data: deleted, error: delErr } = await admin
      .from('password_reset_otps').delete().eq('identifier', typedEmail).eq('code_hash', row.code_hash).select('identifier');
    if (delErr) throw delErr;
    if (!deleted || deleted.length === 0) return res.status(400).json(BAD_CODE);

    // Re-find the account the code was sent to (its saved Recovery Email still has to equal
    // typedEmail; this does not trust anything the client sent beyond the email itself).
    const user = await findUserByRecoveryEmail(admin, typedEmail);
    if (!user) return res.status(400).json(BAD_CODE);

    const { error: flagErr } = await admin.auth.admin.updateUserById(user.id, {
      app_metadata: { ...user.appMetadata, must_change_password: true },
    });
    if (flagErr) throw flagErr;

    // The account exists, so this "magiclink" only produces a token. Nothing is emailed.
    const { data: link, error: linkErr } = await admin.auth.admin.generateLink({ type: 'magiclink', email: user.email });
    if (linkErr || !link?.properties?.hashed_token) throw linkErr || new Error('no login token');

    return res.status(200).json({ ok: true, token_hash: link.properties.hashed_token });
  } catch (err) {
    console.error('verify-reset-otp error:', err.message || err);
    return res.status(500).json({ error: diagnoseDbError(err) || `Server error: ${err.message || 'unknown'}` });
  }
}
