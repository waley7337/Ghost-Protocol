'use strict';

/**
 * END-TO-END INTEGRATION TEST — requires DATABASE_URL
 *
 * Drives the real HTTP API (createRequestListener on a loopback port) against
 * real PostgreSQL through the complete authentication lifecycle:
 *
 *   email:  register → login → /auth/me → refresh rotation → reuse detection
 *           (family revoked) → logout → refresh after logout → session expiry
 *           → access-token expiry
 *   Google, web path:     GET /auth/google (PKCE) → callback (mock Google)
 *                          → fragment → exchange with verifier → /auth/me
 *                          → refresh → logout
 *   Google, desktop path: the Electron main-process flow manager and redeemer
 *                          (electron/security.cjs) against the same live API,
 *                          including an unsolicited callback being dropped.
 *
 * Google is replaced by a local RSA key set and a fake token endpoint; no
 * real Google account or network access is used. Skipped without DATABASE_URL.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { generateKeyPair, exportJWK, SignJWT, createLocalJWKSet } = require('jose');
const { loadConfig } = require('../src/config');
const { createPool, query } = require('../src/db');
const { applyMigrations } = require('../src/db/migrate');
const { createRequestListener } = require('../src/routes');
const desktop = require(path.join(__dirname, '..', '..', 'electron', 'security.cjs'));

const baseEnv = {
  ...process.env,
  NODE_ENV: 'test',
  ACCESS_TOKEN_SECRET: 'e2e-access-secret-at-least-32-characters',
  REFRESH_TOKEN_SECRET: 'e2e-refresh-secret-at-least-32-characters',
  FRONTEND_URL: 'https://web.e2e.test',
  API_PUBLIC_URL: 'https://api.e2e.test',
  GOOGLE_CLIENT_ID: 'e2e-client.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'e2e-not-a-real-secret',
  AUTH_RATE_LIMIT_MAX: '10000'
};
const hasDatabase = Boolean(loadConfig(baseEnv).databaseUrl);
const integration = hasDatabase ? test : test.skip;

const WEB_RETURN = 'https://web.e2e.test/';

async function startApi(env = {}) {
  const config = loadConfig({ ...baseEnv, ...env });
  const pool = createPool(config);
  await applyMigrations({ config, pool, logger: { log() {} } });

  // Mock Google: local signing key + token endpoint returning an ID token
  // whose nonce is copied from the signed state of the latest authorize URL.
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'e2e', use: 'sig' };
  const google = { identity: null, nonce: null };
  const fetchImpl = async (url) => {
    assert.equal(url, 'https://oauth2.googleapis.com/token');
    const idToken = await new SignJWT({ email: google.identity.email, email_verified: true, nonce: google.nonce })
      .setProtectedHeader({ alg: 'RS256', kid: 'e2e' })
      .setIssuer('https://accounts.google.com')
      .setAudience(config.googleClientId)
      .setSubject(google.identity.sub)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
    return { ok: true, async json() { return { id_token: idToken }; } };
  };

  const server = http.createServer(
    createRequestListener(config, {
      getPool: () => pool,
      checkDb: async () => true,
      fetchImpl,
      googleJwks: createLocalJWKSet({ keys: [jwk] })
    })
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function call(method, pathname, { body, token, headers = {} } = {}) {
    const response = await fetch(`${base}${pathname}`, {
      method,
      redirect: 'manual',
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers
      },
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, json, location: response.headers.get('location') };
  }

  /** Simulates the user's browser at Google: authorize URL → API callback. */
  async function googleRoundTrip(startPath, identity) {
    const start = await call('GET', startPath);
    assert.equal(start.status, 302, JSON.stringify(start.json));
    const authorize = new URL(start.location);
    assert.equal(authorize.origin, 'https://accounts.google.com');
    const state = authorize.searchParams.get('state');
    google.identity = identity;
    google.nonce = authorize.searchParams.get('nonce');
    const callback = await call(
      'GET',
      `/auth/google/callback?code=mock-google-code&state=${encodeURIComponent(state)}`
    );
    assert.equal(callback.status, 302);
    return callback.location;
  }

  async function close() {
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
  }

  return { config, pool, base, call, googleRoundTrip, close };
}

function unique(prefix) {
  return `${prefix}-${crypto.randomBytes(5).toString('hex')}`;
}

