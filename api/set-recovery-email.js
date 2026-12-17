// POST /api/set-recovery-email   Authorization: Bearer <session access token>
//   { email, currentPassword }
// Saves the account's Recovery Email (where password-reset codes are sent).
// It is stored in app_metadata, which only the server can write. If it lived in user_metadata, anyone
// holding a login session could point resets at their own inbox and take over the account.
// The current password is required (except right after an emailed-code login, when the user is
// already being asked to set a new password).
//
// Environment variables (server only): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
import { adminClient, readBody, missingEnv, setupError, verifyPassword, normalizeEmail } from '../lib/reset-shared.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const missing = missingEnv(['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']);
  if (missing.length) return res.status(503).json({ error: setupError(missing) });

  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ error: 'Please login again.' });

  const { email, currentPassword } = readBody(req);
  const recoveryEmail = normalizeEmail(email);
  if (!recoveryEmail) return res.status(400).json({ error: 'Please enter a correct email address.' });

  try {
    const admin = adminClient();

    const { data: auth, error: authErr } = await admin.auth.getUser(token);
    const user = auth?.user;
    if (authErr || !user) return res.status(401).json({ error: 'Please login again.' });

    if (user.app_metadata?.must_change_password !== true) {
      if (typeof currentPassword !== 'string' || currentPassword.length === 0) {
        return res.status(400).json({ error: 'Please enter your current password.' });
      }
      if (!(await verifyPassword(user.email, currentPassword))) {
        return res.status(400).json({ error: 'Current password is wrong.' });
      }
    }

    const { error: updErr } = await admin.auth.admin.updateUserById(user.id, {
      app_metadata: { ...(user.app_metadata || {}), recovery_email: recoveryEmail },
    });
    if (updErr) throw updErr;

    return res.status(200).json({ ok: true, email: recoveryEmail });
  } catch (err) {
    console.error('set-recovery-email error:', err.message || err);
    return res.status(500).json({ error: `Could not save the Recovery Email: ${err.message || 'server error'}` });
  }
}
