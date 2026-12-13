/**
 * UNIT tests for desktop Google sign-in (GP-02): the main process keeps one
 * pending PKCE flow, accepts only its own callback once, and redeems the code
 * with the verifier without ever exposing it.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const security = require('../../electron/security.cjs');
const mainSource = fs.readFileSync(path.join(__dirname, '../../electron/main.cjs'), 'utf8');
const preloadSource = fs.readFileSync(path.join(__dirname, '../../electron/preload.cjs'), 'utf8');

function clock(start = 1_000) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

function callback(params) {
  return `ghost-protocol://auth/callback#${new URLSearchParams(params).toString()}`;
}

test('GP-02 desktop: begin returns only the S256 challenge and state', () => {
  const flows = security.createGoogleSignInFlows();
  const started = flows.begin();
  assert.deepEqual(Object.keys(started).sort(), ['clientState', 'codeChallenge']);
  assert.match(started.codeChallenge, /^[A-Za-z0-9_-]{43}$/);
  assert.match(started.clientState, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(flows.hasPending(), true);
});

test('GP-02 desktop: unsolicited callback (no pending flow) is dropped', () => {
  const flows = security.createGoogleSignInFlows();
  assert.equal(flows.accept(callback({ google_exchange: 'attacker', state: 'a'.repeat(22) })), null);
});

test('GP-02 desktop: wrong or missing state is dropped and does not cancel the real flow', () => {
  const flows = security.createGoogleSignInFlows();
  const { clientState, codeChallenge } = flows.begin();
  assert.equal(flows.accept(callback({ google_exchange: 'attacker', state: 'b'.repeat(22) })), null);
  assert.equal(flows.accept(callback({ google_exchange: 'attacker' })), null);
  assert.equal(flows.accept('ghost-protocol://evil/callback#state=' + clientState), null);
  assert.equal(flows.hasPending(), true);

  const accepted = flows.accept(callback({ google_exchange: 'real', state: clientState }));
  assert.equal(accepted.kind, 'exchange');
  assert.equal(accepted.exchangeCode, 'real');
  assert.equal(crypto.createHash('sha256').update(accepted.codeVerifier).digest('base64url'), codeChallenge);
  // Single use: the identical URL again is dropped.
  assert.equal(flows.accept(callback({ google_exchange: 'real', state: clientState })), null);
  assert.equal(flows.hasPending(), false);
});

test('GP-02 desktop: expired flow is dropped; a new click replaces the old flow', () => {
  const c = clock();
  const flows = security.createGoogleSignInFlows({ now: c.now });
  const first = flows.begin();
  c.advance(security.GOOGLE_FLOW_TTL_MS + 1);
  assert.equal(flows.accept(callback({ google_exchange: 'x', state: first.clientState })), null);
  assert.equal(flows.hasPending(), false);

  const a = flows.begin();
  const b = flows.begin();
  assert.equal(flows.accept(callback({ google_exchange: 'x', state: a.clientState })), null);
  assert.equal(flows.accept(callback({ google_exchange: 'x', state: b.clientState })).kind, 'exchange');
});

test('GP-02 desktop: error for the pending flow is reported with a sanitised code', () => {
  const flows = security.createGoogleSignInFlows();
  const s1 = flows.begin().clientState;
  assert.deepEqual(flows.accept(callback({ google_error: 'google_cancelled', state: s1 })), {
    kind: 'error',
    errorCode: 'google_cancelled'
  });
  const s2 = flows.begin().clientState;
  assert.deepEqual(flows.accept(callback({ google_error: '<script>', state: s2 })), {
    kind: 'error',
    errorCode: 'google_rejected'
  });
  const s3 = flows.begin().clientState;
  assert.deepEqual(flows.accept(callback({ state: s3 })), { kind: 'error', errorCode: 'invalid_exchange_code' });
});

test('GP-02 desktop: start URL is the configured API /auth/google with S256 params and no verifier', () => {
  const api = 'https://api.example.test';
  const url = new URL(security.buildGoogleStartUrl(api, { codeChallenge: 'c'.repeat(43), clientState: 's'.repeat(22) }));
  assert.equal(url.origin, api);
  assert.equal(url.pathname, '/auth/google');
  assert.equal(url.searchParams.get('platform'), 'electron');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(security.isAllowedOAuthStartUrl(url.toString(), api), true);
  assert.equal(url.searchParams.has('code_verifier'), false);
});

test('GP-02 desktop: redeemGoogleExchange posts code and verifier and returns only session fields', async () => {
  let seen;
  const ok = await security.redeemGoogleExchange({
    apiBaseUrl: 'https://api.example.test/',
    exchangeCode: 'code-1',
    codeVerifier: 'v'.repeat(43),
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return new Response(
        JSON.stringify({ accessToken: 'a', refreshToken: 'r', user: { id: 'u' }, session: { id: 's' }, extra: 'x' }),
        { status: 200 }
      );
    }
  });
  assert.equal(seen.url, 'https://api.example.test/auth/google/exchange');
  assert.equal(seen.init.method, 'POST');
  assert.deepEqual(JSON.parse(seen.init.body), { exchangeCode: 'code-1', codeVerifier: 'v'.repeat(43) });
  assert.deepEqual(ok, { ok: true, bundle: { accessToken: 'a', refreshToken: 'r', user: { id: 'u' } } });
  assert.doesNotMatch(JSON.stringify(ok), /vvvv/);

  const denied = await security.redeemGoogleExchange({
    apiBaseUrl: 'https://api.example.test',
    exchangeCode: 'c',
    codeVerifier: 'v'.repeat(43),
    fetchImpl: async () => new Response(JSON.stringify({ error: 'invalid_exchange_code' }), { status: 400 })
  });
  assert.deepEqual(denied, { ok: false, code: 'invalid_exchange_code' });

  const offline = await security.redeemGoogleExchange({
    apiBaseUrl: 'https://api.example.test',
    exchangeCode: 'c',
    codeVerifier: 'v'.repeat(43),
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    }
  });
  assert.deepEqual(offline, { ok: false, code: 'network_error' });

  const malformed = await security.redeemGoogleExchange({
    apiBaseUrl: 'https://api.example.test',
    exchangeCode: 'c',
    codeVerifier: 'v'.repeat(43),
    fetchImpl: async () => new Response(JSON.stringify({ accessToken: 'a' }), { status: 200 })
  });
  assert.deepEqual(malformed, { ok: false, code: 'invalid_exchange_payload' });
});

test('GP-02 desktop: main/preload wiring keeps the verifier in main and drops raw callback forwarding', () => {
  assert.doesNotMatch(mainSource, /'auth:callback'/);
  assert.doesNotMatch(mainSource, /'auth:open-oauth'/);
  assert.match(mainSource, /ipcMain\.handle\('auth:start-google'/);
  assert.match(mainSource, /if \(!isTrustedSender\(event\)\) throw new Error\('Unauthorized'\);\n    const \{ codeChallenge, clientState \} = googleFlows\.begin\(\)/);
  assert.match(mainSource, /googleFlows\.accept\(url\)/);
  assert.match(mainSource, /webContents\.send\('auth:google-result', result\)/);
  assert.doesNotMatch(mainSource, /send\([^)]*codeVerifier/);
  assert.doesNotMatch(preloadSource, /beginOAuth|onAuthCallback|auth:callback|codeVerifier/);
  assert.ok(security.IPC_CHANNEL_ALLOWLIST.includes('auth:start-google'));
  assert.ok(security.IPC_CHANNEL_ALLOWLIST.includes('auth:google-result'));
  assert.ok(!security.IPC_CHANNEL_ALLOWLIST.includes('auth:callback'));
  assert.deepEqual(
    [...security.PRELOAD_API_ALLOWLIST].sort(),
    ['apiBaseUrl', 'authSession', 'onGoogleSignInResult', 'startGoogleSignIn']
  );
});
