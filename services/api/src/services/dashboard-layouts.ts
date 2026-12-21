import type { Pool, PoolClient } from 'pg';
import {
  type CreateDashboard,
  type UpdateDashboard,
  MAX_DASHBOARDS_PER_USER,
  normalizeNextId,
  validateDashboardState,
} from '../schemas/dashboard-layouts';

export type DashboardLayout = CreateDashboard & {
  id: number;
  position: number;
  createdAt: Date;
  updatedAt: Date;
};

const columns = `id, name, position, col_override AS "colOverride", layouts, components,
  next_id AS "nextId", is_default AS "isDefault", created_at AS "createdAt", updated_at AS "updatedAt"`;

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

export function createDashboard(pool: Pool, userId: number, body: CreateDashboard) {
  validateDashboardState(body);
  const nextId = normalizeNextId(body.nextId, body.components);
  return withUserLock(pool, userId, async (client) => {
    const { rows } = await client.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM dashboard_layouts WHERE user_id = $1',
      [userId]
    );
    const position = rows[0].count;
    if (position >= MAX_DASHBOARDS_PER_USER) {
      throw new DashboardError(400, 'LIMIT_EXCEEDED', `Maximum of ${MAX_DASHBOARDS_PER_USER} dashboards allowed`);
    }
    if (body.isDefault) await clearDefault(client, userId);

    const result = await client.query<DashboardLayout>(
      `INSERT INTO dashboard_layouts (user_id, name, position, col_override, layouts, components, next_id, is_default)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING ${columns}`,
      [userId, body.name, position, body.colOverride, body.layouts, body.components, nextId, body.isDefault]
    );
    return result.rows[0];
  });
}

export function updateDashboard(pool: Pool, userId: number, id: number, patch: UpdateDashboard) {
  return withUserLock(pool, userId, async (client) => {
    const current = await getDashboard(client, userId, id);
    // Each supplied map is a snapshot (including removals). Omitted fields survive partial PUTs.
    const updated = { ...current, ...patch };
    validateDashboardState(updated);
    const nextId = normalizeNextId(updated.nextId, updated.components);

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
       SET name = $3, position = $4, col_override = $5, layouts = $6, components = $7, next_id = $8, is_default = $9
       WHERE user_id = $1 AND id = $2 RETURNING ${columns}`,
      [userId, id, updated.name, updated.position, updated.colOverride, updated.layouts,
        updated.components, nextId, updated.isDefault]
    );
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
