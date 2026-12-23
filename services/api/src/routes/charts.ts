import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { SalesFloorQuery } from '../schemas/sales-floor';
import { getPostgresPool, type APIResponse, CURRENCY_ADDRESSES, sqlOfferIsPublic } from '../../../shared/src';
import { buildClubsCondition, parseClubsFilter } from '../utils/club-filter';

const ChartQuerySchema = z.object({
  period: z.enum(['1d', '7d', '30d', '1y', 'all']).default('7d'),
  'clubs[]': z.union([z.string(), z.array(z.string())]).optional(),
  // Legacy single/comma-separated param, kept for clients that haven't moved to clubs[]
  club: z.string().optional(),
});

type ChartQuery = z.infer<typeof ChartQuerySchema>;

interface TimeConfig {
  interval: string;
  truncUnit: 'hour' | 'day' | 'week' | 'month';
  seriesInterval: string;
}

function getTimeConfig(period: string): TimeConfig {
  if (period === '1d') {
    return { interval: '24 hours', truncUnit: 'hour', seriesInterval: '1 hour' };
  }
  if (period === '7d') {
    return { interval: '7 days', truncUnit: 'day', seriesInterval: '1 day' };
  }
  if (period === '30d') {
    return { interval: '30 days', truncUnit: 'day', seriesInterval: '1 day' };
  }
  if (period === '1y') {
    return { interval: '1 year', truncUnit: 'week', seriesInterval: '1 week' };
  }
  // 'all'
  return { interval: '8 years', truncUnit: 'month', seriesInterval: '1 month' };
}

