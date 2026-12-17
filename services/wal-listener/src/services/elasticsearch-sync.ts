import { getElasticsearchClient, getPostgresPool, config, isEthOrWeth, hasEmoji, nameCharacterCount, isNormalizedName, getExpirationState, sqlListingDisplayOrder, getEthUsdPrice, ETH_LIKE_CURRENCIES, sqlOfferIsPublic } from '../../../shared/src';
import { logger } from '../utils/logger';

// Currency constants
const USDC_ADDRESS = config.blockchain.usdcAddress.toLowerCase();
const ETH_DECIMALS = 18;
const USDC_DECIMALS = 6;

// Maximum price in wei for Elasticsearch indexing (prevents Infinity/overflow)
// This equals ~1 billion ETH - more than total supply, but finite for ES
// Prices above this are capped for sorting purposes; actual price comes from DB
const MAX_ES_PRICE_WEI = 1e27;

// Names listed in both ETH/WETH and USDC are re-indexed after the ETH/USD price moves this much
const MIXED_CURRENCY_REFRESH_MIN_MOVE = 0.01;

/**
 * Safely parse a price string to a number for Elasticsearch.
 * Caps extremely large values to prevent Infinity which ES rejects.
 * The actual price displayed to users comes from PostgreSQL, not ES.
 */
function safeParsePrice(priceStr: string | null | undefined): number | null {
  if (!priceStr) return null;

  const parsed = parseFloat(priceStr);

  // Return null for NaN
  if (Number.isNaN(parsed)) return null;

  // Cap at max to prevent Infinity (for sorting, these will appear at the top/bottom)
  if (!Number.isFinite(parsed) || parsed > MAX_ES_PRICE_WEI) {
    return MAX_ES_PRICE_WEI;
  }

  // Handle negative prices (shouldn't happen, but be safe)
  if (parsed < 0) return null;

  return parsed;
}

export class ElasticsearchSync {
  private esClient = getElasticsearchClient();
  private pool = getPostgresPool();
  private cachedEthPrice: number | null = null;
  private ethPriceCacheTime: number = 0;
  private readonly ETH_PRICE_CACHE_TTL = 300000; // 5 minute cache
  private mixedCurrencyRefreshEthPrice: number | null = null;

