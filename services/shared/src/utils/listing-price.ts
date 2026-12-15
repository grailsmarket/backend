/**
 * Listing prices in one unit (ETH wei), and which listing represents a name.
 *
 * listings.price_wei is in the listing currency's smallest unit: 18 decimals for ETH/WETH,
 * 6 for USDC. Compared raw, a $1M USDC listing (1e12) is below 0.003 ETH (3e15), so prices are
 * compared in ETH wei: USDC converts at the latest ETH/USD price in price_feeds, as the
 * wal-listener's price_usd does. Other currencies have no ETH value.
 *
 * A name with several active listings is shown, sorted and price-filtered by its displayed
 * listing: the cheapest, then a Grails listing over others at the same price (as the name page
 * orders them), then the newest. Search results list it first (listings[0]) and Elasticsearch
 * indexes it.
 */

import { config, CURRENCY_ADDRESSES } from '../config';
import { getPostgresPool } from '../db/client';

/** Currencies whose price_wei is already ETH wei. */
export const ETH_LIKE_CURRENCIES = [CURRENCY_ADDRESSES.ETH, CURRENCY_ADDRESSES.WETH].map(a => a.toLowerCase());
export const USDC_ADDRESS = config.blockchain.usdcAddress.toLowerCase();
/** 10^(18 - 6): USDC's smallest unit to ETH wei, before dividing by the ETH/USD price. */
const USDC_TO_WEI_SCALE = 1e12;

const LATEST_ETH_USD_SQL = `SELECT price FROM price_feeds WHERE token_symbol = 'ETH' AND quote_currency = 'USD' ORDER BY timestamp DESC LIMIT 1`;

/**
 * SQL expression for the listings row `alias` priced in ETH wei. NULL for currencies other than
 * ETH/WETH/USDC (and for USDC when there is no ETH/USD price): such listings sort last and match
 * no price filter. A NULL or empty currency_address counts as ETH, as in the wal-listener.
 */
export function sqlListingPriceEthWei(alias: string): string {
  const currency = `COALESCE(LOWER(${alias}.currency_address), '')`;
  const price = `CAST(${alias}.price_wei AS NUMERIC)`;
  const ethLike = ETH_LIKE_CURRENCIES.map(a => `'${a}'`).join(', ');
  return `(CASE
    WHEN ${currency} IN ('', ${ethLike}) THEN ${price}
    WHEN ${currency} = '${USDC_ADDRESS}' THEN ${price} * ${USDC_TO_WEI_SCALE.toFixed(0)} / NULLIF((${LATEST_ETH_USD_SQL}), 0)
  END)`;
}

/** ORDER BY terms that put a name's displayed listing first among its listings rows `alias`. */
export function sqlListingDisplayOrder(alias: string): string {
  return `${sqlListingPriceEthWei(alias)} ASC NULLS LAST, CASE WHEN ${alias}.source = 'grails' THEN 0 ELSE 1 END, ${alias}.created_at DESC`;
}

/**
 * SQL subquery for `select(alias)` over a name's displayed active listing, for the name whose
 * id is `ensNameIdExpr`. NULL when the name has no active listing.
 */
export function sqlDisplayedListing(ensNameIdExpr: string, select: (alias: string) => string): string {
  return `(SELECT ${select('pl')} FROM listings pl WHERE pl.ens_name_id = ${ensNameIdExpr} AND pl.status = 'active' ORDER BY ${sqlListingDisplayOrder('pl')} LIMIT 1)`;
}

/** SQL subquery for the ETH wei price of a name's displayed (cheapest) listing. */
export function sqlDisplayedListingPriceEthWei(ensNameIdExpr: string): string {
  return sqlDisplayedListing(ensNameIdExpr, sqlListingPriceEthWei);
}

/** Converts an ETH wei amount to USDC's smallest unit at `ethUsdPrice`. */
export function ethWeiToUsdcUnits(wei: string | number, ethUsdPrice: number): number {
  return Number(wei) * ethUsdPrice / USDC_TO_WEI_SCALE;
}

const ETH_USD_CACHE_MS = 60_000;
let ethUsdCache: { price: number | null; at: number } | null = null;

/**
 * Latest ETH/USD price from price_feeds, cached for a minute. null when there is none or the
 * lookup fails; callers then leave USDC listings out of price filters.
 */
export async function getEthUsdPrice(): Promise<number | null> {
  if (ethUsdCache && Date.now() - ethUsdCache.at < ETH_USD_CACHE_MS) return ethUsdCache.price;
  try {
    const { rows } = await getPostgresPool().query(LATEST_ETH_USD_SQL);
    const price = rows.length > 0 ? Number(rows[0].price) : NaN;
    ethUsdCache = { price: price > 0 ? price : null, at: Date.now() };
  } catch {
    // Keep serving the last known price; retry on the next call
    return ethUsdCache?.price ?? null;
  }
  return ethUsdCache.price;
}
