# Architecture

Last implementation verification: 2026-10-04.

## 1. System shape

Phomueangtai runs as one deployable Node.js 24.18 LTS application:

```text
                                 one HTTPS origin
                                        │
                            Express on PORT || 3000
                             /                    \
                   Owner PIN dashboard       public OAuth callback
                         │                           │
                         └──────────┬────────────────┘
                                    │
                            shared Mongoose connection
                                    │
                                 MongoDB
                                    │
        ┌───────────────────────────┼───────────────────────────┐
        │                           │                           │
   Discord bot             Master Token Hub             Memory Monitor
(discord.js v14)          (Token Coordinator)           (V8 / Leak Guard)
        │                           │                           │
        └───────────────────────────┼───────────────────────────┘
                                    │
                        Voice/Session workers
                      (discord.js-selfbot-v13)
```

The runtime is started only by:

```text
npm start
→ node -r ./discord/core/loadEnv discord/index.js
```

There is no standalone Dashboard Public process, second listener, second
runtime database connection, `express-session`, or `connect-mongo`.

## 2. Boot and shutdown

Authoritative orchestration is `discord/index.js`.

1. Validate environment and initialize process guards.
2. Create the Express app and register main, Owner, and verification routes.
3. Listen on `process.env.PORT || 3000`.
4. Connect MongoDB through `discord/voiceWorker/sessionManager.js`.
5. Load persisted bot/session state.
6. Run the initial bounded verification lifecycle: migration, canonical
   IP-history backfill, snapshot rollback recovery/cleanup, retention, reveal
   expiry, and encrypted OAuth token refresh.
7. Login the Discord client.
8. Register commands, restore panels, auto-resume eligible Voice sessions, and
   start normal event, protection, voice/session, and scheduled work.

The HTTP-first design keeps `/ping` available during startup. `/health` is the
combined readiness probe and remains 503 until MongoDB, Discord, slash-command
registration, required voice support, and verification are ready. `/ready` is
an alias of the same combined readiness response. Bounded command-registration retries run
independently so an API registration outage does not block panel restore or
Voice auto-resume.

Shutdown is coordinated by `discord/index/system.js`: it marks shutdown state,
stops verification maintenance, pauses/stops voice work, destroys clients,
drains the bounded outbound webhook queue, closes MongoDB, and closes the HTTP
listener.

Operational and critical webhooks use one in-process dispatcher with cached
Discord clients, bounded priority/concurrency, transient retry, payload limits,
mention suppression, and redacted delivery diagnostics. Critical alerts take
priority over queued routine logs. The retired Enterprise Audit event capture,
channel routing, queues, reconciliation, and dashboard are not part of runtime.

Webhook producers use a shared event envelope with a stable event code,
category, severity, optional lifecycle state, impact, action, and bounded
context. `WEBHOOK_LOG_URL` receives operational command/activity logs and
recoverable audit events; `ALERT_WEBHOOK_URL` receives errors, critical
failures, action-required incidents, and system/gateway/memory/SQLite lifecycle
alerts. Duplicate fingerprints are isolated by target and suppressed silently
within a bounded cooldown window. Voice notifications distinguish an individual
session outcome from an Owner-level system incident: reconnect, recovery, and
terminal exhaustion stay in the session DM/Dashboard flow, while an
unacknowledged database state transition reaches the action-required webhook.
Join Campaign sends only start and finish summaries; live progress remains in
the Owner Dashboard. When an event has a real Discord subject, its embed uses the
relevant guild icon and/or account avatar, falling back to the bot profile
avatar once initialized.

Owner-only internal events preserve configured values without a fixed field,
depth, array, or string-truncation boundary. A record beyond the safe setting
size is stored as checksummed byte chunks; readers reject incomplete or altered
chunks rather than returning partial data. Private webhook delivery uses ordered
continuation payloads when one Discord message cannot hold the full event.

## 3. Repository map