  async createIndex() {
    const indexName = config.elasticsearch.index;

    try {
      // Test Elasticsearch connection first
      const pingResponse = await this.esClient.ping();
      if (!pingResponse) {
        throw new Error('Failed to ping Elasticsearch');
      }
      logger.info('Successfully connected to Elasticsearch');

      const exists = await this.esClient.indices.exists({ index: indexName });

      if (!exists) {
        await this.esClient.indices.create({
          index: indexName,
          body: {
            mappings: {
              properties: {
                name: {
                  type: 'text',
                  fields: {
                    keyword: { type: 'keyword' },
                    ngram: {
                      type: 'text',
                      analyzer: 'ngram_analyzer',
                    },
                  },
                },
                token_id: { type: 'keyword' },
                owner: { type: 'keyword' },
                price: {
                  type: 'double',
                },
                price_usd: {
                  type: 'scaled_float',
                  scaling_factor: 100, // 2 decimal precision for dollars
                },
                currency_address: { type: 'keyword' },
                expiry_date: { type: 'date' },
                registration_date: { type: 'date' },
                creation_date: { type: 'date' },
                character_count: { type: 'integer' },
                has_numbers: { type: 'boolean' },
                has_emoji: { type: 'boolean' },
                is_normalized: { type: 'boolean' },
                status: { type: 'keyword' },
                tags: { type: 'keyword' },
                clubs: { type: 'keyword' },
                last_sale_price: {
                  type: 'double',
                },
                last_sale_currency: { type: 'keyword' },
                last_sale_price_usd: {
                  type: 'scaled_float',
                  scaling_factor: 100, // 2 decimal precision for dollars (e.g., 16319.19)
                },
                listing_created_at: { type: 'date' },
                listing_expires_at: { type: 'date' },
                active_offers_count: { type: 'integer' },
                highest_offer: {
                  type: 'double',
                },
                // 1 = ENS v1 (and unmigrated names), 2 = ENSv2; sets the grace period length
                ens_version: { type: 'byte' },
                // Expiration state fields
                is_expired: { type: 'boolean' },
                is_grace_period: { type: 'boolean' },
                is_premium_period: { type: 'boolean' },
                days_until_expiry: { type: 'integer' },
                premium_amount_eth: {
                  type: 'scaled_float',
                  scaling_factor: 1000000000000000000,
                },
                // Sale history fields
                last_sale_date: { type: 'date' },
                has_sales: { type: 'boolean' },
                days_since_last_sale: { type: 'integer' },
                // Google metrics fields
                google_monthly_searches: { type: 'integer' },
                google_avg_cpc: { type: 'scaled_float', scaling_factor: 100 },
              },
            },
            settings: {
              index: {
                max_ngram_diff: 8,  // Allow difference of 8 between min and max
              },
              analysis: {
                analyzer: {
                  ngram_analyzer: {
                    type: 'custom',
                    tokenizer: 'ngram_tokenizer',
                    filter: ['lowercase'],
                  },
                },
                tokenizer: {
                  ngram_tokenizer: {
                    type: 'ngram',
                    min_gram: 2,
                    max_gram: 10,
                    token_chars: ['letter', 'digit'],
                  },
                },
              },
            },
          },
        });

        logger.info(`Created Elasticsearch index: ${indexName}`);
      } else {
        logger.info(`Elasticsearch index already exists: ${indexName}`);
        // Fields added after the index was created. Adding a field is safe on a live index;
        // skip it if it's already mapped (e.g. by a resync script) so startup never fails here.
        try {
          const mapping: any = await this.esClient.indices.getMapping({ index: indexName });
          const properties = (Object.values(mapping)[0] as any)?.mappings?.properties ?? {};
          if (!properties.ens_version) {
            await this.esClient.indices.putMapping({
              index: indexName,
              body: { properties: { ens_version: { type: 'byte' } } },
            });
            logger.info(`Added ens_version to Elasticsearch mapping for ${indexName}`);
          }
          if (!properties.is_normalized) {
            await this.esClient.indices.putMapping({
              index: indexName,
              body: { properties: { is_normalized: { type: 'boolean' } } },
            });
            logger.info(`Added is_normalized to Elasticsearch mapping for ${indexName}`);
          }
        } catch (mappingError) {
          logger.warn({ err: mappingError }, 'Could not add new fields to the Elasticsearch mapping');
        }
      }
    } catch (error) {
      logger.error('Failed to create Elasticsearch index:', error);
      throw error;
    }
  }

  async indexENSName(data: any) {
    try {
      const enrichedData = await this.enrichENSNameData(data);

      await this.esClient.index({
        index: config.elasticsearch.index,
        id: data.id?.toString() || data.token_id,
        body: enrichedData,
      });

      logger.debug(`Indexed ENS name: ${data.name}`);
    } catch (error) {
      logger.error(`Failed to index ENS name ${data.name}:`, error);
      throw error;
    }
  }

  async deleteENSName(id: string) {
    try {
      await this.esClient.delete({
        index: config.elasticsearch.index,
        id,
      });

      logger.debug(`Deleted ENS name from index: ${id}`);
    } catch (error) {
      logger.error(`Failed to delete ENS name ${id}:`, error);
      throw error;
    }
  }

  async updateENSNameListing(ensNameId: number) {
    try {
      const query = `
        SELECT
          en.*,
          l.price_wei as listing_price,
          l.currency_address as listing_currency_address,
          l.status as listing_status,
          l.created_at as listing_created_at,
          l.expires_at as listing_expires_at,
          en.last_sale_date,
          en.last_sale_price,
          en.last_sale_currency,
          en.last_sale_price_usd,
          (gm.metrics->>'avgMonthlySearches')::integer as google_monthly_searches,
          (gm.metrics->>'avgCpc')::float as google_avg_cpc
        FROM ens_names en
        LEFT JOIN LATERAL (
          -- The name's displayed listing (cheapest first), the one search results show
          SELECT * FROM listings
          WHERE listings.ens_name_id = en.id
          AND listings.status = 'active'
          ORDER BY ${sqlListingDisplayOrder('listings')}
          LIMIT 1
        ) l ON true
        LEFT JOIN google_metrics gm ON gm.name = REPLACE(en.name, '.eth', '') AND gm.status = 'success' AND gm.expires_at > NOW()
        WHERE en.id = $1
      `;

      const result = await this.pool.query(query, [ensNameId]);

      if (result.rows.length > 0) {
        await this.indexENSName(result.rows[0]);
      }
    } catch (error) {
      logger.error(`Failed to update listing for ENS name ${ensNameId}:`, error);
      throw error;
    }
  }

