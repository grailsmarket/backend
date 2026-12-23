import type { Pool } from 'pg';
import { CURRENCY_ADDRESSES } from '../config';

export interface ClubFloorRefresh {
  floorPrice: string | null;
  /** Set when the floor was saved but its hourly history sample was not. */
  historyError?: unknown;
}

// The hourly club job and listing removal jobs both recalculate the floor.
// Keep the first observation per UTC hour even if a job runs twice.
// The history sample is written in its own step, so a failed sample never
// blocks the floor update that club pages and the other club stats rely on.
// It reuses the floor's own timestamp so it always lands in the hour the floor
// was calculated, even if the two writes straddle an hour boundary.
export async function refreshClubFloor(pool: Pool, club: string): Promise<ClubFloorRefresh> {
  const result = await pool.query<{ floor_price_wei: string | null; last_floor_update: Date }>(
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
     )
     UPDATE clubs
     SET (floor_price_wei, floor_price_currency) = (SELECT price_wei, currency_address FROM cheapest),
         last_floor_update = NOW()
     WHERE name = $1
     RETURNING floor_price_wei, last_floor_update`,
    [club, CURRENCY_ADDRESSES.ETH, CURRENCY_ADDRESSES.WETH],
  );
  if (result.rows.length === 0) return { floorPrice: null };

  const { floor_price_wei: floorPrice, last_floor_update: observedAt } = result.rows[0];
  try {
    await pool.query(
      `INSERT INTO club_floor_history (club_name, sample_hour, observed_at, price_wei)
       VALUES ($1, date_trunc('hour', $2::timestamptz, 'UTC'), $2::timestamptz, $3)
       ON CONFLICT (club_name, sample_hour) DO NOTHING`,
      [club, observedAt, floorPrice],
    );
  } catch (error) {
    return { floorPrice, historyError: error };
  }
  return { floorPrice };
}