```text
.
├── discord/
│   ├── index.js                  single runtime entry
│   ├── commands.js               slash command router facade
│   ├── commands/                 19 slash commands & panel handlers
│   ├── core/                     env, HTTP, feature flags, safe logging, webhooks, webhookFormatters, discordBuilders, discordMappings, dal/
│   ├── tokens/                   Token Hub: coordinator/ (incl. tokenProfileHelper) + oauth/ + facades (tokenCoordinator.js, oauthTokenManager.js)
│   ├── dm/                       shared DM design, volatile outage recovery, durable outbox, and retry
│   ├── features/                 protection, role button, voiceAdmin, dmBroadcast, tokenChecker, joinCampaign/
│   ├── guards/                   command/dashboard guards
│   ├── index/                    Owner web/API modules, events/ subhandlers, memoryMonitor, crash shield (system.js)
│   ├── logging/                  moderation cases and reconciliation
│   ├── sessions/                 voice session helpers
│   ├── quest/                    Discord Quest automation subsystem (engine, crypto, DM throttler, questWebhookLogs, logs)
│   ├── voiceWorker/              isolated Self-Client voice worker + sessionManager.js + runtime persistence
│   ├── systemProvider.js & /     owner-locked provider & subsystem (digest-verified, do not edit without approval)
│   ├── verification/             OAuth callback, owner guild workspace, models/, routes/, services/, utils/, views/
│   └── tests/                    Node built-in tests (106 non-voice*.test.js + 18 voice*.test.js; test:voice covers 21 voice/session files)
├── database/
│   ├── index.js                  shared database lifecycle facade
│   ├── mongo/                    MongoDB connection, models/, shared schemas
│   ├── sqlite/                   WAL-mode SQLite connection, cache/, maintenance/, 14 migrations/, repositories/
│   ├── repositories/             domain repository facades (cache, dm, quest, verification, voice)
│   └── services/                 Database Center diagnostics & overview service
├── verification-tests/           Node built-in verification test suites (52 test files)
├── test/database/                Node built-in SQLite & MongoDB test suites (28 test files)
├── scripts/                      static/runtime guards (check*.js), DB maintenance tools, additive migration
├── docs/                         binding policies (OWNER_INTENT_POLICY.md, SELF_CLIENT_POLICY.md) & runbooks
├── render.yaml                   one root Web Service
└── package.json                  single dependency and command manifest
```

### Placement rules for new code & AI agents

- **Core utilities & adapters:** `discord/core/` (UI builders in `discord/core/discordBuilders.js` and channel/activity/intent mappings in `discord/core/discordMappings.js`; legacy `discordCompat.js` removed).
- **Auth & permission guards:** `discord/guards/`.
- **Slash commands & command panels:** `discord/commands/` + registration in `discord/commands/registry.js`.
- **Standalone bot features:** `discord/features/<feature>/` (reusing shared guards, Token Hub, and `database/repositories/`).
- **Database persistence:** never write raw SQL in commands/features; place SQLite tables in `database/sqlite/migrations/` and expose queries through `database/repositories/` or `database/sqlite/repositories/`.
- **Tests:** Discord/bot unit & integration tests go under `discord/tests/` (voice/session files named `voice*.test.js` or `session*.test.js`), verification tests under `verification-tests/`, and SQLite/Mongo persistence tests under `test/database/`.

### Master Token Coordinator & Concurrency Hub

Located at `discord/tokens/coordinator/` (with `discord/tokens/tokenCoordinator.js` serving as the compatibility facade and `discord/tokens/index.js` as entry point), the Token Coordinator provides centralized governance for all user tokens across the runtime:
- **Subsystem Registration**: Subsystems (`voiceWorker`, `quest`, etc.) register callbacks for token quarantine events.
- **Activity Locking**: Tracks in-flight tasks per token to prevent conflicting concurrent API operations.
- **Rate-Limit Backoff (429 Handling)**: Detects HTTP 429 response headers and applies exponential backoff per token and globally, preventing Discord IP and token bans.
- **Quarantine Lifecycle**: If a token receives a 401 Unauthorized or explicit gateway invalidation, it enters quarantined state, firing notifications that automatically halt voice connections and quest runners without terminating the bot process.
- **Dashboard Token Hub UI**: Exposed directly on the Owner Dashboard (`/`) and via `/api/token-hub/*` with manual release and profile cache clearing.

### Transient Gateway Error Resilience & Crash Shield

Located at `discord/index/system.js`, the Crash Shield features an intelligent transient gateway classifier (`isTransientGatewayError`):
- Detects Cloudflare 520–525 and 502–504 handshake responses.
- Detects socket resets (`ECONNRESET`, `ETIMEDOUT`, `EAI_AGAIN`, `ENOTFOUND`, `ECONNREFUSED`).
- Detects WebSocket timeout and premature closure during connection establishment.
- Rather than executing fatal shutdown (`process.exit(1)`), the Crash Shield logs a warning, alerts the operations webhook, and keeps the Node process running so Discord self-clients and bot shards can automatically execute `shardResume`.

### Voice Lean Mode & Memory Monitoring

- **Voice Lean Mode (`VOICE_LEAN_MODE`)**:
  Prunes non-target guild channels, non-target members, and voice states while locking roles, emojis, presences, and messages to strict bounded limits. When Discord sends a full guild dispatch, memory briefly spikes and is immediately collected back to target-channel footprint (~13 channels).
