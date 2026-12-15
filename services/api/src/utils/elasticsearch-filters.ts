/**
 * Shared Elasticsearch filter and sort building utilities
 * Used by both /search and /watchlist/search endpoints
 */

import { esExpiryPhaseQuery, esWithinGracePeriodQuery } from '../../../shared/src';
import { ETH_LIKE_CURRENCIES, USDC_ADDRESS, ethWeiToUsdcUnits } from './listing-price';

export interface ESFilterOptions {
  // Search query
  q?: string;

  // Pagination
  page?: number;
  limit?: number;

  // Price filters, in ETH wei
  minPrice?: string;
  maxPrice?: string;
  // Latest ETH/USD price (getEthUsdPrice), to match USDC listings against minPrice/maxPrice.
  // Without it, a price filter leaves USDC listings out.
  ethUsdPrice?: number | null;

  // Offer filters
  minOffer?: string;
  maxOffer?: string;

  // Length filters
  minLength?: number | string;
  maxLength?: number | string;

  // Count filters (require PostgreSQL - not in ES index)
  minWatchersCount?: number | string;
  maxWatchersCount?: number | string;
  minViewCount?: number | string;
  maxViewCount?: number | string;
  minClubsCount?: number | string;
  maxClubsCount?: number | string;

  // Legacy character filters
  hasEmoji?: boolean | string;
  hasNumbers?: boolean | string;

  // Tri-state character filters: 'include' | 'exclude' | 'only'
  digits?: string;
  letters?: string;
  emoji?: string;
  repeatingChars?: string;

  // String pattern filters
  contains?: string;
  startsWith?: string;
  endsWith?: string;
  doesNotContain?: string;
  doesNotStartWith?: string;
  doesNotEndWith?: string;

  // Listing status filters
  listed?: boolean | string;
  showListings?: boolean | string;
  showUnlisted?: boolean | string;

  // Offer filter
  hasOffer?: boolean | string;

  // Marketplace filter
  marketplace?: string;

  // Club filters
  clubs?: string[];
  excludeClubs?: string[];
  inAnyClub?: boolean | string;

  // Owner filter (resolved address)
  resolvedOwnerAddress?: string | null;

  // Unified status filter: 'registered' | 'grace' | 'premium' | 'available' | 'all'
  // Supports single value or array for multiple statuses (OR logic)
  status?: string | string[];

  // Legacy expiration filters
  isExpired?: boolean | string;
  isGracePeriod?: boolean | string;
  isPremiumPeriod?: boolean | string;
  expiringWithinDays?: number | string;

  // Include expired names (default: false)
  includeExpired?: boolean | string;

  // Sale history filters
  hasSales?: boolean | string;
  lastSoldAfter?: string;
  lastSoldBefore?: string;
  minDaysSinceLastSale?: number | string;
  maxDaysSinceLastSale?: number | string;

  // Creation date filters
  minCreationDate?: string;
  maxCreationDate?: string;

  // For watchlist: restrict to specific ENS names
  ensNames?: string[];

  // Sort options
  sortBy?: string;
  sortOrder?: string;
}

export interface ESQueryResult {
  must: any[];
  filter: any[];
  sort: any[];
  minScore?: number;
}

/**
 * Build Elasticsearch filter and must arrays from filter options
 */
