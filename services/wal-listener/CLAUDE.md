# WAL Listener Service - CLAUDE.md

## Service Overview
The WAL Listener service monitors PostgreSQL database changes in real-time and synchronizes data to Elasticsearch for fast search capabilities. It also tracks activity history for marketplace events and dispatches notifications to users via a job queue.

**Note**: Despite the name, this service uses PostgreSQL LISTEN/NOTIFY with database triggers (not WAL logical replication).

## Technology Stack
- **Runtime**: Node.js with TypeScript
- **Database**: PostgreSQL with LISTEN/NOTIFY (primary) or polling fallback
- **Search Engine**: Elasticsearch 8.x
- **Job Queue**: pg-boss (PostgreSQL-backed job queue)
- **Logging**: Pino with pino-pretty for development
- **Blockchain Client**: viem (for fetching block timestamps)

## Key Components

### WAL Listener (`src/services/wal-listener.ts`)
- **Primary Mode**: PostgreSQL LISTEN/NOTIFY via database triggers
- **Fallback Mode**: Polling every 5 seconds if triggers fail
- **Initial Sync**: Runs bulkSync in background on startup
- **Change Handlers**:
  - `processENSNameChange()`: INSERT/UPDATE/DELETE on ens_names
  - `processListingChange()`: Marketplace listing events
  - `processOfferChange()`: Offer events
- **Notification Publishing**: Sends jobs to pg-boss queue

### Activity History (`src/services/activity-history.ts`)
- Records marketplace activity for user feeds
- **Event Types**: listed, listing_updated, offer_made, bought, sold, offer_accepted, listing_cancelled, offer_cancelled, mint, burn, sent, received
- **Duplicate Prevention**: Checks for existing records before insert
- **PostgreSQL NOTIFY**: Emits `activity_created` for real-time WebSocket broadcasts

### Change Handlers (`src/services/elasticsearch-sync.ts`)
- **ens_names Changes**:
  - INSERT/UPDATE: Syncs to Elasticsearch with derived fields
  - Calculates: character_count, has_numbers, has_emoji, is_expired, days_until_expiry, clubs
  - Joins with listings for price data: the name's displayed listing (cheapest first, `sqlListingDisplayOrder` in shared), the one search results show
  - Names listed in both ETH/WETH and USDC are re-indexed every 15 minutes once the ETH/USD price has moved 1% (`refreshMixedCurrencyListings`): the price alone can change which of their listings is cheapest
  - `currency_address` is indexed lowercase (search filters match lowercase addresses)
- **listings Changes**:
  - INSERT/UPDATE: Updates price and listing data in ES document
  - DELETE: Removes price from ES document
- **sales Changes**:
  - INSERT: Updates last_sale_price, last_sale_date, has_sales, days_since_last_sale
- **offers Changes**:
  - INSERT/UPDATE: Updates offer count in ES document

### Important Files
- `src/index.ts` - Main service entry point
- `src/services/wal-listener.ts` - Core WAL processing logic using pg-logical-replication
- `src/services/elasticsearch-sync.ts` - Elasticsearch synchronization handler
- `src/scripts/resync-elasticsearch.ts` - Full reindex script from PostgreSQL
- `src/config/elasticsearch-mapping.ts` - ES index mapping and settings

## Environment Variables
```env
DATABASE_URL=postgresql://user:password@localhost:5432/grails
REPLICATION_SLOT=grails_wal_slot
PUBLICATION_NAME=grails_publication
WAL_SENDER_TIMEOUT=60000
HEARTBEAT_INTERVAL=30000
REDIS_URL=redis://localhost:6379  # Optional
WEBSOCKET_PORT=3003               # Optional
```

## Common Commands
```bash
# Development
npm run dev          # Start with hot reload
npm run build        # Compile TypeScript
npm start           # Production mode

# WAL Management
npm run wal:setup    # Create replication slot and publication
npm run wal:status   # Check replication status
npm run wal:reset    # Reset WAL position
npm run wal:drop     # Remove replication slot
```

## PostgreSQL Setup

### 1. Enable Logical Replication
```sql
-- In postgresql.conf
wal_level = logical
max_replication_slots = 4
max_wal_senders = 4
```

### 2. Create Publication
```sql
CREATE PUBLICATION grails_publication FOR TABLE
  listings, offers, ens_names, opensea_events;
```

### 3. Create Replication Slot
```sql
SELECT pg_create_logical_replication_slot('grails_wal_slot', 'pgoutput');
```

## Change Event Structure
```typescript
interface WalChangeEvent {
  operation: 'INSERT' | 'UPDATE' | 'DELETE';
  schema: string;
  table: string;
  timestamp: Date;
  old: Record<string, any> | null;
  new: Record<string, any> | null;
  changed_columns?: string[];
}
```

## Event Processing Flow
1. PostgreSQL writes change to WAL
2. WAL Listener receives change via replication protocol
3. Change is decoded and parsed
4. Relevant handler is invoked based on table/operation
5. Actions are executed (notifications, cache updates, etc.)
6. Change is acknowledged to PostgreSQL

## Monitored Tables & Actions

### listings
- **INSERT**: Notify subscribers of new listing
- **UPDATE**: Update cache, notify if price changed
- **DELETE**: Remove from cache, notify watchers

### offers
- **INSERT**: Notify seller of new offer
- **UPDATE**: Update offer status in cache
- **DELETE**: Clean up expired offers

### ens_names
- **UPDATE**: Sync ownership changes, update listings

### opensea_events
- **INSERT**: Process OpenSea event, update related records

## Performance Considerations
- Batch processing of changes when possible
- Async/parallel execution of handlers
- Connection pooling for database operations
- Rate limiting for external notifications
- Dead letter queue for failed events

## Integration Points
- **Database**: Direct PostgreSQL replication connection
- **API Service**: Cache invalidation endpoints
- **Frontend**: WebSocket notifications
- **External Services**: Webhooks for events

## Error Handling
- Automatic reconnection on connection loss
- Exponential backoff for retries
- Dead letter queue for persistent failures
- Comprehensive error logging
- Health check endpoints

## Monitoring & Metrics
```bash
# Check replication lag
npm run metrics:lag

# View processing stats
npm run metrics:stats

# Monitor error rate
npm run metrics:errors

# Check handler performance
npm run metrics:handlers
```

## Troubleshooting

### Common Issues
1. **Replication Lag**: Increase wal_sender_timeout
2. **Slot Growth**: Ensure regular acknowledgments
3. **Connection Drops**: Check network and PostgreSQL logs
4. **High Memory**: Tune batch size and processing rate

### Recovery Procedures
```bash
# Reset stuck replication slot
npm run wal:reset --force

# Replay from specific LSN
npm run wal:replay --lsn=0/17D5A48

# Skip problematic transaction
npm run wal:skip --xid=12345
```

## Security Considerations
- Use SSL for replication connection
- Implement row-level security if needed
- Sanitize data before external transmission
- Rate limit client connections
- Validate all change events

## Testing
```bash
# Run unit tests
npm test

# Integration tests with test database
npm run test:integration

# Load testing
npm run test:load

# Simulate WAL events
npm run test:simulate
```