- **Lightweight Memory Monitor (`discord/index/memoryMonitor.js`)**:
  Periodically samples V8 heap statistics, RSS, external memory, and active handles. Logs memory trends without mutating runtime architecture and triggers volatile cache sweeps if heap exceeds safety thresholds. Baseline production RSS remains ~210–230MB under 13+ active voice sessions.

`discord/systemProvider.js` and the entire `discord/systemProvider/` tree are
owner-locked. Their implementation details are intentionally not documented.
The provider's legacy storage import is a thin adapter to internal event storage;
it does not restore the retired Enterprise Audit subsystem.

### Direct-message delivery

Voice and verification notifications share the DM service
under `discord/dm/`. Every delivered payload disables mentions; Verification
uses its own concise server-first Embed while Voice retains its
existing presentation. `DmNotification` delegates to SQLite WAL
(`dm_notifications` via `DmNotificationRepository`) as a 30-day outbox with a unique event key, bounded retry schedule, delivery
state, and priority ordering. Closed DMs and unknown users are terminal;
transient delivery failures remain retryable across process restarts.

Voice keeps its lifecycle-specific incident deduplication and routine digest,
but high/critical failures bypass the routine DM budget. A recovered event is
sent in important-only mode when it closes a previously announced outage.
Moderation actions do not send a DM and retain their ModCase reconciliation.
Verification distinguishes a newly successful verification, an already-held
role, policy denial, and an operational failure.

## 4. HTTP boundary

### Public routes

| Method/path | Behavior |
| --- | --- |
| `GET /ping` | liveness, always simple 200 while listener is running |
| `GET /health` | combined dependency readiness; 200 when ready and 503 when degraded |
| `GET /ready` | alias of the combined `/health` readiness response |
| `GET /auth/start` | validates the panel state, registers a one-time execution state, and redirects to Discord OAuth |
| `GET /auth/callback` | serves OAuth callback UI |
| `POST /auth/callback` | rate-limited verification execution |

`POST /auth/callback` rejects work while MongoDB is not ready.

### Owner routes

| Method/path | Protection |
| --- | --- |
| `GET /` and other main pages | signed Owner PIN cookie |
| `GET /verification` | Owner PIN |
| `GET /verification/:guildId` | Owner PIN and bot-guild membership |
| `GET /api/guilds` | Owner PIN |
| `GET /api/guild/:guildId/*` | Owner PIN |
| write routes under `/api/guild/:guildId/*` | Owner PIN + CSRF |
| `GET /api/guild/:guildId/member/:userId/detail` | Owner PIN |
| `GET /api/guild/:guildId/member/:userId/ip-history` | Owner PIN; paginated canonical IP history |
| `GET`/`POST /api/guild/:guildId/member/:userId/full-detail` | Owner PIN; POST also uses CSRF; returns Owner-visible Token, raw IP, and full detail directly |
| `GET /api/guild/:guildId/preflight` | Owner PIN |
| `GET /api/verification/diagnostics` | Owner PIN |
| `POST /api/verification/retention/dry-run` | Owner PIN + CSRF |
| `GET /quests` | Owner PIN; view Quest execution logs and statistics |
| `GET /api/quest-logs` | Owner PIN; returns latest quest logs |

The Owner is allowed to manage every guild in the Discord client cache; this is
not filtered by Approved Guild records. `/verify` and `/verify-owner` redirect
to `/verification` for compatibility.

The management APIs retain their established response shapes where practical.
Cross-service HTTP calls were replaced by direct calls to
`discord/verification/ownerService.js`.

The Verification owner surfaces use the same purple shell and grouped navigation
as the main Owner Dashboard. `/verification` selects a bot guild and
`/verification/:guildId` exposes Overview, System, Panel, Policy/Role, and
Verification Data sections with an in-page guild switcher. The public OAuth
callback remains visually and operationally independent.

`/api/status` reports process RSS as Dashboard RAM and exposes V8 heap used/
allocated separately. Its historical success-rate field is compatibility-only
because request and background-error counters are not a matched population; the
UI displays the real error-event counter instead.

## 5. Verification flow

### Panel and signed state

`/setup-verify`, existing custom IDs, signed state, and panel revisions remain
compatible. State decoding rejects invalid/expired state and panel revision
checks reject stale panels.

### OAuth callback

The member flow requests:

```text
identify email connections guilds guilds.members.read guilds.join
```

On callback:

1. Exchange the one-time code using the unified-domain redirect URI.
2. Fetch profile, connections, and user guilds.
3. Capture trusted-proxy network and browser/device data.
   IP location providers run concurrently behind bounded timeout/retry, cache,
   response limits, and circuit breaking. Successful results are compared; the
   stored location includes agreement evidence, an honest confidence label, and
   a radius only when supplied by a provider. Optional MaxMind credentials add a
   third source without becoming a startup requirement.
