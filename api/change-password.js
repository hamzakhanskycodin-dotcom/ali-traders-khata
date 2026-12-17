// POST /api/change-password   Authorization: Bearer <session access token>
//   { newPassword, currentPassword? }
// - Verifies the logged-in session on the server.
// - If the account was just logged in by an emailed code (app_metadata.must_change_password, which only
//   the server can set), the old password is NOT needed.
// - Otherwise the current password is required.
// Passwords are hashed by Supabase Auth itself; this app has no hashing of its own.
//
// Environment variables (server only): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
import { adminClient, readBody, missingEnv, setupError, verifyPassword } from '../lib/reset-shared.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const missing = missingEnv(['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']);
  if (missing.length) return res.status(503).json({ error: setupError(missing) });

  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ error: 'Please login again.' });

  const { newPassword, currentPassword } = readBody(req);
  if (typeof newPassword !== 'string' || newPassword.length < 6) {
    return res.status(400).json({ error: 'New password must be at least 6 characters.' });
  }

  try {
    const admin = adminClient();

    const { data: auth, error: authErr } = await admin.auth.getUser(token);
    const user = auth?.user;
    if (authErr || !user) return res.status(401).json({ error: 'Please login again.' });

    const viaEmailCode = user.app_metadata?.must_change_password === true;
    if (!viaEmailCode) {
      if (typeof currentPassword !== 'string' || currentPassword.length === 0) {
        return res.status(400).json({ error: 'Please enter your current password.' });
      }
      if (!(await verifyPassword(user.email, currentPassword))) {
        return res.status(400).json({ error: 'Current password is wrong.' });
      }
    }

    const { error: updErr } = await admin.auth.admin.updateUserById(user.id, {
      password: newPassword,
      app_metadata: { ...(user.app_metadata || {}), must_change_password: false },
    });
    if (updErr) throw updErr;

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('change-password error:', err.message || err);
    return res.status(500).json({ error: `Could not change the password: ${err.message || 'server error'}` });
  }
}