integration('E2E email lifecycle: register, login, me, rotation, reuse detection, logout, expiry', async () => {
  const api = await startApi();
  try {
    const email = `${unique('life')}@example.com`;
    const password = 'Correct-Horse-Battery-9';

    const registered = await api.call('POST', '/auth/register', { body: { email, password } });
    assert.equal(registered.status, 201);
    assert.ok(registered.json.accessToken && registered.json.refreshToken);

    const login = await api.call('POST', '/auth/login', { body: { email, password } });
    assert.equal(login.status, 200);
    const wrong = await api.call('POST', '/auth/login', { body: { email, password: 'wrong-password-1' } });
    assert.equal(wrong.status, 401);

    const me = await api.call('GET', '/auth/me', { token: login.json.accessToken });
    assert.equal(me.status, 200);
    assert.equal(me.json.user.email, email);
    assert.equal((await api.call('GET', '/auth/me')).status, 401);

    // Rotation: each refresh returns a new refresh token.
    const r1 = await api.call('POST', '/auth/refresh', { body: { refreshToken: login.json.refreshToken } });
    assert.equal(r1.status, 200);
    assert.notEqual(r1.json.refreshToken, login.json.refreshToken);
    const r2 = await api.call('POST', '/auth/refresh', { body: { refreshToken: r1.json.refreshToken } });
    assert.equal(r2.status, 200);

    // Reuse detection: replaying a retired token revokes the whole family,
    // including the newest token.
    const replay = await api.call('POST', '/auth/refresh', { body: { refreshToken: login.json.refreshToken } });
    assert.equal(replay.status, 401);
    const afterReuse = await api.call('POST', '/auth/refresh', { body: { refreshToken: r2.json.refreshToken } });
    assert.equal(afterReuse.status, 401);

    // A separate login (separate family) is unaffected; logout ends it.
    const second = await api.call('POST', '/auth/login', { body: { email, password } });
    assert.equal(second.status, 200);
    const out = await api.call('POST', '/auth/logout', { body: { refreshToken: second.json.refreshToken } });
    assert.equal(out.status, 200);
    const afterLogout = await api.call('POST', '/auth/refresh', { body: { refreshToken: second.json.refreshToken } });
    assert.equal(afterLogout.status, 401);

    // Session expiry: an expired refresh session cannot be refreshed.
    const third = await api.call('POST', '/auth/login', { body: { email, password } });
    await query(api.pool, `UPDATE sessions
       SET created_at = now() - interval '31 days', expires_at = now() - interval '1 second'
       WHERE id = $1`, [
      third.json.session.id
    ]);
    const expired = await api.call('POST', '/auth/refresh', { body: { refreshToken: third.json.refreshToken } });
    assert.equal(expired.status, 401);
  } finally {
    await api.close();
  }
});