4. Load the target guild policy.
5. Fetch the target guild member using the OAuth token.
6. Evaluate account, email, connection, network, anti-alt, and panel policies.
7. Join the target guild with `guilds.join` when needed.
8. Assign the configured role.
9. Re-fetch the target member with the bot token after role assignment.
10. Persist the account core, encrypted token state, versioned guild/connection/
    target-member chunks, verification log references, IP/device correlation
    summary, join result, role result, and data-quality metadata.

The code never claims target-member detail for every user guild. Full member
detail applies only to the verification target guild.

OAuth code replay is rejected by Discord `invalid_grant` handling. Raw codes and
tokens are removed from callback-page history and never logged.

## 6. Persistence

The active verification models are:

| Model | Purpose |
| --- | --- |
| `GuildConfig` | verification config, panel revision, policy, retention settings |
| `OAuthUser` | account/profile core, encrypted token state, latest verification summary, and complete snapshot references |
| `OAuthUserProfileSnapshot` | versioned full sanitized Discord profile payload for forward-compatible fields |
| `OAuthUserGuildSnapshot` | versioned ordered chunks containing every guild returned by Discord |
| `OAuthUserConnectionSnapshot` | versioned ordered chunks containing every connection returned by Discord |
| `OAuthMemberSnapshot` | versioned target-guild member core and role-chunk reference |
| `OAuthMemberRoleSnapshot` | versioned ordered chunks containing every returned target-member role |
| `OAuthObjectChunkSnapshot` | versioned Base64 byte chunks for a profile, member, or single item too large for a normal document |
| `OAuthSnapshotRecovery` | payload-free rollback diagnostics and bounded retry state for incomplete snapshot cleanup |
| `VerifyLog` | immutable-per-attempt core result, snapshot references, policy/device/network state, join/role result, and quality metadata |
| `IpIdentityLink` | per-guild hashed-IP correlation summary and first/last seen state |
| `IpIdentityUserHistory` | canonical per-IP user identity aggregate without an overall item cap |
| `IpIdentityDeviceHistory` | canonical per-IP/per-user device aggregate without an overall item cap |
| `IpIdentityRoleHistory` | immutable per-verification role history events loaded with pagination |
| `IPRevealRequest` | historical collection compatibility and expiry maintenance only; no new external guild-admin requests |
| `VerificationMigrationArchive` | deduplicated original OAuthUser documents retained for migration rollback |
| `VerificationMigrationState` | automatic migration lock, progress, result, and failure diagnostics |

> **SQLite Operational Persistence:** Quest execution history (`quest_logs`, `quest_accounts`, `quest_details`), scheduled Auto Daily runners (`scheduled_runners`), the DM outbox (`dm_notifications`), verification nonces/recovery (`verification_state_nonce`, `verification_recovery`), Join Campaign (`join_campaign_*`), Verification Webhook delivery queues (`verification_webhook_*`), and Voice Admin locks (`voice_admin_*`) are persisted in **SQLite WAL** via `database/repositories/`. Legacy Mongoose definitions (`QuestLog`, `ScheduledRunner`, `DmNotification`, `VerificationRecovery`, `VerificationStateNonce`) remain only for schema inspection or backward-compatible facades.

## Quest automation subsystem

The Quest subsystem automates Discord video and game quests using direct Discord user API calls:

- **Command**: `/quest` (with `/quest panel`):
  - `/quest panel`: creates an interactive panel in the target channel (Bot Owner only). From this panel, users can start one-shot runners, enable Auto Daily, or stop runners via buttons.
- **Interactive UI**:
  - `quest_panel:run`: opens a modal (`quest_run_modal`) for user to submit Discord user tokens with single-line or multi-line batch.
  - `quest_panel:daily`: opens modal (`quest_daily_modal`) for users to enroll tokens into scheduled Auto Daily.
  - `quest_panel:stop`: displays interactive selection menu (`quest_stop_select`) listing active/scheduled sessions, plus "Stop All".
- **Live Channel Output & Codeblock Rendering**:
  - Renders real-time runner status updates directly into the channel via throttled codeblocks (2-second trailing throttle to ensure final states are never dropped).
  - Standardized status headers: `✅ LOGIN`, `🤖 AUTO DAILY ENABLED`, `🔎 พบ X QUESTS`, `🎉 ทำสำเร็จ Y QUESTS`, and `🧹 QUEST ACTIVITY CLEARED`.
  - Distinguishes quests completed by bot (`COMPLETED_BY_BOT`) vs already completed externally (`COMPLETED_EXTERNAL`), with verification gating handling.
