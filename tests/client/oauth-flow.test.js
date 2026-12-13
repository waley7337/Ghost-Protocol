/**
 * UNIT tests for the browser side of Google sign-in (GP-02): PKCE S256
 * generation, per-tab flow storage and the return decision that blocks
 * unsolicited or mismatched callbacks before any API call.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GOOGLE_FLOW_STORAGE_KEY,
  GOOGLE_FLOW_TTL_MS,
  createGoogleFlow,
  saveGoogleFlow,
  resolveGoogleReturn,
  s256
} from '../../src/oauth-flow.js';
import { createApiClient } from '../../src/api.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function memorySessionStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _map: map
  };
}

test('GP-02 web: createGoogleFlow yields an RFC 7636 verifier and its S256 challenge', async () => {
  const flow = await createGoogleFlow();
  assert.match(flow.verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.match(flow.codeChallenge, /^[A-Za-z0-9_-]{43}$/);
  assert.match(flow.clientState, /^[A-Za-z0-9_-]{22}$/);
  const expected = crypto.createHash('sha256').update(flow.verifier).digest('base64url');
  assert.equal(flow.codeChallenge, expected);
  // Independent check against Node's crypto for a fixed verifier.
  const fixed = 'A'.repeat(43);
  assert.equal(await s256(fixed), crypto.createHash('sha256').update(fixed).digest('base64url'));
  const other = await createGoogleFlow();
  assert.notEqual(other.verifier, flow.verifier);
  assert.notEqual(other.clientState, flow.clientState);
});

test('GP-02 web: matching return redeems with the stored verifier exactly once', async () => {
  const storage = memorySessionStorage();
  const flow = await createGoogleFlow();
  saveGoogleFlow(storage, flow, 1_000);
  const decision = resolveGoogleReturn(storage, { exchangeCode: 'code-1', state: flow.clientState }, 2_000);
  assert.deepEqual(decision, { action: 'exchange', exchangeCode: 'code-1', codeVerifier: flow.verifier });
  assert.equal(storage._map.has(GOOGLE_FLOW_STORAGE_KEY), false);
  // Replay of the same fragment in the same tab is rejected.
  assert.deepEqual(resolveGoogleReturn(storage, { exchangeCode: 'code-1', state: flow.clientState }, 2_500), {
    action: 'reject'
  });
});

test('GP-02 web: unsolicited, mismatched or expired callbacks are rejected without an exchange', async () => {
  const flow = await createGoogleFlow();
  // Attack C: victim never started a flow in this tab.
  assert.deepEqual(resolveGoogleReturn(memorySessionStorage(), { exchangeCode: 'attacker', state: 'x'.repeat(22) }), {
    action: 'reject'
  });
  const cases = [
    [{ exchangeCode: 'attacker', state: 'y'.repeat(22) }, 2_000],
    [{ exchangeCode: 'attacker' }, 2_000],
    [{ exchangeCode: 'late', state: flow.clientState }, 1_000 + GOOGLE_FLOW_TTL_MS + 1],
    [{ exchangeCode: 'clock', state: flow.clientState }, 500]
  ];
  for (const [params, now] of cases) {
    const storage = memorySessionStorage();
    saveGoogleFlow(storage, flow, 1_000);
    assert.deepEqual(resolveGoogleReturn(storage, params, now), { action: 'reject' }, JSON.stringify(params));
    assert.equal(storage._map.has(GOOGLE_FLOW_STORAGE_KEY), false, 'flow removed after any return');
  }
  const corrupt = memorySessionStorage();
  corrupt.setItem(GOOGLE_FLOW_STORAGE_KEY, '{not json');
  assert.deepEqual(resolveGoogleReturn(corrupt, { exchangeCode: 'c', state: flow.clientState }), { action: 'reject' });
  assert.deepEqual(resolveGoogleReturn(null, { exchangeCode: 'c', state: flow.clientState }), { action: 'reject' });
  assert.deepEqual(resolveGoogleReturn(memorySessionStorage(), {}), { action: 'none' });
});

test('GP-02 web: error for this tab\'s own flow is shown; error with foreign state is rejected', async () => {
  const flow = await createGoogleFlow();
  const storage = memorySessionStorage();
  saveGoogleFlow(storage, flow, 1_000);
  assert.deepEqual(resolveGoogleReturn(storage, { errorCode: 'google_cancelled', state: flow.clientState }, 2_000), {
    action: 'error',
    errorCode: 'google_cancelled'
  });
  const other = memorySessionStorage();
  saveGoogleFlow(other, flow, 1_000);
  assert.deepEqual(resolveGoogleReturn(other, { errorCode: 'google_cancelled', state: 'z'.repeat(22) }, 2_000), {
    action: 'reject'
  });
});

test('GP-02 web: api sends the verifier on exchange and PKCE params on start', async () => {
  const bodies = [];
  const client = createApiClient({
    baseUrl: 'http://api.test',
    storage: { async getRefreshToken() { return null; }, async setRefreshToken() {}, async clearRefreshToken() {} },
    fetchImpl: async (url, init) => {
      bodies.push({ url, body: JSON.parse(init.body) });
      return new Response(
        JSON.stringify({ accessToken: 'a', refreshToken: 'r', user: { id: 'u', email: 'u@example.com' } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
  });
  await client.exchangeGoogle('code-x', 'v'.repeat(43));
  assert.deepEqual(bodies[0].body, { exchangeCode: 'code-x', codeVerifier: 'v'.repeat(43) });
  assert.equal(client.getAccessToken(), 'a');

  const url = new URL(
    client.buildGoogleStartUrl({ returnTo: 'https://web.example/', codeChallenge: 'c'.repeat(43), clientState: 's'.repeat(22) })
  );
  assert.equal(url.pathname, '/auth/google');
  assert.equal(url.searchParams.get('code_challenge'), 'c'.repeat(43));
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('client_state'), 's'.repeat(22));
  assert.equal(url.searchParams.has('code_verifier'), false);
});

test('GP-02 desktop renderer: adoptSessionBundle sets the session; rejects incomplete bundles', async () => {
  const client = createApiClient({
    baseUrl: 'http://api.test',
    storage: { async getRefreshToken() { return null; }, async setRefreshToken() {}, async clearRefreshToken() {} },
    fetchImpl: async () => {
      throw new Error('desktop adoption must not call the API');
    }
  });
  await assert.rejects(() => client.adoptSessionBundle({ accessToken: 'a' }), (e) => e.code === 'invalid_exchange_payload');
  await client.adoptSessionBundle({ accessToken: 'a2', refreshToken: 'r2', user: { id: 'u2' } });
  assert.equal(client.getAccessToken(), 'a2');
  assert.equal(client.getUser().id, 'u2');
});

test('GP-02: src/auth.js routes every web return through resolveGoogleReturn and never exchanges without a verifier', () => {
  const auth = fs.readFileSync(path.join(root, 'src/auth.js'), 'utf8');
  assert.match(auth, /resolveGoogleReturn\(sessionStorageOrNull\(\)/);
  assert.match(auth, /api\.exchangeGoogle\(decision\.exchangeCode, decision\.codeVerifier\)/);
  assert.equal((auth.match(/api\.exchangeGoogle\(/g) || []).length, 1);
  assert.doesNotMatch(auth, /beginOAuth|onAuthCallback/);
  assert.match(auth, /startGoogleSignIn\(\)/);
  assert.match(auth, /onGoogleSignInResult/);
});
