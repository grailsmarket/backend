import { z } from 'zod';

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
    type: z.enum(['domains', 'ai-search']),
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
const Layout = z.array(LayoutItem).max(MAX_WIDGETS);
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
}).refine((body) => Object.keys(body).length > 0, 'No fields to update')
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