- **Auto Daily & Scheduling Engine**:
  - Persisted in SQLite (`scheduled_runners` via `database/repositories/quest` / `scheduledRunnerStore.js`), storing encrypted user tokens, guild/channel bindings, and schedule state.
  - Bangkok time (UTC+7) schedule targeting runs at 00:00, 08:00, and 16:00 daily with random jitter.
  - Verification recheck state machine: automatically retries up to 3 times every 5 minutes if phone/captcha verification is encountered.
  - Per-account and per-owner admission locks preventing concurrent conflicting sessions.
  - Automatic scheduled runner restoration on bot startup (`initializeClientReady`) and clean teardown on shutdown.
- **Security & Storage**:
  - Tokens are encrypted with AES-256-GCM using `QUEST_TOKEN_SECRET` (fallback to `ENCRYPTION_KEY`) before saving.
  - Raw tokens are never logged or exposed in UI; only masked tokens (`OTIxMj...cdef`) are stored for display.
  - Quest execution logs are persisted in SQLite (`quest_logs`, `quest_accounts`, `quest_details`) and queryable on the Owner Dashboard (`/api/quest-logs`).
- **Observability & Management**:
  - Webhook notifications (`WEBHOOK_LOG_URL`) for session start (`quest.session.started`) and finish (`quest.session.finished`).
  - Owner Dashboard at `/quests` with real-time status, account details, active Auto Daily scheduled runners table, search, pagination, and CSV export.
  - Owner API endpoints `GET /api/quest-scheduled` and `DELETE /api/quest-scheduled/:id`.

Legacy embedded IP histories are copied additively into the canonical history
collections. Historical `VerifyLog` records are also scanned in bounded,
idempotent maintenance batches so recoverable events that predate the canonical
collections are restored without imposing an overall history ceiling.

Snapshot maintenance uses permanent-history semantics. Every version referenced
by the current `OAuthUser.snapshotRefs` or by any `VerifyLog` (including a
soft-deleted historical log) is preserved. Only incomplete and unreferenced
versions older than the cleanup grace period are eligible for bounded deletion.
Object chunks use guild-scoped identity and participate in the same reference
checks; startup maintenance migrates the legacy non-guild-scoped index safely.

Model names and collection behavior are preserved. New token/IP and Voice
session writes use versioned `v3:gcm` encryption with the full binary SHA-256
key. Historical key derivations remain read-compatible during a bounded,
conditional migration; deployment must keep `ENCRYPTION_KEY` unchanged until
maintenance diagnostics report no legacy records.

AES encryption keys are derived from `ENCRYPTION_KEY` only. A separate
IP/device correlation HMAC key is derived from `ENCRYPTION_KEY` plus
`API_SECRET` (or the legacy-compatible `INTERNAL_API_SECRET` fallback).
Deployments must keep both HMAC inputs stable unless a coordinated correlation
migration or re-verification plan is executed; rotating `API_SECRET` also
invalidates Owner sessions.

Join Campaign operates strictly through `oauthTokenManager.listAccessTokenCandidates()`
and `oauthTokenManager.getAccessToken()`. All legacy token cryptography, direct
MongoDB candidate querying, and mock fallback routines have been completely eliminated
from `discord/features/joinCampaign.js`.

- **Cursor Pagination & Scan Contract:** `listAccessTokenCandidates()` streams batches based
  on the last MongoDB document scanned (`nextCursor`), returning a clean, non-circular page
  object with `{ candidates, nextCursor, hasMore, scanned, statistics, get length() }` and Symbol.iterator.
  Scan statistics report `scannedRecords`, `uniqueUsers`, `usableUsers`, `missingScope`, `missingUserId`,
  `revoked`, `exhausted`, and `byTokenField`. Join Campaign iterates while `hasMore && nextCursor`,
  forwarding deduplicated cross-batch `seenUsers` and merging scan metrics via nullish coalescing.
  Its batch-size setting bounds memory; it is not a ceiling on the number of users processed.
- **Discord Developer Policy Guidance (`guilds.join`):** In strict accordance with the
  Discord Developer Policy and Terms of Service, the use of `guilds.join` must respect
  explicit user consent and authorization. Adding users to guilds via OAuth tokens must
  be transparent, bounded, rate-limited, and executed exclusively for legitimate community
  workflows where users explicitly authorized server membership during OAuth verification.

