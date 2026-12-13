'use strict';

/**
 * Least-privilege demonstration accounts.
 *
 * The portfolio publishes the credentials of a shared demo account on purpose,
 * so anyone can sign in with it. A demo account is identified by server
 * configuration only (DEMO_ACCOUNT_EMAILS), never by anything the client sends.
 *
 * Policy for a demo account:
 * - may read its own profile and progress, and play (progress writes allowed);
 * - may NOT change its profile (shared display name and avatar URL);
 * - free-text mission notes are not stored, so one visitor cannot leave text
 *   for the next one;
 * - progress writes are rate limited per account;
 * - at most DEMO_MAX_SESSIONS active sign-ins; older ones are revoked;
 * - ownership rules are unchanged: identity comes only from the access token.
 *
 * The API has no password-change, email-change, account-deletion or role
 * endpoints, so those actions do not exist for any account. Tests assert that
 * those routes stay absent.
 */

const { query, withTransaction } = require('../db');
const { parseDemoEmails } = require('../config');

const DEMO_PROFILE_BASELINE = Object.freeze({ name: 'Demo Agent', avatar_url: null });
const DEMO_PROGRESS_BASELINE = Object.freeze({});

function createDemoPolicy({ config, getPool, cacheTtlMs = 60_000, now = () => Date.now() }) {
  const demoEmails = new Set(config.demoAccountEmails || []);
  const cache = new Map();

  async function isDemoUser(userId) {
    if (demoEmails.size === 0 || !userId) return false;
    const hit = cache.get(userId);
    if (hit && hit.expiresAt > now()) return hit.value;
    const result = await query(getPool(), 'SELECT email FROM users WHERE id = $1 LIMIT 1', [userId]);
    const email = result.rows[0] ? String(result.rows[0].email).toLowerCase() : null;
    const value = Boolean(email && demoEmails.has(email));
    cache.set(userId, { value, expiresAt: now() + cacheTtlMs });
    return value;
  }

  return { isDemoUser, enabled: demoEmails.size > 0 };
}

/** Revoke every active session of the user except the newest `keep`. */
async function pruneDemoSessions(pool, userId, keep) {
  const result = await query(
    pool,
    `UPDATE sessions
     SET revoked_at = now()
     WHERE user_id = $1
       AND revoked_at IS NULL
       AND id NOT IN (
         SELECT id FROM sessions
         WHERE user_id = $1 AND revoked_at IS NULL
         ORDER BY created_at DESC
         LIMIT $2
       )`,
    [userId, keep]
  );
  return result.rowCount || 0;
}

/**
 * Reset path: restore the baseline profile and progress and end every session.
 * Used by scripts/demo-reset.js (operator-run; never exposed as an endpoint).
 */
async function resetDemoAccount(pool, userId) {
  return withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO profiles (user_id, name, avatar_url) VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE SET name = EXCLUDED.name, avatar_url = EXCLUDED.avatar_url, updated_at = now()`,
      [userId, DEMO_PROFILE_BASELINE.name, DEMO_PROFILE_BASELINE.avatar_url]
    );
    await client.query(
      `INSERT INTO user_progress (user_id, progress) VALUES ($1, $2::jsonb)
       ON CONFLICT (user_id) DO UPDATE SET progress = EXCLUDED.progress, updated_at = now()`,
      [userId, JSON.stringify(DEMO_PROGRESS_BASELINE)]
    );
    const revoked = await client.query(
      'UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
      [userId]
    );
    return { sessionsRevoked: revoked.rowCount || 0 };
  });
}

module.exports = {
  DEMO_PROFILE_BASELINE,
  DEMO_PROGRESS_BASELINE,
  parseDemoEmails,
  createDemoPolicy,
  pruneDemoSessions,
  resetDemoAccount
};
