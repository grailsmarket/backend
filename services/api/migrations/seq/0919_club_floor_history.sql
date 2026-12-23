-- The first full recalculation in each UTC hour is the sample for that hour.
-- NULL means the category had no eligible listings. Never backfill from today's floor.
CREATE TABLE club_floor_history (
  club_name TEXT NOT NULL REFERENCES clubs(name) ON UPDATE CASCADE ON DELETE CASCADE,
  sample_hour TIMESTAMPTZ NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  price_wei VARCHAR(78) CHECK (price_wei ~ '^[0-9]+$'),
  PRIMARY KEY (club_name, sample_hour)
);
