import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPostgresPool, type APIResponse } from '../../../shared/src';
import { optionalAuth, requireAuth } from '../middleware/auth';
import { getViewerIdentifier } from '../services/name-views';
import { CreateDashboardSchema, UpdateDashboardSchema } from '../schemas/dashboard-layouts';
import {
  createDashboard,
  DashboardError,
  deleteDashboard,
  forkDashboard,
  getDashboard,
  getPublicDashboard,
  listDashboards,
  listPublicDashboards,
  updateDashboard,
} from '../services/dashboard-layouts';

const Id = z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(z.number().max(2_147_483_647));
const LayoutParams = z.object({ id: Id });
const SlugParams = z.object({ slug: z.string().regex(/^[A-Za-z0-9_-]{16}$/) });
const GalleryQuery = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(12),
});

const ok = <T>(data: T): APIResponse<T> => ({
  success: true,
  data,
  meta: { timestamp: new Date().toISOString() },
});

// /api/v1/dashboard-layouts. The account ID comes only from the JWT.
export async function dashboardLayoutsRoutes(fastify: FastifyInstance) {
  const pool = getPostgresPool();
  const authenticated = { preHandler: requireAuth };
  fastify.addHook('onRequest', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
  });

  // Escape markup delimiters on the wire, including gallery, legacy and fork
  // responses. JSON.parse restores the exact title on every round trip.
  fastify.addHook('onSend', async (_request, _reply, payload) => {
    if (typeof payload !== 'string') return payload;
    return payload.replace(/[<>&\u2028\u2029]/g, (char) =>
      '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  });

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

  fastify.get('/public', async (request) => {
    const { page, limit } = GalleryQuery.parse(request.query);
    return ok(await listPublicDashboards(pool, page, limit));
  });

  fastify.get('/public/:slug', { preHandler: optionalAuth }, async (request) => {
    const { slug } = SlugParams.parse(request.params);
    return ok(await getPublicDashboard(pool, slug, getViewerIdentifier(request).identifier));
  });

  fastify.post('/public/:slug/fork', authenticated, async (request, reply) => {
    const { slug } = SlugParams.parse(request.params);
    const copy = await forkDashboard(pool, Id.parse(request.user!.sub), slug);
    return reply.status(201).send(ok(copy));
  });

  fastify.get('/', authenticated, async (request) => {
    const layouts = await listDashboards(pool, Id.parse(request.user!.sub));
    return ok({ layouts });
  });

  fastify.get('/:id', authenticated, async (request) => {
    const { id } = LayoutParams.parse(request.params);
    return ok(await getDashboard(pool, Id.parse(request.user!.sub), id));
  });

  fastify.post('/', authenticated, async (request, reply) => {
    const body = CreateDashboardSchema.parse(request.body);
    const layout = await createDashboard(pool, Id.parse(request.user!.sub), body);
    return reply.status(201).send(ok(layout));
  });

  fastify.put('/:id', authenticated, async (request) => {
    const { id } = LayoutParams.parse(request.params);
    const patch = UpdateDashboardSchema.parse(request.body);
    return ok(await updateDashboard(pool, Id.parse(request.user!.sub), id, patch));
  });

  fastify.delete('/:id', authenticated, async (request) => {
    const { id } = LayoutParams.parse(request.params);
    await deleteDashboard(pool, Id.parse(request.user!.sub), id);
    return ok({ message: 'Dashboard deleted' });
  });
}
