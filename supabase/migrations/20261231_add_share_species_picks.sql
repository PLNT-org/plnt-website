-- Species names people choose on a gated link's species card
-- ============================================================================
-- The species map is named from the photos. On a box's card, PLNT staff and the
-- people listed for that map (species_emails) can choose the right plant. One row
-- per choice, kept for good: the newest row for a box is the one shown, and a row
-- with no species means the choice was taken back.
--
-- Written and read only through service-role API routes, so RLS is enabled with
-- no policies, matching share_edit_log.

CREATE TABLE IF NOT EXISTS share_species_picks (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

  -- Deliberately not FK-constrained: deleting a share must not erase its history.
  share_id UUID NOT NULL,
  flight_key TEXT NOT NULL,
  box_label TEXT NOT NULL, -- `label` in the flight's species_boxes.geojson

  species TEXT, -- as the grower's list writes it; NULL = choice taken back
  picked_by TEXT NOT NULL, -- from the signed token, never from the browser
  picked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_share_species_picks_share
  ON share_species_picks (share_id, id);

ALTER TABLE share_species_picks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON share_species_picks FROM anon, authenticated;
GRANT SELECT, INSERT ON share_species_picks TO service_role;
