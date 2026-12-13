'use strict';

/**
 * Operator tool for the least-privilege demo account. Never exposed over HTTP.
 *
 *   node scripts/demo-account.js provision   create or update the demo user, then reset it
 *   node scripts/demo-account.js reset       restore baseline profile/progress, end all sessions
 *
 * Environment:
 *   DATABASE_URL            target database (required)
 *   DEMO_ACCOUNT_EMAILS     the API's demo allowlist; DEMO_EMAIL must be listed in it
 *   DEMO_EMAIL              the demo account to provision or reset
 *   DEMO_PASSWORD           provision only; read from the environment, never from argv or files
 *   DEMO_ALLOW_PRODUCTION   must be "yes" to run when NODE_ENV=production
 *
 * Nothing is printed except the action taken and counts. The password is never echoed.
 */

const { loadConfig, requireDatabaseUrl } = require('../src/config');
const { createPool, query } = require('../src/db');
const { hashPassword } = require('../src/services/passwords');
const { resetDemoAccount } = require('../src/services/demo');

async function findUserId(pool, email) {
  const result = await query(pool, 'SELECT id FROM users WHERE email = $1 LIMIT 1', [email]);
  return result.rows[0] ? result.rows[0].id : null;
}

async function provision(pool, email, password) {
  if (typeof password !== 'string' || !password) {
    throw new Error('DEMO_PASSWORD must be set');
  }
  // hashPassword applies the same length rules as registration.
  const passwordHash = await hashPassword(password);
  let userId = await findUserId(pool, email);
  if (userId) {
    await query(pool, 'UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1', [userId, passwordHash]);
  } else {
    const inserted = await query(
      pool,
      'INSERT INTO users (email, password_hash, email_verified) VALUES ($1, $2, false) RETURNING id',
      [email, passwordHash]
    );
    userId = inserted.rows[0].id;
  }
  return userId;
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const action = argv[0];
  if (action !== 'provision' && action !== 'reset') {
    throw new Error('Usage: demo-account.js provision|reset');
  }
  const config = loadConfig(env);
  if (config.isProduction && env.DEMO_ALLOW_PRODUCTION !== 'yes') {
    throw new Error('Refusing to run against NODE_ENV=production without DEMO_ALLOW_PRODUCTION=yes');
  }
  const email = String(env.DEMO_EMAIL || '').trim().toLowerCase();
  if (!email || !config.demoAccountEmails.includes(email)) {
    throw new Error('DEMO_EMAIL must be set and listed in DEMO_ACCOUNT_EMAILS');
  }
  requireDatabaseUrl(config);
  const pool = createPool(config);
  try {
    let userId;
    if (action === 'provision') {
      userId = await provision(pool, email, env.DEMO_PASSWORD);
    } else {
      userId = await findUserId(pool, email);
      if (!userId) throw new Error('Demo account not found; run provision first');
    }
    const { sessionsRevoked } = await resetDemoAccount(pool, userId);
    console.log(`demo ${action}: ok (sessions revoked: ${sessionsRevoked})`);
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`demo-account: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { main };