export async function chartsRoutes(fastify: FastifyInstance) {
  const pool = getPostgresPool();

  fastify.get('/sales-floor', async (request, reply) => {
    const query = SalesFloorQuery.safeParse(request.query);
    if (!query.success) {
      return reply.status(400).send({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Select one club and a period of 1d, 7d or 30d' },
        meta: { timestamp: new Date().toISOString() },
      });
    }

    const { club, period } = query.data;
    const hours = { '1d': 24, '7d': 168, '30d': 720 }[period];
    const limit = 2000;
    try {
      // Read both series at the same instant. Limit the most recent sales
      // before sorting chronologically, keeping the extra row to flag overflow.
      const { rows } = await pool.query<
        | { kind: 'sale'; date: Date; name: string; price_wei: string }
        | { kind: 'floor'; date: Date; name: null; price_wei: string | null }
      >(
        `WITH recent AS (
           SELECT s.id, s.sale_date AS date, en.name, s.sale_price_wei AS price_wei
           FROM sales s JOIN ens_names en ON en.id = s.ens_name_id
           WHERE en.clubs @> ARRAY[$1]::text[]
             AND s.sale_date BETWEEN NOW() - $2 * INTERVAL '1 hour' AND NOW()
             AND LOWER(s.currency_address) IN ($3, $4)
           ORDER BY s.sale_date DESC, s.id DESC
           LIMIT $5
         )
         SELECT 'sale' AS kind, date, name, price_wei, id FROM recent
         UNION ALL
         SELECT 'floor', observed_at, NULL, price_wei, NULL
         FROM club_floor_history
         WHERE club_name = $1
           AND sample_hour >= date_trunc('hour', NOW(), 'UTC') - $2 * INTERVAL '1 hour'
           AND observed_at BETWEEN NOW() - $2 * INTERVAL '1 hour' AND NOW()
         ORDER BY date, id`,
        [club, hours, CURRENCY_ADDRESSES.ETH, CURRENCY_ADDRESSES.WETH, limit + 1],
      );
      const sales = [];
      const floor = [];
      const hour = 3_600_000;
      let previousHour: number | undefined;
      for (const row of rows) {
        const date = row.date.toISOString();
        if (row.kind === 'sale') {
          sales.push({ date, name: row.name, price_wei: row.price_wei });
        } else {
          // A missed worker run must break the line just like an empty market.
          const currentHour = Math.floor(row.date.getTime() / hour);
          if (previousHour !== undefined && currentHour > previousHour + 1) {
            floor.push({ date: new Date((previousHour + 1) * hour).toISOString(), price_wei: null });
          }
          floor.push({ date, price_wei: row.price_wei });
          previousHour = currentHour;
        }
      }
      return reply.header('Cache-Control', 'public, max-age=60').send({
        success: true,
        data: { club, period, sales: sales.slice(-limit), floor, truncated: sales.length > limit },
        meta: { timestamp: new Date().toISOString() },
      });
    } catch (error) {
      request.log.error({ err: error }, 'Sales and floor chart failed');
      return reply.status(500).send({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Failed to fetch sales and floor prices' },
        meta: { timestamp: new Date().toISOString() },
      });
    }
  });

  /**
   * GET /charts/sales
   * Get count of sales per time bucket with source breakdown
   */
  fastify.get('/sales', async (request, reply) => {
    const query = ChartQuerySchema.parse(request.query);
    const timeConfig = getTimeConfig(query.period);
    const clubs = parseClubsFilter(query['clubs[]'], query.club);
    const hasClubFilter = clubs.length > 0;
    const params: unknown[] = [];
    const clubCondition = hasClubFilter ? `AND ${buildClubsCondition(clubs, params)}` : '';

    const fromClause = hasClubFilter
      ? `FROM sales s
             JOIN ens_names en ON s.ens_name_id = en.id`
      : `FROM sales s`;

    try {
      const result = await pool.query(
        `WITH time_series AS (
          SELECT generate_series(
            DATE_TRUNC('${timeConfig.truncUnit}', NOW() - INTERVAL '${timeConfig.interval}'),
            DATE_TRUNC('${timeConfig.truncUnit}', NOW()),
            '${timeConfig.seriesInterval}'::interval
          ) AS date
        ),
        sales_data AS (
          SELECT
            DATE_TRUNC('${timeConfig.truncUnit}', s.sale_date) as date,
            COUNT(*) as total,
            COUNT(*) FILTER (WHERE s.source = 'grails') as grails,
            COUNT(*) FILTER (WHERE s.source = 'opensea') as opensea
          ${fromClause}
          WHERE s.sale_date > NOW() - INTERVAL '${timeConfig.interval}'
          ${clubCondition}
          GROUP BY DATE_TRUNC('${timeConfig.truncUnit}', s.sale_date)
        )
        SELECT
          ts.date,
          COALESCE(sd.total, 0)::int as total,
          COALESCE(sd.grails, 0)::int as grails,
          COALESCE(sd.opensea, 0)::int as opensea
        FROM time_series ts
        LEFT JOIN sales_data sd ON ts.date = sd.date
        ORDER BY ts.date ASC`,
        params
      );

      const response: APIResponse = {
        success: true,
        data: {
          period: query.period,
          clubs: clubs.length > 0 ? clubs : null,
          points: result.rows.map(row => ({
            date: row.date.toISOString(),
            total: row.total,
            grails: row.grails,
            opensea: row.opensea,
          })),
        },
        meta: {
          timestamp: new Date().toISOString(),
          version: '1.0.0',
        },
      };

      return reply.send(response);
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({
        success: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Failed to fetch sales chart data',
        },
        meta: {
          timestamp: new Date().toISOString(),
        },
      });
    }
  });

  /**
   * GET /charts/volume
   * Get total sales volume per time bucket with source breakdown (ETH/WETH only)
   */
  fastify.get('/volume', async (request, reply) => {
    const query = ChartQuerySchema.parse(request.query);
    const timeConfig = getTimeConfig(query.period);
    const clubs = parseClubsFilter(query['clubs[]'], query.club);
    const hasClubFilter = clubs.length > 0;
    const params: unknown[] = [CURRENCY_ADDRESSES.ETH, CURRENCY_ADDRESSES.WETH];
    const clubCondition = hasClubFilter ? `AND ${buildClubsCondition(clubs, params)}` : '';

    const fromClause = hasClubFilter
      ? `FROM sales s
             JOIN ens_names en ON s.ens_name_id = en.id`
      : `FROM sales s`;

    try {
      const result = await pool.query(
        `WITH time_series AS (
          SELECT generate_series(
            DATE_TRUNC('${timeConfig.truncUnit}', NOW() - INTERVAL '${timeConfig.interval}'),
            DATE_TRUNC('${timeConfig.truncUnit}', NOW()),
            '${timeConfig.seriesInterval}'::interval
          ) AS date
        ),
        volume_data AS (
          SELECT
            DATE_TRUNC('${timeConfig.truncUnit}', s.sale_date) as date,
            SUM(s.sale_price_wei::numeric) as total,
            COALESCE(SUM(s.sale_price_wei::numeric) FILTER (WHERE s.source = 'grails'), 0) as grails,
            COALESCE(SUM(s.sale_price_wei::numeric) FILTER (WHERE s.source = 'opensea'), 0) as opensea
          ${fromClause}
          WHERE s.sale_date > NOW() - INTERVAL '${timeConfig.interval}'
            AND (s.currency_address = $1 OR s.currency_address = $2)
          ${clubCondition}
          GROUP BY DATE_TRUNC('${timeConfig.truncUnit}', s.sale_date)
        )
        SELECT
          ts.date,
          COALESCE(vd.total, 0)::text as total,
          COALESCE(vd.grails, 0)::text as grails,
          COALESCE(vd.opensea, 0)::text as opensea
        FROM time_series ts
        LEFT JOIN volume_data vd ON ts.date = vd.date
        ORDER BY ts.date ASC`,
        params
      );

      const response: APIResponse = {
        success: true,
        data: {
          period: query.period,
          clubs: clubs.length > 0 ? clubs : null,
          points: result.rows.map(row => ({
            date: row.date.toISOString(),
            total: row.total,
            grails: row.grails,
            opensea: row.opensea,
          })),
        },
        meta: {
          timestamp: new Date().toISOString(),
          version: '1.0.0',
        },
      };

      return reply.send(response);
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({
        success: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Failed to fetch volume chart data',
        },
        meta: {
          timestamp: new Date().toISOString(),
        },
      });
    }
  });

  /**
   * GET /charts/listings
   * Get count of listings created per time bucket with source breakdown
   */
  fastify.get('/listings', async (request, reply) => {
    const query = ChartQuerySchema.parse(request.query);
    const timeConfig = getTimeConfig(query.period);
    const clubs = parseClubsFilter(query['clubs[]'], query.club);
    const hasClubFilter = clubs.length > 0;
    const params: unknown[] = [];
    const clubCondition = hasClubFilter ? `AND ${buildClubsCondition(clubs, params)}` : '';

    const fromClause = hasClubFilter
      ? `FROM listings l
             JOIN ens_names en ON l.ens_name_id = en.id`
      : `FROM listings l`;

    try {
      const result = await pool.query(
        `WITH time_series AS (
          SELECT generate_series(
            DATE_TRUNC('${timeConfig.truncUnit}', NOW() - INTERVAL '${timeConfig.interval}'),
            DATE_TRUNC('${timeConfig.truncUnit}', NOW()),
            '${timeConfig.seriesInterval}'::interval
          ) AS date
        ),
        listings_data AS (
          SELECT
            DATE_TRUNC('${timeConfig.truncUnit}', l.created_at) as date,
            COUNT(*) as total,
            COUNT(*) FILTER (WHERE l.source = 'grails') as grails,
            COUNT(*) FILTER (WHERE l.source = 'opensea') as opensea
          ${fromClause}
          WHERE l.created_at > NOW() - INTERVAL '${timeConfig.interval}'
          ${clubCondition}
          GROUP BY DATE_TRUNC('${timeConfig.truncUnit}', l.created_at)
        )
        SELECT
          ts.date,
          COALESCE(ld.total, 0)::int as total,
          COALESCE(ld.grails, 0)::int as grails,
          COALESCE(ld.opensea, 0)::int as opensea
        FROM time_series ts
        LEFT JOIN listings_data ld ON ts.date = ld.date
        ORDER BY ts.date ASC`,
        params
      );

      const response: APIResponse = {
        success: true,
        data: {
          period: query.period,
          clubs: clubs.length > 0 ? clubs : null,
          points: result.rows.map(row => ({
            date: row.date.toISOString(),
            total: row.total,
            grails: row.grails,
            opensea: row.opensea,
          })),
        },
        meta: {
          timestamp: new Date().toISOString(),
          version: '1.0.0',
        },
      };

      return reply.send(response);
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({
        success: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Failed to fetch listings chart data',
        },
        meta: {
          timestamp: new Date().toISOString(),
        },
      });
    }
  });

  /**
   * GET /charts/registrations
   * Get registration volume and cost over time
   */
  fastify.get('/registrations', async (request, reply) => {
    const query = ChartQuerySchema.parse(request.query);
    const timeConfig = getTimeConfig(query.period);
    const clubs = parseClubsFilter(query['clubs[]'], query.club);
    const hasClubFilter = clubs.length > 0;
    const params: unknown[] = [];
    const clubCondition = hasClubFilter ? `AND ${buildClubsCondition(clubs, params)}` : '';

    const fromClause = hasClubFilter
      ? `FROM registrations r
             JOIN ens_names en ON r.ens_name_id = en.id`
      : `FROM registrations r`;

    try {
      const result = await pool.query(
        `WITH time_series AS (
          SELECT generate_series(
            DATE_TRUNC('${timeConfig.truncUnit}', NOW() - INTERVAL '${timeConfig.interval}'),
            DATE_TRUNC('${timeConfig.truncUnit}', NOW()),
            '${timeConfig.seriesInterval}'::interval
          ) AS date
        ),
        registration_data AS (
          SELECT
            DATE_TRUNC('${timeConfig.truncUnit}', r.registration_date) as date,
            COUNT(*) as count,
            SUM(r.total_cost_wei::numeric) FILTER (WHERE r.currency_address IS NULL) as total_cost_wei,
            AVG(r.total_cost_wei::numeric) FILTER (WHERE r.currency_address IS NULL) as avg_cost_wei,
            SUM(r.base_cost_wei::numeric) FILTER (WHERE r.currency_address IS NULL) as total_base_cost_wei,
            SUM(r.premium_wei::numeric) FILTER (WHERE r.currency_address IS NULL) as total_premium_wei,
            COUNT(*) FILTER (WHERE r.premium_wei::numeric > 0) as premium_count,
            SUM(r.total_cost_usd) as total_cost_usd
          ${fromClause}
          WHERE r.registration_date > NOW() - INTERVAL '${timeConfig.interval}'
          ${clubCondition}
          GROUP BY DATE_TRUNC('${timeConfig.truncUnit}', r.registration_date)
        )
        SELECT
          ts.date,
          COALESCE(rd.count, 0)::int as count,
          COALESCE(rd.total_cost_wei, 0)::text as total_cost_wei,
          COALESCE(rd.avg_cost_wei, 0)::text as avg_cost_wei,
          COALESCE(rd.total_base_cost_wei, 0)::text as total_base_cost_wei,
          COALESCE(rd.total_premium_wei, 0)::text as total_premium_wei,
          COALESCE(rd.premium_count, 0)::int as premium_count,
          COALESCE(rd.total_cost_usd, 0)::text as total_cost_usd
        FROM time_series ts
        LEFT JOIN registration_data rd ON ts.date = rd.date
        ORDER BY ts.date ASC`,
        params
      );

      const response: APIResponse = {
        success: true,
        data: {
          period: query.period,
          clubs: clubs.length > 0 ? clubs : null,
          points: result.rows.map(row => ({
            date: row.date.toISOString(),
            count: row.count,
            total_cost_wei: row.total_cost_wei,
            avg_cost_wei: row.avg_cost_wei,
            total_base_cost_wei: row.total_base_cost_wei,
            total_premium_wei: row.total_premium_wei,
            premium_count: row.premium_count,
            // *_wei: ETH-paid registrations only; USD: every registration
            total_cost_usd: row.total_cost_usd,
          })),
        },
        meta: {
          timestamp: new Date().toISOString(),
          version: '1.0.0',
        },
      };

      return reply.send(response);
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({
        success: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Failed to fetch registrations chart data',
        },
        meta: {
          timestamp: new Date().toISOString(),
        },
      });
    }
  });

  /**
   * GET /charts/offers
   * Get count of offers created per time bucket with source breakdown
   */
  fastify.get('/offers', async (request, reply) => {
    const query = ChartQuerySchema.parse(request.query);
    const timeConfig = getTimeConfig(query.period);
    const clubs = parseClubsFilter(query['clubs[]'], query.club);
    const hasClubFilter = clubs.length > 0;
    const params: unknown[] = [];
    const clubCondition = hasClubFilter ? `AND ${buildClubsCondition(clubs, params)}` : '';

    const fromClause = hasClubFilter
      ? `FROM offers o
             JOIN ens_names en ON o.ens_name_id = en.id`
      : `FROM offers o`;

    try {
      const result = await pool.query(
        `WITH time_series AS (
          SELECT generate_series(
            DATE_TRUNC('${timeConfig.truncUnit}', NOW() - INTERVAL '${timeConfig.interval}'),
            DATE_TRUNC('${timeConfig.truncUnit}', NOW()),
            '${timeConfig.seriesInterval}'::interval
          ) AS date
        ),
        offers_data AS (
          SELECT
            DATE_TRUNC('${timeConfig.truncUnit}', o.created_at) as date,
            COUNT(*) as total,
            COUNT(*) FILTER (WHERE o.source = 'grails') as grails,
            COUNT(*) FILTER (WHERE o.source = 'opensea') as opensea
          ${fromClause}
          WHERE o.created_at > NOW() - INTERVAL '${timeConfig.interval}'
          AND ${sqlOfferIsPublic('o')}
          ${clubCondition}
          GROUP BY DATE_TRUNC('${timeConfig.truncUnit}', o.created_at)
        )
        SELECT
          ts.date,
          COALESCE(od.total, 0)::int as total,
          COALESCE(od.grails, 0)::int as grails,
          COALESCE(od.opensea, 0)::int as opensea
        FROM time_series ts
        LEFT JOIN offers_data od ON ts.date = od.date
        ORDER BY ts.date ASC`,
        params
      );

      const response: APIResponse = {
        success: true,
        data: {
          period: query.period,
          clubs: clubs.length > 0 ? clubs : null,
          points: result.rows.map(row => ({
            date: row.date.toISOString(),
            total: row.total,
            grails: row.grails,
            opensea: row.opensea,
          })),
        },
        meta: {
          timestamp: new Date().toISOString(),
          version: '1.0.0',
        },
      };

      return reply.send(response);
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({
        success: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Failed to fetch offers chart data',
        },
        meta: {
          timestamp: new Date().toISOString(),
        },
      });
    }
  });
}
