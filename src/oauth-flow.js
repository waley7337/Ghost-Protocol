/**
 * GP-02: browser side of Google sign-in (RFC 7636 S256 + client-held state).
 *
 * Before redirecting to the API, the tab stores { verifier, clientState } in
 * sessionStorage (per tab, survives the round trip through Google; it is a
 * one-time PKCE secret, not a session token, and it is removed on return).
 * On return, a hand-off code is redeemed only if this tab started a flow, the
 * returned `state` matches and the flow is not older than GOOGLE_FLOW_TTL_MS.
 * Otherwise the fragment is discarded without calling the API, which blocks
 * login CSRF / session fixation by a link carrying someone else's code.
 *
 * The desktop app does not use this module: its main process holds the
 * verifier (electron/security.cjs createGoogleSignInFlows).
 */

export const GOOGLE_FLOW_STORAGE_KEY = 'ghost.googleSignInFlow';
export const GOOGLE_FLOW_TTL_MS = 10 * 60 * 1000;

function base64url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function s256(verifier, cryptoImpl = globalThis.crypto) {
  const digest = await cryptoImpl.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

/** New flow: 32-byte verifier (43 chars), its S256 challenge, 16-byte state. */
export async function createGoogleFlow(cryptoImpl = globalThis.crypto) {
  const verifier = base64url(cryptoImpl.getRandomValues(new Uint8Array(32)));
  const clientState = base64url(cryptoImpl.getRandomValues(new Uint8Array(16)));
  const codeChallenge = await s256(verifier, cryptoImpl);
  return { verifier, clientState, codeChallenge };
}

export function saveGoogleFlow(storage, { verifier, clientState }, now = Date.now()) {
  storage.setItem(GOOGLE_FLOW_STORAGE_KEY, JSON.stringify({ verifier, clientState, startedAt: now }));
}

function takeStoredFlow(storage) {
  let raw = null;
  try {
    raw = storage?.getItem(GOOGLE_FLOW_STORAGE_KEY) ?? null;
    storage?.removeItem(GOOGLE_FLOW_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (
      typeof parsed?.verifier === 'string' &&
      typeof parsed?.clientState === 'string' &&
      typeof parsed?.startedAt === 'number'
    ) {
      return parsed;
    }
  } catch {
    // fall through
  }
  return null;
}

/**
 * Decide what to do with a Google callback in this tab. The stored flow is
 * always removed (single use).
 * Returns one of:
 *   { action: 'none' }                                  no callback params
 *   { action: 'reject' }                                unsolicited, mismatched or expired
 *   { action: 'error', errorCode }                      Google/API error for this tab's flow
 *   { action: 'exchange', exchangeCode, codeVerifier }  redeem with the verifier
 */
export function resolveGoogleReturn(storage, { exchangeCode, errorCode, state } = {}, now = Date.now()) {
  if (!exchangeCode && !errorCode) return { action: 'none' };
  const flow = takeStoredFlow(storage);
  if (!flow) return { action: 'reject' };
  if (now - flow.startedAt > GOOGLE_FLOW_TTL_MS || now < flow.startedAt) return { action: 'reject' };
  if (typeof state !== 'string' || state !== flow.clientState) return { action: 'reject' };
  if (errorCode) return { action: 'error', errorCode };
  return { action: 'exchange', exchangeCode, codeVerifier: flow.verifier };
}
