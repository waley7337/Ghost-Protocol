'use strict';

/**
 * INTEGRATION TEST — requires DATABASE_URL (GP-01)
 *
 * Google sign-in hand-off codes against real PostgreSQL: no token material at
 * rest, single use under concurrency, deletion on redemption, expiry clean-up,
 * and the migration 007 purge of rows written by earlier versions.
 * Skipped when DATABASE_URL is absent; never faked.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { loadConfig } = require('../src/config');
const { createPool, query } = require('../src/db');
const { applyMigrations } = require('../src/db/migrate');
const { createSession } = require('../src/services/sessions');
const {
  storeExchangeCode,
  consumeExchangeCode,
  hashExchangeCode
} = require('../src/services/googleOAuth');

const config = loadConfig({
  ...process.env,
  ACCESS_TOKEN_SECRET:
    process.env.ACCESS_TOKEN_SECRET || 'test-access-secret-at-least-32-chars-long',
  REFRESH_TOKEN_SECRET:
    process.env.REFRESH_TOKEN_SECRET || 'test-refresh-secret-at-least-32-chars-long'
});
const hasDatabase = Boolean(config.databaseUrl);
const integration = hasDatabase ? test : test.skip;

async function createGoogleUser(pool) {
  const suffix = crypto.randomBytes(6).toString('hex');
  const result = await query(
    pool,
    `INSERT INTO users (email, password_hash, email_verified, google_sub)
     VALUES ($1, NULL, TRUE, $2)
     RETURNING id`,
    [`gp01-${suffix}@example.com`, `sub-${suffix}`]
  );
  return result.rows[0].id;
}

function pkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function countSessions(pool, userId) {
  const result = await query(pool, 'SELECT count(*)::int AS n FROM sessions WHERE user_id = $1', [userId]);
  return result.rows[0].n;
}

integration('INTEGRATION GP-01: stored hand-off row holds no token material and is deleted on redemption', async () => {
  const pool = createPool(config);
  try {
    await applyMigrations({ config, pool, logger: { log() {} } });
    const userId = await createGoogleUser(pool);

    const pkce = pkcePair();
    const code = await storeExchangeCode(pool, { userId, codeChallenge: pkce.challenge });
    const stored = await query(
      pool,
      'SELECT code_hash, bundle_json, user_id FROM oauth_exchanges WHERE code_hash = $1',
      [hashExchangeCode(code)]
    );
    assert.equal(stored.rows.length, 1);
    assert.equal(stored.rows[0].bundle_json, null);
    assert.equal(stored.rows[0].user_id, userId);
    assert.notEqual(stored.rows[0].code_hash, code);
    assert.equal(await countSessions(pool, userId), 0, 'no session before redemption');

    const bundle = await consumeExchangeCode(pool, config, code, {
      codeVerifier: pkce.verifier,
      userAgent: 'gp01-test'
    });
    assert.ok(bundle.accessToken);
    assert.ok(bundle.refreshToken);
    assert.equal(bundle.user.id, userId);
    assert.equal(await countSessions(pool, userId), 1);

    const left = await query(pool, 'SELECT count(*)::int AS n FROM oauth_exchanges WHERE code_hash = $1', [
      hashExchangeCode(code)
    ]);
    assert.equal(left.rows[0].n, 0);

    await assert.rejects(
      () => consumeExchangeCode(pool, config, code, { codeVerifier: pkce.verifier }),
      (error) => error.code === 'invalid_exchange_code'
    );
    assert.equal(await countSessions(pool, userId), 1);
  } finally {
    await pool.end();
  }
});

integration('INTEGRATION GP-01: concurrent redemptions of one code create exactly one session', async () => {
  const pool = createPool(config);
  try {
    await applyMigrations({ config, pool, logger: { log() {} } });
    const userId = await createGoogleUser(pool);
    const pkce = pkcePair();
    const code = await storeExchangeCode(pool, { userId, codeChallenge: pkce.challenge });

    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => consumeExchangeCode(pool, config, code, { codeVerifier: pkce.verifier }))
    );
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 7);
    for (const r of rejected) assert.equal(r.reason.code, 'invalid_exchange_code');
    assert.equal(await countSessions(pool, userId), 1);
  } finally {
    await pool.end();
  }
});

integration('INTEGRATION GP-01: expired code is rejected; old rows are removed by the next insert', async () => {
  const pool = createPool(config);
  try {
    await applyMigrations({ config, pool, logger: { log() {} } });
    const userId = await createGoogleUser(pool);

    const expired = await storeExchangeCode(pool, { userId });
    await query(
      pool,
      `UPDATE oauth_exchanges SET expires_at = now() - interval '10 minutes' WHERE code_hash = $1`,
      [hashExchangeCode(expired)]
    );
    await assert.rejects(
      () => consumeExchangeCode(pool, config, expired),
      (error) => error.code === 'invalid_exchange_code'
    );
    assert.equal(await countSessions(pool, userId), 0);

    await storeExchangeCode(pool, { userId });
    const left = await query(pool, 'SELECT count(*)::int AS n FROM oauth_exchanges WHERE code_hash = $1', [
      hashExchangeCode(expired)
    ]);
    assert.equal(left.rows[0].n, 0);
  } finally {
    await pool.end();
  }
});

integration('INTEGRATION GP-01: deleting the user deletes its pending hand-off rows', async () => {
  const pool = createPool(config);
  try {
    await applyMigrations({ config, pool, logger: { log() {} } });
    const userId = await createGoogleUser(pool);
    const code = await storeExchangeCode(pool, { userId });
    await query(pool, 'DELETE FROM users WHERE id = $1', [userId]);
    const left = await query(pool, 'SELECT count(*)::int AS n FROM oauth_exchanges WHERE code_hash = $1', [
      hashExchangeCode(code)
    ]);
    assert.equal(left.rows[0].n, 0);
  } finally {
    await pool.end();
  }
});

integration('INTEGRATION GP-01: migration 007 revokes families whose tokens were stored and purges old rows', async () => {
  // Run migrations 001-006 into an isolated schema, write a legacy plain-text
  // bundle the way the previous version did, then apply 007.
  const schema = `gp01_${crypto.randomBytes(4).toString('hex')}`;
  const admin = createPool(config);
  const migrationsDir = path.join(__dirname, '..', 'migrations');
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp01-legacy-'));
  const all = fs.readdirSync(migrationsDir).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
  for (const f of all.filter((name) => name < '007')) {
    fs.copyFileSync(path.join(migrationsDir, f), path.join(legacyDir, f));
  }
  await admin.query(`CREATE SCHEMA ${schema}`);
  const scoped = new Pool({ connectionString: config.databaseUrl, options: `-c search_path=${schema},public` });
  try {
    await applyMigrations({ config, pool: scoped, migrationsDir: legacyDir, logger: { log() {} } });

    const user = await scoped.query(
      `INSERT INTO users (email, password_hash, email_verified, google_sub)
       VALUES ('legacy@example.com', NULL, TRUE, 'sub-legacy') RETURNING id`
    );
    const userId = user.rows[0].id;
    const leaked = await createSession(scoped, config, { userId });
    const untouched = await createSession(scoped, config, { userId });
    await scoped.query(
      `INSERT INTO oauth_exchanges (code_hash, bundle_json, expires_at, consumed_at)
       VALUES ($1, $2, now() - interval '1 day', now() - interval '1 day')`,
      [
        'legacy-hash',
        JSON.stringify({
          accessToken: 'legacy-access',
          refreshToken: leaked.refreshToken,
          session: { id: leaked.session.id, expiresAt: leaked.session.expires_at },
          user: { id: userId }
        })
      ]
    );

    const applied = await applyMigrations({ config, pool: scoped, migrationsDir, logger: { log() {} } });
    assert.deepEqual(applied.newlyApplied, ['007_oauth_exchanges_without_tokens.sql', '008_oauth_exchange_pkce.sql']);

    const rows = await scoped.query('SELECT count(*)::int AS n FROM oauth_exchanges');
    assert.equal(rows.rows[0].n, 0, 'legacy plain-text rows purged');

    const sessions = await scoped.query('SELECT id, revoked_at FROM sessions WHERE user_id = $1', [userId]);
    const byId = new Map(sessions.rows.map((r) => [r.id, r.revoked_at]));
    assert.ok(byId.get(leaked.session.id), 'family whose token was stored is revoked');
    assert.equal(byId.get(untouched.session.id), null, 'other sessions untouched');

    const columns = await scoped.query(
      `SELECT column_name, is_nullable FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'oauth_exchanges'`,
      [schema]
    );
    const nullable = Object.fromEntries(columns.rows.map((r) => [r.column_name, r.is_nullable]));
    assert.equal(nullable.bundle_json, 'YES');
    assert.ok('user_id' in nullable);
    assert.ok('created_at' in nullable);
  } finally {
    await scoped.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
    fs.rmSync(legacyDir, { recursive: true, force: true });
  }
});

integration('INTEGRATION GP-02: code bound to one verifier cannot be redeemed with another, and is burned', async () => {
  const pool = createPool(config);
  try {
    await applyMigrations({ config, pool, logger: { log() {} } });
    const userId = await createGoogleUser(pool);
    const owner = pkcePair();
    const other = pkcePair();
    const code = await storeExchangeCode(pool, { userId, codeChallenge: owner.challenge });
    const stored = await query(pool, 'SELECT code_challenge FROM oauth_exchanges WHERE code_hash = $1', [
      hashExchangeCode(code)
    ]);
    assert.equal(stored.rows[0].code_challenge, owner.challenge);

    await assert.rejects(
      () => consumeExchangeCode(pool, config, code, { codeVerifier: other.verifier }),
      (error) => error.code === 'invalid_exchange_code'
    );
    await assert.rejects(
      () => consumeExchangeCode(pool, config, code, { codeVerifier: owner.verifier }),
      (error) => error.code === 'invalid_exchange_code'
    );
    assert.equal(await countSessions(pool, userId), 0);
  } finally {
    await pool.end();
  }
});