Automatic migration runs after the shared MongoDB connection is ready and on
hourly verification maintenance. The same lifecycle also backfills canonical
IP history from historical `VerifyLog` records, retries snapshot rollback,
removes eligible snapshot garbage, applies soft-delete retention, expires legacy
reveal requests, and refreshes encrypted OAuth tokens. Each task is bounded and
does not start on an interval until the initial maintenance pass succeeds.
Migration processes a bounded batch with a persistent
source cursor so repeatedly failing records cannot starve later records, archives each
source exactly once per migration version before writing, and skips records
that already have an archive. Backup failure stops migration while leaving the
original untouched. This same-database archive supports migration rollback; it
does not protect against loss of the entire MongoDB database.

### Discord account snapshot

- user ID, username, global name, discriminator, display tag
- avatar/banner hashes and URLs, guild avatar
- accent color, locale, MFA, email and email verification
- raw `flags`/`public_flags` and decoded badge labels
- snowflake-derived account creation timestamp and age
- discriminator `"0"` preserved for modern usernames
- `premiumType` retained only for compatibility, not as a Nitro conclusion

### Guild summary and connection contract

- Discord guilds are aggregated into `guildSummary: { totalCount, ownedCount, status, fetchedAt, attemptedAt, failureReason }`.
  Raw Discord guild arrays are discarded immediately after computing aggregate metrics.
- Connections store only `{ type, verified }`; extraneous IDs, names, metadata, and raw tokens are stripped.
- Member and role assignment is transient: executed directly via Discord REST API.
  Legacy `lastMember`, `memberSnapshot`, and role history arrays in MongoDB are completely retired.
- `requestId` is purged across all database schemas, models, audit logs, and webhooks.

### Centralized OAuth Start & Verification Orchestrator

- **Centralized OAuth Start (`/auth/start`):** Both Discord slash command link buttons and the Web Dashboard route through `/auth/start?state=...`, generating an ephemeral nonce, storing signed cookie state, and issuing the Discord authorization redirect.
- **Verification Orchestrator (`verificationOrchestrator.js`):** Modular pipeline coordinating:
  1. Profile, guild summary, and connection collection (`discordDataCollector.js`).
  2. IP extraction, multi-provider network intelligence, and device parsing.
  3. Security evaluation (`securityEvaluator.js`) against guild policy rules (defaulting to non-blocking evaluation).
  4. Transient guild join and role assignment via Discord API.
  5. Atomic persistence (`OAuthUser`, `VerifyLog`, IP link) under token mutation locks.
  6. Live Webhook Log event dispatching via `verificationWebhookManager.js`.

### Webhook Log Verify Delivery Subsystem

- **Single-Embed Comprehensive Layout (Owner-Locked OI-05):**
  - Renders one comprehensive Thai embed (`${EMOJIS.BELL} Log Verify ผู้ใช้งาน`) matching the owner template in `wedhookที่ออกเเบบเอง` with user avatar thumbnail and 6 structured sections: Discord account profile & guild/admin summary, IP & geolocation, device & browser, external connections (rendered `type` or `name`), OAuth scope/expiry/risk & decrypted Access/Refresh Tokens (per OI-04), and security tracking signals.
  - Automatic field-level and message-level splitting (`splitEmbedFields` / `fitEmbedsIntoMessages`) ensures payloads exceeding 25 fields or `MAX_EMBED_CHARS` (5,800 chars, up to 10 embeds/message) split into sequenced continuation embeds/messages without dropping data.
- **SQLite Delivery Queue (`010_verification_webhook_delivery.sql`):**
  - Manages delivery jobs (`verification_webhook_jobs`) and individual message dispatches (`verification_webhook_deliveries`).
  - **Live Worker:** Dispatches live verification events asynchronously with retry backoff and rate limit handling.
  - **Backfill Engine:** Supports historical replay (`backfill_all`) streaming past `VerifyLog` records through indexed cursor pagination (`{ guildId: 1, result: 1, verifiedAt: -1 }`) before transitioning to live mode.
  - 429 rate limit backoff and concurrent delivery isolation.

### Browser/device/network

- User-Agent, browser, OS, platform, device type
- language list, timezone, screen/viewport, color depth, pixel ratio, touch points
- HMAC fingerprint only; raw fingerprint source is not stored
- trusted source IP, IP HMAC, encrypted raw IP
- country/region/city/timezone, ISP/org/ASN
- VPN/proxy/TOR/hosting/mobile and spoof/header-conflict signals
- provider, lookup status, redacted failure status, and lookup timestamp
- Owner Member Detail also exposes the complete per-IP identity history already
  stored by the system: linked users, device fingerprint hashes, role snapshots,
  first/last seen state, location/network state, and risk history

The source IP is the address visible through configured trusted proxy handling.
The system does not claim to discover a residential IP behind VPN/TOR.

### Tokens and OAuth Token Manager

