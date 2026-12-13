'use strict';

/**
 * INTEGRATION TEST — requires DATABASE_URL (skipped otherwise; not faked).
 * End-to-end least-privilege checks for the shared demo account over HTTP.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { loadConfig } = require('../src/config');
const { createPool, query, closePool } = require('../src/db');
const { applyMigrations } = require('../src/db/migrate');
const { createRequestListener } = require('../src/routes');
const { main: demoAccount } = require('../scripts/demo-account');

const stamp = Date.now();
const DEMO_EMAIL = `demo-${stamp}@example.com`;
const DEMO_PASSWORD = 'demo-password-for-tests';
const env = {
  ...process.env,
  NODE_ENV: 'test',
  ACCESS_TOKEN_SECRET: process.env.ACCESS_TOKEN_SECRET || 'test-access-secret-at-least-32-chars-long',
  REFRESH_TOKEN_SECRET: process.env.REFRESH_TOKEN_SECRET || 'test-refresh-secret-at-least-32-chars-long',
  AUTH_RATE_LIMIT_MAX: '1000',
  DEMO_ACCOUNT_EMAILS: DEMO_EMAIL,
  DEMO_MAX_SESSIONS: '3',
  DEMO_EMAIL,
  DEMO_PASSWORD
};
const config = loadConfig(env);
const integration = config.databaseUrl ? test : test.skip;

async function json(base, method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

integration('INTEGRATION: demo account is least-privilege and isolated', async () => {
  const pool = createPool(config);
  const server = http.createServer(createRequestListener(config));
  try {
    await applyMigrations({ config, pool, logger: { log() {} } });
    const log = console.log;
    console.log = () => {};
    try {
      await demoAccount(['provision'], env);
    } finally {
      console.log = log;
    }

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    // A regular player with private data.
    const player = await json(base, 'POST', '/auth/register', {
      body: { email: `player-${stamp}@example.com`, password: 'player-password-1' }
    });
    assert.equal(player.status, 201);
    const playerToken = player.body.accessToken;
    assert.equal(
      (await json(base, 'PUT', '/me/progress', { token: playerToken, body: { xp: 777, notes: { m1: 'private player note' } } })).status,
      200
    );

    // POSITIVE: demo can sign in, read, and play.
    const demo = await json(base, 'POST', '/auth/login', { body: { email: DEMO_EMAIL, password: DEMO_PASSWORD } });
    assert.equal(demo.status, 200);
    const demoToken = demo.body.accessToken;
    assert.equal((await json(base, 'GET', '/auth/me', { token: demoToken })).status, 200);
    const profile = await json(base, 'GET', '/me/profile', { token: demoToken });
    assert.equal(profile.status, 200);
    assert.equal(profile.body.profile.name, 'Demo Agent');
    const save = await json(base, 'PUT', '/me/progress', {
      token: demoToken,
      body: { xp: 50, notes: { m1: 'text left for the next visitor' } }
    });
    assert.equal(save.status, 200);

    // NEGATIVE: free text is not stored for the shared account.
    const progress = await json(base, 'GET', '/me/progress', { token: demoToken });
    assert.equal(progress.status, 200);
    assert.equal(progress.body.progress.xp, 50);
    assert.deepEqual(progress.body.progress.notes || {}, {});

    // NEGATIVE: profile is read-only for demo.
    const deface = await json(base, 'PUT', '/me/profile', { token: demoToken, body: { name: 'Defaced' } });
    assert.equal(deface.status, 403);
    assert.equal((await json(base, 'GET', '/me/profile', { token: demoToken })).body.profile.name, 'Demo Agent');

    // NEGATIVE: demo never sees the player's data, even if it names the player's id.
    const playerId = player.body.user.id;
    const spoof = await json(base, 'GET', `/me/progress?user_id=${playerId}`, { token: demoToken });
    assert.equal(spoof.body.progress.xp, 50);
    assert.doesNotMatch(JSON.stringify(spoof.body), /private player note/);

    // POSITIVE: the player is unaffected by the demo policy.
    assert.equal((await json(base, 'PUT', '/me/profile', { token: playerToken, body: { name: 'Player One' } })).status, 200);
    const playerProgress = await json(base, 'GET', '/me/progress', { token: playerToken });
    assert.equal(playerProgress.body.progress.notes.m1, 'private player note');

    // Session cap: only the newest DEMO_MAX_SESSIONS (3) sign-ins stay active.
    for (let i = 0; i < 4; i += 1) {
      assert.equal((await json(base, 'POST', '/auth/login', { body: { email: DEMO_EMAIL, password: DEMO_PASSWORD } })).status, 200);
    }
    const demoId = demo.body.user.id;
    const active = await query(pool, 'SELECT count(*)::int AS n FROM sessions WHERE user_id = $1 AND revoked_at IS NULL', [demoId]);
    assert.equal(active.rows[0].n, 3);
    // The first visitor's refresh token was pruned and no longer works.
    assert.equal((await json(base, 'POST', '/auth/refresh', { body: { refreshToken: demo.body.refreshToken } })).status, 401);

    // Reset path: baseline restored and every demo session ended.
    const log2 = console.log;
    console.log = () => {};
    try {
      await demoAccount(['reset'], env);
    } finally {
      console.log = log2;
    }
    const after = await query(pool, 'SELECT progress FROM user_progress WHERE user_id = $1', [demoId]);
    assert.deepEqual(after.rows[0].progress, {});
    const stillActive = await query(pool, 'SELECT count(*)::int AS n FROM sessions WHERE user_id = $1 AND revoked_at IS NULL', [demoId]);
    assert.equal(stillActive.rows[0].n, 0);

    // NEGATIVE: the operator script refuses accounts outside the demo allowlist and production by default.
    await assert.rejects(() => demoAccount(['reset'], { ...env, DEMO_EMAIL: `player-${stamp}@example.com` }), /DEMO_ACCOUNT_EMAILS/);
    await assert.rejects(() => demoAccount(['reset'], { ...env, NODE_ENV: 'production' }), /production/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
    await closePool();
  }
});
