import { Client } from '@elastic/elasticsearch';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@elastic/elasticsearch', () => ({ Client: vi.fn() }));

describe('Elasticsearch retry configuration', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('SKIP_DOTENV', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it.each([
    [undefined, 3],
    ['0', 0],
    ['2', 2],
    ['10', 10],
  ] as const)('passes ELASTICSEARCH_MAX_RETRIES=%s to the shared client', async (value, expected) => {
    vi.stubEnv('ELASTICSEARCH_MAX_RETRIES', value ?? '');
    if (value === undefined) delete process.env.ELASTICSEARCH_MAX_RETRIES;

    const { getElasticsearchClient } = await import('../../../shared/src/db/client');
    getElasticsearchClient();
    expect(Client).toHaveBeenCalledWith(expect.objectContaining({
      maxRetries: expected,
      requestTimeout: 300000,
    }));
  });

  it.each(['', ' ', '-1', '1.5', '3x', '11'])('rejects invalid retry count %j at startup', async value => {
    vi.stubEnv('ELASTICSEARCH_MAX_RETRIES', value);
    await expect(import('../../../shared/src/config')).rejects.toMatchObject({
      issues: [{ path: ['elasticsearch', 'maxRetries'] }],
    });
  });
});
