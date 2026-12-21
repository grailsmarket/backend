/**
 * Run with DASHBOARD_TEST_DATABASE=grails_dashboards_test PGHOST=127.0.0.1
 * and the usual PGPORT, PGUSER and PGPASSWORD. Uses a fresh schema on a
 * local test database only. No app DATABASE_URL or external services.
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import Fastify from 'fastify';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateToken } from '../middleware/auth';
import { commentsRoutes } from '../routes/comments';
import { dashboardLayoutsRoutes } from '../routes/dashboard-layouts';

const database = process.env.DASHBOARD_TEST_DATABASE;
const host = process.env.PGHOST ?? '127.0.0.1';
const local = host === '127.0.0.1' || host === 'localhost' || host.startsWith('/');
const enabled = database && /^[a-z0-9_]+_test$/.test(database) && local;
const schema = 'dashboards_' + randomUUID().replaceAll('-', '');
let pool: Pool;

vi.mock('../../../shared/src', () => ({
  config: { jwt: { secret: 'dashboard-tests-only', expiresIn: '1h' } },
  getPostgresPool: () => pool,
}));
vi.mock('../services/commentQuota', () => ({}));
vi.mock('../queue', () => ({}));

const app = Fastify();
const prefix = '/api/v1/dashboard-layouts';
const alice = '0x' + 'a'.repeat(40);
const bob = '0x' + 'b'.repeat(40);
const token = (id: number) => generateToken({ id, address: id === 1 ? alice : bob });

function call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path = '', payload?: object, user = 1) {
  return app.inject({
    method, url: prefix + path, payload,
    headers: user ? { authorization: `Bearer ${token(user)}` } : {},
  });
}

beforeAll(async () => {
  if (enabled) pool = new Pool({ host, database, options: `-c search_path=${schema}`, max: 4 });
  await app.register(dashboardLayoutsRoutes, { prefix });
  await app.register(commentsRoutes, { prefix: '/api/v1/comments' });
});

afterAll(async () => {
  await app.close();
  await pool?.end();
});

it('requires a valid bearer token on every layout route', async () => {
  for (const [method, path] of [['GET', ''], ['GET', '/1'], ['POST', ''], ['PUT', '/1'], ['DELETE', '/1']] as const) {
    expect((await call(method, path, undefined, 0)).statusCode).toBe(401);
  }
  expect((await app.inject({ url: prefix, headers: { authorization: 'Bearer invalid' } })).statusCode).toBe(401);
});

it('rejects invalid IDs, malformed snapshots and attempts to set the owner or publish', async () => {
  for (const id of ['0', '1abc', '-2', '1.5', '2147483648']) {
    expect((await call('GET', '/' + id)).statusCode).toBe(400);
  }
  for (const body of [
    { name: ' ' }, { name: 'test', userId: 2 }, { name: 'test', isPublic: true },
    { name: 'test', components: { bad: { type: 'unknown' } } },
    { name: 'test', layouts: { lg: [{ i: 'x', w: 1, h: 1, x: 0, y: 0 }], md: [], sm: [], xs: [] } },
  ]) {
    expect((await call('POST', '', body)).statusCode).toBe(400);
  }
  expect((await call('PUT', '/1', {})).statusCode).toBe(400);
});

describe.skipIf(!enabled)('dashboard storage', () => {
  const create = async (name: string, isDefault = false, user = 1) => {
    const response = await call('POST', '', { name, isDefault }, user);
    expect(response.statusCode, response.body).toBe(201);
    return response.json().data;
  };
  const list = async (user = 1) => (await call('GET', '', undefined, user)).json().data.layouts;

  beforeAll(async () => {
    await pool.query(`CREATE SCHEMA ${schema}`);
    for (const filename of ['0011_create_users_table.sql', '0916_create_dashboard_layouts.sql']) {
      await pool.query(readFileSync(join(__dirname, '../../migrations/seq', filename), 'utf8'));
    }
  });

  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE users RESTART IDENTITY CASCADE');
    await pool.query('INSERT INTO users (address) VALUES ($1), ($2)', [alice, bob]);
  });

  it('round-trips the first save, drag, resize, feed settings, nested filters and partial autosaves', async () => {
    const item = { i: 'widget-1', x: 0, y: 0, w: 2, h: 4, minW: 1, minH: 2, static: false };
    const layouts = { lg: [item], md: [item], sm: [item], xs: [{ ...item, w: 1 }] };
    const filters = { search: '🌈', priceRange: { min: 0, max: null }, categories: ['999'], relatedSearch: true };
    const domains = { type: 'domains', name: 'Explorer', viewType: 'grid', filters, filtersOpen: true };
    const body = {
      name: 'My dashboard', layouts, components: { [item.i]: domains },
      colOverride: 2, nextId: 2, isDefault: true,
    };
    const response = await call('POST', '', body);
    expect(response.statusCode, response.body).toBe(201);
    const saved = response.json().data;
    expect(saved).toEqual({ ...body, id: 1, position: 0, createdAt: expect.any(String), updatedAt: expect.any(String) });
    const components = {
      ...body.components,
      'widget-2': { type: 'twitter-feed', name: 'X', handle: 'ENSMarketBot' },
      'widget-5': { type: 'comment-feed', name: 'Replies', authorInput: 'bob.eth', selectedClubs: ['999'] },
    };
    const changed = {
      ...layouts,
      lg: [{ ...item, x: 1, w: 3, h: 6, moved: true }, { ...item, i: 'widget-2', y: 6 }, { ...item, i: 'widget-5', y: 10 }],
    };
    const edit = await call('PUT', '/1', { layouts: changed, components, colOverride: null });
    expect(edit.statusCode, edit.body).toBe(200);
    expect((await call('PUT', '/1', { name: 'Renamed' })).statusCode).toBe(200);
    const fetched = (await call('GET', '/1')).json().data;
    expect(fetched).toEqual({
      ...saved, name: 'Renamed', layouts: changed, components, colOverride: null, nextId: 6, updatedAt: expect.any(String),
    });
    expect(Date.parse(fetched.updatedAt)).toBeGreaterThanOrEqual(Date.parse(saved.updatedAt));
    expect((await call('PUT', '/1', { components: {} })).statusCode).toBe(400);
    expect(await list()).toEqual([fetched]);
  });

  it('isolates lists, IDs, names, writes and defaults between users', async () => {
    const mine = await create('Personal', true);
    expect(await list(2)).toEqual([]);
    const theirs = await create('Personal', true, 2);
    const path = '/' + mine.id;
    for (const method of ['GET', 'PUT', 'DELETE'] as const) {
      const result = await call(method, path, method === 'PUT' ? { name: 'Changed', isDefault: true } : undefined, 2);
      expect(result.statusCode).toBe(404);
      expect(result.json().error.code).toBe('NOT_FOUND');
    }
    expect(await list()).toEqual([mine]);
    expect(await list(2)).toEqual([theirs]);
    await pool.query('DELETE FROM users WHERE id = 1');
    expect((await pool.query('SELECT user_id FROM dashboard_layouts')).rows).toEqual([{ user_id: 2 }]);
  });

  it('rolls back duplicate names and updates default and tab order independently', async () => {
    const first = await create('First', true);
    const second = await create('Second');
    const third = await create('Third');
    const conflict = await call('PUT', '/3', { name: ' First ', isDefault: true, position: 0 });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('DUPLICATE_DASHBOARD_NAME');
    expect((await call('POST', '', { name: 'First', isDefault: true })).statusCode).toBe(409);
    expect((await call('PUT', '/1', { position: 3 })).statusCode).toBe(400);
    expect(await list()).toEqual([first, second, third]);

    expect((await call('PUT', '/3', { isDefault: true, position: 0 })).statusCode).toBe(200);
    expect(await list()).toMatchObject([
      { id: 3, position: 0, isDefault: true }, { id: 1, position: 1, isDefault: false }, { id: 2, position: 2 },
    ]);
    expect((await call('PUT', '/3', { position: 2 })).statusCode).toBe(200);
    expect((await call('DELETE', '/1')).json().data).toEqual({ message: 'Dashboard deleted' });
    expect((await call('GET', '/1')).statusCode).toBe(404);
    expect(await list()).toMatchObject([{ id: 2, position: 0 }, { id: 3, position: 1, isDefault: true }]);
  });

  it('serializes competing creations and partial edits without losing settings', async () => {
    const responses = await Promise.all(Array.from({ length: 11 }, (_, i) =>
      call('POST', '', { name: 'Layout ' + i, isDefault: true })
    ));
    expect(responses.filter((r) => r.statusCode === 201)).toHaveLength(10);
    expect(responses.find((r) => r.statusCode === 400)?.json().error.code).toBe('LIMIT_EXCEEDED');
    expect((await list()).filter((row: { isDefault: boolean }) => row.isDefault)).toHaveLength(1);
    await Promise.all([call('PUT', '/1', { name: 'Updated' }), call('PUT', '/1', { colOverride: 4 })]);
    expect((await call('GET', '/1')).json().data).toMatchObject({ name: 'Updated', colOverride: 4 });
  });

  it('filters visible comments by author separately from name owner and counts only matching clubs', async () => {
    await pool.query(`
      CREATE TABLE ens_names (id int, name text, ens_version int, owner_address text, clubs text[]);
      CREATE TABLE comments (id serial, ens_name_id int, user_id int, body text, body_censored text,
                             status text, created_at timestamp DEFAULT now());
      INSERT INTO comments (ens_name_id, user_id, body, status) VALUES
        (1, 1, 'Match', 'visible'), (1, 2, 'Other author', 'visible'), (1, 1, 'Hidden', 'hidden'),
        (2, 1, 'Other club', 'visible'), (3, 1, 'Other owner', 'visible');
    `);
    await pool.query(`INSERT INTO ens_names VALUES (1, '123.eth', 1, $2, '{999}'),
      (2, 'abc.eth', 1, $2, '{3l}'), (3, '234.eth', 1, $1, '{999}')`, [alice, bob]);
    const feed = (query: string) => app.inject({ url: '/api/v1/comments/feed?' + query });
    expect((await feed('author=invalid')).statusCode).toBe(400);
    expect((await feed('author=' + alice)).json().data.pagination.total).toBe(3);
    const result = await feed(`author=0x${'A'.repeat(40)}&owner=${bob}&clubs=999`);
    expect(result.json().data).toMatchObject({
      comments: [{ body: 'Match', author_address: alice, owner_address: bob }],
      pagination: { total: 1, hasNext: false },
    });
  });
});