Located at `discord/tokens/oauth/` (with `discord/tokens/oauthTokenManager.js` serving as the compatibility facade and `discord/tokens/index.js` as central Token Hub entry point), the OAuth Token Manager serves as the centralized **Single Authority** for all OAuth2 token lifecycle operations:
- **Acquisition & Exchange:** Handles Discord Authorization Code exchange for Access/Refresh token pairs.
- **Atomic Activation & Serialized Mutation:** Executes `commitVerificationActivation()` as the single authority for atomic `OAuthUser` record updates and token activation with strict payload validation (while the OAuth callback route retains ownership of compensating snapshot rollback when the activation commit fails). Serialized under `withOAuthTokenStateLock` (`withTokenRefreshLock(`${userId}:${tokenField}`)`), guaranteeing atomic version sequencing with in-flight refreshes and revocations.
- **Cryptographic Isolation:** Exclusively owns OAuth token encryption (`v3:gcm:`) and decryption. Subsystems (`joinCampaign`, `ownerService`, `encryptionMigration`, `routes/oauth`) delegate all OAuth token operations directly to `oauthTokenManager`. Zero independent crypto implementations exist outside the Manager.
- **On-Demand Retrieval & Margin Propagation:** Provides `getAccessToken()` with early `oauth_refresh_exhausted` rejection, transparent near-expiry refresh, and per-user/field refresh deduplication locks (`withTokenRefreshLock`). Propagates caller-specified `marginMs` and deterministic timestamps directly into refresh checks, preventing near-expiry false negatives. Excludes soft-deleted users.
- **Candidate Selection & Scan Metadata:** Provides `listAccessTokenCandidates()` streaming usable candidates (`guilds.join`, unrevoked, unexhausted, non-deleted) and returns a clean, non-circular page object with `{ candidates, nextCursor, hasMore, scanned, statistics, get length() }` with Symbol.iterator and detailed scan metrics.
- **Periodic Background Refresh:** Features a self-scheduled timer and exposes `refreshDueTokens()` as a safety-net sweep during runtime maintenance in `discord/verification/lifecycle.js`, tracking `lastRunStatus`, `lastRunFailedCount`, and `lastRunPersistenceFailed`.
- **Health & Recovery Evaluation:** Evaluates token integrity, expired states, decrypt failures, exhausted refresh attempts (`refresh_exhausted`), and missing scopes via `getRecoveryStatuses()` (cleanly distinguishing `status: "missing"` for absent documents) and `tokenRecoveryReasons()`.
- **Safe Metadata DTO:** Provides `getOwnerTokenMetadata()` returning non-cryptographic token status objects for serializers, avoiding leaking internal storage fields. Serializers (`memberDetailSerializer`) consume standard boolean and date indicators without coupling to encrypted storage fields.
- **Owner Token Reveal:** Exposes raw tokens directly to the authenticated Owner Dashboard via `getOwnerTokenState()` in strict compliance with Owner Intent Policy (OI-03).
- **Atomic Terminal Revocation:** Provides `revokeToken()` to atomically set `revokedAt`, increment token version, and revoke authorizations via Discord API. Synchronized under `withTokenRefreshLock` with unconditional fallback ensuring revocation precedence over concurrent in-flight refreshes.
- **Storage Encryption Migration:** Exclusively owns `migrateStoredTokenEncryption()` with CAS filters and exact plaintext re-encryption.

> **Strict Scope Boundary:** `oauthTokenManager.js` manages Discord OAuth2 user authorization tokens exclusively. Voice sessions, Quest runner tokens, and bot gateway tokens remain strictly coordinated by `discord/tokens/tokenCoordinator.js` and are completely isolated from OAuth tokens.

`OAuthUser.oauth` stores encrypted access and refresh tokens plus scope, token
type, expiry, last refresh, failure count, last safe error, and revocation time.
Normal APIs, logs, exports, tests, and migrations do not serialize raw tokens.
Legacy `adminOAuth` is completely retired repository-wide.

### Failure-preserving writes

If connections, guilds, or member lookup fails:

- the previous complete `OAuthUser.snapshotRefs` entry is not replaced;
- latest attempt status and a redacted failure code are updated;
- a `VerifyLog` records what happened during the current attempt;
- unavailable values are represented as null/unknown rather than invented.

Data-quality metadata contains version, source, attempt/fetch timestamp,
success/failed/not-attempted state, returned/stored counts, chunk count,
completion state, truncation flag, and failure reason. Member Detail resolves
all finalized chunks and falls back to legacy embedded arrays for older data.

## 7. Sensitive data access

Normal list serializers explicitly set raw IP fields to null. After normal
Owner authentication, the Owner Member Detail route returns Token, raw IP, and
full detail directly without a reason, repeated PIN, step-up flow, or reveal queue:

