// POST /api/change-password   Authorization: Bearer <session access token>
//   { newPassword, currentPassword? }
// - Verifies the logged-in session on the server.
// - If the account was just logged in by SMS code (must_change_password flag), the old password is NOT needed.
// - Otherwise the current password is required.
// Passwords are hashed by Supabase Auth itself; this app has no hashing of its own.
//
// Environment variables (server only): SUPABASE_SERVICE_ROLE_KEY
import { createClient } from '@supabase/supabase-js';
import { DEFAULT_SUPABASE_URL, adminClient, readBody } from '../lib/reset-shared.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return res.status(503).json({ error: 'Changing the password is not set up on the server yet.' });
  }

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

    const viaSms = user.user_metadata?.must_change_password === true;
    if (!viaSms) {
      if (typeof currentPassword !== 'string' || currentPassword.length === 0) {
        return res.status(400).json({ error: 'Please enter your current password.' });
      }
      // Check the current password with a separate, throw-away client.
      const checker = createClient(process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
      });
      const { error: pwErr } = await checker.auth.signInWithPassword({ email: user.email, password: currentPassword });
      if (pwErr) return res.status(400).json({ error: 'Current password is wrong.' });
    }

    const { error: updErr } = await admin.auth.admin.updateUserById(user.id, {
      password: newPassword,
      user_metadata: { ...(user.user_metadata || {}), must_change_password: false },
    });
    if (updErr) throw updErr;

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('change-password error:', err.message || err);
    return res.status(500).json({ error: 'Could not change the password. Please try again.' });
  }
}
