/**
 * The wal-listener's offer handler (services/wal-listener/src/services/wal-listener.ts) for
 * private offers: no public activity (offer_made / offer_cancelled feed the activity feed and its
 * websocket) and no watcher emails, but the owner is still notified and an accepted private offer
 * still records offer_accepted. Public offers are unchanged. The database, Elasticsearch, activity
 * history and the job queue are stubbed.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const { queries, sent, activity } = vi.hoisted(() => ({
  queries: [] as string[],
  sent: [] as Array<{ name: string; data: any }>,
  activity: { created: [] as any[], cancelled: [] as any[], accepted: [] as any[] },
}));

vi.mock('../../../shared/src', () => ({
  config: {},
  getPostgresPool: () => ({
    query: async (sql: string) => {
      queries.push(sql);
      if (sql.includes('FROM watchlist')) return { rows: [{ user_id: 10, email: 'watcher@example.com' }] };
      if (sql.includes('FROM users u')) return { rows: [{ id: 20, email: 'owner@example.com' }] };
      return { rows: [] };
    },
  }),
}));
vi.mock('../../../wal-listener/src/services/activity-history', () => ({
  ActivityHistoryService: class {
    handleOfferCreated = async (o: any) => activity.created.push(o);
    handleOfferCancelled = async (o: any) => activity.cancelled.push(o);
    handleOfferAccepted = async (o: any) => activity.accepted.push(o);
  },
}));
vi.mock('../../../wal-listener/src/services/elasticsearch-sync', () => ({ ElasticsearchSync: class {} }));
vi.mock('../../../wal-listener/src/utils/logger', () => ({
  logger: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
}));
vi.mock('../../../wal-listener/src/queue', () => ({
  getQueueClient: async () => ({
    send: async (name: string, data: any) => {
      sent.push({ name, data });
      return 'job-id';
    },
  }),
  QUEUE_NAMES: { SEND_NOTIFICATION: 'send-notification', RECALCULATE_HIGHEST_OFFER: 'recalculate-highest-offer' },
}));

import { WALListener } from '../../../wal-listener/src/services/wal-listener';

const offer = (over: Record<string, unknown> = {}) => ({
  id: 7,
  ens_name_id: 3,
  buyer_address: '0x00000000000000000000000000000000000000b1',
  offer_amount_wei: '1000000000000000000',
  status: 'pending',
  is_private: false,
  ...over,
});

describe('wal-listener offer changes', () => {
  const esSync = { updateENSNameOffers: vi.fn(async () => undefined) };
  const listener = new WALListener(esSync as any) as any;
  const process = (change: Record<string, unknown>) => listener.processOfferChange({ table: 'offers', ...change });
  const notifications = () => sent.filter((j) => j.name === 'send-notification').map((j) => j.data.type);

  beforeEach(() => {
    queries.length = 0;
    sent.length = 0;
    activity.created.length = 0;
    activity.cancelled.length = 0;
    activity.accepted.length = 0;
  });

  it('public offer: offer_made, watcher and owner notifications', async () => {
    await process({ operation: 'INSERT', data: offer() });
    expect(activity.created).toHaveLength(1);
    expect(notifications()).toEqual(['new-offer', 'offer-received']);
  });

  it('private offer: no offer_made and no watcher query or email, owner still notified', async () => {
    await process({ operation: 'INSERT', data: offer({ is_private: true }) });
    expect(activity.created).toHaveLength(0);
    expect(queries.some((q) => q.includes('FROM watchlist'))).toBe(false);
    expect(notifications()).toEqual(['offer-received']);
    expect(esSync.updateENSNameOffers).toHaveBeenCalledWith(3);
  });

  it('private offer cancelled, rejected or deleted: no offer_cancelled', async () => {
    const old = offer({ is_private: true });
    await process({ operation: 'UPDATE', oldData: old, data: { ...old, status: 'cancelled' } });
    await process({ operation: 'UPDATE', oldData: old, data: { ...old, status: 'rejected' } });
    await process({ operation: 'DELETE', oldData: old });
    expect(activity.cancelled).toHaveLength(0);
    // leaving pending still recalculates the (public-only) highest offer
    expect(sent.filter((j) => j.name === 'recalculate-highest-offer')).toHaveLength(3);
  });

  it('public offer cancelled: offer_cancelled', async () => {
    const old = offer();
    await process({ operation: 'UPDATE', oldData: old, data: { ...old, status: 'cancelled' } });
    expect(activity.cancelled).toHaveLength(1);
  });

  it('private offer accepted: offer_accepted is still recorded (the sale is public on-chain)', async () => {
    const old = offer({ is_private: true });
    await process({ operation: 'UPDATE', oldData: old, data: { ...old, status: 'accepted', seller_address: '0xa1' } });
    expect(activity.accepted).toHaveLength(1);
  });
});
