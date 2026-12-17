// POST /api/clear-must-change-password   Authorization: Bearer <session access token>
// Clears app_metadata.must_change_password for the caller's own account only. No body needed.
//
// Called after a normal password login: knowing the real password already satisfies the reason
// the flag exists, so there is no need to keep prompting for a new one. It only ever flips the
// flag true -> false for whoever holds a valid session token, never the other way, so it cannot
// be used to grant anything.
//
// Environment variables (server only): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
import { adminClient, missingEnv, setupError } from '../lib/reset-shared.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const missing = missingEnv(['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']);
  if (missing.length) return res.status(503).json({ error: setupError(missing) });

  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ error: 'Please login again.' });

  try {
    const admin = adminClient();
    const { data: auth, error: authErr } = await admin.auth.getUser(token);
    const user = auth?.user;
    if (authErr || !user) return res.status(401).json({ error: 'Please login again.' });

    if (user.app_metadata?.must_change_password === true) {
      const { error: updErr } = await admin.auth.admin.updateUserById(user.id, {
        app_metadata: { ...(user.app_metadata || {}), must_change_password: false },
      });
      if (updErr) throw updErr;
    }
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('clear-must-change-password error:', err.message || err);
    return res.status(500).json({ error: `Server error: ${err.message || 'unknown'}` });
  }
}
