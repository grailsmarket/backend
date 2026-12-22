-- Private dashboard tabs. Each widget ID in the responsive grid refers to a
-- config in components. The two maps are saved together on layout changes.
CREATE TABLE dashboard_layouts (
  id           SERIAL PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         VARCHAR(100) NOT NULL CHECK (btrim(name) <> ''),
  position     INTEGER NOT NULL CHECK (position BETWEEN 0 AND 9),
  col_override INTEGER CHECK (col_override BETWEEN 1 AND 4),
  layouts      JSONB NOT NULL DEFAULT '{"lg":[],"md":[],"sm":[],"xs":[]}',
  components   JSONB NOT NULL DEFAULT '{}',
  next_id      INTEGER NOT NULL DEFAULT 1 CHECK (next_id > 0),
  is_default   BOOLEAN NOT NULL DEFAULT FALSE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT dashboard_layouts_user_name UNIQUE (user_id, name),
  -- Moving a tab temporarily occupies its neighbor's position.
  UNIQUE (user_id, position) DEFERRABLE INITIALLY DEFERRED,
  CHECK (jsonb_typeof(layouts) = 'object' AND layouts ?& ARRAY['lg', 'md', 'sm', 'xs']),
  CHECK (jsonb_typeof(components) = 'object')
);

CREATE UNIQUE INDEX dashboard_layouts_user_default ON dashboard_layouts(user_id) WHERE is_default;

CREATE TRIGGER update_dashboard_layouts_updated_at
  BEFORE UPDATE ON dashboard_layouts
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
