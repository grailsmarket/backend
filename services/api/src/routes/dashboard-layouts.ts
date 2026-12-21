import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPostgresPool, type APIResponse } from '../../../shared/src';
import { requireAuth } from '../middleware/auth';
import { CreateDashboardSchema, UpdateDashboardSchema } from '../schemas/dashboard-layouts';
import {
  createDashboard,
  DashboardError,
  deleteDashboard,
  getDashboard,
  listDashboards,
  updateDashboard,
} from '../services/dashboard-layouts';

const Id = z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(z.number().max(2_147_483_647));
const LayoutParams = z.object({ id: Id });

const ok = <T>(data: T): APIResponse<T> => ({
  success: true,
  data,
  meta: { timestamp: new Date().toISOString() },
});

// Private layouts at /api/v1/dashboard-layouts. The account ID comes only from the JWT.
export async function dashboardLayoutsRoutes(fastify: FastifyInstance) {
  const pool = getPostgresPool();
  fastify.addHook('preHandler', requireAuth);

  fastify.setErrorHandler((error, request, reply) => {
    const meta = { timestamp: new Date().toISOString() };
    if (error instanceof z.ZodError) {
      return reply.status(400).send({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Invalid dashboard request', details: error.issues },
        meta,
      });
    }
    if (error instanceof DashboardError) {
      return reply.status(error.status).send({
        success: false,
        error: { code: error.code, message: error.message },
        meta,
      });
    }
    if (error.statusCode && error.statusCode < 500) throw error;
    request.log.error({ err: error }, 'Dashboard request failed');
    return reply.status(500).send({
      success: false,
      error: { code: 'INTERNAL_ERROR', message: 'Dashboard request failed' },
      meta,
    });
  });

  fastify.get('/', async (request) => {
    const layouts = await listDashboards(pool, Id.parse(request.user!.sub));
    return ok({ layouts });
  });

  fastify.get('/:id', async (request) => {
    const { id } = LayoutParams.parse(request.params);
    return ok(await getDashboard(pool, Id.parse(request.user!.sub), id));
  });

  fastify.post('/', async (request, reply) => {
    const body = CreateDashboardSchema.parse(request.body);
    const layout = await createDashboard(pool, Id.parse(request.user!.sub), body);
    return reply.status(201).send(ok(layout));
  });

  fastify.put('/:id', async (request) => {
    const { id } = LayoutParams.parse(request.params);
    const patch = UpdateDashboardSchema.parse(request.body);
    return ok(await updateDashboard(pool, Id.parse(request.user!.sub), id, patch));
  });

  fastify.delete('/:id', async (request) => {
    const { id } = LayoutParams.parse(request.params);
    await deleteDashboard(pool, Id.parse(request.user!.sub), id);
    return ok({ message: 'Dashboard deleted' });
  });
}