integration('E2E access-token expiry: a token past its lifetime is rejected', async () => {
  const api = await startApi({ ACCESS_TOKEN_TTL_SECONDS: '1' });
  try {
    const email = `${unique('ttl')}@example.com`;
    const registered = await api.call('POST', '/auth/register', {
      body: { email, password: 'Correct-Horse-Battery-9' }
    });
    assert.equal(registered.status, 201);
    assert.equal((await api.call('GET', '/auth/me', { token: registered.json.accessToken })).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    assert.equal((await api.call('GET', '/auth/me', { token: registered.json.accessToken })).status, 401);
    // The refresh token still renews the session.
    const renewed = await api.call('POST', '/auth/refresh', { body: { refreshToken: registered.json.refreshToken } });
    assert.equal(renewed.status, 200);
    assert.equal((await api.call('GET', '/auth/me', { token: renewed.json.accessToken })).status, 200);
  } finally {
    await api.close();
  }
});

integration('E2E Google web: PKCE start, mock Google, fragment, exchange with verifier, refresh, logout', async () => {
  const api = await startApi();
  try {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const clientState = crypto.randomBytes(16).toString('base64url');
    const identity = { sub: unique('gsub'), email: `${unique('gweb')}@example.com` };

    // Without PKCE the flow cannot start.
    const bare = await api.call('GET', `/auth/google?return_to=${encodeURIComponent(WEB_RETURN)}`);
    assert.equal(bare.status, 400);

    const redirect = await api.googleRoundTrip(
      `/auth/google?return_to=${encodeURIComponent(WEB_RETURN)}&code_challenge=${challenge}&code_challenge_method=S256&client_state=${clientState}`,
      identity
    );
    const back = new URL(redirect);
    assert.equal(`${back.origin}${back.pathname}`, WEB_RETURN);
    assert.equal(back.search, '');
    const fragment = new URLSearchParams(back.hash.slice(1));
    assert.equal(fragment.get('state'), clientState);
    const exchangeCode = fragment.get('google_exchange');
    assert.ok(exchangeCode);

    // No session exists until the code is redeemed with the verifier (GP-01).
    const user = await query(api.pool, 'SELECT id FROM users WHERE google_sub = $1', [identity.sub]);
    const sessionsBefore = await query(api.pool, 'SELECT count(*)::int AS n FROM sessions WHERE user_id = $1', [
      user.rows[0].id
    ]);
    assert.equal(sessionsBefore.rows[0].n, 0);

    const exchanged = await api.call('POST', '/auth/google/exchange', {
      body: { exchangeCode, codeVerifier: verifier },
      headers: { origin: 'https://web.e2e.test' }
    });
    assert.equal(exchanged.status, 200, JSON.stringify(exchanged.json));
    assert.equal(exchanged.json.user.email, identity.email);
    const replay = await api.call('POST', '/auth/google/exchange', { body: { exchangeCode, codeVerifier: verifier } });
    assert.equal(replay.status, 400);

    const me = await api.call('GET', '/auth/me', { token: exchanged.json.accessToken });
    assert.equal(me.status, 200);
    const refreshed = await api.call('POST', '/auth/refresh', { body: { refreshToken: exchanged.json.refreshToken } });
    assert.equal(refreshed.status, 200);
    const out = await api.call('POST', '/auth/logout', { body: { refreshToken: refreshed.json.refreshToken } });
    assert.equal(out.status, 200);
    assert.equal(
      (await api.call('POST', '/auth/refresh', { body: { refreshToken: refreshed.json.refreshToken } })).status,
      401
    );

    // Second sign-in with the same Google identity reuses the account.
    const again = await query(api.pool, 'SELECT count(*)::int AS n FROM users WHERE google_sub = $1', [identity.sub]);
    assert.equal(again.rows[0].n, 1);
  } finally {
    await api.close();
  }
});

integration('E2E Google desktop: main-process flow manager and redeemer against the live API', async () => {
  const api = await startApi();
  try {
    const flows = desktop.createGoogleSignInFlows();
    const { codeChallenge, clientState } = flows.begin();
    const startUrl = new URL(desktop.buildGoogleStartUrl(api.base, { codeChallenge, clientState }));
    assert.equal(desktop.isAllowedOAuthStartUrl(startUrl.toString(), api.base), true);

    const identity = { sub: unique('gsub'), email: `${unique('gdesk')}@example.com` };
    const callbackUrl = await api.googleRoundTrip(`${startUrl.pathname}${startUrl.search}`, identity);
    assert.match(callbackUrl, /^ghost-protocol:\/\/auth\/callback#/);

    // An attacker's code delivered by link (session fixation) is dropped by main.
    const attackerFlows = desktop.createGoogleSignInFlows();
    const attackerStart = attackerFlows.begin();
    const attackerCallback = await api.googleRoundTrip(
      `/auth/google?platform=electron&code_challenge=${attackerStart.codeChallenge}&code_challenge_method=S256&client_state=${attackerStart.clientState}`,
      { sub: unique('attacker'), email: `${unique('attacker')}@example.com` }
    );
    assert.equal(flows.accept(attackerCallback), null);
    // Even if a victim app somehow redeemed it, its verifier would not match.
    const stolen = new URLSearchParams(new URL(attackerCallback).hash.slice(1)).get('google_exchange');

    const accepted = flows.accept(callbackUrl);
    assert.equal(accepted.kind, 'exchange');
    const result = await desktop.redeemGoogleExchange({
      apiBaseUrl: api.base,
      exchangeCode: accepted.exchangeCode,
      codeVerifier: accepted.codeVerifier
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(Object.keys(result.bundle).sort(), ['accessToken', 'refreshToken', 'user']);
    assert.equal(result.bundle.user.email, identity.email);

    const crossClient = await desktop.redeemGoogleExchange({
      apiBaseUrl: api.base,
      exchangeCode: stolen,
      codeVerifier: accepted.codeVerifier
    });
    assert.deepEqual(crossClient, { ok: false, code: 'invalid_exchange_code' });

    // Same callback delivered twice (e.g. second-instance + open-url): dropped.
    assert.equal(flows.accept(callbackUrl), null);

    const me = await api.call('GET', '/auth/me', { token: result.bundle.accessToken });
    assert.equal(me.status, 200);
    const refreshed = await api.call('POST', '/auth/refresh', { body: { refreshToken: result.bundle.refreshToken } });
    assert.equal(refreshed.status, 200);
    assert.equal(
      (await api.call('POST', '/auth/refresh', { body: { refreshToken: result.bundle.refreshToken } })).status,
      401,
      'reuse of the pre-rotation desktop token is detected'
    );
  } finally {
    await api.close();
  }
});
