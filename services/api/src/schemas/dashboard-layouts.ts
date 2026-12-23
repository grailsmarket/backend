import { z } from 'zod';
import { SalesFloorClub } from './sales-floor';
import { normalizeEnsName } from '../../../shared/src/utils/ens-normalize';

export const MAX_DASHBOARDS_PER_USER = 10;
const MAX_WIDGETS = 20;
const MAX_COLUMNS = 4;

const WidgetId = z.string().min(1).max(128).regex(/\S/).refine(
  (id) => !Object.hasOwn(Object.prototype, id),
  'Invalid widget ID',
);
const NextId = z.number().int().positive().max(2_147_483_647);
const ViewType = z.enum(['grid', 'list']);
const Period = z.enum(['24h', '7d', '30d', '1y', 'all']);
const Category = z.string().max(256).nullable();
const Labels = z.array(z.string().max(256)).max(1000);
const Query = z.string().max(4096);

// Keep additional settings for known widgets as the frontend evolves. Nested
// marketplace filters are stored as data, never interpreted as a search query.
const Widget = z.object({ name: z.string().max(256).default('') }).passthrough();
const ComponentConfig = z.discriminatedUnion('type', [
  Widget.extend({
    type: z.enum(['domains', 'premium', 'ai-search']),
    viewType: ViewType,
    filters: z.record(z.unknown()),
    filtersOpen: z.boolean(),
  }),
  Widget.extend({
    type: z.enum(['top-sales', 'top-offers', 'top-registrations']),
    period: Period,
    source: z.enum(['all', 'grails', 'opensea']),
    category: Category,
  }),
  Widget.extend({
    type: z.enum(['sales-chart', 'offers-chart', 'registrations-chart']),
    period: Period,
    category: Category,
  }),
  Widget.extend({ type: z.literal('holders'), categories: Labels }),
  Widget.extend({
    type: z.literal('sales-floor-chart'),
    period: z.enum(['24h', '7d', '30d']),
    category: SalesFloorClub.nullable(),
  }),
  Widget.extend({
    type: z.literal('leaderboard'),
    sortBy: z.enum(['names_owned', 'names_in_clubs', 'expired_names', 'names_listed', 'names_sold', 'sales_volume']),
    sortOrder: z.enum(['asc', 'desc']),
    clubs: Labels,
  }),
  Widget.extend({ type: z.literal('activity'), eventTypes: Labels, category: Category }),
  Widget.extend({ type: z.literal('name-view'), query: Query, submittedName: Query.nullable() }),
  Widget.extend({ type: z.literal('profile-view'), query: Query, submittedUser: Query.nullable() }),
  Widget.extend({ type: z.literal('watchlist'), viewType: ViewType }),
  Widget.extend({ type: z.enum(['category-holders', 'category-stats']), category: Category }),
  Widget.extend({
    type: z.enum(['portfolio-summary', 'expiring-domains', 'recent-sales', 'recent-premium', 'recent-registrations']),
  }),
  Widget.extend({ type: z.literal('twitter-feed'), handle: z.string().regex(/^[A-Za-z0-9_]{1,15}$/) }),
  Widget.extend({
    type: z.literal('comment-feed'),
    authorInput: Query.optional(),
    ownerInput: Query.optional(),
    selectedClubs: Labels.optional(),
  }),
]);

// A breakpoint can use the current viewport's columns, including a manual
// override. The same widget can have a different size at each breakpoint.
const Width = z.number().int().positive().max(MAX_COLUMNS);
const Height = z.number().int().positive().max(1000);
const LayoutItem = z.object({
  i: WidgetId,
  x: z.number().int().nonnegative().max(MAX_COLUMNS - 1),
  y: z.number().int().nonnegative().max(10000),
  w: Width,
  h: Height,
  minW: Width.optional(),
  minH: Height.optional(),
  maxW: Width.optional(),
  maxH: Height.optional(),
  static: z.boolean().optional(),
  moved: z.boolean().optional(),
  isDraggable: z.boolean().optional(),
  isResizable: z.boolean().optional(),
  isBounded: z.boolean().optional(),
  resizeHandles: z.array(z.enum(['s', 'w', 'e', 'n', 'sw', 'nw', 'se', 'ne'])).max(8).optional(),
}).passthrough();
const Layout = z.array(LayoutItem.refine(
  (item) => item.x + item.w <= MAX_COLUMNS &&
    (item.minW === undefined || item.minW <= item.w) && (item.maxW === undefined || item.w <= item.maxW) &&
    (item.minH === undefined || item.minH <= item.h) && (item.maxH === undefined || item.h <= item.maxH),
  'Invalid widget dimensions',
)).max(MAX_WIDGETS);
const Breakpoints = z.object({ lg: Layout, md: Layout, sm: Layout, xs: Layout }).strict();
const Components = z.record(WidgetId, ComponentConfig).refine(
  (components) => Object.keys(components).length <= MAX_WIDGETS,
  `Maximum of ${MAX_WIDGETS} widgets allowed`,
);

const Dashboard = z.object({
  name: z.string().trim().min(1).max(100),
  colOverride: Width.nullable().default(null),
  layouts: Breakpoints.default({ lg: [], md: [], sm: [], xs: [] }),
  components: Components.default({}),
  nextId: NextId.default(1),
  isDefault: z.boolean().default(false),
}).strict();

// Reject values that JSON.stringify or PostgreSQL JSONB cannot round trip,
// including deeply nested extension settings and unpaired UTF-16 surrogates.
const validText = (value: string) => !/[\u0000\uD800-\uDFFF]/u.test(value);
function storable(value: unknown, depth = 0): boolean {
  if (typeof value === 'string') return validText(value);
  if (typeof value === 'number') return Number.isFinite(value);
  if (value === null || typeof value !== 'object') return true;
  return depth < 16 && Object.entries(value).every(([key, item]) => validText(key) && storable(item, depth + 1));
}

