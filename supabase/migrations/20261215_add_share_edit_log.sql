-- Log of plants added and deleted on gated client links
-- ============================================================================
-- share_point_edits holds only the edits in force right now: a row disappears
-- when the edit is undone, reset, or folded into the published count. This table
-- keeps one row per save, for good, so admins can see who changed what and when.
--
-- Written and read only through service-role API routes, so RLS is enabled with
-- no policies, matching share_access_log.

CREATE TABLE IF NOT EXISTS share_edit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Deliberately not FK-constrained: deleting a share must not erase its history.
  share_id UUID NOT NULL,
  flight_key TEXT NOT NULL DEFAULT '',

  -- Who, from the signed edit token. Null only when it could not be known.
  email TEXT,

  --   add          plants added
  --   remove       counted dots deleted
  --   undo_add     added plants taken back out
  --   undo_remove  deleted dots put back
  action TEXT NOT NULL CHECK (action IN ('add', 'remove', 'undo_add', 'undo_remove')),

  -- How many plants this save covered (1 for a click, more for a box or lasso).
  plants INTEGER NOT NULL CHECK (plants > 0),

  --   click   one plant at a time
  --   area    box or lasso
  --   reset   the Reset button, which clears every edit on the map
  --   import  carried over from edits made before this log existed
  via TEXT NOT NULL CHECK (via IN ('click', 'area', 'reset', 'import')),

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_share_edit_log_created_at
  ON share_edit_log (created_at DESC);

ALTER TABLE share_edit_log ENABLE ROW LEVEL SECURITY;
-- No policies: access is mediated entirely by service-role API routes.

-- Hourly totals, so the admin page never has to load every click. security_invoker
-- makes the view obey the table's RLS instead of running as its owner.
CREATE OR REPLACE VIEW share_edit_log_hourly
WITH (security_invoker = true) AS
SELECT
  date_trunc('hour', created_at) AS hour,
  share_id,
  flight_key,
  email,
  SUM(plants) FILTER (WHERE action = 'add')         AS added,
  SUM(plants) FILTER (WHERE action = 'remove')      AS deleted,
  SUM(plants) FILTER (WHERE action = 'undo_add')    AS undone_adds,
  SUM(plants) FILTER (WHERE action = 'undo_remove') AS undone_deletes,
  MIN(created_at) AS first_at,
  MAX(created_at) AS last_at
FROM share_edit_log
GROUP BY 1, 2, 3, 4;

REVOKE ALL ON share_edit_log, share_edit_log_hourly FROM anon, authenticated;
GRANT SELECT, INSERT ON share_edit_log TO service_role;
GRANT SELECT ON share_edit_log_hourly TO service_role;
