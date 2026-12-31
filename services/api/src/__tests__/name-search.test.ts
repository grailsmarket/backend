import { describe, expect, it, vi } from 'vitest';
import { esNameSearchClause, searchLabel, sqlNameSearchPattern } from '../utils/name-search';
import { buildESQuery, buildESSort } from '../utils/elasticsearch-filters';
import { esGracePeriodEndSort } from '../../../shared/src';

// elasticsearch-filters imports these from shared, whose config needs a full environment (vi.mock is hoisted)
vi.mock('../../../shared/src', () => ({
  esExpiryPhaseQuery: () => ({}),
  esGracePeriodEndSort: (order: string) => ({ graceEnd: order }),
  esWithinGracePeriodQuery: () => ({}),
  ETH_LIKE_CURRENCIES: [],
  USDC_ADDRESS: '',
  ethWeiToUsdcUnits: () => '0',
}));

// The clause that decides which names match (the `should` clauses only rank them)
const matchOf = (q: string) => esNameSearchClause(q)!.bool.filter[0];

describe('searchLabel', () => {
  it('lowercases, trims and drops a trailing .eth', () => {
    expect(searchLabel('  Game.ETH ')).toBe('game');
    expect(searchLabel('game.eth')).toBe('game');
    expect(searchLabel('game')).toBe('game');
  });
});

describe('esNameSearchClause', () => {
  it('returns null for an empty query', () => {
    expect(esNameSearchClause('')).toBeNull();
    expect(esNameSearchClause('  ')).toBeNull();
    expect(esNameSearchClause('.eth')).toBeNull();
  });

  it('matches 2-10 letters and digits with a single ngram term (a substring test)', () => {
    expect(matchOf('game')).toEqual({ term: { 'name.ngram': 'game' } });
    expect(matchOf('Game.eth')).toEqual({ term: { 'name.ngram': 'game' } });
    expect(matchOf('ga')).toEqual({ term: { 'name.ngram': 'ga' } });
    expect(matchOf('241')).toEqual({ term: { 'name.ngram': '241' } });
    expect(matchOf('abcdefghij')).toEqual({ term: { 'name.ngram': 'abcdefghij' } });
    expect(matchOf('café')).toEqual({ term: { 'name.ngram': 'café' } });
  });

  it('never uses fuzzy or partial ngram matching', () => {
    const json = JSON.stringify(esNameSearchClause('game'));
    expect(json).not.toContain('"match"');
    expect(json).not.toContain('fuzz');
  });

  it('falls back to a wildcard inside the label when the ngram test does not apply', () => {
    // longer than the 10-character max ngram
    expect(matchOf('cryptocurrency')).toEqual({ wildcard: { 'name.keyword': { value: '*cryptocurrency*.eth' } } });
    // characters the ngram tokenizer splits on
    expect(matchOf('game-on')).toEqual({ wildcard: { 'name.keyword': { value: '*game-on*.eth' } } });
    expect(matchOf('🔥')).toEqual({ prefix: { 'name.keyword': '🔥' } });
    expect(matchOf('🔥🔥')).toEqual({ wildcard: { 'name.keyword': { value: '*🔥🔥*.eth' } } });
    // every name has the ngrams of its ".eth" suffix
    expect(matchOf('eth')).toEqual({ wildcard: { 'name.keyword': { value: '*eth*.eth' } } });
    expect(matchOf('et')).toEqual({ wildcard: { 'name.keyword': { value: '*et*.eth' } } });
    expect(matchOf('th')).toEqual({ wildcard: { 'name.keyword': { value: '*th*.eth' } } });
    expect(matchOf('ethe')).toEqual({ term: { 'name.ngram': 'ethe' } });
  });

  it('escapes wildcard characters in the query', () => {
    expect(matchOf('a*b?c')).toEqual({ wildcard: { 'name.keyword': { value: '*a\\*b\\?c*.eth' } } });
    expect(matchOf('a\\b')).toEqual({ wildcard: { 'name.keyword': { value: '*a\\\\b*.eth' } } });
  });

  it('matches one-character queries by prefix', () => {
    expect(matchOf('g')).toEqual({ prefix: { 'name.keyword': 'g' } });
  });

  it('ranks exact name over starts-with over contains, with constant scores', () => {
    expect(esNameSearchClause('game')!.bool.should).toEqual([
      { constant_score: { filter: { term: { 'name.keyword': 'game.eth' } }, boost: 100 } },
      { constant_score: { filter: { prefix: { 'name.keyword': 'game' } }, boost: 10 } },
    ]);
  });
});

describe('sqlNameSearchPattern', () => {
  it('matches the query inside the label', () => {
    expect(sqlNameSearchPattern('game')).toBe('%game%.eth');
    expect(sqlNameSearchPattern(' Game.eth')).toBe('%game%.eth');
    expect(sqlNameSearchPattern('eth')).toBe('%eth%.eth');
  });

  it('matches one-character queries by prefix', () => {
    expect(sqlNameSearchPattern('g')).toBe('g%');
  });

  it('escapes LIKE wildcards', () => {
    expect(sqlNameSearchPattern('a_b%c')).toBe('%a\\_b\\%c%.eth');
    expect(sqlNameSearchPattern('a\\b')).toBe('%a\\\\b%.eth');
  });

  it('returns null for an empty query', () => {
    expect(sqlNameSearchPattern('')).toBeNull();
    expect(sqlNameSearchPattern('.eth')).toBeNull();
  });
});

describe('buildESQuery with a text query', () => {
  it('uses the name search clause and sets no min_score', () => {
    const query = buildESQuery({ q: 'game', resolvedOwnerAddress: '0xabc' });
    expect(query.body).not.toHaveProperty('min_score');
    expect(query.body.query.bool.must).toEqual([esNameSearchClause('game')]);
  });

  it('matches everything without a text query', () => {
    expect(buildESQuery({}).body.query.bool.must).toEqual([{ match_all: {} }]);
  });
});

describe('buildESSort with a text query', () => {
  it('sorts by score, then shorter names, then name', () => {
    expect(buildESSort({ q: 'game' })).toEqual([
      { _score: { order: 'desc' } },
      { character_count: { order: 'asc', missing: '_last' } },
      { 'name.keyword': { order: 'asc' } },
    ]);
  });

  it('lets an explicit sort win', () => {
    expect(buildESSort({ q: 'game', sortBy: 'expiry_date', sortOrder: 'asc' })).toEqual([{ expiry_date: { order: 'asc' } }]);
  });

  it('sorts an owner\'s names by the end of the grace period', () => {
    for (const sortOrder of ['asc', 'desc'] as const) {
      expect(buildESSort({ sortBy: 'expiry_date', sortOrder, resolvedOwnerAddress: '0xabc' })).toEqual([
        esGracePeriodEndSort(sortOrder),
        { 'name.keyword': { order: 'asc' } },
      ]);
    }
  });
});
