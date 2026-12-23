import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import Fastify from 'fastify';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { refreshClubFloor } from '../../../shared/src/db/club-floor';
import { chartsRoutes } from '../routes/charts';

const mixedCaseWeth = vi.hoisted(() => '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2');
const currencies = vi.hoisted(() => ({ ETH: 'eth', WETH: mixedCaseWeth.toLowerCase() }));
vi.mock('../../../shared/src/config', () => ({ CURRENCY_ADDRESSES: currencies }));
vi.mock('../../../shared/src', () => ({ CURRENCY_ADDRESSES: currencies, getPostgresPool: () => pool }));

const database = process.env.DASHBOARD_TEST_DATABASE;
const host = process.env.PGHOST ?? '127.0.0.1';
const local = host === '127.0.0.1' || host === 'localhost' || host.startsWith('/');
const enabled = database && /^[a-z0-9_]+_test$/.test(database) && local;
const schema = 'floor_' + randomUUID().replaceAll('-', '');
let pool: Pool;
const app = Fastify();
const get = (query: string) => app.inject({ url: '/charts/sales-floor?' + query });

beforeAll(async () => {
  if (enabled) pool = new Pool({ host, database, options: `-c search_path=${schema}` });
  await app.register(chartsRoutes, { prefix: '/charts' });
});
afterAll(async () => {
  await app.close();
  await pool?.end();
});

it.each(['', 'club=', 'club=a,b', 'club=a&club=b', 'club=999&period=24h', 'club=999&period=all'])(
  'rejects invalid chart query %s before reading the database', async (query) => {
    const response = await get(query);
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('VALIDATION_ERROR');
  },
);