```text
POST /api/guild/:guildId/member/:userId/full-detail
```

Email, connection, and guild details are Owner-only. The former external
guild-admin reveal-request workflow is removed.

Normal list, public, export, log, and migration paths do not expose raw tokens
or raw IP. Owner-only event schemas retain their configured full-fidelity fields.

## 8. Maintenance and migration

`discord/verification/lifecycle.js` runs after MongoDB is ready and periodically:

- applies configured soft-delete retention to verification/IP correlation data;
- migrates bounded batches of legacy OAuth token and encrypted-IP fields to
  `v3:gcm`, reporting migrated, failed, and remaining counts;
- expires legacy pending reveal requests;
- refreshes encrypted verification and historical admin OAuth tokens.

`scripts/migrateVerificationSnapshots.js` supports:

```text
npm run migrate:verification
npm run migrate:verification -- --apply
```

Dry-run is the default. It backfills only derived display tags, asset URLs,
badge labels, and additive snapshot metadata. Its query projection excludes
token and raw-IP fields; it neither decrypts nor prints them and deletes no
field or collection.

## 9. Deployment

### Dedicated Discord Bot Hosting (Pterodactyl / VPS / Node container)

```text
Startup command: npm start
Node.js engine:  >= 24.18.0 LTS (npm >= 12)
Memory budget:   512MB - 1GB allocated (production RSS baseline is ~210–230MB across 13+ concurrent sessions)
Environment:     Continuous 24/7 background process (no sleep or idle spin-down required)
Web port:        process.env.PORT (or 3000)
```

### inwcloud

```text
Custom command: npm ci && npm start
Domain internal port: PORT or 3000
Redirect URI: https://DOMAIN/auth/callback
```

### Render

`render.yaml` contains one root Web Service:

```text
buildCommand: npm ci
startCommand: npm start
healthCheckPath: /ping
```

Release/deployment verification order:

1. Back up MongoDB.
2. Add the new unified callback URI in Discord Developer Portal.
3. Set canonical `PUBLIC_BASE_URL` to the unified HTTPS origin. Remove legacy
   URL aliases when possible; if retained for compatibility, keep them equal.
4. Deploy and test `/`, `/verification`, `/auth/callback`, `/ping`, and `/health`.
5. Run a real verification smoke test including join and role assignment.
6. If a legacy standalone service still exists, stop it only after the unified
   runtime passes. A current installation deploys only the root service.

## 10. Environment groups

Authoritative placeholders are in `.env.example`.

The Owner maintains exactly 16 values: `NODE_ENV`, `MONGO_URI`,
`TOKEN_MANAGER`, `OWNER_ID`, `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`,
`ENCRYPTION_KEY`, `API_SECRET`, `VERIFY_STATE_SECRET`, `DASHBOARD_PIN`,
`SHADOW_SESSION_SECRET`, `SHADOW_PORTAL_PIN`, `PUBLIC_BASE_URL`,
`WEBHOOK_LOG_URL`, `ALERT_WEBHOOK_URL`, and `TRUST_PROXY`.
The host supplies `PORT` when needed; it falls back to 3000. Advanced cache,
batch, timeout, retention, voice, verification, migration, proxy-hop, feature,
and memory controls use code defaults and are not owner-maintained deployment
requirements.

Do not commit real values.

## 11. Validation

The project enforces zero-regression quality gates across 4 automated test suites (204 test files) and 11 static/runtime checks:

```bash
npm run check
npm test
npm run check:coverage
npm audit --audit-level=high
```

Individual test suites:
- `npm run test:discord`: Discord bot commands, lifecycle, crash shield, token hub, and admin APIs (106 test files).
- `npm run test:voice`: Voice worker, session manager, and voice cache tests (21 test files).
- `npm run test:verification`: Single-process verification runtime and OAuth contracts (52 test files).
- `npm run test:database`: SQLite and MongoDB persistence, telemetry, and recovery tests (28 test files).

CI installs only the root lockfile, runs all four suites, checks the protected
paths, and audits the root dependency graph.

## Owner-approved self-client dependency

`discord.js-selfbot-v13` is an intentional and necessary dependency of the isolated Voice account/session subsystem. The repository owner has explicitly approved its continued use because the current architecture has no compatible replacement that preserves the required behavior.

Do not remove, replace, migrate, rename, independently upgrade/downgrade, or convert its library-specific APIs unless the repository owner gives a new explicit instruction for that exact change. Main-bot Discord.js v14 work must remain isolated from the self-client package. See [`docs/SELF_CLIENT_POLICY.md`](docs/SELF_CLIENT_POLICY.md) for the binding maintenance policy.
