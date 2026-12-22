-- Who agreed to the Terms of Use and Privacy Policy on a gated link
-- ============================================================================
-- The first time a client signs in to a gated link they tick a box agreeing to
-- both documents. One row per agreement, kept for good: it is the record that
-- they agreed, to which versions, and when. A new version of either document
-- means a new row the next time they sign in. PLNT staff are never asked.
--
-- Written and read only through service-role API routes, so RLS is enabled with
-- no policies, matching share_access_log.

CREATE TABLE IF NOT EXISTS share_terms_acceptances (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,

  -- The date printed at the top of each document (src/lib/legal.ts).
  terms_version TEXT NOT NULL,
  privacy_version TEXT NOT NULL,

  -- The link they were signing in to. Not FK-constrained: deleting a share
  -- must not erase the record of the agreement.
  share_id UUID,

  ip TEXT,
  user_agent TEXT,
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_share_terms_acceptances_email
  ON share_terms_acceptances (email, terms_version, privacy_version);

ALTER TABLE share_terms_acceptances ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON share_terms_acceptances FROM anon, authenticated;
GRANT SELECT, INSERT ON share_terms_acceptances TO service_role;

-- The access log gains one outcome: on the allowlist, but has not agreed yet.
ALTER TABLE share_access_log DROP CONSTRAINT IF EXISTS share_access_log_outcome_check;
ALTER TABLE share_access_log ADD CONSTRAINT share_access_log_outcome_check CHECK (
  outcome IN ('granted', 'denied_email', 'expired', 'not_found', 'invalid_email', 'terms_required')
);
