-- 008_oauth_exchange_pkce.sql (GP-02)
-- Binds each Google sign-in hand-off code to the client instance that started
-- the flow: the RFC 7636 S256 code_challenge sent to GET /auth/google is kept
-- with the hashed code, and POST /auth/google/exchange must present the
-- matching code_verifier. The challenge is public by design (not a secret).
-- Additive and nullable, so the previous build keeps working during rollback.

ALTER TABLE oauth_exchanges
  ADD COLUMN code_challenge TEXT;
