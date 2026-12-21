import { randomBytes } from 'crypto';
import type { Pool, PoolClient } from 'pg';
import {
  type CreateDashboard,
  type UpdateDashboard,
  MAX_DASHBOARDS_PER_USER,
  normalizeNextId,
  publicDashboardContent,
  validateDashboardState,
} from '../schemas/dashboard-layouts';

export type DashboardLayout = CreateDashboard & {
  id: number;
  revision: number;
  position: number;
  isPublic: boolean;
  publicSlug: string | null;
  publishedAt: Date | null;
  viewCount: number;
  forkCount: number;
  createdAt: Date;
  updatedAt: Date;
};

const columns = `id, revision, name, position, col_override AS "colOverride", layouts, components,
  next_id AS "nextId", is_default AS "isDefault", created_at AS "createdAt", updated_at AS "updatedAt",
  is_public AS "isPublic", public_slug AS "publicSlug", published_at AS "publishedAt",
  view_count AS "viewCount", fork_count AS "forkCount"`;

export class DashboardError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export async function listDashboards(pool: Pool, userId: number) {
  const result = await pool.query<DashboardLayout>(
    `SELECT ${columns} FROM dashboard_layouts WHERE user_id = $1 ORDER BY position`,
    [userId]
  );
  return result.rows;
}

export async function getDashboard(db: Pool | PoolClient, userId: number, id: number) {
  const result = await db.query<DashboardLayout>(
    `SELECT ${columns} FROM dashboard_layouts WHERE user_id = $1 AND id = $2`,
    [userId, id]
  );
  if (!result.rows.length) throw new DashboardError(404, 'NOT_FOUND', 'Dashboard layout not found');
  return result.rows[0];
}

// Serialize edits to the same user's collection, including the first insert.
// This keeps partial autosaves, tab order, the limit and default changes atomic.
async function withUserLock<T>(pool: Pool, userId: number, write: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const user = await client.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId]);
    if (!user.rowCount) throw new DashboardError(401, 'UNAUTHORIZED', 'User no longer exists');

    const result = await write(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    if (error instanceof Error && 'constraint' in error && error.constraint === 'dashboard_layouts_user_name') {
      throw new DashboardError(409, 'DUPLICATE_DASHBOARD_NAME', 'A dashboard with that name already exists');
    }
    throw error;
  } finally {
    client.release();
  }
}

async function clearDefault(client: PoolClient, userId: number) {
  await client.query('UPDATE dashboard_layouts SET is_default = FALSE WHERE user_id = $1 AND is_default', [userId]);
}

async function insertDashboard(client: PoolClient, userId: number, body: CreateDashboard, sourceId?: number) {
  const { rows } = await client.query<{ name: string }>(
    'SELECT name FROM dashboard_layouts WHERE user_id = $1', [userId]
  );
  const position = rows.length;
  if (position >= MAX_DASHBOARDS_PER_USER) {
    throw new DashboardError(400, 'LIMIT_EXCEEDED', `Maximum of ${MAX_DASHBOARDS_PER_USER} dashboards allowed`);
  }
  let name = body.name;
  if (sourceId) {
    const taken = new Set(rows.map((row) => row.name));
    let copy = 1;
    do {
      const suffix = copy === 1 ? ' (forked)' : ` (forked ${copy})`;
      name = body.name.slice(0, 100 - suffix.length).replace(/[\uD800-\uDBFF]$/, '') + suffix;
      copy++;
    } while (taken.has(name));
  }
  if (body.isDefault) await clearDefault(client, userId);
  const nextId = normalizeNextId(body.nextId, body.components);
  const result = await client.query<DashboardLayout>(
    `INSERT INTO dashboard_layouts (user_id, name, position, col_override, layouts, components, next_id, is_default, forked_from_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING ${columns}`,
    [userId, name, position, body.colOverride, body.layouts, body.components, nextId, body.isDefault, sourceId]
  );
  return result.rows[0];
}

export function createDashboard(pool: Pool, userId: number, body: CreateDashboard) {
  validateDashboardState(body);
  return withUserLock(pool, userId, (client) => insertDashboard(client, userId, body));
}

export function updateDashboard(pool: Pool, userId: number, id: number, patch: UpdateDashboard) {
  return withUserLock(pool, userId, async (client) => {
    const current = await getDashboard(client, userId, id);
    // A draft from another tab may predate publication. Never silently rebase
    // it on the current visibility, even for clients that omit the revision.
    const { expectedRevision, ...changes } = patch;
    const conflict = () => new DashboardError(409, 'REVISION_CONFLICT', 'This dashboard changed. Reload it before saving.');
    if (expectedRevision !== current.revision) throw conflict();
    // Each supplied map is a snapshot (including removals). Omitted fields survive partial PUTs.
    const updated = { ...current, ...changes };
    validateDashboardState(updated);
    const nextId = normalizeNextId(updated.nextId, updated.components);
    if (updated.isPublic) publicDashboardContent(updated);
    const slug = current.publicSlug ?? (updated.isPublic ? randomBytes(12).toString('base64url') : null);

    if (updated.position !== current.position) {
      const shift = current.position < updated.position ? -1 : 1;
      const moved = await client.query(
        `UPDATE dashboard_layouts SET position = position + $1
         WHERE user_id = $2 AND id <> $3 AND position BETWEEN LEAST($4::int, $5::int) AND GREATEST($4, $5)`,
        [shift, userId, id, current.position, updated.position]
      );
      if (moved.rowCount !== Math.abs(current.position - updated.position)) {
        throw new DashboardError(400, 'VALIDATION_ERROR', 'Dashboard position is out of range');
      }
    }
    if (updated.isDefault && !current.isDefault) await clearDefault(client, userId);

    const result = await client.query<DashboardLayout>(
      `UPDATE dashboard_layouts
       SET name = $3, position = $4, col_override = $5, layouts = $6, components = $7, next_id = $8, is_default = $9,
           is_public = $10, public_slug = $11, published_at = CASE WHEN $10 THEN COALESCE(published_at, NOW()) END,
           revision = revision + 1
       WHERE user_id = $1 AND id = $2 AND revision = $12 RETURNING ${columns}`,
      [userId, id, updated.name, updated.position, updated.colOverride, updated.layouts,
        updated.components, nextId, updated.isDefault, updated.isPublic, slug, expectedRevision]
    );
    if (!result.rowCount) throw conflict();
    return result.rows[0];
  });
}

