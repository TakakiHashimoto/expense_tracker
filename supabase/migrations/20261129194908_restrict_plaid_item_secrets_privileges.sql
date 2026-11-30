-- Restrict direct access to Plaid credentials to trusted roles.
-- Remove unnecessary grants from untrusted Data API roles.
REVOKE ALL PRIVILEGES
ON TABLE public.plaid_item_secrets
FROM PUBLIC, anon, authenticated;
