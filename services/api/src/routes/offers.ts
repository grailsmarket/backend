import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPostgresPool, type APIResponse, type Offer, validateFeeInOrder, ensNameIdForName, sqlOfferDisplayOrder, offerViewer, sqlOfferVisibleTo } from '../../../shared/src';
import { checkOrderForName } from '../services/ensv2-orders';
import { getNameRefById, verifyOfferOrder } from '../services/order-verification';
import { requireAuth, optionalAuth } from '../middleware/auth';
import { applyCompromisedToOfferRows, getOfferBlockReason } from '../services/compromised-names';

const CreateOfferSchema = z.object({
  ensNameId: z.number(),
  buyerAddress: z.string(),
  offerAmountWei: z.string(),
  currencyAddress: z.string().optional(),
  orderData: z.any(),
  expiresAt: z.string().optional(),
  // Private: visible only to the buyer and the name's current owner (see offer-visibility.ts)
  isPrivate: z.boolean().optional().default(false),
});

const UpdateOfferSchema = z.object({
  offerAmountWei: z.string().optional(),
  status: z.enum(['pending', 'accepted', 'rejected', 'expired', 'unfunded']).optional(),
});

export async function offersRoutes(fastify: FastifyInstance) {
  const pool = getPostgresPool();

  fastify.post('/', { preHandler: requireAuth }, async (request, reply) => {
    const body = CreateOfferSchema.parse(request.body);

    // Verify buyer address matches authenticated user
    if (body.buyerAddress.toLowerCase() !== request.user!.address.toLowerCase()) {
      return reply.status(403).send({
        success: false,
        error: {
          code: 'FORBIDDEN',
          message: 'Buyer address does not match authenticated user',
        },
        meta: { timestamp: new Date().toISOString() },
      });
    }

    // Stolen names: only the original owner / recovery wallets may place offers
    const blockReason = await getOfferBlockReason(body.ensNameId, body.buyerAddress);
    if (blockReason) {
      return reply.status(403).send({
        success: false,
        error: {
          code: 'NAME_COMPROMISED',
          message: blockReason,
        },
        meta: { timestamp: new Date().toISOString() },
      });
    }

    // Validate fee for Grails marketplace offers (offers are always 'grails' source)
    const feeValidation = validateFeeInOrder(body.orderData, 'grails');
    if (!feeValidation.valid) {
      return reply.status(400).send({
        success: false,
        error: {
          code: 'INVALID_FEE',
          message: feeValidation.error || 'Invalid marketplace fee',
        },
        meta: { timestamp: new Date().toISOString() },
      });
    }

    // ENSv2 names: the order must trade the current ETHRegistry token
    const ensv2Check = await checkOrderForName({
      ensNameId: body.ensNameId,
      orderData: body.orderData,
      side: 'offer',
    });
    if (!ensv2Check.ok) {
      return reply.status(ensv2Check.status).send({
        success: false,
        error: { code: ensv2Check.code, message: ensv2Check.message },
        meta: { timestamp: new Date().toISOString() },
      });
    }

    const name = await getNameRefById(body.ensNameId);
    if (!name) {
      return reply.status(404).send({
        success: false,
        error: { code: 'ENS_NAME_NOT_FOUND', message: 'ENS name not found' },
        meta: { timestamp: new Date().toISOString() },
      });
    }

    // A Seaport offer signed by the buyer for exactly this name; the amount and currency stored
    // below come from the order
    const verified = await verifyOfferOrder({
      orderData: body.orderData,
      buyer: request.user!.address,
      name,
      ensV2Checked: ensv2Check.ensNameId !== undefined,
    });
    if (!verified.ok) {
      return reply.status(verified.status).send({
        success: false,
        error: { code: verified.code, message: verified.message },
        meta: { timestamp: new Date().toISOString() },
      });
    }

    const query = `
      WITH inserted_offer AS (
        INSERT INTO offers (
          ens_name_id,
          buyer_address,
          offer_amount_wei,
          currency_address,
          order_data,
          status,
          expires_at,
          is_private
        ) VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7)
        RETURNING *
      )
      SELECT io.*, e.name, e.token_id, e.ens_version AS version
      FROM inserted_offer io
      JOIN ens_names e ON io.ens_name_id = e.id
    `;

    try {
      const result = await pool.query(query, [
        body.ensNameId,
        body.buyerAddress.toLowerCase(), // Normalize to lowercase
        verified.amountWei,
        verified.currencyAddress,
        // The indexer matches a fill to this offer by order_data.orderHash, so store the hash
        // computed from the signed order, not the one the client sent. (verifyOfferOrder already
        // parsed a string orderData, so JSON.parse can't throw here.)
        JSON.stringify({
          ...(typeof body.orderData === 'string' ? JSON.parse(body.orderData) : body.orderData),
          orderHash: verified.orderHash,
        }),
        body.expiresAt ? new Date(body.expiresAt) : null,
        body.isPrivate,
      ]);

      const offer = result.rows[0];

      // Publish queue jobs for new offer
      try {
        const { getQueueClient, QUEUE_NAMES } = await import('../queue');
        const boss = await getQueueClient();

        // Schedule expiry job if expires_at is set
        if (offer.expires_at) {
          await boss.send(
            QUEUE_NAMES.EXPIRE_ORDERS,
            { type: 'offer', id: offer.id },
            { startAfter: new Date(offer.expires_at) }
          );
          fastify.log.info({ offerId: offer.id, expiresAt: offer.expires_at }, 'Scheduled offer expiry job');
        }

        // Publish highest offer update job. ens_names.highest_offer_* is public, so private
        // offers never enter it.
        if (!offer.is_private) {
          await boss.send('update-highest-offer', {
            ensNameId: offer.ens_name_id,
            offerId: offer.id,
            offerAmountWei: offer.offer_amount_wei,
            currencyAddress: offer.currency_address,
          });
          fastify.log.info({ offerId: offer.id, ensNameId: offer.ens_name_id }, 'Published highest offer update job');
        }

        // Trigger immediate balance validation for new offer
        await boss.send('validate-offer-balance', {
          offerId: offer.id
        });
        fastify.log.info({ offerId: offer.id }, 'Triggered offer balance validation');
      } catch (queueError) {
        // Don't fail the request if queue publishing fails
        fastify.log.error({ error: queueError }, 'Failed to publish queue jobs for offer');
      }

      const response: APIResponse<Offer> = {
        success: true,
        data: offer,
        meta: {
          timestamp: new Date().toISOString(),
          version: '1.0.0',
        },
      };

      return reply.status(201).send(response);
    } catch (error: any) {
      if (error.code === '23503') {
        return reply.status(404).send({
          success: false,
          error: {
            code: 'ENS_NAME_NOT_FOUND',
            message: 'ENS name not found',
          },
          meta: {
            timestamp: new Date().toISOString(),
          },
        });
      }

      throw error;
    }
  });

  // Get offers by ENS name
  fastify.get('/name/:name', { preHandler: optionalAuth }, async (request, reply) => {
    const { name } = request.params as { name: string };
    const { page = 1, limit = 20, status = 'pending' } = request.query as any;
    const offset = (page - 1) * limit;

    const nameQuery = `SELECT id FROM ens_names WHERE id = ${ensNameIdForName('$1')}`;
    const nameResult = await pool.query(nameQuery, [name]);

    if (nameResult.rows.length === 0) {
      return reply.status(404).send({
        success: false,
        error: {
          code: 'NAME_NOT_FOUND',
          message: `ENS name "${name}" not found`,
        },
        meta: {
          timestamp: new Date().toISOString(),
        },
      });
    }

    const ensNameId = nameResult.rows[0].id;
    const viewer = offerViewer(request.user?.address);

    const offersQuery = `
      SELECT o.*, e.name, e.token_id, e.ens_version AS version
      FROM offers o
      JOIN ens_names e ON o.ens_name_id = e.id
      WHERE o.ens_name_id = $1
      AND ${sqlOfferVisibleTo('o', 'e', '$4')}
      ${status ? 'AND o.status = $5' : ''}
      ORDER BY ${sqlOfferDisplayOrder('o')}
      LIMIT $2 OFFSET $3
    `;

    const countQuery = `
      SELECT COUNT(*) FROM offers o
      JOIN ens_names e ON o.ens_name_id = e.id
      WHERE o.ens_name_id = $1
      AND ${sqlOfferVisibleTo('o', 'e', '$2')}
      ${status ? 'AND o.status = $3' : ''}
    `;

    const queryParams = status
      ? [ensNameId, limit, offset, viewer, status]
      : [ensNameId, limit, offset, viewer];

    const countParams = status
      ? [ensNameId, viewer, status]
      : [ensNameId, viewer];

    const [offersResult, countResult] = await Promise.all([
      pool.query(offersQuery, queryParams),
      pool.query(countQuery, countParams),
    ]);

    const total = parseInt(countResult.rows[0].count);
    const totalPages = Math.ceil(total / limit);

    const response: APIResponse = {
      success: true,
      data: {
        offers: await applyCompromisedToOfferRows(offersResult.rows, request.user?.address),
        pagination: {
          page,
          limit,
          total,
          totalPages,
          hasNext: page < totalPages,
          hasPrev: page > 1,
        },
      },
      meta: {
        timestamp: new Date().toISOString(),
        version: '1.0.0',
      },
    };

    return reply.send(response);
  });

  // Get single offer by ID
  fastify.get('/:id', { preHandler: optionalAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };

    // A private offer the caller can't see is reported as missing, not forbidden, so its
    // existence isn't confirmed
    const query = `
      SELECT o.*, e.name, e.token_id, e.ens_version AS version
      FROM offers o
      JOIN ens_names e ON o.ens_name_id = e.id
      WHERE o.id = $1
      AND ${sqlOfferVisibleTo('o', 'e', '$2')}
    `;
    const result = await pool.query(query, [id, offerViewer(request.user?.address)]);

    if (result.rows.length === 0) {
      return reply.status(404).send({
        success: false,
        error: {
          code: 'OFFER_NOT_FOUND',
          message: 'Offer not found',
        },
        meta: {
          timestamp: new Date().toISOString(),
        },
      });
    }

    await applyCompromisedToOfferRows(result.rows, request.user?.address);

    const response: APIResponse<Offer> = {
      success: true,
      data: result.rows[0],
      meta: {
        timestamp: new Date().toISOString(),
        version: '1.0.0',
      },
    };

    return reply.send(response);
  });

  fastify.put('/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = UpdateOfferSchema.parse(request.body);

    // The amount is part of the signed Seaport order, so it can't be edited
    if (body.offerAmountWei !== undefined) {
      return reply.status(400).send({
        success: false,
        error: {
          code: 'AMOUNT_NOT_EDITABLE',
          message: 'The offer amount is part of the signed order. Cancel the offer and make a new one to change it.',
        },
        meta: { timestamp: new Date().toISOString() },
      });
    }

    // Verify the user is authorized to update this offer. A private offer the caller can't see is
    // 404 like a missing one (as in GET /:id): a 403 here would confirm that it exists.
    const offerCheck = await pool.query(`
      SELECT o.buyer_address, o.status, en.owner_address
      FROM offers o
      JOIN ens_names en ON o.ens_name_id = en.id
      WHERE o.id = $1
      AND ${sqlOfferVisibleTo('o', 'en', '$2')}
    `, [id, offerViewer(request.user!.address)]);

    if (offerCheck.rows.length === 0) {
      return reply.status(404).send({
        success: false,
        error: {
          code: 'OFFER_NOT_FOUND',
          message: 'Offer not found',
        },
        meta: { timestamp: new Date().toISOString() },
      });
    }

    const offer = offerCheck.rows[0];
    const userAddr = request.user!.address.toLowerCase();
    const isBuyer = offer.buyer_address.toLowerCase() === userAddr;
    const isOwner = offer.owner_address.toLowerCase() === userAddr;

    if (body.status === 'rejected') {
      // Only the buyer (offer creator) can reject/cancel their own offer
      if (!isBuyer) {
        return reply.status(403).send({
          success: false,
          error: {
            code: 'FORBIDDEN',
            message: 'Only the offer creator can cancel this offer',
          },
          meta: { timestamp: new Date().toISOString() },
        });
      }
    } else if (body.status === 'accepted') {
      // Only the current ENS name owner may optimistically mark an offer accepted.
      // Accepting transfers the name to the buyer, so if the indexer has already
      // processed the on-chain fill and flipped owner_address, this check fails (403; 404
      // for a private offer, which the former owner can no longer see).
      // That is intentional and NOT loosened: the frontend treats this PUT as
      // best-effort, and the Seaport indexer authoritatively marks the offer accepted
      // (createSale -> mark_listing_sold_on_sale trigger). Loosening to "name is now
      // owned by the buyer" would let ANY authenticated wallet mark the offer accepted
      // during that window, so we keep the strict owner check.
      if (!isOwner) {
        return reply.status(403).send({
          success: false,
          error: {
            code: 'FORBIDDEN',
            message: 'Only the ENS name owner can accept this offer',
          },
          meta: { timestamp: new Date().toISOString() },
        });
      }
    } else {
      // For other updates, require the user to be either the buyer or the name owner
      if (!isBuyer && !isOwner) {
        return reply.status(403).send({
          success: false,
          error: {
            code: 'FORBIDDEN',
            message: 'Not authorized to update this offer',
          },
          meta: { timestamp: new Date().toISOString() },
        });
      }
    }

    const updates: string[] = [];
    const values: any[] = [];
    let paramCount = 1;

    if (body.status !== undefined) {
      updates.push(`status = $${paramCount}`);
      values.push(body.status);
      paramCount++;
    }

    if (updates.length === 0) {
      return reply.status(400).send({
        success: false,
        error: {
          code: 'NO_UPDATES',
          message: 'No fields to update',
        },
        meta: {
          timestamp: new Date().toISOString(),
        },
      });
    }

    values.push(id);

    const query = `
      WITH updated_offer AS (
        UPDATE offers
        SET ${updates.join(', ')}
        WHERE id = $${paramCount}
        RETURNING *
      )
      SELECT uo.*, e.name, e.token_id, e.ens_version AS version
      FROM updated_offer uo
      JOIN ens_names e ON uo.ens_name_id = e.id
    `;

    const result = await pool.query(query, values);

    if (result.rows.length === 0) {
      return reply.status(404).send({
        success: false,
        error: {
          code: 'OFFER_NOT_FOUND',
          message: 'Offer not found',
        },
        meta: {
          timestamp: new Date().toISOString(),
        },
      });
    }

    const updatedOffer = result.rows[0];

    // Publish queue jobs based on what was updated
    try {
      const { getQueueClient } = await import('../queue');
      const boss = await getQueueClient();

      // If status changed from pending to something else, recalculate highest offer
      if (body.status !== undefined && body.status !== 'pending') {
        // Check if this might have been the highest offer
        const checkHighest = await pool.query(
          'SELECT highest_offer_id FROM ens_names WHERE id = $1',
          [updatedOffer.ens_name_id]
        );

        if (checkHighest.rows[0]?.highest_offer_id === updatedOffer.id) {
          await boss.send('recalculate-highest-offer', {
            ensNameId: updatedOffer.ens_name_id,
          });
          fastify.log.info({ offerId: updatedOffer.id, ensNameId: updatedOffer.ens_name_id }, 'Published recalculate highest offer (was highest)');
        }
      }
    } catch (queueError) {
      fastify.log.error({ error: queueError }, 'Failed to publish highest offer queue jobs');
    }

    const response: APIResponse<Offer> = {
      success: true,
      data: updatedOffer,
      meta: {
        timestamp: new Date().toISOString(),
        version: '1.0.0',
      },
    };

    return reply.send(response);
  });

  // Get offers by buyer address
  fastify.get('/buyer/:address', { preHandler: optionalAuth }, async (request, reply) => {
    const { address } = request.params as { address: string };
    const { page = 1, limit = 20, status } = request.query as any;
    const offset = (page - 1) * limit;

    const viewer = offerViewer(request.user?.address);

    const offersQuery = `
      SELECT o.*, e.name, e.token_id, e.ens_version AS version
      FROM offers o
      JOIN ens_names e ON o.ens_name_id = e.id
      WHERE LOWER(o.buyer_address) = LOWER($1)
      AND ${sqlOfferVisibleTo('o', 'e', '$4')}
      ${status ? 'AND o.status = $5' : ''}
      ORDER BY o.created_at DESC
      LIMIT $2 OFFSET $3
    `;

    // Joins ens_names like the rows query (for the owner check), so the total counts the same rows
    const countQuery = `
      SELECT COUNT(*) FROM offers o
      JOIN ens_names e ON o.ens_name_id = e.id
      WHERE LOWER(o.buyer_address) = LOWER($1)
      AND ${sqlOfferVisibleTo('o', 'e', '$2')}
      ${status ? 'AND o.status = $3' : ''}
    `;

    const queryParams = status
      ? [address, limit, offset, viewer, status]
      : [address, limit, offset, viewer];

    const countParams = status
      ? [address, viewer, status]
      : [address, viewer];

    const [offersResult, countResult] = await Promise.all([
      pool.query(offersQuery, queryParams),
      pool.query(countQuery, countParams),
    ]);

    const total = parseInt(countResult.rows[0].count);
    const totalPages = Math.ceil(total / limit);

    const response: APIResponse = {
      success: true,
      data: {
        offers: await applyCompromisedToOfferRows(offersResult.rows, request.user?.address),
        pagination: {
          page,
          limit,
          total,
          totalPages,
          hasNext: page < totalPages,
          hasPrev: page > 1,
        },
      },
      meta: {
        timestamp: new Date().toISOString(),
        version: '1.0.0',
      },
    };

    return reply.send(response);
  });

  // Get offers received by owner address (offers on names they own)
  fastify.get('/owner/:address', { preHandler: optionalAuth }, async (request, reply) => {
    const { address } = request.params as { address: string };
    const { page = 1, limit = 20, status } = request.query as any;
    const offset = (page - 1) * limit;

    const viewer = offerViewer(request.user?.address);

    const offersQuery = `
      SELECT o.*, e.name, e.token_id, e.ens_version AS version
      FROM offers o
      JOIN ens_names e ON o.ens_name_id = e.id
      WHERE LOWER(e.owner_address) = LOWER($1)
      AND ${sqlOfferVisibleTo('o', 'e', '$4')}
      ${status ? 'AND o.status = $5' : ''}
      ORDER BY o.created_at DESC
      LIMIT $2 OFFSET $3
    `;

    const countQuery = `
      SELECT COUNT(*) FROM offers o
      JOIN ens_names e ON o.ens_name_id = e.id
      WHERE LOWER(e.owner_address) = LOWER($1)
      AND ${sqlOfferVisibleTo('o', 'e', '$2')}
      ${status ? 'AND o.status = $3' : ''}
    `;

    const queryParams = status
      ? [address, limit, offset, viewer, status]
      : [address, limit, offset, viewer];

    const countParams = status
      ? [address, viewer, status]
      : [address, viewer];

    const [offersResult, countResult] = await Promise.all([
      pool.query(offersQuery, queryParams),
      pool.query(countQuery, countParams),
    ]);

    const total = parseInt(countResult.rows[0].count);
    const totalPages = Math.ceil(total / limit);

    const response: APIResponse = {
      success: true,
      data: {
        offers: await applyCompromisedToOfferRows(offersResult.rows, request.user?.address),
        pagination: {
          page,
          limit,
          total,
          totalPages,
          hasNext: page < totalPages,
          hasPrev: page > 1,
        },
      },
      meta: {
        timestamp: new Date().toISOString(),
        version: '1.0.0',
      },
    };

    return reply.send(response);
  });
}