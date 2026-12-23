import type { Pool } from 'pg';
import { CURRENCY_ADDRESSES } from '../config';

// The hourly club job and listing removal jobs both recalculate the floor.
// Keep the first observation per UTC hour even if a job runs twice.
export async function refreshClubFloor(pool: Pool, club: string) {
  const result = await pool.query<{ floor_price_wei: string | null }>(
    `WITH cheapest AS (
       SELECT l.price_wei, LOWER(l.currency_address) AS currency_address
       FROM listings l
       JOIN ens_names e ON e.id = l.ens_name_id
       WHERE l.status = 'active'
         AND (l.expires_at IS NULL OR l.expires_at > NOW())
         AND e.clubs @> ARRAY[$1]::text[]
         AND LOWER(l.currency_address) IN ($2, $3)
         AND e.name NOT LIKE 'token-%'
         AND e.name NOT LIKE '%.%.eth'
         AND (e.expiry_date IS NULL OR e.expiry_date > NOW())
       ORDER BY l.price_wei::numeric, l.currency_address
       LIMIT 1
     ), updated AS (
       UPDATE clubs
       SET (floor_price_wei, floor_price_currency) = (SELECT price_wei, currency_address FROM cheapest),
           last_floor_update = NOW()
       WHERE name = $1
       RETURNING name, floor_price_wei
     ), snapshot AS (
       INSERT INTO club_floor_history (club_name, sample_hour, observed_at, price_wei)
       SELECT name, date_trunc('hour', NOW(), 'UTC'), NOW(), floor_price_wei FROM updated
       ON CONFLICT (club_name, sample_hour) DO NOTHING
     )
     SELECT floor_price_wei FROM updated`,
    [club, CURRENCY_ADDRESSES.ETH, CURRENCY_ADDRESSES.WETH],
  );
  return result.rows[0]?.floor_price_wei ?? null;
}
