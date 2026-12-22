import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CreateDashboardSchema,
  UpdateDashboardSchema,
  normalizeNextId,
  publicDashboardContent,
  validateDashboardState,
} from '../schemas/dashboard-layouts';

const clubs = ['999', '10k'];
const filters = {
  search: '🌈',
  status: ['Registered', 'Grace'],
  market: { Listed: 'yes', 'Has Offers': 'no', 'Has Last Sale': 'none', marketplace: 'grails' },
  type: { Letters: 'include', Digits: 'exclude', Emojis: 'only', Repeating: 'include' },
  textMatch: { Contains: '🌈', 'Starts with': '', 'Ends with': '' },
  textNonMatch: { 'Does not contain': '-', 'Does not start with': '', 'Does not end with': '' },
  priceRange: { min: 0.02, max: null },
  denomination: 'ETH',
  creationDate: { min: '2021-01-01', max: null },
  categories: clubs,
  sort: 'price_asc',
};
const item = {
  i: 'widget-7', x: 1, y: 3, w: 2, h: 6, minW: 1, minH: 2, maxW: 3, maxH: 8,
  moved: false, static: false, isDraggable: true, isResizable: true, resizeHandles: ['sw', 'se'],
};
const layouts = {
  lg: [item],
  md: [{ ...item, x: 0 }],
  sm: [{ ...item, x: 0, w: 1 }],
  xs: [{ ...item, x: 0, y: 0, w: 1, h: 8 }],
};

describe('dashboard widget settings', () => {
  it.each([
    { type: 'domains', viewType: 'grid', filters, filtersOpen: true },
    { type: 'premium', viewType: 'list', filters: { ...filters, status: ['Premium'], sort: 'expiry_date_desc' }, filtersOpen: false },
    { type: 'sales-floor-chart', period: '24h', category: '999' },
    { type: 'sales-floor-chart', period: '7d', category: null },
    { type: 'sales-floor-chart', period: '30d', category: '100k_club' },
    { type: 'ai-search', viewType: 'list', filters: { ...filters, aiSearch: true }, filtersOpen: false },
    { type: 'top-sales', period: '24h', source: 'grails', category: '999' },
    { type: 'top-offers', period: '7d', source: 'opensea', category: null },
    { type: 'top-registrations', period: '30d', source: 'all', category: '10k' },
    { type: 'sales-chart', period: '1y', category: '999' },
    { type: 'offers-chart', period: 'all', category: null },
    { type: 'registrations-chart', period: '7d', category: '10k' },
    { type: 'holders', categories: clubs },
    { type: 'leaderboard', sortBy: 'sales_volume', sortOrder: 'asc', clubs },
    { type: 'activity', eventTypes: ['sale', 'transfer'], category: '999' },
    { type: 'name-view', query: 'pending', submittedName: '🌈.eth' },
    { type: 'profile-view', query: 'alice', submittedUser: null },
    { type: 'watchlist', viewType: 'list', listId: 3 },
    { type: 'category-holders', category: '10k' },
    { type: 'category-stats', category: null },
    { type: 'portfolio-summary' },
    { type: 'expiring-domains' },
    { type: 'recent-sales' },
    { type: 'recent-premium' },
    { type: 'recent-registrations' },
    { type: 'twitter-feed', handle: 'ENSMarketBot' },
    { type: 'comment-feed', authorInput: 'alice.eth', selectedClubs: clubs },
  ])('preserves $type on first save and autosave', (widget) => {
    const components = { [item.i]: { ...widget, name: 'My widget' } };
    const dashboard = { name: 'My dashboard', layouts, components, colOverride: 3, isDefault: true, nextId: 8 };
    const saved = CreateDashboardSchema.parse(dashboard);
    validateDashboardState(saved);
    expect(saved).toStrictEqual(dashboard);
    expect(UpdateDashboardSchema.parse({ layouts, components })).toStrictEqual({ layouts, components });
  });

  it.each([
    { type: 'unknown' },
    { type: 'premium', viewType: 'grid', filtersOpen: false },
    { type: 'sales-floor-chart', period: '1d', category: '999' },
    { type: 'sales-floor-chart', period: 'all', category: null },
    { type: 'sales-floor-chart', period: '24h', category: '999,10k' },
    { type: 'domains', viewType: 'grid', filters: [], filtersOpen: true },
    { type: 'ai-search', viewType: 'list', filters: { search: 'bad\u0000query' }, filtersOpen: false },
    { type: 'sales-chart', period: '5d', category: null },
    { type: 'twitter-feed', handle: 'bad handle' },
    { type: 'comment-feed', selectedClubs: [42] },
    { type: 'recent-sales', name: '\uD800' },
  ])('rejects invalid $type settings', (widget) => {
    expect(UpdateDashboardSchema.safeParse({ components: { [item.i]: widget } }).success).toBe(false);
  });

  it('rejects excessively nested extension settings', () => {
    let settings: unknown = {};
    for (let depth = 0; depth < 20; depth++) settings = { nested: settings };
    const components = { [item.i]: { type: 'recent-sales', settings } };
    expect(UpdateDashboardSchema.safeParse({ components }).success).toBe(false);
  });
});

