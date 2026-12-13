-- 007_oauth_exchanges_without_tokens.sql (GP-01)
--
-- Google sign-in hand-off codes no longer carry tokens. Until now the API minted
-- a full session at callback time and kept the whole token bundle (access and
-- refresh token) in plain text in oauth_exchanges.bundle_json, and never deleted
-- the row. From this version the row holds only the hashed one-time code, the
-- user it was issued for and its expiry; the session is minted when the code is
-- redeemed, and redemption deletes the row.
--
-- Phase A (this migration, additive and backwards compatible):
--   1. Revoke every refresh-token family whose token was ever written to
--      oauth_exchanges, so any copy in backups, dumps or logs is useless.
--      Affected Google users sign in again once.
--   2. Delete all existing hand-off rows (they are at most 120 s useful).
--   3. Add user_id (deleted with the user) and created_at; make bundle_json
--      nullable so the new code can stop writing it.
-- Phase B (a later release, once Phase A is stable): DROP COLUMN bundle_json
-- and SET user_id NOT NULL. Kept separate so the previous build can still run
-- against this schema during a rollback.

UPDATE sessions
SET revoked_at = COALESCE(revoked_at, now())
WHERE family_id IN (
  SELECT s.family_id
  FROM sessions s
  JOIN oauth_exchanges e
    ON e.bundle_json IS NOT NULL
   AND e.bundle_json ~ '^\s*\{'
   AND (e.bundle_json::jsonb -> 'session' ->> 'id') ~* '^[0-9a-f-]{36}$'
   AND s.id = (e.bundle_json::jsonb -> 'session' ->> 'id')::uuid
);

DELETE FROM oauth_exchanges;

ALTER TABLE oauth_exchanges
  ADD COLUMN user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  ADD COLUMN created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ALTER COLUMN bundle_json DROP NOT NULL;