describe.skipIf(!enabled)('sales and floor history', () => {
  beforeAll(async () => {
    await pool.query(`
      CREATE SCHEMA ${schema};
      CREATE TABLE clubs (name text PRIMARY KEY, floor_price_wei varchar(78), floor_price_currency varchar(42),
                          last_floor_update timestamptz);
      CREATE TABLE ens_names (id serial PRIMARY KEY, name text, clubs text[], expiry_date timestamptz);
      CREATE TABLE listings (ens_name_id int, price_wei varchar(78), currency_address varchar(42),
                             status text DEFAULT 'active', expires_at timestamptz);
      CREATE TABLE sales (id serial PRIMARY KEY, ens_name_id int, sale_price_wei varchar(78),
                          currency_address varchar(42), sale_date timestamptz);
      INSERT INTO clubs(name) VALUES ('999'), ('other');
      INSERT INTO ens_names(name, clubs, expiry_date) VALUES
        ('123.eth', '{999}', NULL), ('other.eth', '{other}', NULL), ('456.eth', '{999}', NOW() - interval '1 day'),
        ('abc.123.eth', '{999}', NULL), ('token-1', '{999}', NULL);
    `);
    await pool.query(readFileSync(join(__dirname, '../../migrations/seq/0919_club_floor_history.sql'), 'utf8'));
  });
  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE listings, sales, club_floor_history');
  });

  it('records the lowest eligible ETH or WETH listing once per hour, including empty markets', async () => {
    await pool.query(`
      INSERT INTO listings VALUES (1,'100','eth'), (1,'99','${currencies.WETH}'), (1,'1','usdc'), (2,'2','eth'),
        (3,'3','eth'), (4,'4','eth'), (5,'5','eth');
      INSERT INTO listings VALUES (1,'6','eth','sold',NULL), (1,'7','eth','active',NOW() - interval '1 second');
    `);
    expect(await refreshClubFloor(pool, '999')).toEqual({ floorPrice: '99' });
    expect((await pool.query("SELECT floor_price_currency FROM clubs WHERE name = '999'")).rows[0].floor_price_currency)
      .toBe(currencies.WETH);
    await pool.query('TRUNCATE listings');
    expect(await refreshClubFloor(pool, '999')).toEqual({ floorPrice: null });
    expect(await refreshClubFloor(pool, 'other')).toEqual({ floorPrice: null });
    expect((await get('club=999')).json().data.floor).toEqual([{ date: expect.any(String), price_wei: '99' }]);
    expect((await get('club=other')).json().data.floor).toEqual([{ date: expect.any(String), price_wei: null }]);
  });

  it('still updates the floor when the history sample cannot be written', async () => {
    await pool.query("INSERT INTO listings VALUES (1,'7','eth')");
    await pool.query('ALTER TABLE club_floor_history RENAME TO club_floor_history_unavailable');
    try {
      const { floorPrice, historyError } = await refreshClubFloor(pool, '999');
      expect(floorPrice).toBe('7');
      expect(historyError).toBeInstanceOf(Error);
      expect((await pool.query("SELECT floor_price_wei FROM clubs WHERE name = '999'")).rows[0].floor_price_wei)
        .toBe('7');
    } finally {
      await pool.query('ALTER TABLE club_floor_history_unavailable RENAME TO club_floor_history');
    }
  });

  it('records history in the hour the floor was calculated, not the hour it was saved', async () => {
    const calculatedAt = new Date('2026-01-01T04:59:59.900Z');
    const query = vi.fn((text: string, values: unknown[]) => pool.query(text, values));
    query.mockResolvedValueOnce({ rows: [{ floor_price_wei: '7', last_floor_update: calculatedAt }] } as never);
    expect(await refreshClubFloor({ query } as unknown as Pool, '999')).toEqual({ floorPrice: '7' });
    expect((await pool.query('SELECT sample_hour, observed_at, price_wei FROM club_floor_history')).rows).toEqual([
      { sample_hour: new Date('2026-01-01T04:00:00.000Z'), observed_at: calculatedAt, price_wei: '7' },
    ]);
  });

  it('includes mixed-case WETH in both sales and floor snapshots', async () => {
    await pool.query(`INSERT INTO sales(ens_name_id, sale_price_wei, currency_address, sale_date)
      VALUES (1, '12', $1, NOW() - interval '1 minute'), (1, '11', $2, NOW()), (1, '10', 'usdc', NOW())`,
      [mixedCaseWeth, currencies.WETH]);
    await pool.query(`INSERT INTO listings(ens_name_id, price_wei, currency_address)
      VALUES (1, '8', $1), (1, '9', 'eth'), (1, '1', 'usdc')`, [mixedCaseWeth]);
    await refreshClubFloor(pool, '999');
    const response = await get('club=999&period=1d');
    expect(response.statusCode, response.body).toBe(200);
    const { sales, floor } = response.json().data;
    expect.soft(sales.map((sale: { price_wei: string }) => sale.price_wei)).toEqual(['12', '11']);
    expect(floor).toEqual([{ date: expect.any(String), price_wei: '8' }]);
    expect((await pool.query("SELECT floor_price_currency FROM clubs WHERE name = '999'")).rows[0].floor_price_currency)
      .toBe(currencies.WETH);
  });

  it('filters both series by time and club, preserves wei and separates missing hours', async () => {
    await pool.query(`
      INSERT INTO sales(ens_name_id, sale_price_wei, currency_address, sale_date) VALUES
        (1,'9007199254740993123','${currencies.WETH}',NOW() - interval '2 hours'),
        (1,'11','eth',NOW() - interval '2 days'), (1,'12','eth',NOW() - interval '15 days'),
        (1,'13','eth',NOW() - interval '31 days'), (1,'14','usdc',NOW()), (2,'15','eth',NOW()),
        (1,'16','eth',NOW() + interval '1 day');
      INSERT INTO club_floor_history
        SELECT '999', date_trunc('hour', t, 'UTC'), t, '42'
        FROM (SELECT NOW() - h * interval '1 hour' AS t FROM unnest(ARRAY[2,5,50,800]) h) times;
    `);
    const response = await get('club=999&period=1d');
    expect(response.statusCode, response.body).toBe(200);
    const data = response.json().data;
    expect(data).toMatchObject({ club: '999', period: '1d', truncated: false,
      sales: [{ name: '123.eth', price_wei: '9007199254740993123' }] });
    expect(data.floor.map((p: {price_wei: string | null}) => p.price_wei)).toEqual(['42', null, '42']);
    for (const point of [...data.floor, ...data.sales]) expect(new Date(point.date).toISOString()).toBe(point.date);
    const week = (await get('club=999')).json().data;
    expect(week.period).toBe('7d');
    expect(week.sales).toHaveLength(2);
    expect(week.floor).toHaveLength(5);
    const month = (await get('club=999&period=30d')).json().data;
    expect(month.sales).toHaveLength(3);
    expect(month.sales[0].price_wei).toBe('12');
    expect(month.floor).toHaveLength(5);
    expect((await get('club=empty')).json().data).toMatchObject({ sales: [], floor: [], truncated: false });
  });

  it('returns the latest 2000 individual sales in chronological order', async () => {
    await pool.query(`INSERT INTO sales(ens_name_id, sale_price_wei, currency_address, sale_date)
      SELECT 1, i::text, 'eth', NOW() - i * interval '1 second' FROM generate_series(1,2001) i`);
    const { sales, truncated } = (await get('club=999')).json().data;
    expect(truncated).toBe(true);
    expect(sales).toHaveLength(2000);
    expect(sales[0].price_wei).toBe('2000');
    expect(sales.at(-1).price_wei).toBe('1');
  });
});
