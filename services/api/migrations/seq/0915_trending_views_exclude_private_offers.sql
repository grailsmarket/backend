-- 0915: Leave private offers (0914) out of the trending materialized views.
--
-- trending_offers_24h/7d publish each name's highest and average offer and its number of
-- bidders; trending_composite_24h/7d score names by offer count. A private offer must not
-- show up in any of them, so each view gets one extra predicate on offers:
--   trending_offers_*:    AND NOT o.is_private
--   trending_composite_*: AND NOT is_private (in offer_counts and in recent_activity)
--
-- View SQL is copied verbatim from 0912 (which verified it against prod's stored query trees)
-- with only those predicates added, and WITH NO DATA changed to WITH DATA. Indexes and
-- comments are prod's, as 0912 recreated them. Do not regenerate from pg_get_viewdef: 0912
-- found that re-parsing its output changes the stored tree.
--
-- REQUIRES 0914 (offers.is_private).
--
-- COST: one transaction. The DROPs take ACCESS EXCLUSIVE on these four views only (not on
-- offers or ens_names), and the CREATEs populate them inside the transaction, so readers of
-- the four trending endpoints wait until COMMIT (roughly the time of one refresh-analytics
-- run of these views, tens of seconds) instead of getting "has not been populated" errors.
-- If anything fails the transaction rolls back and the old views stay. Avoid :00/:15/:30/:45,
-- when refresh-analytics runs REFRESH ... CONCURRENTLY on them; if the DROP hits
-- lock_timeout because a refresh was running, nothing changed: rerun.

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '10min';    -- role default is 2min

DROP MATERIALIZED VIEW trending_composite_24h;
DROP MATERIALIZED VIEW trending_composite_7d;
DROP MATERIALIZED VIEW trending_offers_24h;
DROP MATERIALIZED VIEW trending_offers_7d;

CREATE MATERIALIZED VIEW trending_composite_24h AS
WITH recent_activity AS (
  SELECT DISTINCT ens_name_id FROM (
    SELECT ens_name_id FROM public.name_views WHERE viewed_at > NOW() - INTERVAL '24 hours'
    UNION
    SELECT ens_name_id FROM public.watchlist WHERE added_at > NOW() - INTERVAL '24 hours'
    UNION
    SELECT ens_name_id FROM public.name_votes WHERE created_at > NOW() - INTERVAL '24 hours'
    UNION
    SELECT ens_name_id FROM public.offers WHERE created_at > NOW() - INTERVAL '24 hours' AND NOT is_private
    UNION
    SELECT ens_name_id FROM public.listings WHERE created_at > NOW() - INTERVAL '24 hours'
    UNION
    SELECT ens_name_id FROM public.sales WHERE sale_date > NOW() - INTERVAL '24 hours'
  ) active
),
view_counts AS (
  SELECT ens_name_id, COUNT(*) as count
  FROM public.name_views
  WHERE viewed_at > NOW() - INTERVAL '24 hours'
  GROUP BY ens_name_id
),
watchlist_counts AS (
  SELECT ens_name_id, COUNT(DISTINCT user_id) as count
  FROM public.watchlist
  WHERE added_at > NOW() - INTERVAL '24 hours'
  GROUP BY ens_name_id
),
vote_counts AS (
  SELECT ens_name_id,
    COUNT(*) FILTER (WHERE vote = 1) as upvotes,
    COUNT(*) FILTER (WHERE vote = -1) as downvotes,
    COUNT(*) as total
  FROM public.name_votes
  WHERE created_at > NOW() - INTERVAL '24 hours'
  GROUP BY ens_name_id
),
offer_counts AS (
  SELECT ens_name_id, COUNT(*) as count
  FROM public.offers
  WHERE created_at > NOW() - INTERVAL '24 hours'
    AND status IN ('pending', 'active')
    AND NOT is_private
    AND (currency_address = '0x0000000000000000000000000000000000000000'
         OR currency_address = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2')
  GROUP BY ens_name_id
),
listing_counts AS (
  SELECT ens_name_id, COUNT(*) as count
  FROM public.listings
  WHERE created_at > NOW() - INTERVAL '24 hours'
    AND status = 'active'
    AND (currency_address = '0x0000000000000000000000000000000000000000'
         OR currency_address = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2')
  GROUP BY ens_name_id
),
sale_counts AS (
  SELECT ens_name_id, COUNT(*) as count
  FROM public.sales
  WHERE sale_date > NOW() - INTERVAL '24 hours'
    AND (currency_address = '0x0000000000000000000000000000000000000000'
         OR currency_address = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2')
  GROUP BY ens_name_id
)
SELECT
  en.id,
  en.name,
  en.token_id,
  (COALESCE(v.count, 0) * 1 +
   COALESCE(w.count, 0) * 5 +
   COALESCE(vt.upvotes, 0) * 3 +
   COALESCE(vt.downvotes, 0) * -1 +
   COALESCE(o.count, 0) * 10 +
   COALESCE(l.count, 0) * 8 +
   COALESCE(s.count, 0) * 50) as trending_score,
  COALESCE(v.count, 0) as views_24h,
  COALESCE(w.count, 0) as watchlist_adds_24h,
  COALESCE(vt.total, 0) as votes_24h,
  COALESCE(o.count, 0) as offers_24h,
  COALESCE(s.count, 0) as sales_24h
FROM public.ens_names en
JOIN recent_activity ra ON ra.ens_name_id = en.id
LEFT JOIN view_counts v ON v.ens_name_id = en.id
LEFT JOIN watchlist_counts w ON w.ens_name_id = en.id
LEFT JOIN vote_counts vt ON vt.ens_name_id = en.id
LEFT JOIN offer_counts o ON o.ens_name_id = en.id
LEFT JOIN listing_counts l ON l.ens_name_id = en.id
LEFT JOIN sale_counts s ON s.ens_name_id = en.id
WHERE (COALESCE(v.count, 0) * 1 +
       COALESCE(w.count, 0) * 5 +
       COALESCE(vt.upvotes, 0) * 3 +
       COALESCE(vt.downvotes, 0) * -1 +
       COALESCE(o.count, 0) * 10 +
       COALESCE(l.count, 0) * 8 +
       COALESCE(s.count, 0) * 50) > 0
ORDER BY trending_score DESC
LIMIT 100
WITH DATA;
CREATE UNIQUE INDEX idx_trending_composite_24h_id ON public.trending_composite_24h USING btree (id);
CREATE INDEX idx_trending_composite_24h_score ON public.trending_composite_24h USING btree (trending_score DESC);

CREATE MATERIALIZED VIEW trending_composite_7d AS
WITH recent_activity AS (
  SELECT DISTINCT ens_name_id FROM (
    SELECT ens_name_id FROM public.name_views WHERE viewed_at > NOW() - INTERVAL '7 days'
    UNION
    SELECT ens_name_id FROM public.watchlist WHERE added_at > NOW() - INTERVAL '7 days'
    UNION
    SELECT ens_name_id FROM public.name_votes WHERE created_at > NOW() - INTERVAL '7 days'
    UNION
    SELECT ens_name_id FROM public.offers WHERE created_at > NOW() - INTERVAL '7 days' AND NOT is_private
    UNION
    SELECT ens_name_id FROM public.listings WHERE created_at > NOW() - INTERVAL '7 days'
    UNION
    SELECT ens_name_id FROM public.sales WHERE sale_date > NOW() - INTERVAL '7 days'
  ) active
),
view_counts AS (
  SELECT ens_name_id, COUNT(*) as count
  FROM public.name_views
  WHERE viewed_at > NOW() - INTERVAL '7 days'
  GROUP BY ens_name_id
),
watchlist_counts AS (
  SELECT ens_name_id, COUNT(DISTINCT user_id) as count
  FROM public.watchlist
  WHERE added_at > NOW() - INTERVAL '7 days'
  GROUP BY ens_name_id
),
vote_counts AS (
  SELECT ens_name_id,
    COUNT(*) FILTER (WHERE vote = 1) as upvotes,
    COUNT(*) FILTER (WHERE vote = -1) as downvotes,
    COUNT(*) as total
  FROM public.name_votes
  WHERE created_at > NOW() - INTERVAL '7 days'
  GROUP BY ens_name_id
),
offer_counts AS (
  SELECT ens_name_id, COUNT(*) as count
  FROM public.offers
  WHERE created_at > NOW() - INTERVAL '7 days'
    AND status IN ('pending', 'active')
    AND NOT is_private
    AND (currency_address = '0x0000000000000000000000000000000000000000'
         OR currency_address = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2')
  GROUP BY ens_name_id
),
listing_counts AS (
  SELECT ens_name_id, COUNT(*) as count
  FROM public.listings
  WHERE created_at > NOW() - INTERVAL '7 days'
    AND status = 'active'
    AND (currency_address = '0x0000000000000000000000000000000000000000'
         OR currency_address = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2')
  GROUP BY ens_name_id
),
sale_counts AS (
  SELECT ens_name_id, COUNT(*) as count
  FROM public.sales
  WHERE sale_date > NOW() - INTERVAL '7 days'
    AND (currency_address = '0x0000000000000000000000000000000000000000'
         OR currency_address = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2')
  GROUP BY ens_name_id
)
SELECT
  en.id,
  en.name,
  en.token_id,
  (COALESCE(v.count, 0) * 1 +
   COALESCE(w.count, 0) * 5 +
   COALESCE(vt.upvotes, 0) * 3 +
   COALESCE(vt.downvotes, 0) * -1 +
   COALESCE(o.count, 0) * 10 +
   COALESCE(l.count, 0) * 8 +
   COALESCE(s.count, 0) * 50) as trending_score,
  COALESCE(v.count, 0) as views_7d,
  COALESCE(w.count, 0) as watchlist_adds_7d,
  COALESCE(vt.total, 0) as votes_7d,
  COALESCE(o.count, 0) as offers_7d,
  COALESCE(s.count, 0) as sales_7d
FROM public.ens_names en
JOIN recent_activity ra ON ra.ens_name_id = en.id
LEFT JOIN view_counts v ON v.ens_name_id = en.id
LEFT JOIN watchlist_counts w ON w.ens_name_id = en.id
LEFT JOIN vote_counts vt ON vt.ens_name_id = en.id
LEFT JOIN offer_counts o ON o.ens_name_id = en.id
LEFT JOIN listing_counts l ON l.ens_name_id = en.id
LEFT JOIN sale_counts s ON s.ens_name_id = en.id
WHERE (COALESCE(v.count, 0) * 1 +
       COALESCE(w.count, 0) * 5 +
       COALESCE(vt.upvotes, 0) * 3 +
       COALESCE(vt.downvotes, 0) * -1 +
       COALESCE(o.count, 0) * 10 +
       COALESCE(l.count, 0) * 8 +
       COALESCE(s.count, 0) * 50) > 0
ORDER BY trending_score DESC
LIMIT 100
WITH DATA;
CREATE UNIQUE INDEX idx_trending_composite_7d_id ON public.trending_composite_7d USING btree (id);
CREATE INDEX idx_trending_composite_7d_score ON public.trending_composite_7d USING btree (trending_score DESC);

CREATE MATERIALIZED VIEW trending_offers_24h AS
SELECT
  en.id,
  en.name,
  en.token_id,
  COUNT(o.id) as offers_count_24h,
  MAX(o.offer_amount_wei::numeric) as highest_offer_24h,
  AVG(o.offer_amount_wei::numeric) as avg_offer_24h,
  COUNT(DISTINCT o.buyer_address) as unique_bidders_24h
FROM ens_names en
JOIN offers o ON o.ens_name_id = en.id
WHERE o.created_at > NOW() - INTERVAL '24 hours'
  AND o.status IN ('pending', 'active')
  AND NOT o.is_private
  AND (o.currency_address = '0x0000000000000000000000000000000000000000'
       OR o.currency_address = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2')
GROUP BY en.id, en.name, en.token_id
HAVING COUNT(o.id) > 0
ORDER BY offers_count_24h DESC, highest_offer_24h DESC
LIMIT 100
WITH DATA;
CREATE UNIQUE INDEX idx_trending_offers_24h_id ON public.trending_offers_24h USING btree (id);
CREATE INDEX idx_trending_offers_24h_count ON public.trending_offers_24h USING btree (offers_count_24h DESC);
COMMENT ON MATERIALIZED VIEW trending_offers_24h IS 'Top 100 names by offer activity in the last 24 hours (ETH/WETH only)';

CREATE MATERIALIZED VIEW trending_offers_7d AS
SELECT
  en.id,
  en.name,
  en.token_id,
  COUNT(o.id) as offers_count_7d,
  MAX(o.offer_amount_wei::numeric) as highest_offer_7d,
  AVG(o.offer_amount_wei::numeric) as avg_offer_7d,
  COUNT(DISTINCT o.buyer_address) as unique_bidders_7d
FROM ens_names en
JOIN offers o ON o.ens_name_id = en.id
WHERE o.created_at > NOW() - INTERVAL '7 days'
  AND o.status IN ('pending', 'active')
  AND NOT o.is_private
  AND (o.currency_address = '0x0000000000000000000000000000000000000000'
       OR o.currency_address = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2')
GROUP BY en.id, en.name, en.token_id
HAVING COUNT(o.id) > 0
ORDER BY offers_count_7d DESC, highest_offer_7d DESC
LIMIT 100
WITH DATA;
CREATE UNIQUE INDEX idx_trending_offers_7d_id ON public.trending_offers_7d USING btree (id);
CREATE INDEX idx_trending_offers_7d_count ON public.trending_offers_7d USING btree (offers_count_7d DESC);
COMMENT ON MATERIALIZED VIEW trending_offers_7d IS 'Top 100 names by offer activity in the last 7 days (ETH/WETH only)';

COMMIT;