  /**
   * Re-index names listed in both ETH/WETH and USDC once the ETH/USD price has moved at least
   * MIXED_CURRENCY_REFRESH_MIN_MOVE since the last refresh. A name's indexed listing is its
   * cheapest at the current price, so for these names the price alone can change which listing
   * that is, without the listing or name change that would trigger a sync. Returns how many
   * names were re-indexed.
   */
  async refreshMixedCurrencyListings(): Promise<number> {
    const ethPrice = await getEthUsdPrice();
    if (!ethPrice) return 0;
    const lastPrice = this.mixedCurrencyRefreshEthPrice;
    if (lastPrice && Math.abs(ethPrice / lastPrice - 1) < MIXED_CURRENCY_REFRESH_MIN_MOVE) return 0;

    // Names with 2+ active listings come from an index-only scan; only their listings are read
    const result = await this.pool.query(
      `SELECT ens_name_id
       FROM listings
       WHERE status = 'active'
         AND ens_name_id IN (
           SELECT ens_name_id FROM listings WHERE status = 'active' GROUP BY ens_name_id HAVING COUNT(*) > 1
         )
       GROUP BY ens_name_id
       HAVING bool_or(LOWER(currency_address) = $1)
          AND bool_or(COALESCE(LOWER(currency_address), '') = ANY($2::text[]))`,
      [USDC_ADDRESS, ['', ...ETH_LIKE_CURRENCIES]]
    );

    for (const row of result.rows) {
      await this.updateENSNameListing(row.ens_name_id);
    }
    this.mixedCurrencyRefreshEthPrice = ethPrice;
    return result.rows.length;
  }

  async updateENSNameOffers(ensNameId: number) {
    try {
      const query = `
        SELECT
          en.*,
          COUNT(DISTINCT o.id) FILTER (WHERE o.status = 'pending' AND ${sqlOfferIsPublic('o')}) as active_offers_count
        FROM ens_names en
        LEFT JOIN offers o ON o.ens_name_id = en.id
        WHERE en.id = $1
        GROUP BY en.id
      `;

      const result = await this.pool.query(query, [ensNameId]);

      if (result.rows.length > 0) {
        await this.esClient.update({
          index: config.elasticsearch.index,
          id: ensNameId.toString(),
          body: {
            doc: {
              active_offers_count: result.rows[0].active_offers_count,
              highest_offer: result.rows[0].highest_offer_wei,
            },
          },
        });
      }
    } catch (error) {
      logger.error(`Failed to update offers for ENS name ${ensNameId}:`, error);
      throw error;
    }
  }