export const CreateDashboardSchema = Dashboard.refine(storable, 'Invalid dashboard data');
export const UpdateDashboardSchema = Dashboard.partial().extend({
  position: z.number().int().min(0).max(MAX_DASHBOARDS_PER_USER - 1).optional(),
  isPublic: z.boolean().optional(),
  // Missing preconditions get the same 409 as stale revisions, after the ownership check.
  expectedRevision: z.number().int().positive().max(2_147_483_647).optional(),
}).refine((body) => Object.keys(body).some((key) => key !== 'expectedRevision'), 'No fields to update')
  .refine(storable, 'Invalid dashboard data');

export type CreateDashboard = z.infer<typeof CreateDashboardSchema>;
export type UpdateDashboard = z.infer<typeof UpdateDashboardSchema>;

// Run after merging a partial update with the stored dashboard.
export function validateDashboardState({ layouts, components }: Pick<CreateDashboard, 'layouts' | 'components'>) {
  for (const [breakpoint, items] of Object.entries(layouts)) {
    const seen = new Set<string>();
    for (const [index, { i }] of items.entries()) {
      if (seen.has(i) || !Object.hasOwn(components, i)) {
        throw new z.ZodError([{
          code: 'custom',
          path: ['layouts', breakpoint, index, 'i'],
          message: seen.has(i) ? 'Duplicate widget ID' : 'Missing widget configuration',
        }]);
      }
      seen.add(i);
    }
  }
}

// Older autosaves can omit nextId. Never let the next added widget overwrite
// an existing instance when the client hydrates the saved dashboard.
export function normalizeNextId(nextId: number, components: Record<string, unknown>): number {
  for (const id of Object.keys(components)) {
    const match = /^widget-(\d+)$/.exec(id);
    if (match) nextId = Math.max(nextId, Number(match[1]) + 1);
  }
  return NextId.parse(nextId, { path: ['nextId'] });
}

// Public dashboards and forks only carry the filters the marketplace UI
// understands. Older partial filter sets get their defaults on hydration.
const Bound = z.number().finite().nonnegative().nullable();
const Range = z.object({ min: Bound, max: Bound }).partial();
const DateBound = z.string().date().nullable();
const Market = z.enum(['none', 'yes', 'no']);
const Kind = z.enum(['none', 'include', 'exclude', 'only']);
const PublicFilters = z.object({
  search: Query,
  aiSearch: z.boolean(),
  status: z.array(z.enum(['Registered', 'Grace', 'Premium', 'Available'])).max(4),
  market: z.object({
    Listed: Market, 'Has Offers': Market, 'Has Last Sale': Market,
    marketplace: z.enum(['none', 'grails', 'opensea']),
  }).partial(),
  type: z.object({ Letters: Kind, Digits: Kind, Emojis: Kind, Repeating: Kind }).partial(),
  textMatch: z.object({ Contains: Query, 'Starts with': Query, 'Ends with': Query }).partial(),
  textNonMatch: z.object({
    'Does not contain': Query, 'Does not start with': Query, 'Does not end with': Query,
  }).partial(),
  length: Range,
  denomination: z.enum(['ETH', 'USDC']),
  priceRange: Range,
  offerRange: Range,
  watchersCount: Range,
  viewCount: Range,
  clubsCount: Range,
  creationDate: z.object({ min: DateBound, max: DateBound }).partial(),
  categories: Labels,
  sort: z.string().max(64).regex(/^[a-z_]+_(asc|desc)$/).nullable(),
}).partial();

const PublicLookup = Query.refine(
  (value) => /^0x[\da-f]{40}$/i.test(value) || normalizeEnsName(value).isValid,
  'Invalid ENS name or address',
);
const PublicItem = LayoutItem.strip();
const Content = Dashboard.pick({ layouts: true, components: true, colOverride: true, nextId: true }).strip();
type DashboardContent = Pick<CreateDashboard, 'layouts' | 'components' | 'colOverride' | 'nextId'>;

/** Project the same safe snapshot for public views and forks, leaving owner data intact. */
export function publicDashboardContent(source: DashboardContent): DashboardContent {
  const content = Content.parse(source);
  validateDashboardState(content);
  for (const items of Object.values(content.layouts)) {
    for (const [index, item] of items.entries()) items[index] = PublicItem.parse(item);
  }
  for (const [id, input] of Object.entries(content.components)) {
    // Reuse the discriminated union's field allowlist without its private extensions.
    const widget = ComponentConfig.optionsMap.get(input.type)!.strip().parse(input) as typeof input;
    const path = ['components', id];
    switch (widget.type) {
      case 'domains':
      case 'premium':
      case 'ai-search':
        widget.filters = PublicFilters.parse(widget.filters, { path: [...path, 'filters'] });
        break;
      case 'name-view':
      case 'profile-view': {
        const submitted = widget.type === 'name-view' ? widget.submittedName : widget.submittedUser;
        widget.query = submitted ? PublicLookup.parse(submitted, { path }) : '';
        break;
      }
      case 'comment-feed':
        delete widget.ownerInput;
        if (widget.authorInput?.trim()) PublicLookup.parse(widget.authorInput.trim(), { path: [...path, 'authorInput'] });
        break;
      case 'watchlist':
        widget.name = 'Watchlist';
        break;
      case 'portfolio-summary':
        widget.name = 'Portfolio Summary';
        break;
      case 'expiring-domains':
        widget.name = 'Expiring Names';
        break;
    }
    content.components[id] = widget;
  }
  return content;
}
