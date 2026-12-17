-- PARTIAL MIRROR of the production schema. NOT the source of truth.
--
-- The production database is authoritative. Before writing code or SQL that depends on a table
-- or column, confirm it exists there (information_schema.columns, or \d <table> in psql).
--   - This file covers only some tables (28 of prod's 62 on 2026-11-19). A table missing here
--     may still exist in prod; see services/api/migrations/seq/ and the live database.
--   - Everything defined here must exist in prod. Never add a table here that no applied
--     migration creates: blockchain_events sat here from the initial design but never existed
--     in prod, and code written against it froze the ENSv2 indexer on 2026-11-18.
--   - Migrations in services/api/migrations/seq/ are applied to prod by hand. When one adds or
--     changes a table that is mirrored here, update this file in the same change.

-- ENS Names table
CREATE TABLE IF NOT EXISTS ens_names (
    id SERIAL PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,  -- TEXT: ENSv2 names reach 259 chars (255-byte label + .eth); see 0912
    token_id VARCHAR(78) UNIQUE NOT NULL,
    owner_address VARCHAR(42) NOT NULL,
    registrant VARCHAR(42),
    expiry_date TIMESTAMP,
    registration_date TIMESTAMP,
    last_transfer_date TIMESTAMP,
    metadata JSONB DEFAULT '{}',
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

-- Listings table
CREATE TABLE IF NOT EXISTS listings (
    id SERIAL PRIMARY KEY,
    ens_name_id INTEGER REFERENCES ens_names(id) ON DELETE CASCADE,
    seller_address VARCHAR(42) NOT NULL,
    price_wei VARCHAR(78) NOT NULL,
    currency_address VARCHAR(42) DEFAULT '0x0000000000000000000000000000000000000000',
    order_hash VARCHAR(66) UNIQUE,
    order_data JSONB NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'active',
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW(),
    expires_at TIMESTAMP,
    CONSTRAINT valid_status CHECK (status IN ('active', 'sold', 'cancelled', 'expired'))
);

-- Offers table
CREATE TABLE IF NOT EXISTS offers (
    id SERIAL PRIMARY KEY,
    ens_name_id INTEGER REFERENCES ens_names(id) ON DELETE CASCADE,
    buyer_address VARCHAR(42) NOT NULL,
    offer_amount_wei VARCHAR(78) NOT NULL,
    currency_address VARCHAR(42) DEFAULT '0x0000000000000000000000000000000000000000',
    order_hash VARCHAR(66) UNIQUE,
    order_data JSONB NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'pending',
    created_at TIMESTAMP DEFAULT NOW(),
    expires_at TIMESTAMP,
    is_private BOOLEAN NOT NULL DEFAULT FALSE, -- visible only to the buyer and the name's owner (0914)
    CONSTRAINT valid_status CHECK (status IN ('pending', 'accepted', 'rejected', 'expired'))
);

-- Transactions table
CREATE TABLE IF NOT EXISTS transactions (
    id SERIAL PRIMARY KEY,
    ens_name_id INTEGER REFERENCES ens_names(id) ON DELETE CASCADE,
    transaction_hash VARCHAR(66) UNIQUE NOT NULL,
    block_number BIGINT NOT NULL,
    from_address VARCHAR(42) NOT NULL,
    to_address VARCHAR(42) NOT NULL,
    price_wei VARCHAR(78),
    transaction_type VARCHAR(20) NOT NULL,
    timestamp TIMESTAMP NOT NULL,
    created_at TIMESTAMP DEFAULT NOW(),
    CONSTRAINT valid_type CHECK (transaction_type IN ('sale', 'transfer', 'registration', 'renewal'))
);

-- Indexer state table
CREATE TABLE IF NOT EXISTS indexer_state (
    id SERIAL PRIMARY KEY,
    contract_address VARCHAR(42) UNIQUE NOT NULL,
    last_processed_block BIGINT NOT NULL DEFAULT 0,
    last_processed_timestamp TIMESTAMP DEFAULT NOW(),
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

-- Create indexes
CREATE INDEX IF NOT EXISTS idx_ens_names_owner ON ens_names(owner_address);
CREATE INDEX IF NOT EXISTS idx_ens_names_expiry ON ens_names(expiry_date);
CREATE INDEX IF NOT EXISTS idx_ens_names_name_lower ON ens_names(LOWER(name));

CREATE INDEX IF NOT EXISTS idx_listings_status ON listings(status);
CREATE INDEX IF NOT EXISTS idx_listings_seller ON listings(seller_address);
CREATE INDEX IF NOT EXISTS idx_listings_created ON listings(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_listings_price ON listings(price_wei);

CREATE INDEX IF NOT EXISTS idx_offers_buyer ON offers(buyer_address);
CREATE INDEX IF NOT EXISTS idx_offers_status ON offers(status);
CREATE INDEX IF NOT EXISTS idx_offers_created ON offers(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_transactions_block ON transactions(block_number);
CREATE INDEX IF NOT EXISTS idx_transactions_type ON transactions(transaction_type);
CREATE INDEX IF NOT EXISTS idx_transactions_from ON transactions(from_address);
CREATE INDEX IF NOT EXISTS idx_transactions_to ON transactions(to_address);

-- Create updated_at trigger function
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Add updated_at triggers
DROP TRIGGER IF EXISTS update_ens_names_updated_at ON ens_names;
CREATE TRIGGER update_ens_names_updated_at BEFORE UPDATE ON ens_names
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS update_listings_updated_at ON listings;
CREATE TRIGGER update_listings_updated_at BEFORE UPDATE ON listings
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS update_indexer_state_updated_at ON indexer_state;
CREATE TRIGGER update_indexer_state_updated_at BEFORE UPDATE ON indexer_state
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Enable logical replication for WAL listener
-- Note: These commands need to be run as superuser
-- ALTER SYSTEM SET wal_level = logical;
-- ALTER SYSTEM SET max_replication_slots = 10;
-- ALTER SYSTEM SET max_wal_senders = 10;

-- ============================================================================
-- Chat / messaging (added by migrations 0844–0849)
-- The `users` table is created in services/api/migrations/seq/0011_create_users_table.sql
-- and extended over time. Below are only the chat-specific additions; mirror
-- of migrations 0844–0849 for reference.
-- ============================================================================

-- users.accept_messages and users.is_stub (from 0844)
-- ALTER TABLE users
--   ADD COLUMN accept_messages BOOLEAN NOT NULL DEFAULT TRUE,
--   ADD COLUMN is_stub          BOOLEAN NOT NULL DEFAULT FALSE;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS chats (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    type               VARCHAR(16) NOT NULL DEFAULT 'direct'
                         CHECK (type IN ('direct', 'group', 'global')),
    title              VARCHAR(120),
    dm_key             VARCHAR(80) UNIQUE,
    created_by_user_id INTEGER,
    created_at         TIMESTAMP NOT NULL DEFAULT NOW(),
    last_message_at    TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_chats_last_message_at ON chats(last_message_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_chats_created_by_user_id ON chats(created_by_user_id);

CREATE TABLE IF NOT EXISTS chat_participants (
    chat_id              UUID    NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    user_id              INTEGER NOT NULL,
    joined_at            TIMESTAMP NOT NULL DEFAULT NOW(),
    left_at              TIMESTAMP,
    role                 VARCHAR(16) NOT NULL DEFAULT 'member'
                           CHECK (role IN ('member', 'admin')),
    last_read_message_id UUID,
    muted                BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (chat_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_chat_participants_user ON chat_participants(user_id);

CREATE TABLE IF NOT EXISTS messages (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    chat_id         UUID NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    sender_user_id  INTEGER NOT NULL,
    body            TEXT NOT NULL,
    content_type    VARCHAR(16) NOT NULL DEFAULT 'text'
                      CHECK (content_type IN ('text', 'image')),
    metadata        JSONB,
    created_at      TIMESTAMP NOT NULL DEFAULT NOW(),
    edited_at       TIMESTAMP,
    deleted_at      TIMESTAMP,
    deleted_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
    deleted_reason  TEXT,
    reply_to_message_id UUID REFERENCES messages(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_chat_created ON messages(chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_user_id, created_at DESC);
-- Supports the per-sender daily quota COUNT in the global chat send path (0880).
CREATE INDEX IF NOT EXISTS idx_messages_chat_sender_created
  ON messages(chat_id, sender_user_id, created_at DESC);
-- Parent-preview LEFT JOIN for threaded replies (0889).
CREATE INDEX IF NOT EXISTS idx_messages_reply_to ON messages(reply_to_message_id)
  WHERE reply_to_message_id IS NOT NULL;

-- Emoji reactions on chat messages, DMs and global chat
-- (mirror of migration 0882_create_message_reactions.sql)
CREATE TABLE IF NOT EXISTS message_reactions (
    message_id  UUID        NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id     INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    emoji       VARCHAR(32) NOT NULL,
    created_at  TIMESTAMP   NOT NULL DEFAULT NOW(),
    PRIMARY KEY (message_id, user_id, emoji)
);

CREATE INDEX IF NOT EXISTS idx_message_reactions_user ON message_reactions(user_id);

CREATE TABLE IF NOT EXISTS message_blocks (
    blocker_user_id INTEGER NOT NULL,
    blocked_user_id INTEGER NOT NULL,
    created_at      TIMESTAMP NOT NULL DEFAULT NOW(),
    PRIMARY KEY (blocker_user_id, blocked_user_id)
);

CREATE INDEX IF NOT EXISTS idx_message_blocks_blocked ON message_blocks(blocked_user_id);

-- Image attachments on chat messages (mirror of migration 0891_create_message_attachments.sql).
-- storage_key references an object in the Railway S3-compatible bucket; created_at +
-- expired_at drive the 180-day image-expiry worker.
CREATE TABLE IF NOT EXISTS message_attachments (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    message_id   UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    chat_id      UUID NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    storage_key  TEXT        NOT NULL,
    content_type VARCHAR(64) NOT NULL,
    byte_size    INTEGER     NOT NULL,
    width        INTEGER,
    height       INTEGER,
    -- Stable client-facing order within a message (0-based); see migration 0893.
    position     SMALLINT    NOT NULL DEFAULT 0,
    created_at   TIMESTAMP   NOT NULL DEFAULT NOW(),
    expired_at   TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_msg_attach_message ON message_attachments (message_id);
CREATE INDEX IF NOT EXISTS idx_msg_attach_live_age
  ON message_attachments (created_at) WHERE expired_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_msg_attach_storage_key ON message_attachments (storage_key);

-- AFTER INSERT trigger on messages: updates chats.last_message_at and emits
-- pg_notify('chat_message_created', {message_id, chat_id}) for the in-process
-- ChatNotifier WebSocket fan-out (see services/api/src/services/chat-notifier.ts).
CREATE OR REPLACE FUNCTION notify_chat_message_created()
RETURNS TRIGGER AS $$
BEGIN
    UPDATE chats SET last_message_at = NEW.created_at WHERE id = NEW.chat_id;
    PERFORM pg_notify(
        'chat_message_created',
        json_build_object('message_id', NEW.id, 'chat_id', NEW.chat_id)::text
    );
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS chat_message_created_trigger ON messages;
CREATE TRIGGER chat_message_created_trigger
    AFTER INSERT ON messages
    FOR EACH ROW
    EXECUTE FUNCTION notify_chat_message_created();

-- ============================================================================
-- Chat moderation (mirror of migration 0870_chat_moderation.sql)
-- ============================================================================

CREATE TABLE IF NOT EXISTS chat_user_status (
    user_id              INTEGER PRIMARY KEY,
    -- All-chats ban (blocks DMs AND global chat)
    status               VARCHAR(16) NOT NULL DEFAULT 'active'
                           CHECK (status IN ('active', 'banned')),
    banned_at            TIMESTAMP,
    -- Global-chat-only ban (DMs unaffected); independent of `status` (0885)
    global_status        VARCHAR(16) NOT NULL DEFAULT 'active'
                           CHECK (global_status IN ('active', 'banned')),
    global_banned_at     TIMESTAMP,
    last_action_by       INTEGER,
    last_action_reason   TEXT,
    updated_at           TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS chat_moderation_log (
    id           SERIAL PRIMARY KEY,
    user_id      INTEGER,
    admin_id     INTEGER,
    action       VARCHAR(32) NOT NULL
                   CHECK (action IN ('ban', 'unban', 'delete_messages',
                                     'delete_message', 'config_update',
                                     'global_ban', 'global_unban')),
    reason       TEXT,
    metadata     JSONB,
    created_at   TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_chat_moderation_log_user
  ON chat_moderation_log(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_moderation_log_admin
  ON chat_moderation_log(admin_id, created_at DESC);

-- ============================================================================
-- Global chat (mirror of migrations 0880_create_global_chat.sql and
-- 0881_create_global_chat_config.sql)
-- ============================================================================

-- The global "Grails Chat" room: a single well-known chats row with
-- type 'global' and NO chat_participants rows. Access control and WS fan-out
-- compare against this fixed UUID (GLOBAL_CHAT_ID in
-- services/api/src/services/global-chat.ts).
INSERT INTO chats (id, type, title, dm_key, created_by_user_id)
VALUES ('00000000-0000-0000-0000-000000000001', 'global', 'Grails Chat', NULL, NULL)
ON CONFLICT (id) DO NOTHING;

-- Single-row config editable from the admin panel. Quota tiers derive from
-- ENS ownership in ens_names:
--   quota_with_avatar  - owns >=1 name with metadata->>'avatar' set (NULL = unlimited)
--   quota_with_name    - owns >=1 name, none with avatar
--   quota_without_name - owns no names
CREATE TABLE IF NOT EXISTS global_chat_config (
    id                    INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    enabled               BOOLEAN NOT NULL DEFAULT TRUE,
    quota_with_avatar     INTEGER,
    quota_with_name       INTEGER NOT NULL DEFAULT 20,
    quota_without_name    INTEGER NOT NULL DEFAULT 1,
    max_message_length    INTEGER NOT NULL DEFAULT 1000,
    -- Per-user per-minute send rate limit (0885); distinct from daily quotas
    rate_limit_per_minute INTEGER NOT NULL DEFAULT 10,
    -- Chat-image controls (0892): images_enabled is the master kill switch for
    -- image sending in ALL chats; message_retention_days hard-deletes GLOBAL
    -- messages older than N days; image_retention_days expires images (all chats).
    images_enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    message_retention_days INTEGER NOT NULL DEFAULT 30,
    image_retention_days   INTEGER NOT NULL DEFAULT 180,
    updated_at            TIMESTAMP NOT NULL DEFAULT NOW()
);

INSERT INTO global_chat_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- Supports GET /chats/global/online-users (mirror of 0884).
CREATE INDEX IF NOT EXISTS idx_users_last_sign_in
  ON users(last_sign_in DESC) WHERE last_sign_in IS NOT NULL;

-- ============================================================================
-- Comments feature (mirror of migration 0861_create_comments.sql)
-- ============================================================================

CREATE TABLE IF NOT EXISTS comments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ens_name_id     INTEGER NOT NULL REFERENCES ens_names(id) ON DELETE CASCADE,
    user_id         INTEGER NOT NULL,
    body            TEXT NOT NULL,
    body_censored   TEXT,
    status          VARCHAR(16) NOT NULL DEFAULT 'visible'
                      CHECK (status IN ('visible', 'deleted', 'hidden')),
    deleted_at      TIMESTAMP,
    deleted_by      INTEGER,
    deleted_reason  TEXT,
    created_at      TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_comments_ens_name_created
  ON comments(ens_name_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comments_user_created
  ON comments(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comments_visible_ens_name_created
  ON comments(ens_name_id, created_at DESC) WHERE status = 'visible';
CREATE INDEX IF NOT EXISTS idx_comments_status_created
  ON comments(status, created_at DESC);

CREATE TABLE IF NOT EXISTS comment_user_status (
    user_id              INTEGER PRIMARY KEY,
    status               VARCHAR(16) NOT NULL DEFAULT 'active'
                           CHECK (status IN ('active', 'warned', 'suspended', 'banned')),
    suspended_until      TIMESTAMP,
    deletion_count_30d   INTEGER NOT NULL DEFAULT 0,
    last_warned_at       TIMESTAMP,
    last_action_by       INTEGER,
    last_action_reason   TEXT,
    updated_at           TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS comment_blacklist_terms (
    id          SERIAL PRIMARY KEY,
    term        TEXT NOT NULL,
    action      VARCHAR(16) NOT NULL DEFAULT 'censor'
                  CHECK (action IN ('censor', 'block')),
    created_by  INTEGER,
    created_at  TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_comment_blacklist_terms_lower
  ON comment_blacklist_terms (LOWER(term));

CREATE TABLE IF NOT EXISTS comment_config (
    id                       INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    warning_threshold        INTEGER NOT NULL DEFAULT 3,
    suspension_threshold     INTEGER NOT NULL DEFAULT 5,
    suspension_window_days   INTEGER NOT NULL DEFAULT 30,
    default_suspension_days  INTEGER NOT NULL DEFAULT 7,
    quota_cap                INTEGER NOT NULL DEFAULT 50,
    quota_floor              INTEGER NOT NULL DEFAULT 1,
    quota_names_weight       NUMERIC(8,2) NOT NULL DEFAULT 1.0,
    quota_listings_weight    NUMERIC(8,2) NOT NULL DEFAULT 2.0,
    quota_eth_weight         NUMERIC(8,2) NOT NULL DEFAULT 5.0,
    max_comment_length       INTEGER NOT NULL DEFAULT 500,
    updated_at               TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS comment_moderation_log (
    id           SERIAL PRIMARY KEY,
    comment_id   UUID,
    user_id      INTEGER,
    admin_id     INTEGER,
    action       VARCHAR(32) NOT NULL
                   CHECK (action IN ('delete', 'warn', 'suspend', 'ban', 'unban',
                                     'blacklist_add', 'blacklist_remove',
                                     'config_update', 'auto_warn', 'auto_suspend')),
    reason       TEXT,
    metadata     JSONB,
    created_at   TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_comment_moderation_log_user
  ON comment_moderation_log(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comment_moderation_log_admin
  ON comment_moderation_log(admin_id, created_at DESC);

-- Comment notification preferences (mirror of migration 0862)
-- ALTER TABLE users
--   ADD COLUMN notify_on_comment_received BOOLEAN NOT NULL DEFAULT TRUE;
-- ALTER TABLE watchlist
--   ADD COLUMN notify_on_comment BOOLEAN NOT NULL DEFAULT FALSE;

-- ============================================================================
-- ENS valuation feature (mirror of migrations 0886_create_valuations.sql and
-- 0887_create_valuation_settings.sql)
-- ============================================================================
-- Versioned private prompts + config (methodology content loaded out-of-band).
CREATE TABLE IF NOT EXISTS valuation_prompts (
    id          SERIAL PRIMARY KEY,
    prompt_key  VARCHAR(64) NOT NULL,
    version     INTEGER NOT NULL,
    content     TEXT NOT NULL,
    is_active   BOOLEAN NOT NULL DEFAULT false,
    notes       TEXT,
    created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at  TIMESTAMP NOT NULL DEFAULT NOW(),
    UNIQUE (prompt_key, version)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_valuation_prompts_one_active
  ON valuation_prompts (prompt_key)
  WHERE is_active;

CREATE TABLE IF NOT EXISTS valuation_config (
    id          SERIAL PRIMARY KEY,
    version     INTEGER NOT NULL UNIQUE,
    config      JSONB NOT NULL,
    is_active   BOOLEAN NOT NULL DEFAULT false,
    notes       TEXT,
    created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at  TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_valuation_config_one_active
  ON valuation_config (is_active)
  WHERE is_active;

-- Tier-1 cache: stable per-label semantic evidence (~365d TTL).
CREATE TABLE IF NOT EXISTS valuation_evidence_cache (
    id          SERIAL PRIMARY KEY,
    label       VARCHAR(64) NOT NULL,
    kind        VARCHAR(32) NOT NULL,
    payload     JSONB NOT NULL,
    model       VARCHAR(96),
    expires_at  TIMESTAMP NOT NULL,
    created_at  TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMP NOT NULL DEFAULT NOW(),
    UNIQUE (label, kind)
);
CREATE INDEX IF NOT EXISTS idx_valuation_evidence_cache_expires_at
  ON valuation_evidence_cache (expires_at);

-- Tier-2 cache: full valuation result per label (~30d TTL).
CREATE TABLE IF NOT EXISTS valuations (
    id            SERIAL PRIMARY KEY,
    label         VARCHAR(64) NOT NULL UNIQUE,
    result        JSONB NOT NULL,
    eth_value     NUMERIC,
    low_eth       NUMERIC,
    high_eth      NUMERIC,
    model         VARCHAR(96),
    generated_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
    expires_at    TIMESTAMP NOT NULL,
    created_at    TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_valuations_expires_at
  ON valuations (expires_at);

-- Quota audit: one row per generation run (initiators only).
CREATE TABLE IF NOT EXISTS valuation_generations (
    id          SERIAL PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label       VARCHAR(64) NOT NULL,
    run_id      VARCHAR(64) NOT NULL,
    status      VARCHAR(16) NOT NULL
                  CHECK (status IN ('completed', 'failed')),
    cost_usd    NUMERIC,
    duration_ms INTEGER,
    created_at  TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_valuation_generations_user_window
  ON valuation_generations (user_id, created_at DESC);

-- Operational settings (single row), admin-editable from cat-admin. Holds the
-- enable flag, quota window + per-tier limits (NULL = unlimited), and cache TTLs.
CREATE TABLE IF NOT EXISTS valuation_settings (
    id                  INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    enabled             BOOLEAN NOT NULL DEFAULT TRUE,
    window_days         INTEGER NOT NULL DEFAULT 7,
    quota_admin         INTEGER,
    quota_avatar        INTEGER,
    quota_name          INTEGER NOT NULL DEFAULT 25,
    quota_default       INTEGER NOT NULL DEFAULT 10,
    evidence_cache_days INTEGER NOT NULL DEFAULT 365,
    valuation_days      INTEGER NOT NULL DEFAULT 30,
    updated_at          TIMESTAMP NOT NULL DEFAULT NOW()
);
INSERT INTO valuation_settings (id, quota_avatar) VALUES (1, 60)
  ON CONFLICT (id) DO NOTHING;
-- Compromised (stolen) names (mirror of migration 0895_create_compromised_names.sql)
CREATE TABLE IF NOT EXISTS compromise_incidents (
  id                  SERIAL PRIMARY KEY,
  slug                VARCHAR(64) NOT NULL UNIQUE,
  title               VARCHAR(200) NOT NULL,
  description         TEXT,
  info_url            TEXT,
  malicious_operators VARCHAR(42)[] NOT NULL DEFAULT '{}',
  occurred_at         TIMESTAMP,
  created_at          TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS compromised_names (
  id                SERIAL PRIMARY KEY,
  incident_id       INTEGER NOT NULL REFERENCES compromise_incidents(id),
  ens_name_id       INTEGER REFERENCES ens_names(id) ON DELETE SET NULL,
  name              VARCHAR(255) NOT NULL UNIQUE,
  token_id          VARCHAR(78),
  original_owner    VARCHAR(42) NOT NULL,
  allowed_addresses VARCHAR(42)[] NOT NULL DEFAULT '{}',
  taken_by          VARCHAR(42),
  taken_tx_hash     VARCHAR(66),
  taken_block       BIGINT,
  taken_at          TIMESTAMPTZ,
  status            VARCHAR(16) NOT NULL DEFAULT 'active',
  resolved_at       TIMESTAMP,
  resolved_reason   VARCHAR(64),
  notes             TEXT,
  created_at        TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT valid_compromised_status CHECK (status IN ('active', 'resolved'))
);
CREATE INDEX IF NOT EXISTS idx_compromised_names_ens_name_active
  ON compromised_names(ens_name_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_compromised_names_token_id ON compromised_names(token_id);
CREATE INDEX IF NOT EXISTS idx_compromised_names_original_owner ON compromised_names(original_owner);

-- ============================================================================
-- ENSv2 resolver preferences (mirror of migration 0909)
-- ============================================================================

-- users.preferred_resolver (from 0909)
-- ALTER TABLE users ADD COLUMN preferred_resolver VARCHAR(42);

CREATE TABLE IF NOT EXISTS resolver_labels (
  user_id     INTEGER        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  resolver    VARCHAR(42)    NOT NULL,
  record_id   NUMERIC(78, 0) NOT NULL DEFAULT 0,  -- 0 = the resolver itself
  label       VARCHAR(64)    NOT NULL,
  created_at  TIMESTAMP      NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMP      NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, resolver, record_id)
);