  async bulkSync() {
    logger.info('Starting bulk sync to Elasticsearch...');

    try {
      // First, get total count
      const countResult = await this.pool.query('SELECT COUNT(*) as total FROM ens_names');
      const totalRows = parseInt(countResult.rows[0].total);
      logger.info(`Total ENS names to sync: ${totalRows}`);

      // Keyset pagination: each batch starts after the previous batch's last id, so a query only
      // reads its own rows. LIMIT/OFFSET re-read every row before the offset, so each batch was
      // slower than the last (minutes per batch at 3.5M names, holding a lock on ens_names that
      // blocked DDL) and a full sync never finished. The offer count is a per-name LATERAL
      // subquery rather than a GROUP BY over the whole ens_names x offers join.
      const dbBatchSize = 500;
      let processed = 0;
      let lastId = 0;

      while (true) {
        const query = `
          SELECT
            en.*,
            l.price_wei AS listing_price,
            l.currency_address AS listing_currency_address,
            l.status AS listing_status,
            l.created_at AS listing_created_at,
            l.expires_at AS listing_expires_at,
            oc.active_offers_count,
            en.last_sale_date,
            en.last_sale_price,
            en.last_sale_currency,
            en.last_sale_price_usd,
            (gm.metrics->>'avgMonthlySearches')::integer AS google_monthly_searches,
            (gm.metrics->>'avgCpc')::float AS google_avg_cpc
          FROM (
            SELECT * FROM ens_names WHERE id > $1 ORDER BY id LIMIT $2
          ) en
          LEFT JOIN LATERAL (
            -- The name's displayed listing (cheapest first), the one search results show
            SELECT price_wei, currency_address, status, created_at, expires_at
            FROM listings
            WHERE listings.ens_name_id = en.id
            AND listings.status = 'active'
            ORDER BY ${sqlListingDisplayOrder('listings')}
            LIMIT 1
          ) l ON true
          LEFT JOIN LATERAL (
            SELECT COUNT(*) FILTER (WHERE o.status = 'pending' AND ${sqlOfferIsPublic('o')}) AS active_offers_count
            FROM offers o
            WHERE o.ens_name_id = en.id
          ) oc ON true
          LEFT JOIN google_metrics gm ON gm.name = REPLACE(en.name, '.eth', '') AND gm.status = 'success' AND gm.expires_at > NOW()
          ORDER BY en.id
        `;

        const result = await this.pool.query(query, [lastId, dbBatchSize]);

        if (result.rows.length === 0) {
          break; // No more rows
        }

        // Build bulk body for this batch only
        const bulkBody = [];
        for (const row of result.rows) {
          const enrichedData = await this.enrichENSNameData(row);
          bulkBody.push({
            index: {
              _index: config.elasticsearch.index,
              _id: row.id.toString(),
            },
          });
          bulkBody.push(enrichedData);
        }

        // Send this batch to Elasticsearch
        logger.info(`Processing batch: ${result.rows.length} documents (${processed + 1}-${processed + result.rows.length} of ${totalRows})...`);

        const response = await this.esClient.bulk({
          body: bulkBody,
          timeout: '60s',
        });

        if (response.errors) {
          const errors = response.items?.filter((item: any) => item.index?.error);
          // pino takes (obj, msg); a second string argument with no %s placeholder is dropped.
          logger.error(
            { errors: errors?.slice(0, 5).map((item: any) => ({ id: item.index?._id, error: item.index?.error })) },
            `Bulk indexing had ${errors?.length || 0} errors`
          );
        } else {
          logger.info(`Successfully indexed batch of ${result.rows.length} documents`);
        }

        processed += result.rows.length;
        lastId = result.rows[result.rows.length - 1].id;

        // Delay to allow garbage collection and prevent overwhelming the system
        await new Promise(resolve => setTimeout(resolve, 250));
      }

      logger.info(`Completed bulk indexing of ${processed} ENS names`);
    } catch (error: any) {
      logger.error(`Failed to perform bulk sync: ${error.message || error}`);
      if (error.meta?.body?.error) {
        logger.error('Elasticsearch error details:', JSON.stringify(error.meta.body.error, null, 2));
      }
      if (error.stack) {
        logger.error('Stack trace:', error.stack);
      }
      throw error;
    }
  }

  /**
   * Get current ETH price in USD with caching
   */
  private async getEthPriceUsd(): Promise<number> {
    const now = Date.now();

    // Return cached price if still valid
    if (this.cachedEthPrice !== null && (now - this.ethPriceCacheTime) < this.ETH_PRICE_CACHE_TTL) {
      return this.cachedEthPrice;
    }

    try {
      const result = await this.pool.query(`
        SELECT price FROM latest_prices
        WHERE token_symbol = 'ETH' AND quote_currency = 'USD'
      `);

      if (result.rows.length > 0) {
        this.cachedEthPrice = parseFloat(result.rows[0].price);
        this.ethPriceCacheTime = now;
        return this.cachedEthPrice;
      }
    } catch (error) {
      logger.warn('Failed to fetch ETH price from database, using fallback');
    }

    // Fallback price if database query fails
    const fallbackPrice = 3000;
    this.cachedEthPrice = fallbackPrice;
    this.ethPriceCacheTime = now;
    return fallbackPrice;
  }

  /**
   * Calculate USD price from wei amount and currency address
   */
  private calculatePriceUsd(priceWei: string | null, currencyAddress: string | null, ethPriceUsd: number): number | null {
    if (!priceWei) return null;

    const normalizedCurrency = (currencyAddress || '').toLowerCase();
    const priceNum = safeParsePrice(priceWei);

    if (priceNum === null) return null;

    if (isEthOrWeth(normalizedCurrency) || normalizedCurrency === '' || normalizedCurrency === '0x0000000000000000000000000000000000000000') {
      // ETH or WETH: convert from wei (18 decimals) to ETH, then to USD
      const priceInEth = priceNum / Math.pow(10, ETH_DECIMALS);
      return priceInEth * ethPriceUsd;
    } else if (normalizedCurrency === USDC_ADDRESS) {
      // USDC: convert from smallest unit (6 decimals) to USD (1:1)
      return priceNum / Math.pow(10, USDC_DECIMALS);
    }

    // Unknown currency - can't convert
    return null;
  }

