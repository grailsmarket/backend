/**
 * Private offers through the /api/v1/offers routes, against a real Postgres: who sees an
 * is_private offer, whether totals match the rows, and what POST /offers stores and queues.
 * Auth is the real middleware with JWTs signed by a test secret, so a missing, invalid or
 * "Bearer undefined" token (what the app sends when signed out) goes through optionalAuth as in
 * production. Order verification, compromised-name checks and the job queue are stubbed.
 *
 * Skipped unless OFFERS_TEST_DATABASE_URL points at a local database whose name ends in _test;
 * its public schema is wiped and rebuilt (minimal ens_names/offers/price_feeds + migration 0914).
 *
 *   OFFERS_TEST_DATABASE_URL=postgresql://postgres:dev@127.0.0.1:<port>/grails_offers_test \
 *     npx vitest run src/__tests__/private-offers.db.test.ts
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import Fastify, { type FastifyInstance } from 'fastify';
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';

const URL_ = process.env.OFFERS_TEST_DATABASE_URL;
const safe = !!URL_ && /@(127\.0\.0\.1|localhost)(:\d+)?\/[a-z0-9_]+_test$/.test(URL_);

const { testPool, sent } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const pg = require('pg');
  const url = process.env.OFFERS_TEST_DATABASE_URL;
  return {
    testPool: url ? new pg.Pool({ connectionString: url, max: 2 }) : null,
    sent: [] as Array<{ name: string; data: any }>,
  };
});

// Only what the offers routes and the auth middleware use: the real SQL helpers and config, a
// pool on the test database, and no fee check (orders here are stubs)
vi.mock('../../../shared/src', async () => ({
  ...(await import('../../../shared/src/utils/listing-price')),
  ...(await import('../../../shared/src/utils/offer-visibility')),
  ...(await import('../../../shared/src/db/name-lookup')),
  config: (await import('../../../shared/src/config')).config,
  getPostgresPool: () => testPool,
  validateFeeInOrder: () => ({ valid: true }),
}));
vi.mock('../services/ensv2-orders', () => ({ checkOrderForName: async () => ({ ok: true }) }));
vi.mock('../services/order-verification', () => ({
  getNameRefById: async (id: number) => ({ id }),
  verifyOfferOrder: async ({ orderData }: any) => ({
    ok: true,
    amountWei: orderData.amount,
    currencyAddress: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
    orderHash: orderData.hash,
  }),
}));
vi.mock('../services/compromised-names', () => ({
  applyCompromisedToOfferRows: async (rows: any[]) => rows,
  getOfferBlockReason: async () => null,
}));
vi.mock('../queue', () => ({
  getQueueClient: async () => ({
    send: async (name: string, data: any) => {
      sent.push({ name, data });
      return 'job-id';
    },
  }),
  QUEUE_NAMES: { EXPIRE_ORDERS: 'expire-orders' },
}));

import { config } from '../../../shared/src';
import { generateToken } from '../middleware/auth';
import { offersRoutes } from '../routes/offers';

const BUYER = '0x00000000000000000000000000000000000000b1';
const OWNER = '0x00000000000000000000000000000000000000a1';
const OWNER_CHECKSUM = '0x00000000000000000000000000000000000000A1'; // owner_address case must not matter
const OTHER = '0x00000000000000000000000000000000000000c1'; // owns other.eth, made the public offer
const STRANGER = '0x00000000000000000000000000000000000000d1';
const ETH = '1000000000000000000';

describe.skipIf(!safe)('private offers', () => {
  let app: FastifyInstance;
  let ids: { privateOnName: number; publicOnName: number; privateOnOther: number };
  const originalSecret = config.jwt.secret;

  const token = (address: string) => generateToken({ id: 1, address });
  const get = (url: string, auth?: string) =>
    app.inject({
      method: 'GET',
      url: `/api/v1/offers${url}`,
      headers: auth === undefined ? {} : { authorization: auth.startsWith('Bearer') ? auth : `Bearer ${token(auth)}` },
    });
  const offerIds = (res: any) => res.json().data.offers.map((o: any) => o.id);

  beforeAll(async () => {
    config.jwt.secret = 'private-offers-test-secret';
    await testPool!.query(`
      DROP SCHEMA public CASCADE; CREATE SCHEMA public;
      CREATE TABLE ens_names (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        token_id TEXT,
        owner_address VARCHAR(42),
        ens_version INTEGER DEFAULT 1,
        highest_offer_id INTEGER
      );
      CREATE TABLE offers (
        id SERIAL PRIMARY KEY,
        ens_name_id INTEGER REFERENCES ens_names(id),
        buyer_address VARCHAR NOT NULL,
        offer_amount_wei VARCHAR NOT NULL,
        currency_address VARCHAR DEFAULT '0x0000000000000000000000000000000000000000',
        order_hash VARCHAR,
        order_data JSONB NOT NULL,
        status VARCHAR NOT NULL DEFAULT 'pending',
        created_at TIMESTAMP DEFAULT NOW(),
        expires_at TIMESTAMPTZ,
        source VARCHAR NOT NULL DEFAULT 'grails'
      );
      CREATE TABLE price_feeds (token_symbol TEXT, quote_currency TEXT, price NUMERIC, timestamp TIMESTAMPTZ);
    `);
    await testPool!.query(readFileSync(join(__dirname, '../../migrations/seq/0914_offers_is_private.sql'), 'utf8'));
    app = Fastify();
    await app.register(offersRoutes, { prefix: '/api/v1/offers' });
  });
  afterAll(async () => {
    config.jwt.secret = originalSecret;
    await app?.close();
    await testPool?.end();
  });
  beforeEach(async () => {
    sent.length = 0;
    await testPool!.query('TRUNCATE offers, ens_names RESTART IDENTITY CASCADE');
    await testPool!.query(
      `INSERT INTO ens_names (name, token_id, owner_address) VALUES ('private.eth', '1', $1), ('other.eth', '2', $2)`,
      [OWNER_CHECKSUM, OTHER]
    );
    const r = await testPool!.query(
      `INSERT INTO offers (ens_name_id, buyer_address, offer_amount_wei, order_data, is_private) VALUES
         (1, $1, $3, '{}', TRUE),   -- private, the highest on private.eth
         (1, $2, $4, '{}', FALSE),  -- public on private.eth
         (2, $1, $4, '{}', TRUE)    -- private on other.eth (owned by OTHER)
       RETURNING id`,
      [BUYER, OTHER, `2${ETH.slice(1)}`, ETH]
    );
    const [a, b, c] = r.rows.map((row: { id: number }) => row.id);
    ids = { privateOnName: a, publicOnName: b, privateOnOther: c };
  });

  it('migration 0914 defaults existing and new rows to public', async () => {
    const col = await testPool!.query(
      `SELECT is_nullable, column_default FROM information_schema.columns WHERE table_name = 'offers' AND column_name = 'is_private'`
    );
    expect(col.rows[0]).toEqual({ is_nullable: 'NO', column_default: 'false' });
  });

  describe('GET /name/:name', () => {
    it('shows signed-out callers and strangers public offers only, with a matching total', async () => {
      for (const auth of [undefined, 'Bearer undefined', 'Bearer not-a-jwt', STRANGER, OTHER]) {
        const res = await get('/name/private.eth', auth);
        expect(res.statusCode).toBe(200);
        expect(offerIds(res)).toEqual([ids.publicOnName]);
        expect(res.json().data.pagination.total).toBe(1);
      }
    });

    it('shows the buyer and the owner the private offer, in display order', async () => {
      for (const viewer of [BUYER, OWNER]) {
        const res = await get('/name/private.eth', viewer);
        expect(offerIds(res)).toEqual([ids.privateOnName, ids.publicOnName]);
        expect(res.json().data.pagination.total).toBe(2);
        expect(res.json().data.offers[0].is_private).toBe(true);
      }
    });
  });

  describe('GET /:id', () => {
    it('answers 404 for a private offer to anyone but its buyer and the owner', async () => {
      for (const auth of [undefined, 'Bearer undefined', STRANGER, OTHER]) {
        const res = await get(`/${ids.privateOnName}`, auth);
        expect(res.statusCode).toBe(404);
        expect(res.json().error.code).toBe('OFFER_NOT_FOUND');
      }
      for (const viewer of [BUYER, OWNER]) {
        const res = await get(`/${ids.privateOnName}`, viewer);
        expect(res.statusCode).toBe(200);
        expect(res.json().data.id).toBe(ids.privateOnName);
      }
      expect((await get(`/${ids.publicOnName}`)).statusCode).toBe(200);
    });
  });

  describe('PUT /:id', () => {
    const put = (id: number, address: string, status: string) =>
      app.inject({
        method: 'PUT',
        url: `/api/v1/offers/${id}`,
        headers: { authorization: `Bearer ${token(address)}` },
        payload: { status },
      });

    it("answers 404 for a private offer the caller can't see, as for a missing id (403 would confirm it exists)", async () => {
      for (const status of ['rejected', 'accepted', 'expired']) {
        const res = await put(ids.privateOnName, STRANGER, status);
        expect(res.statusCode).toBe(404);
        expect(res.json().error.code).toBe('OFFER_NOT_FOUND');
      }
      expect((await put(999999, STRANGER, 'rejected')).statusCode).toBe(404);
      // A public offer is visible to everyone, so a stranger still gets 403
      expect((await put(ids.publicOnName, STRANGER, 'rejected')).statusCode).toBe(403);
    });

    it('keeps the buyer/owner rules for the parties to a private offer', async () => {
      expect((await put(ids.privateOnName, OWNER, 'rejected')).statusCode).toBe(403); // only the buyer cancels
      const res = await put(ids.privateOnName, BUYER, 'rejected');
      expect(res.statusCode).toBe(200);
      expect(res.json().data.status).toBe('rejected');
    });
  });

  describe('GET /buyer/:address', () => {
    it("shows each viewer only the buyer's private offers they are party to", async () => {
      const cases: Array<[string | undefined, number[]]> = [
        [undefined, []],
        [STRANGER, []],
        [BUYER, [ids.privateOnName, ids.privateOnOther]],
        [OWNER, [ids.privateOnName]], // owns private.eth, not other.eth
        [OTHER, [ids.privateOnOther]], // owns other.eth
      ];
      for (const [viewer, expected] of cases) {
        const res = await get(`/buyer/${BUYER}?status=pending`, viewer);
        expect(offerIds(res).sort()).toEqual([...expected].sort());
        expect(res.json().data.pagination.total).toBe(expected.length);
      }
    });
  });

  describe('GET /owner/:address', () => {
    it("hides private offers on the owner's names from everyone but the owner and their buyers", async () => {
      const cases: Array<[string | undefined, number[]]> = [
        [undefined, [ids.publicOnName]],
        [STRANGER, [ids.publicOnName]],
        [OWNER, [ids.privateOnName, ids.publicOnName]],
        [BUYER, [ids.privateOnName, ids.publicOnName]],
      ];
      for (const [viewer, expected] of cases) {
        const res = await get(`/owner/${OWNER}?status=pending`, viewer);
        expect(offerIds(res).sort()).toEqual([...expected].sort());
        expect(res.json().data.pagination.total).toBe(expected.length);
      }
    });
  });

  describe('POST /', () => {
    const post = (body: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/offers',
        headers: { authorization: `Bearer ${token(BUYER)}` },
        payload: { ensNameId: 2, buyerAddress: BUYER, offerAmountWei: ETH, ...body },
      });

    it('stores isPrivate and keeps a private offer out of the highest offer', async () => {
      const res = await post({ orderData: { amount: ETH, hash: '0x01' }, isPrivate: true });
      expect(res.statusCode).toBe(201);
      expect(res.json().data.is_private).toBe(true);
      expect(sent.map((j) => j.name)).toEqual(['validate-offer-balance']);
    });

    it('defaults to public and queues the highest offer update', async () => {
      const res = await post({ orderData: { amount: ETH, hash: '0x02' } });
      expect(res.statusCode).toBe(201);
      expect(res.json().data.is_private).toBe(false);
      expect(sent.map((j) => j.name)).toEqual(['update-highest-offer', 'validate-offer-balance']);
    });

    it('rejects a non-boolean isPrivate', async () => {
      const res = await post({ orderData: { amount: ETH, hash: '0x03' }, isPrivate: 'yes' });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect((await testPool!.query(`SELECT COUNT(*)::int AS n FROM offers WHERE order_data->>'orderHash' = '0x03'`)).rows[0].n).toBe(0);
    });
  });
});
