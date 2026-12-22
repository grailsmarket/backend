-- Publication is opt-in. Keep the slug across visibility changes, but only
-- published rows participate in public reads and copies.
ALTER TABLE dashboard_layouts
  ADD COLUMN is_public BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN public_slug VARCHAR(16) UNIQUE,
  ADD COLUMN published_at TIMESTAMPTZ,
  ADD COLUMN view_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN fork_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN forked_from_id INTEGER REFERENCES dashboard_layouts(id) ON DELETE SET NULL,
  ADD CONSTRAINT dashboard_publication CHECK (
    (is_public AND public_slug IS NOT NULL AND published_at IS NOT NULL)
    OR (NOT is_public AND published_at IS NULL)
  );

CREATE INDEX dashboard_layouts_published ON dashboard_layouts(published_at DESC, id DESC) WHERE is_public;
CREATE INDEX dashboard_layouts_forked_from ON dashboard_layouts(forked_from_id) WHERE forked_from_id IS NOT NULL;

-- Viewing or copying a layout must not change its edit timestamp.
DROP TRIGGER update_dashboard_layouts_updated_at ON dashboard_layouts;
CREATE TRIGGER update_dashboard_layouts_updated_at
  BEFORE UPDATE OF name, position, col_override, layouts, components, next_id, is_default, is_public
  ON dashboard_layouts FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE dashboard_views (
  dashboard_id INTEGER NOT NULL REFERENCES dashboard_layouts(id) ON DELETE CASCADE,
  viewer_identifier VARCHAR(255) NOT NULL,
  viewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (dashboard_id, viewer_identifier)
);