export function deleteDashboard(pool: Pool, userId: number, id: number) {
  return withUserLock(pool, userId, async (client) => {
    const { rows } = await client.query<{ position: number }>(
      'DELETE FROM dashboard_layouts WHERE user_id = $1 AND id = $2 RETURNING position',
      [userId, id]
    );
    if (!rows.length) throw new DashboardError(404, 'NOT_FOUND', 'Dashboard layout not found');
    await client.query(
      'UPDATE dashboard_layouts SET position = position - 1 WHERE user_id = $1 AND position > $2',
      [userId, rows[0].position]
    );
  });
}

// Public responses deliberately exclude layout IDs, account IDs, default,
// tab order, fork ancestry and all other owner-only fields.
const summary = `d.name, d.public_slug AS "publicSlug", d.published_at AS "publishedAt",
  d.updated_at AS "updatedAt", d.view_count AS "viewCount", d.fork_count AS "forkCount",
  json_build_object('address', u.address) AS owner,
  ARRAY(SELECT value->>'type' FROM jsonb_each(d.components)) AS "widgetTypes"`;

type PublicSummary = {
  name: string;
  publicSlug: string;
  publishedAt: Date;
  updatedAt: Date;
  viewCount: number;
  forkCount: number;
  owner: { address: string };
  widgetTypes: string[];
};
type Content = Pick<CreateDashboard, 'layouts' | 'components' | 'nextId' | 'colOverride'>;

export async function listPublicDashboards(pool: Pool, page: number, limit: number) {
  // One snapshot for results and count, even for an empty page. Don't ship
  // full grid and filter documents from Postgres for gallery cards.
  const { rows } = await pool.query<{ total: number; items: PublicSummary[] }>(
    `SELECT (SELECT COUNT(*)::int FROM dashboard_layouts WHERE is_public) AS total,
            COALESCE(json_agg(card), '[]'::json) AS items
     FROM (
       SELECT ${summary}
       FROM dashboard_layouts d JOIN users u ON u.id = d.user_id
       WHERE d.is_public
       ORDER BY d.published_at DESC, d.id DESC
       LIMIT $1 OFFSET $2
     ) card`,
    [limit, (page - 1) * limit]
  );
  const { total, items } = rows[0];
  const totalPages = Math.ceil(total / limit);
  return {
    layouts: items.map((item) => ({ ...item, widgetCount: item.widgetTypes.length })),
    pagination: { page, limit, total, totalPages, hasNext: page < totalPages, hasPrev: page > 1 },
  };
}

export async function getPublicDashboard(pool: Pool, slug: string, viewer: string) {
  const { rows } = await pool.query<PublicSummary & Content & { id: number; user_id: number }>(
    `SELECT ${summary}, d.id, d.user_id, d.layouts, d.components, d.col_override AS "colOverride", d.next_id AS "nextId"
     FROM dashboard_layouts d JOIN users u ON u.id = d.user_id
     WHERE d.public_slug = $1 AND d.is_public`,
    [slug]
  );
  if (!rows.length) throw new DashboardError(404, 'NOT_FOUND', 'Public dashboard not found');
  const { id, user_id, layouts, components, colOverride, nextId, ...card } = rows[0];
  const content = publicDashboardContent({ layouts, components, colOverride, nextId });
  if (viewer !== `user:${user_id}`) {
    const views = await pool.query<{ view_count: number }>(
      `WITH new_view AS (
         INSERT INTO dashboard_views (dashboard_id, viewer_identifier)
         SELECT id, $2 FROM dashboard_layouts WHERE id = $1 AND is_public
         ON CONFLICT DO NOTHING RETURNING dashboard_id
       )
       UPDATE dashboard_layouts SET view_count = view_count + 1
       WHERE id IN (SELECT dashboard_id FROM new_view) AND is_public RETURNING view_count`,
      [id, viewer]
    );
    if (views.rows.length) card.viewCount = views.rows[0].view_count;
  }
  return { ...card, widgetCount: card.widgetTypes.length, ...content };
}

export function forkDashboard(pool: Pool, userId: number, slug: string) {
  return withUserLock(pool, userId, async (client) => {
    // The conditional update locks the source against unpublishing. The
    // counter rolls back if inserting the private copy fails for any reason.
    const { rows } = await client.query<Content & { id: number; name: string; user_id: number }>(
      `UPDATE dashboard_layouts SET fork_count = fork_count + 1
       WHERE public_slug = $1 AND is_public
       RETURNING id, user_id, name, layouts, components, col_override AS "colOverride", next_id AS "nextId"`,
      [slug]
    );
    if (!rows.length) throw new DashboardError(404, 'NOT_FOUND', 'Public dashboard not found');
    const source = rows[0];
    if (source.user_id === userId) {
      throw new DashboardError(409, 'CANNOT_FORK_OWN', 'You cannot fork your own dashboard');
    }
    const copy = { ...publicDashboardContent(source), name: source.name, isDefault: false };
    return insertDashboard(client, userId, copy, source.id);
  });
}
