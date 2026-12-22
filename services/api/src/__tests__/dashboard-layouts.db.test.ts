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
vi.mock('../utils/logger', () => ({ logger: {} }));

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
  const { dashboardLayoutsRoutes } = await import('../routes/dashboard-layouts');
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
  const update = (id: number, expectedRevision: number, patch: object, user = 1) =>
    call('PUT', '/' + id, { ...patch, expectedRevision }, user);

  beforeAll(async () => {
    await pool.query(`CREATE SCHEMA ${schema}`);
    for (const filename of [
      '0011_create_users_table.sql', '0916_create_dashboard_layouts.sql',
      '0917_dashboard_sharing.sql', '0918_dashboard_layout_revisions.sql',
    ]) {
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
    expect(saved).toEqual({
      ...body, id: 1, revision: 1, position: 0, createdAt: expect.any(String), updatedAt: expect.any(String),
      isPublic: false, publicSlug: null, publishedAt: null, viewCount: 0, forkCount: 0,
    });
    const components = {
      ...body.components,
      'widget-2': { type: 'twitter-feed', name: 'X', handle: 'ENSMarketBot' },
      'widget-5': { type: 'comment-feed', name: 'Replies', authorInput: 'bob.eth', selectedClubs: ['999'] },
    };
    const changed = {
      ...layouts,
      lg: [{ ...item, x: 1, w: 3, h: 6, moved: true }, { ...item, i: 'widget-2', y: 6 }, { ...item, i: 'widget-5', y: 10 }],
    };
    const edit = await update(1, saved.revision, { layouts: changed, components, colOverride: null });
    expect(edit.statusCode, edit.body).toBe(200);
    expect((await update(1, edit.json().data.revision, { name: 'Renamed' })).statusCode).toBe(200);
    const fetched = (await call('GET', '/1')).json().data;
    expect(fetched).toEqual({
      ...saved, revision: 3, name: 'Renamed', layouts: changed, components, colOverride: null, nextId: 6,
      updatedAt: expect.any(String),
    });
    expect(Date.parse(fetched.updatedAt)).toBeGreaterThanOrEqual(Date.parse(saved.updatedAt));
    expect((await update(1, fetched.revision, { components: {} })).statusCode).toBe(400);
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
    const conflict = await update(3, third.revision, { name: ' First ', isDefault: true, position: 0 });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('DUPLICATE_DASHBOARD_NAME');
    expect((await call('POST', '', { name: 'First', isDefault: true })).statusCode).toBe(409);
    expect((await update(1, first.revision, { position: 3 })).statusCode).toBe(400);
    expect(await list()).toEqual([first, second, third]);

    expect((await update(3, third.revision, { isDefault: true, position: 0 })).statusCode).toBe(200);
    expect(await list()).toMatchObject([
      { id: 3, position: 0, isDefault: true, revision: 2 }, { id: 1, position: 1, isDefault: false, revision: 1 },
      { id: 2, position: 2, revision: 1 },
    ]);
    expect((await update(3, 2, { position: 2 })).statusCode).toBe(200);
    expect((await call('DELETE', '/1')).json().data).toEqual({ message: 'Dashboard deleted' });
    expect((await call('GET', '/1')).statusCode).toBe(404);
    expect(await list()).toMatchObject([{ id: 2, position: 0 }, { id: 3, position: 1, isDefault: true }]);
  });

  it('serializes competing creations and allows only one writer at a given revision', async () => {
    const responses = await Promise.all(Array.from({ length: 11 }, (_, i) =>
      call('POST', '', { name: 'Layout ' + i, isDefault: true })
    ));
    expect(responses.filter((r) => r.statusCode === 201)).toHaveLength(10);
    expect(responses.find((r) => r.statusCode === 400)?.json().error.code).toBe('LIMIT_EXCEEDED');
    expect((await list()).filter((row: { isDefault: boolean }) => row.isDefault)).toHaveLength(1);
    const edits = await Promise.all([update(1, 1, { name: 'First' }), update(1, 1, { name: 'Second' })]);
    expect(edits.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(edits.find((r) => r.statusCode === 409)?.json().error.code).toBe('REVISION_CONFLICT');
    const winner = edits.find((r) => r.statusCode === 200)!.json().data;
    expect(winner.revision).toBe(2);
    expect((await call('GET', '/1')).json().data).toEqual(winner);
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

  const publicPage = async (query = '') => {
    const response = await call('GET', '/public' + query, undefined, 0);
    expect(response.statusCode, response.body).toBe(200);
    return response.json().data;
  };
  const publish = async (id: number, patch: object = {}, user = 1, revision = 1) => {
    const response = await update(id, revision, { ...patch, isPublic: true }, user);
    expect(response.statusCode, response.body).toBe(200);
    return response.json().data;
  };
  const grid = ['widget-1', 'widget-2', 'widget-3'].map((i, index) => ({ i, x: 0, y: index * 6, w: 1, h: 6 }));
  const content = {
    layouts: { lg: grid, md: grid, sm: grid, xs: grid }, nextId: 4, colOverride: 2,
    components: {
      'widget-1': { type: 'portfolio-summary', name: 'Portfolio Summary' },
      'widget-2': { type: 'name-view', name: 'Name', submittedName: null, query: '' },
      'widget-3': { type: 'profile-view', name: 'Profile', submittedUser: 'bob.eth', query: 'bob.eth' },
    },
  };
  const privateContent = {
    ...content,
    components: {
      'widget-1': { ...content.components['widget-1'], name: 'Secret portfolio', address: bob },
      'widget-2': { ...content.components['widget-2'], query: 'secret.eth' },
      'widget-3': { ...content.components['widget-3'], query: 'private draft' },
    },
  };

  it('escapes titles on the wire and preserves both market widgets through publication and copying', async () => {
    const name = 'Tom & Jerry <test> 🌈\u2028line\u2029end';
    const components = {
      p: { type: 'premium', name: 'A < B & C', viewType: 'list', filtersOpen: false,
        filters: { status: ['Premium'], sort: 'expiry_date_desc' } },
      c: { type: 'sales-floor-chart', name: '</script> & "quotes"', period: '24h', category: '999' },
    };
    const created = await call('POST', '', { name, components });
    expect(created.statusCode).toBe(201);
    const shared = await publish(created.json().data.id, {
      components: { ...components, p: { ...components.p, filters: { ...components.p.filters, privateData: 'hidden' } } },
    });
    const path = '/public/' + shared.publicSlug;
    const gallery = await call('GET', '/public', undefined, 0);
    expect(gallery.body).not.toMatch(/[<>&]/);
    expect(gallery.json().data.layouts[0].name).toBe(name);
    const copy = await call('POST', path + '/fork', undefined, 2);
    expect(copy.statusCode).toBe(201);
    const forkName = name + ' (forked)';
    for (const [response, title] of [
      [created, name],
      [await call('GET', path, undefined, 0), name],
      [copy, forkName],
      [await call('GET', '/' + copy.json().data.id, undefined, 2), forkName],
    ] as const) {
      expect(response.headers['content-type']).toContain('application/json');
      expect(response.body).not.toMatch(/[<>&\u2028\u2029]/);
      expect(response.body).toContain('\\u003c/script\\u003e');
      expect(response.json().data.name).toBe(title);
      expect(response.json().data.components).toEqual(components);
    }
  });

  it('only publishes by owner opt-in and exposes a summary and sanitized live layout', async () => {
    const mine = await create('Showcase', true);
    expect(mine).toMatchObject({ isPublic: false, publicSlug: null, publishedAt: null });
    expect((await publicPage()).layouts).toEqual([]);
    expect((await call('PUT', '/1', { isPublic: true }, 0)).statusCode).toBe(401);
    expect((await call('PUT', '/1', { isPublic: true }, 2)).statusCode).toBe(404);
    const shared = await publish(mine.id, privateContent);
    expect(shared).toMatchObject({ ...privateContent, isPublic: true, isDefault: true });
    expect(shared.publicSlug).toMatch(/^[a-zA-Z0-9_-]{16}$/);
    const path = '/public/' + shared.publicSlug;
    const summary = {
      name: mine.name, publicSlug: shared.publicSlug, owner: { address: alice },
      publishedAt: expect.any(String), updatedAt: expect.any(String), widgetCount: 3,
      widgetTypes: expect.arrayContaining(['portfolio-summary', 'name-view', 'profile-view']),
      viewCount: 0, forkCount: 0,
    };
    expect((await publicPage()).layouts).toEqual([summary]);
    expect((await call('GET', path, undefined, 0)).json().data).toEqual({
      ...summary, ...content, viewCount: expect.any(Number),
    });
    expect((await call('GET', '/1', undefined, 2)).statusCode).toBe(404);
    expect((await call('PUT', '/1', { isPublic: false }, 2)).statusCode).toBe(404);
    expect((await update(1, shared.revision, { name: 'Updated', colOverride: null })).statusCode).toBe(200);
    expect((await call('GET', path, undefined, 0)).json().data).toMatchObject({ name: 'Updated', colOverride: null });
    expect((await update(1, 3, { isPublic: false })).json().data.isPublic).toBe(false);
    expect((await publicPage()).layouts).toEqual([]);
    expect((await call('GET', path, undefined, 0)).statusCode).toBe(404);
    expect((await call('GET', path, undefined, 2)).statusCode).toBe(404);
    expect((await call('POST', path + '/fork', undefined, 2)).statusCode).toBe(404);
    expect(await list(2)).toEqual([]);
    expect((await list())[0].components).toEqual(privateContent.components);
    // Saving a further private edit can't accidentally restore the old link.
    const privateEdit = await update(1, 4, { name: 'Private again' });
    expect(privateEdit.json().data).toMatchObject({ isPublic: false, publishedAt: null });
    expect((await call('GET', path, undefined, 0)).statusCode).toBe(404);
    expect((await publish(mine.id, {}, 1, privateEdit.json().data.revision)).publicSlug).toBe(shared.publicSlug);
    const republished = await call('GET', path, undefined, 0);
    expect(republished.headers['cache-control']).toBe('no-store');
    expect(republished.json().data.name).toBe('Private again');
  });

  it('blocks stale private drafts after publication and stale public drafts after unpublishing', async () => {
    const firstTab = await create('First');
    const secondTab = (await call('GET', '/1')).json().data;
    expect(secondTab.revision).toBe(firstTab.revision);
    const draft = { ...content, name: 'Private work', isDefault: true };
    const published = await publish(firstTab.id, {}, 1, firstTab.revision);
    expect(published.revision).toBe(2);
    const path = '/public/' + published.publicSlug;
    const detail = (await call('GET', path, undefined, 0)).json().data;
    expect(detail).not.toHaveProperty('revision');
    expect((await publicPage()).layouts[0]).not.toHaveProperty('revision');
    expect((await call('POST', path + '/fork', undefined, 2)).statusCode).toBe(201);
    const edited = await update(1, published.revision, { name: 'Published edit' });
    expect(edited.json().data).toMatchObject({ revision: 3, viewCount: 1, forkCount: 1 });
    for (const result of [
      await update(1, secondTab.revision, draft),
      await call('PUT', '/1', draft),
      await call('PUT', '/1', { components: draft.components }),
      await update(1, published.revision, { isPublic: false }),
    ]) {
      expect(result.statusCode).toBe(409);
      expect(result.json().error.code).toBe('REVISION_CONFLICT');
    }
    expect((await call('GET', path, undefined, 0)).json().data).toMatchObject({ name: 'Published edit', widgetCount: 0 });
    const unpublished = await update(1, 3, { isPublic: false });
    expect(unpublished.json().data).toMatchObject({ revision: 4, isPublic: false });
    expect((await update(1, 3, { ...draft, isPublic: true })).statusCode).toBe(409);
    expect((await call('PUT', '/1', { isPublic: true })).statusCode).toBe(409);
    expect((await call('GET', path, undefined, 0)).statusCode).toBe(404);
    expect(await list()).toEqual([unpublished.json().data]);
  });

  it('rejects unsafe publication or live edits without changing private or published state', async () => {
    const mine = await create('Draft');
    const unsafe = { components: { a: { type: 'name-view', name: 'Name', submittedName: '../other', query: '' } } };
    expect((await update(1, mine.revision, { ...unsafe, isPublic: true })).statusCode).toBe(400);
    expect(await list()).toEqual([mine]);
    expect((await publicPage()).layouts).toEqual([]);
    const shared = await publish(mine.id);
    expect((await update(1, shared.revision, unsafe)).statusCode).toBe(400);
    expect(await list()).toEqual([shared]);
  });

  it('paginates across owners by publication time and excludes private layouts', async () => {
    const first = await create('First');
    const second = await create('Second', false, 2);
    await create('Private');
    await publish(second.id, content, 2);
    await publish(first.id, content);
    const page = await publicPage('?page=1&limit=1');
    expect(page.layouts).toMatchObject([{ name: 'First', owner: { address: alice } }]);
    expect(page.pagination).toMatchObject({ page: 1, limit: 1, total: 2, totalPages: 2, hasNext: true, hasPrev: false });
    const next = await publicPage('?page=2&limit=1');
    expect(next.layouts).toMatchObject([{ name: 'Second', owner: { address: bob } }]);
    expect(next.pagination).toMatchObject({ page: 2, hasNext: false, hasPrev: true });
    expect((await publicPage('?page=3&limit=1')).layouts).toEqual([]);
    for (const suffix of ['?limit=0', '?limit=51', '?page=-1', '?page=1.5', '/malformed']) {
      expect((await call('GET', '/public' + suffix, undefined, 0)).statusCode).toBe(400);
    }
  });

  it('counts distinct non-owner views and lets only another signed-in user fork a private copy', async () => {
    const source = await create('Shared', true);
    const shared = await publish(source.id, privateContent);
    const path = '/public/' + shared.publicSlug;
    for (const user of [1, 0, 0, 2, 2]) {
      expect((await call('GET', path, undefined, user)).statusCode).toBe(200);
    }
    expect((await list())[0]).toMatchObject({ viewCount: 2, updatedAt: shared.updatedAt, revision: shared.revision });
    const fork = (user: number) => call('POST', path + '/fork', undefined, user);
    expect((await fork(0)).statusCode).toBe(401);
    expect((await fork(1)).statusCode).toBe(409);
    const existing = await create('Personal', true, 2);
    const response = await fork(2);
    expect(response.statusCode, response.body).toBe(201);
    const copy = response.json().data;
    expect(copy.components).toEqual(content.components);
    expect(copy).toMatchObject({
      ...content, revision: 1, position: 1, isDefault: false, isPublic: false, publicSlug: null, publishedAt: null,
      viewCount: 0, forkCount: 0,
    });
    expect(await list(2)).toEqual([existing, copy]);
    expect((await call('GET', '/' + copy.id)).statusCode).toBe(404);
    expect((await fork(2)).json().data.name).not.toBe(copy.name);
    expect((await publicPage()).layouts).toMatchObject([{ viewCount: 2, forkCount: 2 }]);
    expect((await update(copy.id, copy.revision, { colOverride: 4 }, 2)).statusCode).toBe(200);
    expect((await list())[0]).toMatchObject({ ...privateContent, forkCount: 2, revision: shared.revision });
    expect((await call('DELETE', '/1')).statusCode).toBe(200);
    expect((await call('GET', '/' + copy.id, undefined, 2)).json().data).toMatchObject({ ...content, colOverride: 4 });
    expect((await publicPage()).layouts).toEqual([]);
  });

  it('applies the same dashboard limit to forks and only counts successful copies', async () => {
    const shared = await publish((await create('Shared')).id, content);
    for (let n = 1; n <= 9; n++) await create('Personal ' + n, false, 2);
    const fork = () => call('POST', '/public/' + shared.publicSlug + '/fork', undefined, 2);
    const responses = await Promise.all([fork(), fork()]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([201, 400]);
    expect(responses.find((r) => r.statusCode === 400)?.json().error.code).toBe('LIMIT_EXCEEDED');
    expect(await list(2)).toHaveLength(10);
    expect((await list())[0].forkCount).toBe(1);
  });
});
