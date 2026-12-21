-- Existing layouts and new private copies start at revision 1. Only a
-- successful owner edit advances it, never a public view or fork counter.
ALTER TABLE dashboard_layouts
  ADD COLUMN revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0);