export function buildESFilters(options: ESFilterOptions): { must: any[]; filter: any[] } {
  const must: any[] = [];
  const filter: any[] = [];

  const {
    q,
    minPrice,
    maxPrice,
    ethUsdPrice,
    minOffer,
    maxOffer,
    minLength,
    maxLength,
    hasEmoji,
    hasNumbers,
    digits,
    letters,
    emoji,
    repeatingChars,
    contains,
    startsWith,
    endsWith,
    doesNotContain,
    doesNotStartWith,
    doesNotEndWith,
    listed,
    showListings,
    showUnlisted,
    hasOffer,
    clubs,
    excludeClubs,
    inAnyClub,
    resolvedOwnerAddress,
    status,
    isExpired,
    isGracePeriod,
    isPremiumPeriod,
    expiringWithinDays,
    includeExpired,
    hasSales,
    lastSoldAfter,
    lastSoldBefore,
    minDaysSinceLastSale,
    maxDaysSinceLastSale,
    minCreationDate,
    maxCreationDate,
    ensNames,
    sortBy,
  } = options;

  // Exclude placeholder names from all searches
  filter.push({
    bool: {
      must_not: [
        { prefix: { 'name.keyword': 'token-' } },
        { prefix: { 'name.keyword': '[' } }
      ]
    }
  });

  // Determine when to apply the "exclude premium/available" filter
  // This filter excludes names past their grace period (premium and available statuses;
  // 90 days after expiry for v1 names, 28 for ENSv2 names)
  //
  // By default, show ALL statuses (registered, grace, premium, available)
  // Only apply the exclusion filter when:
  // 1. owner filter is set (Profile Names tab should only show registered/grace)
  // 2. sortBy=expiry_date (sorting by expiry doesn't make sense for expired names)
  // 3. sortBy=price (expired names can't have active listings)
  //
  // Skip the filter when:
  // - includeExpired is explicitly true
  // - explicit expiration/status filters are set (user knows what they want)
  const hasExplicitStatusFilter = status !== undefined &&
    (Array.isArray(status) ? status.length > 0 && !status.includes('all') : status !== 'all');
  const hasExplicitExpirationFilter =
    isExpired !== undefined ||
    isGracePeriod !== undefined ||
    isPremiumPeriod !== undefined ||
    hasExplicitStatusFilter;

  // Only apply the default "exclude premium/available" filter for specific cases
  const shouldExcludePremiumAvailable =
    includeExpired !== true &&
    includeExpired !== 'true' &&
    !hasExplicitExpirationFilter &&
    (resolvedOwnerAddress || sortBy === 'expiry_date' || sortBy === 'price' || sortBy === 'listing_date' || sortBy === 'listing_expiry');

  if (shouldExcludePremiumAvailable) {
    filter.push({
      bool: {
        should: [
          { bool: { must_not: { exists: { field: 'expiry_date' } } } },
          esWithinGracePeriodQuery()
        ],
        minimum_should_match: 1
      }
    });
  }

  // Exclude subnames - only match *.eth pattern (not *.*.eth or deeper)
  filter.push({
    bool: {
      must_not: [
        { wildcard: { 'name.keyword': '*.*.eth' } },
        { prefix: { 'name.keyword': 'token-' } },
        { prefix: { 'name.keyword': '[' } }
      ]
    }
  });

  // Hide names that aren't in ENSIP-15 normalized form (e.g. "Jesse.eth"). They're real
  // tokens but unreachable, since normalizing gives a different name. must_not on `false`
  // (rather than requiring `true`) so docs indexed before the field existed still match.
  // Kept for owner-filtered queries (a profile shows what the wallet holds; the frontend
  // flags invalid names) and explicit name lists (watchlist).
  const hasEnsNamesFilter = !!ensNames && ensNames.length > 0;
  if (!resolvedOwnerAddress && !hasEnsNamesFilter) {
    filter.push({
      bool: {
        must_not: [{ term: { is_normalized: false } }]
      }
    });
  }

  // Restrict to specific ENS names (for watchlist)
  if (ensNames && ensNames.length > 0) {
    filter.push({
      terms: { 'name.keyword': ensNames.map(n => n.toLowerCase()) }
    });
  }

  // Filter by listing status
  if (listed === 'true' || listed === true || showListings === true || showListings === 'true' || sortBy === 'price' || sortBy === 'listing_date' || sortBy === 'listing_expiry') {
    filter.push({ term: { status: 'active' } });
  } else if (listed === 'false' || listed === false || showUnlisted === true || showUnlisted === 'true') {
    filter.push({
      bool: {
        must_not: [{ term: { status: 'active' } }]
      }
    });
  }

  // Filter by offer status
  if (hasOffer === 'true' || hasOffer === true) {
    filter.push({
      bool: {
        must: [
          { exists: { field: 'highest_offer' } },
          { range: { highest_offer: { gt: 0 } } }
        ]
      }
    });
  } else if (hasOffer === 'false' || hasOffer === false) {
    filter.push({
      bool: {
        should: [
          { bool: { must_not: { exists: { field: 'highest_offer' } } } },
          { range: { highest_offer: { lte: 0 } } }
        ],
        minimum_should_match: 1
      }
    });
  }

  // Search query
  if (q) {
    const normalizedQuery = q.toLowerCase();
    const queryWithEth = normalizedQuery.endsWith('.eth') ? normalizedQuery : `${normalizedQuery}.eth`;

    must.push({
      bool: {
        should: [
          { term: { 'name.keyword': { value: queryWithEth, boost: 1000 } } },
          { term: { 'name.keyword': { value: normalizedQuery, boost: 1000 } } },
          { match: { name: { query: q, boost: 10 } } },
          { prefix: { name: { value: q, boost: 5 } } },
          { match: { 'name.ngram': { query: q, boost: 1 } } },
        ],
        minimum_should_match: 1,
      },
    });
  }

  // Price filters. `price` is in the listing currency's smallest unit, so each currency gets
  // its own range: ETH/WETH (or no currency, which the wal-listener treats as ETH) use the
  // ETH wei bounds as they are, USDC uses them converted at the current ETH/USD price.
  if (minPrice || maxPrice) {
    const ethRange: any = {};
    if (minPrice) ethRange.gte = minPrice;
    if (maxPrice) ethRange.lte = maxPrice;
    const byCurrency: any[] = [
      { bool: { filter: [{ terms: { currency_address: ['', ...ETH_LIKE_CURRENCIES] } }, { range: { price: ethRange } }] } },
      { bool: { must_not: [{ exists: { field: 'currency_address' } }], filter: [{ range: { price: ethRange } }] } },
    ];
    if (ethUsdPrice) {
      const usdcRange: any = {};
      if (minPrice) usdcRange.gte = ethWeiToUsdcUnits(minPrice, ethUsdPrice);
      if (maxPrice) usdcRange.lte = ethWeiToUsdcUnits(maxPrice, ethUsdPrice);
      byCurrency.push({ bool: { filter: [{ term: { currency_address: USDC_ADDRESS } }, { range: { price: usdcRange } }] } });
    }
    filter.push({ bool: { should: byCurrency, minimum_should_match: 1 } });
  }

  // Offer filters
  if (minOffer || maxOffer) {
    const range: any = {};
    if (minOffer) range.gte = minOffer;
    if (maxOffer) range.lte = maxOffer;
    filter.push({ range: { highest_offer: range } });
  }

  // Length filters: character_count is the label's length in graphemes (see nameCharacterCount),
  // the same field the character_count sort uses
  if (minLength || maxLength) {
    const range: any = {};
    if (minLength) range.gte = parseInt(String(minLength));
    if (maxLength) range.lte = parseInt(String(maxLength));
    filter.push({ range: { character_count: range } });
  }

  // String pattern filters
  if (contains) {
    const normalizedContains = contains.toLowerCase();
    filter.push({
      wildcard: {
        'name.keyword': {
          value: `*${normalizedContains}*`,
          case_insensitive: true
        }
      }
    });
  }

  if (startsWith) {
    const normalizedStartsWith = startsWith.toLowerCase();
    filter.push({
      prefix: {
        'name.keyword': {
          value: normalizedStartsWith,
          case_insensitive: true
        }
      }
    });
  }

  if (endsWith) {
    const normalizedEndsWith = endsWith.toLowerCase();
    filter.push({
      wildcard: {
        'name.keyword': {
          value: `*${normalizedEndsWith}.eth`,
          case_insensitive: true
        }
      }
    });
  }

  if (doesNotContain) {
    const normalizedDoesNotContain = doesNotContain.toLowerCase();
    filter.push({
      bool: {
        must_not: {
          wildcard: {
            'name.keyword': {
              value: `*${normalizedDoesNotContain}*`,
              case_insensitive: true
            }
          }
        }
      }
    });
  }

  if (doesNotStartWith) {
    const normalizedDoesNotStartWith = doesNotStartWith.toLowerCase();
    filter.push({
      bool: {
        must_not: {
          wildcard: {
            'name.keyword': {
              value: `${normalizedDoesNotStartWith}*`,
              case_insensitive: true
            }
          }
        }
      }
    });
  }

  if (doesNotEndWith) {
    const normalizedDoesNotEndWith = doesNotEndWith.toLowerCase();
    filter.push({
      bool: {
        must_not: {
          wildcard: {
            'name.keyword': {
              value: `*${normalizedDoesNotEndWith}.eth`,
              case_insensitive: true
            }
          }
        }
      }
    });
  }

  // Legacy emoji filter
  if (hasEmoji !== undefined) {
    filter.push({ term: { has_emoji: hasEmoji === 'true' || hasEmoji === true } });
  }

  // Legacy numbers filter
  if (hasNumbers !== undefined) {
    filter.push({ term: { has_numbers: hasNumbers === 'true' || hasNumbers === true } });
  }

  // Tri-state digits filter
  if (digits === 'exclude') {
    filter.push({ term: { has_numbers: false } });
  } else if (digits === 'only') {
    filter.push({
      script: {
        script: {
          source: "/^[0-9]+\\.eth$/.matcher(doc['name.keyword'].value).matches()",
          lang: 'painless',
        },
      },
    });
  }

  // Tri-state letters filter
  if (letters === 'exclude') {
    filter.push({
      script: {
        script: {
          source: "!(/[a-zA-Z]/.matcher(doc['name.keyword'].value.replace('.eth', '')).find())",
          lang: 'painless',
        },
      },
    });
  } else if (letters === 'only') {
    filter.push({
      script: {
        script: {
          source: "/^[a-zA-Z]+\\.eth$/.matcher(doc['name.keyword'].value).matches()",
          lang: 'painless',
        },
      },
    });
  }

  // Tri-state emoji filter
  if (emoji === 'exclude') {
    filter.push({ term: { has_emoji: false } });
  } else if (emoji === 'only') {
    filter.push({ term: { has_emoji: true } });
    filter.push({
      script: {
        script: {
          source: "!(/[a-zA-Z0-9]/.matcher(doc['name.keyword'].value.replace('.eth', '')).find())",
          lang: 'painless',
        },
      },
    });
  }

  // Tri-state repeatingChars filter
  if (repeatingChars === 'exclude') {
    filter.push({
      script: {
        script: {
          source: `
            def label = doc['name.keyword'].value.replace('.eth', '');
            if (label.length() == 0) return true;
            def firstChar = label.charAt(0);
            for (int i = 1; i < label.length(); i++) {
              if (label.charAt(i) != firstChar) {
                return true;
              }
            }
            return false;
          `,
          lang: 'painless',
        },
      },
    });
  } else if (repeatingChars === 'only') {
    filter.push({
      script: {
        script: {
          source: `
            def label = doc['name.keyword'].value.replace('.eth', '');
            if (label.length() == 0) return false;
            def firstChar = label.charAt(0);
            for (int i = 1; i < label.length(); i++) {
              if (label.charAt(i) != firstChar) {
                return false;
              }
            }
            return true;
          `,
          lang: 'painless',
        },
      },
    });
  }

  // Clubs filter - handle special values 'none' and 'any'
  if (clubs && clubs.length > 0) {
    if (clubs.includes('none')) {
      // 'none' means names NOT in any club
      filter.push({ bool: { must_not: { exists: { field: 'clubs' } } } });
    } else if (clubs.includes('any')) {
      // 'any' means names in at least one club
      filter.push({ exists: { field: 'clubs' } });
    } else {
      // Regular club filter - match any of the specified clubs
      filter.push({ terms: { clubs: clubs } });
    }
  }

  // Exclude clubs filter - can be used standalone or with clubs='any'
  // Excludes names that are in ANY of the specified clubs
  if (excludeClubs && excludeClubs.length > 0) {
    filter.push({ bool: { must_not: { terms: { clubs: excludeClubs } } } });
  }

  // inAnyClub filter
  if (inAnyClub !== undefined) {
    const wantInClub = inAnyClub === 'true' || inAnyClub === true;
    if (wantInClub) {
      filter.push({ exists: { field: 'clubs' } });
    } else {
      filter.push({ bool: { must_not: { exists: { field: 'clubs' } } } });
    }
  }

  // Owner filter
  if (resolvedOwnerAddress) {
    filter.push({ term: { owner: resolvedOwnerAddress } });
  }

  // Unified status filter - supports single value or array (OR logic for multiple)
  if (status && status !== 'all') {
    const statuses = Array.isArray(status) ? status.filter(s => s !== 'all') : [status];

    if (statuses.length > 0) {
      filter.push({ exists: { field: 'expiry_date' } });

      // Helper to build range query for a single status
      const buildStatusRange = (s: string): any => {
        switch (s) {
          case 'registered':
          case 'grace':
          case 'premium':
          case 'available':
            return esExpiryPhaseQuery(s);
          default:
            return null;
        }
      };

      if (statuses.length === 1) {
        // Single status - add directly
        const rangeQuery = buildStatusRange(statuses[0]);
        if (rangeQuery) {
          filter.push(rangeQuery);
        }
      } else {
        // Multiple statuses - use bool.should (OR logic)
        const shouldClauses = statuses
          .map(buildStatusRange)
          .filter((q): q is any => q !== null);

        if (shouldClauses.length > 0) {
          filter.push({
            bool: {
              should: shouldClauses,
              minimum_should_match: 1
            }
          });
        }
      }
    }
  }

  // Legacy expiration filters
  if (isExpired !== undefined) {
    const wantExpired = isExpired === 'true' || isExpired === true;
    filter.push({ exists: { field: 'expiry_date' } });
    if (wantExpired) {
      filter.push({ range: { expiry_date: { lte: 'now' } } });
    } else {
      filter.push({ range: { expiry_date: { gt: 'now' } } });
    }
  }

  if (isGracePeriod !== undefined) {
    const wantGracePeriod = isGracePeriod === 'true' || isGracePeriod === true;
    filter.push({ exists: { field: 'expiry_date' } });
    if (wantGracePeriod) {
      filter.push(esExpiryPhaseQuery('grace'));
    } else {
      filter.push({ bool: { must_not: [esExpiryPhaseQuery('grace')] } });
    }
  }

  if (isPremiumPeriod !== undefined) {
    const wantPremiumPeriod = isPremiumPeriod === 'true' || isPremiumPeriod === true;
    filter.push({ exists: { field: 'expiry_date' } });
    if (wantPremiumPeriod) {
      filter.push(esExpiryPhaseQuery('premium'));
    } else {
      filter.push({ bool: { must_not: [esExpiryPhaseQuery('premium')] } });
    }
  }

  if (expiringWithinDays !== undefined) {
    const days = parseInt(String(expiringWithinDays));
    filter.push({
      bool: {
        must: [
          { exists: { field: 'expiry_date' } },
          { range: { expiry_date: { gt: 'now', lte: `now+${days}d` } } }
        ],
      },
    });
  }

  // Sale history filters
  if (hasSales !== undefined) {
    filter.push({ term: { has_sales: hasSales === 'true' || hasSales === true } });
  }

  if (lastSoldAfter) {
    filter.push({
      range: {
        last_sale_date: { gte: lastSoldAfter },
      },
    });
  }

  if (lastSoldBefore) {
    filter.push({
      range: {
        last_sale_date: { lte: lastSoldBefore },
      },
    });
  }

  if (minDaysSinceLastSale !== undefined) {
    const days = parseInt(String(minDaysSinceLastSale));
    filter.push({
      range: {
        last_sale_date: { lte: `now-${days}d` },
      },
    });
  }

  if (maxDaysSinceLastSale !== undefined) {
    const days = parseInt(String(maxDaysSinceLastSale));
    filter.push({
      range: {
        last_sale_date: { gte: `now-${days}d` },
      },
    });
  }

  // Creation date filters
  if (minCreationDate) {
    filter.push({
      range: {
        creation_date: { gte: minCreationDate },
      },
    });
  }

  if (maxCreationDate) {
    filter.push({
      range: {
        creation_date: { lte: maxCreationDate },
      },
    });
  }

  return { must, filter };
}