  private async enrichENSNameData(data: any) {
    const name = data.name || '';
    const ensVersion = Number(data.ens_version) === 2 ? 2 : 1;
    const expirationState = getExpirationState(data.expiry_date, ensVersion);
    const saleHistoryState = this.calculateSaleHistoryState(data.last_sale_date);

    // Get ETH price for USD conversion
    const ethPriceUsd = await this.getEthPriceUsd();
    const priceUsd = this.calculatePriceUsd(data.listing_price, data.listing_currency_address, ethPriceUsd);

    return {
      name,
      token_id: data.token_id,
      ens_version: ensVersion,
      owner: data.owner_address?.toLowerCase() || null,
      price: safeParsePrice(data.listing_price),
      price_usd: priceUsd,
      // Lowercase: currency_address is a keyword field, and search filters match it against lowercase
      // addresses. Listing writers store addresses as received (e.g. OpenSea's payment_token).
      currency_address: data.listing_currency_address?.toLowerCase() || null,
      expiry_date: data.expiry_date,
      registration_date: data.registration_date,
      creation_date: data.creation_date,
      character_count: nameCharacterCount(name),
      has_numbers: /\d/.test(name),
      has_emoji: hasEmoji(name),
      is_normalized: isNormalizedName(name),
      status: data.listing_status || 'unlisted',
      tags: this.generateTags(name),
      clubs: data.clubs || [],
      last_sale_price: safeParsePrice(data.last_sale_price),
      last_sale_currency: data.last_sale_currency,
      last_sale_price_usd: this.calculatePriceUsd(data.last_sale_price, data.last_sale_currency, ethPriceUsd),
      listing_created_at: data.listing_created_at,
      listing_expires_at: data.listing_expires_at,
      active_offers_count: data.active_offers_count || 0,
      highest_offer: safeParsePrice(data.highest_offer_wei),
      // Expiration state fields
      is_expired: expirationState.isExpired,
      is_grace_period: expirationState.isGracePeriod,
      is_premium_period: expirationState.isPremiumPeriod,
      days_until_expiry: expirationState.daysUntilExpiry,
      premium_amount_eth: expirationState.premiumAmountEth,
      // Sale history fields
      last_sale_date: saleHistoryState.lastSaleDate,
      has_sales: saleHistoryState.hasSales,
      days_since_last_sale: saleHistoryState.daysSinceLastSale,
      // Google metrics fields
      google_monthly_searches: data.google_monthly_searches || null,
      google_avg_cpc: data.google_avg_cpc || null,
    };
  }

  private generateTags(name: string): string[] {
    const tags: string[] = [];
    const cleanName = name.replace('.eth', '');

    if (cleanName.length <= 3) tags.push('short');
    if (cleanName.length === 4) tags.push('4-letter');
    if (cleanName.length === 5) tags.push('5-letter');
    if (/^\d+$/.test(cleanName)) tags.push('numeric');
    if (/^[a-z]+$/i.test(cleanName)) tags.push('alphabetic');
    if (hasEmoji(cleanName)) {
      tags.push('emoji');
    }

    return tags;
  }

  /**
   * Calculate sale history state for an ENS name
   * Returns whether the name has been sold and how long ago
   */
  private calculateSaleHistoryState(lastSaleDate: string | null): {
    lastSaleDate: string | null;
    hasSales: boolean;
    daysSinceLastSale: number | null;
  } {
    if (!lastSaleDate) {
      return {
        lastSaleDate: null,
        hasSales: false,
        daysSinceLastSale: null,
      };
    }

    const now = new Date();
    const saleDate = new Date(lastSaleDate);
    const daysSinceLastSale = Math.floor((now.getTime() - saleDate.getTime()) / (1000 * 60 * 60 * 24));

    return {
      lastSaleDate,
      hasSales: true,
      daysSinceLastSale,
    };
  }
}