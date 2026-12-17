-- 0914: Private offers.
--
-- A private offer is visible only to its buyer and to the current owner of the name
-- (ens_names.owner_address). Grails offers only: offers ingested from OpenSea, Vision etc. are
-- public by nature and keep the default. The API filters reads with sqlOfferVisibleTo
-- (services/shared/src/utils/offer-visibility.ts), and every public aggregate (highest offer,
-- Elasticsearch offer counts, analytics, trending) leaves private offers out. 0915 adds the
-- filter to the trending materialized views.
--
-- COST: a constant default on PG 11+ is stored in the catalog, so this does not rewrite the
-- table (offers is ~3M rows) and holds ACCESS EXCLUSIVE only for the catalog update. The
-- lock_timeout makes it fail fast rather than queue behind a long query on offers (a waiting
-- ACCESS EXCLUSIVE request blocks every later reader). If it times out nothing changed: rerun.
--
-- Safe to apply before the code that reads it is deployed: existing code never names the
-- column, and every row (old and new) gets FALSE.

SET lock_timeout = '5s';

ALTER TABLE offers ADD COLUMN IF NOT EXISTS is_private BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN offers.is_private IS
  'Visible only to the buyer and the name''s current owner; excluded from every public aggregate';
