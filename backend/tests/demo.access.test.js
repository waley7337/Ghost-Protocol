'use strict';

/**
 * Least-privilege demo account: unit tests (no database).
 * Database-backed end-to-end checks are in demo.access.integration.test.js.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { loadConfig, parseDemoEmails } = require('../src/config');
const { createRequestListener } = require('../src/routes');
const { createDemoPolicy } = require('../src/services/demo');
const { createRateLimiter } = require('../src/middleware/rateLimit');

function testConfig(extra = {}) {
  return loadConfig({
    NODE_ENV: 'test',
    PORT: '3000',
    DATABASE_URL: 'postgresql://example',
    ACCESS_TOKEN_SECRET: 'test-access-secret-at-least-32-chars-long',
    REFRESH_TOKEN_SECRET: 'test-refresh-secret-at-least-32-chars-long',
    AUTH_RATE_LIMIT_MAX: '1000',
    ...extra
  });
}

async function withServer(listener, fn) {
  const server = http.createServer(listener);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function fakeAuth(userId) {
  return async (req) => {
    req.auth = { userId, sessionId: 'session-1' };
    return true;
  };
}

test('DEMO_ACCOUNT_EMAILS is parsed, normalised and de-duplicated; empty means no demo accounts', () => {
  assert.deepEqual(parseDemoEmails(' Demo@Example.com, demo@example.com ,,not-an-email'), ['demo@example.com']);
  assert.deepEqual(parseDemoEmails(undefined), []);
  assert.deepEqual(testConfig().demoAccountEmails, []);
  assert.equal(testConfig().demoMaxSessions, 10);
  assert.equal(testConfig().demoWriteRateLimitMax, 60);
});

test('demo identity comes from server configuration and the database, never from the request', async () => {
  const queries = [];
  const pool = {
    async query(text, params) {
      queries.push(params[0]);
      return { rows: params[0] === 'demo-id' ? [{ email: 'demo@example.com' }] : [{ email: 'player@example.com' }] };
    }
  };
  const policy = createDemoPolicy({
    config: testConfig({ DEMO_ACCOUNT_EMAILS: 'demo@example.com' }),
    getPool: () => pool
  });
  assert.equal(await policy.isDemoUser('demo-id'), true);
  assert.equal(await policy.isDemoUser('player-id'), false);
  assert.equal(await policy.isDemoUser('demo-id'), true);
  assert.deepEqual(queries, ['demo-id', 'player-id'], 'second lookup is cached');

  const disabled = createDemoPolicy({ config: testConfig(), getPool: () => { throw new Error('no DB call expected'); } });
  assert.equal(await disabled.isDemoUser('demo-id'), false);
});

test('NEGATIVE: demo account cannot change the shared profile (403 demo_read_only, no DB write)', async () => {
  const listener = createRequestListener(testConfig(), {
    requireAuth: fakeAuth('demo-id'),
    isDemoUser: async (id) => id === 'demo-id',
    getPool: () => {
      throw new Error('profile write must not reach the database');
    }
  });
  await withServer(listener, async (base) => {
    const res = await fetch(`${base}/me/profile`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Defaced', avatar_url: 'https://evil.example/x.png' })
    });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.error?.code ?? body.code ?? body.error, 'demo_read_only');
  });
});

test('NEGATIVE: demo progress writes are rate limited per account', async () => {
  const limiter = createRateLimiter({ windowMs: 60_000, max: 2, keyPrefix: 'demo-write', message: 'slow down' });
  let writes = 0;
  const listener = createRequestListener(testConfig(), {
    requireAuth: fakeAuth('demo-id'),
    isDemoUser: async () => true,
    demoWriteLimit: limiter,
    getPool: () => ({
      async query() {
        writes += 1;
        return { rows: [{ progress: {}, updated_at: new Date().toISOString() }], rowCount: 1 };
      },
      async connect() {
        return { query: this.query, release() {} };
      }
    })
  });
  await withServer(listener, async (base) => {
    const statuses = [];
    for (let i = 0; i < 3; i += 1) {
      const res = await fetch(`${base}/me/progress`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ xp: 10 })
      });
      statuses.push(res.status);
      await res.text();
    }
    assert.equal(statuses[2], 429);
    assert.notEqual(statuses[0], 429);
  });
});

test('POSITIVE: a regular account is not affected by the demo policy', async () => {
  let profileWrites = 0;
  const listener = createRequestListener(testConfig({ DEMO_ACCOUNT_EMAILS: 'demo@example.com' }), {
    requireAuth: fakeAuth('player-id'),
    isDemoUser: async () => false,
    getPool: () => ({
      async query(text) {
        if (/profiles/i.test(text)) profileWrites += 1;
        return { rows: [{ user_id: 'player-id', name: 'Neo', avatar_url: null }], rowCount: 1 };
      }
    })
  });
  await withServer(listener, async (base) => {
    const res = await fetch(`${base}/me/profile`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Neo' })
    });
    assert.notEqual(res.status, 403);
    await res.text();
    assert.ok(profileWrites >= 1);
  });
});

test('NEGATIVE: no endpoint exists to change password or email, delete the account, or change a role', async () => {
  const listener = createRequestListener(testConfig(), {
    requireAuth: fakeAuth('demo-id'),
    isDemoUser: async () => true
  });
  const attempts = [
    ['POST', '/auth/password'],
    ['PUT', '/auth/password'],
    ['POST', '/auth/change-password'],
    ['POST', '/auth/reset-password'],
    ['PUT', '/me/email'],
    ['PATCH', '/me'],
    ['DELETE', '/me'],
    ['DELETE', '/me/account'],
    ['PUT', '/me/role'],
    ['GET', '/admin/users'],
    ['GET', '/users']
  ];
  await withServer(listener, async (base) => {
    for (const [method, path] of attempts) {
      const res = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
      assert.equal(res.status, 404, `${method} ${path} must not exist`);
      await res.text();
    }
  });
});
