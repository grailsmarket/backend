# Dashboard layouts

All routes use `/api/v1/dashboard-layouts` and return `{success, data, meta}` or
`{success: false, error: {code, message, details?}, meta}`. Sign in with the normal
SIWE bearer token. Only the two public GET endpoints accept anonymous requests.

| Method and path | Behavior |
| --- | --- |
| `GET /` | Returns `data.layouts` in the user's tab order. |
| `POST /` | Creates a private layout and returns it in `data` with status 201. |
| `GET /:id` | Returns one of the user's layouts. |
| `PUT /:id` | Updates the supplied fields and returns the saved layout. |
| `DELETE /:id` | Deletes a layout and closes the gap in the tab order. |
| `GET /public?page=1&limit=12` | Lists published layouts, newest publication first. Limit is 1–50. |
| `GET /public/:slug` | Returns the current public layout. |
| `POST /public/:slug/fork` | Copies another user's public layout to a new private tab. No request body. Returns 201. |

## Saving and sharing

Create with a trimmed `name` (1–100 characters, unique per user), optional
`colOverride` (1–4 or null for automatic), `layouts`, `components`, `nextId` and
`isDefault`. The user can save up to 10 dashboards of 20 widgets each.
Each `layouts` array under `lg`, `md`, `sm` and `xs` holds grid items whose
`i` keys refer to widget instances in `components`. See the
[widget schemas](src/schemas/dashboard-layouts.ts) for supported types, including
legacy layouts. The `premium` widget uses the Domains settings and public filter
allowlist. Its initial filters are `status: ["Premium"]` and `sort: "expiry_date_desc"`.

Keep dashboard and widget names as plain text (100 and 256 characters maximum).
The API escapes `<`, `>` and `&` in JSON responses. Render parsed names as text,
including in copied dashboards. Do not insert them into raw HTML.

Use the returned `id` and `revision` for subsequent saves. Each PUT must include
`expectedRevision` from the last successful read or write of that layout.
For example, an autosave sends `{expectedRevision, layouts, components, nextId}`.
Supplied maps replace the old maps in full.
Omitted fields are preserved. A zero-based `position` moves the tab and shifts
its neighbors. Setting `isDefault` clears the previous default for that user.
Each response also includes `createdAt`, `updatedAt`, `isPublic`, `publicSlug`,
`publishedAt`, `viewCount` and `forkCount`.

Revisions start at 1. Each successful PUT advances the target revision by one,
including edits to visibility, position and default. Shifting adjacent tabs,
clearing a previous default, views and copies leave other revisions unchanged.
Missing or stale revisions return HTTP 409 with `REVISION_CONFLICT`. Keep the
original revision alongside any recovered draft. On conflict, ask the owner to
review the latest layout before applying the draft. A blind retry could publish
edits made while the layout was private.

Publish explicitly with `PUT /:id` and `{"expectedRevision":1,"isPublic":true}`
using the current revision. The public gallery
returns `data.layouts` and `data.pagination` with `page`, `limit`, `total`,
`totalPages`, `hasNext` and `hasPrev`. Each card includes `name`, `owner.address`,
`publicSlug`, `publishedAt`, `updatedAt`, `viewCount`, `forkCount`, `widgetCount`
and `widgetTypes`. Public detail adds `colOverride`, `layouts`, `components` and
`nextId`. Edits to published dashboards are live. Shared settings include searches,
categories, submitted names and profiles, X handles and comment filters.
Personal widgets use generic titles and carry no account data. Public reads and
copies exclude unsubmitted name and profile text and unknown extension fields.

Unpublishing with `isPublic: false` and the current revision removes the card and disables reads
and copies through the link. Republishing reuses the slug. Existing copies
remain editable even if the original is removed. Missing and inaccessible
layouts return 404. Duplicate names and copying one's own publication return
409. Invalid input and exceeding the dashboard limit return 400.

The comments widget can use `GET /api/v1/comments/feed?author=0x…` to filter by
commenter, independently of `owner` (the ENS name owner), clubs and watchlist.

## Category sales and floor prices

Save `sales-floor-chart` with `category` (one club name or null until selected)
and `period` (`24h`, `7d` or `30d`). With a category selected, call
`GET /api/v1/charts/sales-floor?club=999&period=1d`. Use `1d` for `24h`.
The other periods are unchanged. The default is `7d`. Invalid queries return 400.

The public response includes `data.club`, `data.period`, `data.sales` (date, name,
price_wei), `data.floor` (date, price_wei) and `data.truncated`. Both series use
ISO timestamps in ascending order and decimal strings for ETH/WETH amounts in wei.
Sales use current category membership. When truncated, the newest 2,000 sales
are returned. Missing data produces empty arrays.

The first full floor calculation in each UTC hour records the lowest eligible
active listing. A null price means no listing or a gap between observations.
Break the line at nulls. Coverage begins when the updated worker runs. Historical
listing rows do not reliably preserve past prices and cancellation times.

## Database and tests

After dashboard migrations 0916–0918, apply
[`0919_club_floor_history.sql`](migrations/seq/0919_club_floor_history.sql)
once before deploying the worker and API, then deploy the UI. The migration
requires the existing `clubs` table. For rollback, revert the UI first and
keep the API compatible with saved widgets. Revert the worker before retiring
the chart API. Leave the additive history table in place to preserve observations.

Run `npm run test -w @grails/api -- dashboard-layouts sales-floor` for schema and request
tests. For PostgreSQL tests, set `DASHBOARD_TEST_DATABASE` to a local database
name ending in `_test` and use the standard `PGHOST`, `PGPORT`, `PGUSER` and
`PGPASSWORD` variables. Tests create and drop a private, randomly named schema.