describe('dashboard layouts', () => {
  it('only supplies defaults on creation', () => {
    expect(CreateDashboardSchema.parse({ name: '  New  ' })).toStrictEqual({
      name: 'New', colOverride: null, isDefault: false, nextId: 1, components: {},
      layouts: { lg: [], md: [], sm: [], xs: [] },
    });
    expect(UpdateDashboardSchema.parse({ colOverride: null })).toStrictEqual({ colOverride: null });
  });

  it.each([
    {}, { name: ' ' }, { name: 'a'.repeat(101) }, { name: 'Edit', userId: 1 }, { isPublic: 'true' },
    { colOverride: 5 }, { position: -1 }, { position: 10 }, { nextId: 0 }, { nextId: 2147483648 },
    { expectedRevision: 1 }, { name: 'Edit', expectedRevision: 0 }, { name: 'Edit', expectedRevision: '1' },
    { name: 'Edit', expectedRevision: 1.5 }, { name: 'Edit', revision: 1 },
    { layouts: { lg: [], md: [], sm: [] } }, { components: { constructor: { type: 'recent-sales' } } },
  ])('rejects invalid dashboard updates %j', (update) => {
    expect(UpdateDashboardSchema.safeParse(update).success).toBe(false);
  });

  it.each([
    { w: 0 }, { h: -1 }, { x: 4 }, { x: 3 }, { minH: 7 }, { maxW: 1 },
    { y: 0.5 }, { i: '' }, { resizeHandles: ['bad'] },
  ])(
    'rejects malformed grid items %j',
    (patch) => {
      const invalid = { ...layouts, xs: [{ ...item, ...patch }] };
      expect(UpdateDashboardSchema.safeParse({ layouts: invalid }).success).toBe(false);
    },
  );

  it('checks for missing or duplicate widget IDs within each breakpoint after merging changes', () => {
    const components = { [item.i]: { type: 'recent-sales', name: 'Sales' } };
    const saved = CreateDashboardSchema.parse({ name: 'Sales', layouts, components });
    const removed = UpdateDashboardSchema.parse({ components: {} });
    const duplicate = UpdateDashboardSchema.parse({ layouts: { ...layouts, lg: [item, item] } });
    expect(() => validateDashboardState({ ...saved, ...removed })).toThrow(z.ZodError);
    expect(() => validateDashboardState({ ...saved, ...duplicate })).toThrow(z.ZodError);
  });

  it('accepts 20 widgets and rejects a 21st even with empty layouts', () => {
    const components = Object.fromEntries(
      Array.from({ length: 20 }, (_, n) => [`widget-${n + 1}`, { type: 'holders', categories: [] }]),
    );
    expect(UpdateDashboardSchema.safeParse({ components }).success).toBe(true);
    components['widget-21'] = components['widget-1'];
    expect(UpdateDashboardSchema.safeParse({ components }).success).toBe(false);
  });

  it('advances stale counters past existing widget IDs and rejects integer overflow', () => {
    const components = { 'widget-12': {}, 'widget-9': {}, 'preset-30': {} };
    expect(normalizeNextId(2, components)).toBe(13);
    expect(normalizeNextId(25, components)).toBe(25);
    expect(() => normalizeNextId(1, { 'widget-2147483647': {} })).toThrow(z.ZodError);
  });
});