/**
 * Build Elasticsearch sort array from sort options
 */
export function buildESSort(options: {
  sortBy?: string;
  sortOrder?: string;
  q?: string;
  resolvedOwnerAddress?: string | null;
}): any[] {
  const { sortBy, sortOrder, q, resolvedOwnerAddress } = options;
  const sort: any[] = [];

  if (sortBy) {
    const order = sortOrder || 'desc';

    if (sortBy === 'price') {
      sort.push({
        'price_usd': {
          order,
          missing: '_last'
        }
      });
    } else if (sortBy === 'last_sale_price') {
      sort.push({
        'last_sale_price_usd': {
          order,
          missing: '_last'
        }
      });
    } else if (sortBy === 'offer') {
      sort.push({
        'highest_offer': {
          order,
          missing: '_last'
        }
      });
    } else if (sortBy === 'watchers_count') {
      sort.push({
        [sortBy]: {
          order,
          missing: '_last'
        }
      });
    } else if (sortBy === 'listing_date') {
      sort.push({
        'listing_created_at': {
          order,
          missing: '_last'
        }
      });
    } else if (sortBy === 'listing_expiry') {
      sort.push({
        'listing_expires_at': {
          order,
          missing: '_last'
        }
      });
    } else if (sortBy === 'google_monthly_searches' || sortBy === 'google_avg_cpc') {
      sort.push({ [sortBy]: { order, missing: '_last' } });
    } else if (sortBy === 'alphabetical') {
      sort.push({ 'name.keyword': { order } });
    } else if (sortBy === 'character_count') {
      // Thousands of names share each length: tie-break by name so pages don't overlap
      sort.push({ character_count: { order, missing: '_last' } });
      sort.push({ 'name.keyword': { order: 'asc' } });
    } else {
      sort.push({ [sortBy]: { order } });
    }
  } else if (q) {
    sort.push({ _score: { order: 'desc' } });
    sort.push({ 'name.keyword': { order: 'asc' } });
  } else if (resolvedOwnerAddress) {
    sort.push({ 'name.keyword': { order: 'asc' } });
  } else {
    // Default sort: just _score to let ES naturally mix results
    // No secondary sort to avoid biasing toward listed or unlisted names
    sort.push({ _score: { order: 'desc' } });
  }

  return sort;
}

/**
 * Calculate minimum score based on query length
 */
export function calculateMinScore(q?: string): number | undefined {
  if (!q) return undefined;

  if (q.length <= 3) {
    return 1.0;
  } else if (q.length <= 5) {
    return 5.0;
  } else {
    return 20.0;
  }
}

/**
 * Build complete ES query object
 */
export function buildESQuery(options: ESFilterOptions & { from?: number }): {
  index: string;
  body: {
    query: { bool: { must: any[]; filter: any[] } };
    min_score?: number;
    from: number;
    size: number;
    sort: any[];
  };
} {
  const { must, filter } = buildESFilters(options);
  const sort = buildESSort({
    sortBy: options.sortBy,
    sortOrder: options.sortOrder,
    q: options.q,
    resolvedOwnerAddress: options.resolvedOwnerAddress,
  });
  const minScore = calculateMinScore(options.q);
  const from = options.from ?? ((options.page ?? 1) - 1) * (options.limit ?? 20);
  const size = options.limit ?? 20;

  return {
    index: 'ens_names',
    body: {
      query: {
        bool: {
          must: must.length > 0 ? must : [{ match_all: {} }],
          filter,
        },
      },
      min_score: minScore,
      from,
      size,
      sort,
    },
  };
}