describe('shared dashboard content', () => {
  it('only allows publication as an explicit update', () => {
    expect(CreateDashboardSchema.safeParse({ name: 'New', isPublic: true }).success).toBe(false);
    expect(UpdateDashboardSchema.parse({ isPublic: true })).toEqual({ isPublic: true });
    expect(UpdateDashboardSchema.parse({ isPublic: false })).toEqual({ isPublic: false });
  });

  it('removes private titles, account state and drafts without changing the owner dashboard', () => {
    const address = '0x' + 'Ab'.repeat(20);
    const components = {
      a: { type: 'watchlist', viewType: 'list', name: 'My targets', listId: 3 },
      b: { type: 'portfolio-summary', name: 'My savings', address },
      c: { type: 'expiring-domains', name: 'Renew soon', names: ['private.eth'] },
      d: { type: 'name-view', name: 'Name', submittedName: '🌈.eth', query: 'secret' },
      e: { type: 'profile-view', name: 'User', submittedUser: address, query: 'draft' },
      f: { type: 'profile-view', name: 'Empty', submittedUser: null, query: 'typing' },
    };
    const source = CreateDashboardSchema.parse({ name: 'Personal', isDefault: true, components });
    expect(publicDashboardContent(source)).toStrictEqual({
      colOverride: null, nextId: 1, layouts: { lg: [], md: [], sm: [], xs: [] },
      components: {
        a: { type: 'watchlist', viewType: 'list', name: 'Watchlist' },
        b: { type: 'portfolio-summary', name: 'Portfolio Summary' },
        c: { type: 'expiring-domains', name: 'Expiring Names' },
        d: { ...components.d, query: '🌈.eth' },
        e: { ...components.e, query: address },
        f: { ...components.f, query: '' },
      },
    });
    expect(source.components).toStrictEqual(components);
  });

  it('preserves known layout, search and feed settings and strips nested extensions', () => {
    const domains = { type: 'domains', name: 'Search', viewType: 'list', filtersOpen: true, filters };
    const comments = { type: 'comment-feed', name: 'Comments', authorInput: 'bob.eth', selectedClubs: clubs };
    const extra = { ...filters, token: 'private', market: { ...filters.market, address: 'private' } };
    const source = CreateDashboardSchema.parse({
      name: 'Public', colOverride: 2, nextId: 8,
      layouts: { ...layouts, lg: [{ ...item, constraints: [{ custom: 'private' }] }] },
      components: {
        [item.i]: { ...domains, filters: extra },
        comments: { ...comments, ownerInput: 'secret', results: ['private'] },
      },
    });
    expect(publicDashboardContent(source)).toStrictEqual({
      colOverride: 2, nextId: 8, layouts, components: { [item.i]: domains, comments },
    });
  });

  it.each([
    { type: 'domains', viewType: 'grid', filters: { search: {} }, filtersOpen: true },
    { type: 'ai-search', viewType: 'list', filters: { length: { min: '3' } }, filtersOpen: false },
    { type: 'name-view', query: '', submittedName: '../other' },
    { type: 'profile-view', query: '', submittedUser: 'bob.eth?list=3' },
    { type: 'comment-feed', authorInput: '../other' },
  ])('rejects unsafe public $type settings', (widget) => {
    const source = CreateDashboardSchema.parse({ name: 'Personal', components: { a: widget } });
    expect(() => publicDashboardContent(source)).toThrow(z.ZodError);
  });
});
