"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { MessageFlags } = require("discord.js");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");

const testDir = path.join(os.tmpdir(), "temp-joincampaign-test-" + Date.now());
fs.mkdirSync(testDir, { recursive: true });
const testDbPath = path.join(testDir, "test.sqlite");
process.env.SQLITE_DB_PATH = testDbPath;

const { runMigrations } = require("../../database/sqlite/migrations/migrationRunner");
const { openDatabase, closeDatabase } = require("../../database/sqlite/connection");
const testDb = openDatabase({ path: testDbPath });
runMigrations(testDb);

const modeRegistry = require("../features/joinCampaign/modes/modeRegistry");
const { buildBaseSetupModal, buildStartOptionsModal, CUSTOM_IDS } = require("../features/joinCampaign/ui/modals");
const { buildLauncherPanelPayload, buildPanelPayload, IDS: PANEL_IDS } = require("../features/joinCampaign/ui/panelBuilder");
const { buildPreflightConfirmationPayload, IDS: CONFIRM_IDS } = require("../features/joinCampaign/ui/confirmationBuilder");
const joinCampaignService = require("../features/joinCampaign/services/joinCampaignService");
const { isJoinCampaignInteraction, handleJoinCampaignInteraction } = require("../features/joinCampaign/handlers/interactionRouter");
const { handleJoinPanelCommand } = require("../features/joinCampaign/handlers/commandHandler");
const { isValidDiscordWebhookUrl, sanitizeUserFacingError, sendFinalSummaryEmbed } = require("../features/joinCampaign/worker/batchLogger");
const { runPreflight, validateGuildTargets } = require("../features/joinCampaign/services/preflightService");
const { streamCandidates } = require("../features/joinCampaign/services/candidateQueryService");
const campaignWorker = require("../features/joinCampaign/worker/campaignWorker");
const { runStartupRecovery } = require("../features/joinCampaign/recovery/startupRecovery");
const discordApi = require("../verification/utils/discordAPI");
const database = require("../../database/index");

test.beforeEach(() => {
    try {
        const repo = database.repositories.joinCampaign;
        repo.db.prepare("DELETE FROM join_campaign_jobs").run();
        repo.db.prepare("DELETE FROM join_campaign_items").run();
    } catch (_) {}
});

test.after(() => {
    closeDatabase();
    delete process.env.SQLITE_DB_PATH;
    try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
});

test("Join Campaign: Mode registry lists modes and retrieves by id", () => {
    const modes = modeRegistry.listModes();
    assert.ok(modes.length >= 2);
    
    const allMode = modeRegistry.getMode("ALL_TO_TARGET");
    assert.equal(allMode.id, "ALL_TO_TARGET");
    assert.equal(allMode.requiresSource, false);

    const g2gMode = modeRegistry.getMode("GUILD_TO_GUILD");
    assert.equal(g2gMode.id, "GUILD_TO_GUILD");
    assert.equal(g2gMode.requiresSource, true);

    const fallback = modeRegistry.getMode("NON_EXISTENT_MODE");
    assert.equal(fallback.id, "ALL_TO_TARGET");
});

test("Join Campaign: Modals generate valid Discord Components", () => {
    const allMode = modeRegistry.getMode("ALL_TO_TARGET");
    const setupModalAll = buildBaseSetupModal({ mode: allMode, currentState: { targetGuildId: "123456789012345678" } });
    assert.ok(setupModalAll.data.custom_id.startsWith(CUSTOM_IDS.MODAL_SETUP_PREFIX));
    assert.equal(setupModalAll.components.length, 1); // Only target guild input

    const g2gMode = modeRegistry.getMode("GUILD_TO_GUILD");
    const setupModalG2G = buildBaseSetupModal({ mode: g2gMode, currentState: {} });
    assert.equal(setupModalG2G.components.length, 2); // Target and source guild inputs

    const startModal = buildStartOptionsModal();
    assert.equal(startModal.data.custom_id, CUSTOM_IDS.MODAL_START);
    assert.equal(startModal.components.length, 2); // requested_amount and webhook_url
});

test("Join Campaign: Launcher and status panel builders construct 2-layer embeds and components", () => {
    const allMode = modeRegistry.getMode("ALL_TO_TARGET");
    const launcherPayload = buildLauncherPanelPayload({
        mode: allMode,
        includeFiles: true
    });
    assert.equal(launcherPayload.embeds.length, 1);
    assert.equal(launcherPayload.components.length, 2);
    assert.match(launcherPayload.embeds[0].data.title, /Phomueangtai จัดการดึงสมาชิกเข้าเซิร์ฟเวอร์/);
    assert.match(launcherPayload.embeds[0].data.description, /Developed by/);
    assert.equal(launcherPayload.embeds[0].data.image?.url, "attachment://join-panel-banner.gif");
    assert.equal(launcherPayload.components[0].components[0].data.custom_id, PANEL_IDS.SELECT_MODE);
    assert.equal(launcherPayload.components[1].components[0].data.custom_id, PANEL_IDS.BTN_SETUP);
    assert.equal(launcherPayload.components[1].components[0].data.label, "เริ่มตั้งค่าการดึงคน");
    assert.ok(launcherPayload.files?.length === 1);
    assert.equal(launcherPayload.files[0].name, "join-panel-banner.gif");

    const payloadIdle = buildPanelPayload({
        mode: allMode,
        panelState: {
            mode: "ALL_TO_TARGET",
            targetGuildId: "123456789012345678"
        },
        readyCount: 120,
        targetGuildName: "Target Server"
    });
    assert.equal(payloadIdle.embeds.length, 1);
    assert.equal(payloadIdle.components.length, 1); // Start button only (no mode dropdown)
    assert.match(payloadIdle.embeds[0].data.title, /ข้อมูลและควบคุมการดึงสมาชิก/);
    assert.equal(payloadIdle.embeds[0].data.description, undefined);
    assert.equal(payloadIdle.embeds[0].data.image?.url, "attachment://join-panel-banner.gif");

    // Start button is enabled when idle
    const buttonRow = payloadIdle.components[0];
    assert.equal(buttonRow.components[0].data.custom_id, PANEL_IDS.BTN_START);
    assert.equal(buttonRow.components[0].data.disabled, false);

    const payloadRunning = buildPanelPayload({
        mode: allMode,
        panelState: {
            mode: "ALL_TO_TARGET",
            targetGuildId: "123456789012345678"
        },
        liveJob: {
            status: "RUNNING",
            joinedCount: 15,
            requestedAmount: 50
        },
        targetGuildName: "Target Server"
    });
    // Start button is disabled when running
    const runningButtonRow = payloadRunning.components[0];
    assert.equal(runningButtonRow.components[0].data.custom_id, PANEL_IDS.BTN_RUNNING);
    assert.equal(runningButtonRow.components[0].data.disabled, true);
    assert.match(payloadRunning.embeds[0].data.fields.find(f => f.name.includes("สถานะ")).value, /กำลังดึงสมาชิก/);

    const payloadWithFiles = buildPanelPayload({
        mode: allMode,
        panelState: { mode: "ALL_TO_TARGET", targetGuildId: "123456789012345678" },
        includeFiles: true
    });
    assert.ok(payloadWithFiles.files?.length === 1);
    assert.equal(payloadWithFiles.files[0].name, "join-panel-banner.gif");
});

test("Join Campaign: Confirmation builder formats ephemeral confirmation with single confirm button", () => {
    const payload = buildPreflightConfirmationPayload({
        stageId: "stage_test_123",
        mode: modeRegistry.getMode("ALL_TO_TARGET"),
        targetGuildId: "123456789012345678",
        targetGuildName: "Target Guild",
        readyCount: 85,
        requestedQuota: 50,
        hasWebhook: false
    });

    assert.ok(payload.embeds.length === 1);
    assert.ok(payload.components.length === 1);
    const confirmButton = payload.components[0].components[0];
    assert.equal(confirmButton.data.custom_id, `${CONFIRM_IDS.BTN_CONFIRM_PREFIX}stage_test_123`);
    assert.match(confirmButton.data.label, /ยืนยัน/);
});

test("Join Campaign: isJoinCampaignInteraction detects subsystem IDs", () => {
    assert.equal(isJoinCampaignInteraction({ customId: PANEL_IDS.SELECT_MODE }), true);
    assert.equal(isJoinCampaignInteraction({ customId: PANEL_IDS.BTN_SETUP }), true);
    assert.equal(isJoinCampaignInteraction({ customId: PANEL_IDS.BTN_START }), true);
    assert.equal(isJoinCampaignInteraction({ customId: `${CONFIRM_IDS.BTN_CONFIRM_PREFIX}abc` }), true);
    assert.equal(isJoinCampaignInteraction({ customId: `${CUSTOM_IDS.MODAL_SETUP_PREFIX}ALL_TO_TARGET` }), true);
    assert.equal(isJoinCampaignInteraction({ customId: CUSTOM_IDS.MODAL_START }), true);
    assert.equal(isJoinCampaignInteraction({ customId: "unrelated_button" }), false);
});

test("Join Campaign: SQLite Repository persists panel and jobs", async () => {
    const repo = database.repositories.joinCampaign;
    assert.ok(repo, "JoinCampaignRepository must be available on database singleton");

    const channelId = `test_ch_${Date.now()}`;
    const panel = repo.savePanelState({
        channelId,
        guildId: "111111111111111111",
        messageId: "222222222222222222",
        mode: "ALL_TO_TARGET",
        targetGuildId: "333333333333333333",
        targetGuildName: "Test Target",
        readyCount: 42
    });
    assert.ok(panel);

    const found = repo.findPanelByChannelId(channelId);
    assert.equal(found.channelId, channelId);
    assert.equal(found.targetGuildId, "333333333333333333");
    assert.equal(found.readyCount, 42);

    // Job Lifecycle in SQLite
    const testJobId = `job_${Date.now()}`;
    const job = repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "333333333333333333",
        targetGuildName: "Test Target",
        status: "RUNNING",
        requestedAmount: 10,
        selectedAmount: 42,
        joinedCount: 0,
        alreadyCount: 0,
        failedCount: 0
    });
    assert.equal(job.id, testJobId);
    assert.equal(job.status, "RUNNING");

    const active = repo.getActiveJob();
    assert.ok(active);
    assert.equal(active.id, testJobId);

    // Update Progress
    repo.updateJobProgress(testJobId, {
        joinedCount: 5,
        alreadyCount: 1,
        failedCount: 0
    });
    const updated = repo.findJobById(testJobId);
    assert.equal(updated.joinedCount, 5);

    // Complete Job
    repo.markJobCompleted(testJobId);
    const completed = repo.findJobById(testJobId);
    assert.equal(completed.status, "COMPLETED");
    assert.ok(completed.completedAt);

    // Active job should now be null
    assert.equal(repo.getActiveJob(), null);
});

test("Join Campaign: isValidDiscordWebhookUrl strictly validates Discord webhook patterns", () => {
    assert.equal(isValidDiscordWebhookUrl("https://discord.com/api/webhooks/123456789012345678/abcdef-ghijklmn"), true);
    assert.equal(isValidDiscordWebhookUrl("https://discordapp.com/api/webhooks/123456789012345678/abcdef_ghijklmn-123"), true);
    assert.equal(isValidDiscordWebhookUrl("https://canary.discord.com/api/webhooks/123456789012345678/abc-def"), true);
    assert.equal(isValidDiscordWebhookUrl("https://ptb.discord.com/api/webhooks/123456789012345678/abc-def"), true);
    
    // SSRF & Arbitrary URL Rejections
    assert.equal(isValidDiscordWebhookUrl("http://discord.com/api/webhooks/123/abc"), false); // Insecure HTTP
    assert.equal(isValidDiscordWebhookUrl("https://evil.com/api/webhooks/123/abc"), false); // Non-discord host
    assert.equal(isValidDiscordWebhookUrl("https://127.0.0.1/api/webhooks/123/abc"), false); // Localhost IP
    assert.equal(isValidDiscordWebhookUrl("https://169.254.169.254/api/webhooks/123/abc"), false); // Cloud metadata IP
    assert.equal(isValidDiscordWebhookUrl("https://discord.com.attacker.com/api/webhooks/123/abc"), false); // Spoofed domain
    assert.equal(isValidDiscordWebhookUrl(""), false);
    assert.equal(isValidDiscordWebhookUrl(null), false);
});

test("Join Campaign: Preflight sets requestedQuota accurately without clamping to readyCount", async () => {
    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", {
                    id: "123456789012345678",
                    name: "Target Server",
                    memberCount: 5,
                    members: {
                        cache: new Map([["bot_id", { id: "bot_id" }]]),
                        fetch: async () => new Map([["user_already_in", { id: "user_already_in" }]]),
                        me: {
                            permissions: {
                                has: () => true
                            }
                        }
                    }
                }]
            ])
        }
    };

    const mockTokenManager = {
        listAccessTokenCandidates: async () => [
            { discord: { userId: "user_1" } },
            { discord: { userId: "user_2" } }
        ]
    };

    // When requestedAmount is 100 and readyCount is 2: requestedQuota must be 100 (NOT clamped to 2)
    const preflight = await runPreflight({
        client: mockClient,
        mode: modeRegistry.getMode("ALL_TO_TARGET"),
        baseConfig: { targetGuildId: "123456789012345678" },
        requestedAmount: 100,
        tokenManager: mockTokenManager,
        config: { allowedGuilds: new Set() }
    });

    assert.equal(preflight.ok, true);
    assert.equal(preflight.readyCount, 2);
    assert.equal(preflight.requestedQuota, 100);

    // When requestedAmount is not provided, defaults to readyCount
    const preflightDefault = await runPreflight({
        client: mockClient,
        mode: modeRegistry.getMode("ALL_TO_TARGET"),
        baseConfig: { targetGuildId: "123456789012345678" },
        requestedAmount: null,
        tokenManager: mockTokenManager,
        config: { allowedGuilds: new Set() }
    });

    assert.equal(preflightDefault.ok, true);
    assert.equal(preflightDefault.requestedQuota, 2);
});

test("Join Campaign: Startup recovery increments recovery_count and releases expired leases", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = `rec_job_${Date.now()}`;
    
    // Create an interrupted job
    repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        targetGuildName: "Recovery Target",
        status: "RUNNING",
        requestedAmount: 50,
        selectedAmount: 50,
        joinedCount: 10,
        recoveryCount: 0
    });

    // Enqueue an item and lease it
    repo.createItems(testJobId, [{ userId: "cand_leased", tokenField: "oauth" }]);
    const item = repo.claimNextPendingItem(testJobId, 30000);
    assert.ok(item);
    assert.equal(item.status, "processing");

    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", {
                    id: "123456789012345678",
                    name: "Recovery Target",
                    memberCount: 1,
                    members: { fetch: async () => new Map() }
                }]
            ])
        }
    };

    const mockTokenManager = {
        listAccessTokenCandidates: async () => ({ candidates: [], hasMore: false }),
        getAccessToken: async () => null
    };

    const recoveryResult = await runStartupRecovery({
        client: mockClient,
        repository: repo,
        tokenManager: mockTokenManager
    });

    assert.equal(recoveryResult.recovered, true);
    assert.equal(recoveryResult.jobId, testJobId);

    // Check that recovery_count was incremented in DB
    const updatedJob = repo.findJobById(testJobId);
    assert.equal(updatedJob.recoveryCount, 1);

    // Wait for resumed worker to complete and clean up job
    await campaignWorker.waitForCompletion();
    repo.markJobCompleted(testJobId);
});

test("Join Campaign: Adaptive worker halts immediately on Discord Guild Full error 30019", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = `guild_full_${Date.now()}`;

    const job = repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        targetGuildName: "Full Guild",
        status: "RUNNING",
        requestedAmount: 10,
        selectedAmount: 10,
        joinedCount: 0
    });

    // Mock candidates
    const mockTokenManager = {
        listAccessTokenCandidates: async () => [
            { discord: { userId: "user_full_1" }, tokenField: "oauth" }
        ],
        getAccessToken: async () => ({ accessToken: "mock_token" })
    };

    // Discord API returns error 30019 (Maximum number of server members reached)
    const mockDiscordApi = {
        addMemberToGuild: async () => ({
            ok: false,
            status: 400,
            error: {
                code: 30019,
                message: "Maximum number of server members reached"
            }
        })
    };

    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", {
                    id: "123456789012345678",
                    name: "Full Guild"
                }]
            ])
        }
    };

    await campaignWorker.startWorker({
        job,
        client: mockClient,
        repository: repo,
        tokenManager: mockTokenManager,
        discord: mockDiscordApi,
        targetMemberIds: new Set()
    });

    await campaignWorker.waitForCompletion();

    const finishedJob = repo.findJobById(testJobId);
    assert.equal(finishedJob.status, "SERVER_FULL");
    assert.match(finishedJob.lastError, /เซิร์ฟเวอร์ปลายทางมีสมาชิกถึงจำนวนสูงสุดแล้ว/);
});

test("Join Campaign: Adaptive worker skips members already in target guild without calling API", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = `skip_test_${Date.now()}`;

    const job = repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        targetGuildName: "Skip Target",
        status: "RUNNING",
        requestedAmount: 1,
        selectedAmount: 2,
        joinedCount: 0
    });

    let apiCalls = 0;
    const mockDiscordApi = {
        addMemberToGuild: async () => {
            apiCalls++;
            return { ok: true, status: 201 };
        }
    };

    const mockTokenManager = {
        listAccessTokenCandidates: async () => [
            { discord: { userId: "already_here_user" }, tokenField: "oauth" },
            { discord: { userId: "new_user" }, tokenField: "oauth" }
        ],
        getAccessToken: async () => ({ accessToken: "mock_token" })
    };

    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", {
                    id: "123456789012345678",
                    name: "Skip Target"
                }]
            ])
        }
    };

    // Pre-seed targetMemberIds with already_here_user
    const targetMemberIds = new Set(["already_here_user"]);

    await campaignWorker.startWorker({
        job,
        client: mockClient,
        repository: repo,
        tokenManager: mockTokenManager,
        discord: mockDiscordApi,
        targetMemberIds
    });

    await campaignWorker.waitForCompletion();

    const finishedJob = repo.findJobById(testJobId);
    assert.equal(finishedJob.joinedCount, 1);
    assert.equal(finishedJob.alreadyCount, 1);
    // Only new_user should have called addMemberToGuild
    assert.equal(apiCalls, 1);
});

test("Join Campaign: Quota overshoot protection - Quota=1 with concurrency=8 strictly joins at most 1 member", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = `overshoot_test_${Date.now()}`;

    const job = repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        targetGuildName: "Quota Target",
        status: "RUNNING",
        requestedAmount: 1, // Only 1 wanted
        selectedAmount: 8,
        joinedCount: 0,
        currentConcurrency: 8
    });

    let joinCalls = 0;
    const mockDiscordApi = {
        addMemberToGuild: async () => {
            joinCalls++;
            // Small artificial latency to simulate real network request
            await new Promise(r => setTimeout(r, 20));
            return { ok: true, status: 201 };
        }
    };

    // 8 candidates available
    const candidates = [];
    for (let i = 1; i <= 8; i++) {
        candidates.push({ discord: { userId: `user_overshoot_${i}` }, tokenField: "oauth" });
    }

    const mockTokenManager = {
        listAccessTokenCandidates: async () => candidates,
        getAccessToken: async () => ({ accessToken: "mock_token" })
    };

    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", { id: "123456789012345678", name: "Quota Target" }]
            ])
        }
    };

    await campaignWorker.startWorker({
        job,
        client: mockClient,
        repository: repo,
        tokenManager: mockTokenManager,
        discord: mockDiscordApi,
        targetMemberIds: new Set()
    });

    await campaignWorker.waitForCompletion();

    const finishedJob = repo.findJobById(testJobId);
    // Quota overshoot MUST NOT occur: joinedCount must be exactly 1!
    assert.equal(finishedJob.joinedCount, 1);
    assert.equal(finishedJob.status, "COMPLETED");
});

test("Join Campaign: claimNextPendingItem respects retry delay leased_until", () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = `retry_delay_${Date.now()}`;

    repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 5,
        selectedAmount: 5,
        joinedCount: 0
    });

    // Create a candidate item
    repo.createItems(testJobId, [{ userId: "retry_delayed_user", tokenField: "oauth" }]);

    // Schedule retry with delay of 10 seconds into the future
    repo.incrementItemAttempt(testJobId, "retry_delayed_user", "rate_limited", 10000);

    // Attempt to claim: should return null because leased_until > now
    const claimedBeforeDelay = repo.claimNextPendingItem(testJobId);
    assert.equal(claimedBeforeDelay, null);

    // Create a new normal pending item
    repo.createItems(testJobId, [{ userId: "fresh_pending_user", tokenField: "oauth" }]);

    // Claim: should claim the fresh user, NOT the delayed user
    const claimedFresh = repo.claimNextPendingItem(testJobId);
    assert.ok(claimedFresh);
    assert.equal(claimedFresh.userId, "fresh_pending_user");
});

test("Join Campaign: Atomic single active campaign lock in SQLite prevents two concurrent RUNNING/STAGE jobs", () => {
    const repo = database.repositories.joinCampaign;
    const jobId1 = `atomic_1_${Date.now()}`;
    const jobId2 = `atomic_2_${Date.now()}`;

    const job1 = repo.createJob({
        id: jobId1,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 10,
        selectedAmount: 10,
        joinedCount: 0
    });
    assert.ok(job1);

    // Attempting to create a second RUNNING job must fail atomically
    assert.throws(() => {
        repo.createJob({
            id: jobId2,
            mode: "ALL_TO_TARGET",
            targetGuildId: "123456789012345678",
            status: "RUNNING",
            requestedAmount: 5,
            selectedAmount: 5,
            joinedCount: 0
        });
    }, (err) => {
        return err.code === "ACTIVE_CAMPAIGN_EXISTS" || String(err.message).includes("UNIQUE constraint failed");
    });

    // Mark job1 as COMPLETED
    repo.markJobCompleted(jobId1);

    // Now creating another active job succeeds
    const job2 = repo.createJob({
        id: jobId2,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 5,
        selectedAmount: 5,
        joinedCount: 0
    });
    assert.ok(job2);
    repo.markJobCompleted(jobId2);
});

test("Join Campaign: Worker fails closed and does not fallback to cache when target member fetch fails", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = `fail_closed_${Date.now()}`;

    const job = repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 5,
        selectedAmount: 5,
        joinedCount: 0
    });

    // Mock client where member fetch throws error
    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", {
                    id: "123456789012345678",
                    memberCount: 50,
                    members: {
                        fetch: async () => { throw new Error("Discord API 500: Internal Server Error"); },
                        cache: new Map([["cached_user_1", {}]]) // Partial cache
                    }
                }]
            ])
        }
    };

    // startWorker must reject and fail-closed without using partial cache
    await assert.rejects(async () => {
        await campaignWorker.startWorker({
            job,
            client: mockClient,
            repository: repo,
            targetMemberIds: null // Force live query
        });
        await campaignWorker.waitForCompletion();
    }, (err) => {
        return String(err.message).includes("Fail-Closed");
    });

    const finishedJob = repo.findJobById(testJobId);
    assert.equal(finishedJob.status, "FAILED");
    assert.match(finishedJob.lastError, /Fail-Closed/);
});

test("Join Campaign: Candidate pagination continues to next batch when page has 0 usable candidates but hasMore is true", async () => {
    let callCount = 0;
    const mockTokenManager = {
        listAccessTokenCandidates: async ({ afterId }) => {
            callCount++;
            if (callCount === 1) {
                // Batch 1: returns empty array of candidates, but hasMore is true!
                return { candidates: [], nextCursor: "cursor_batch_2", hasMore: true };
            }
            if (callCount === 2) {
                // Batch 2: returns actual candidate!
                return {
                    candidates: [{ discord: { userId: "user_from_page_2" }, _id: "doc_page_2" }],
                    nextCursor: "cursor_batch_3",
                    hasMore: false
                };
            }
            return { candidates: [], hasMore: false };
        }
    };

    const dummyMode = { requiresSource: false };
    const generator = streamCandidates({
        mode: dummyMode,
        tokenManager: mockTokenManager,
        batchSize: 10
    });

    const collected = [];
    for await (const item of generator) {
        collected.push(item);
    }

    assert.equal(callCount, 2);
    assert.equal(collected.length, 1);
    assert.equal(collected[0].candidate.discord.userId, "user_from_page_2");
});

test("Join Campaign: Candidate exhaustion with 0 joined results in FAILED status, not COMPLETED", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = `zero_joined_${Date.now()}`;

    const job = repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 10,
        selectedAmount: 1,
        joinedCount: 0
    });

    // 1 candidate whose token retrieval fails
    const mockTokenManager = {
        listAccessTokenCandidates: async () => [
            { discord: { userId: "user_fail_token" }, tokenField: "oauth" }
        ],
        getAccessToken: async () => null // Token missing/failed
    };

    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", { id: "123456789012345678", name: "Target" }]
            ])
        }
    };

    await campaignWorker.startWorker({
        job,
        client: mockClient,
        repository: repo,
        tokenManager: mockTokenManager,
        discord: { addMemberToGuild: async () => ({ ok: false }) },
        targetMemberIds: new Set()
    });

    await campaignWorker.waitForCompletion();

    const finishedJob = repo.findJobById(testJobId);
    assert.equal(finishedJob.joinedCount, 0);
    // When 0 joined and candidate pool is exhausted: must be FAILED, NOT COMPLETED!
    assert.equal(finishedJob.status, "FAILED");
});

test("Join Campaign: processedCount counts unique users on first attempt, retryCount counts retries", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = `metrics_test_${Date.now()}`;

    const job = repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 1,
        selectedAmount: 1,
        joinedCount: 0
    });

    let attemptNumber = 0;
    const mockDiscordApi = {
        addMemberToGuild: async () => {
            attemptNumber++;
            if (attemptNumber === 1) {
                // Return 429 on first try with 20ms retryAfter
                return { ok: false, status: 429, retryAfter: 20 };
            }
            return { ok: true, status: 201 };
        }
    };

    const mockTokenManager = {
        listAccessTokenCandidates: async () => [
            { discord: { userId: "user_metrics_1" }, tokenField: "oauth" }
        ],
        getAccessToken: async () => ({ accessToken: "mock_token" })
    };

    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", { id: "123456789012345678", name: "Target" }]
            ])
        }
    };

    await campaignWorker.startWorker({
        job,
        client: mockClient,
        repository: repo,
        tokenManager: mockTokenManager,
        discord: mockDiscordApi,
        targetMemberIds: new Set()
    });

    await campaignWorker.waitForCompletion();

    const finishedJob = repo.findJobById(testJobId);
    assert.equal(finishedJob.joinedCount, 1);
    // processedCount must count the 1 unique user, not 2 attempts
    assert.equal(finishedJob.processedCount, 1);
    // retryCount must record the retry attempt
    assert.equal(finishedJob.retryCount, 1);
});

test("Join Campaign: sanitizeUserFacingError converts technical/database errors to polite human Thai", () => {
    const sqliteErr = sanitizeUserFacingError("SQLITE_BUSY: database is locked");
    assert.match(sqliteErr, /ฐานข้อมูลกำลังประมวลผลงานอื่นอยู่ชั่วคราว/);

    const mongoErr = sanitizeUserFacingError("MongoServerSelectionError: connection timed out");
    assert.match(mongoErr, /การเชื่อมต่อฐานข้อมูลหลักขัดข้องชั่วคราว/);

    const abortErr = sanitizeUserFacingError("AbortError: operation was aborted");
    assert.match(abortErr, /การเชื่อมต่อไปยัง Discord เกิดความล่าช้า/);

    const failClosedErr = sanitizeUserFacingError("ไม่สามารถตรวจสอบรายชื่อสมาชิกในเซิร์ฟเวอร์เป้าหมายได้ครบถ้วน (Fail-Closed)");
    assert.match(failClosedErr, /ไม่สามารถตรวจสอบรายชื่อสมาชิก/);

    const cleanMsg = sanitizeUserFacingError("เซิร์ฟเวอร์ปลายทางมีสมาชิกถึงจำนวนสูงสุดแล้ว");
    assert.equal(cleanMsg, "เซิร์ฟเวอร์ปลายทางมีสมาชิกถึงจำนวนสูงสุดแล้ว");
});

test("Join Campaign: discordApi.addMemberToGuild accepts callerManagedRetry option and handles validation", async () => {
    // Missing credentials fails fast with status 400 without looping
    const resMissing = await discordApi.addMemberToGuild(null, "123", "token", { callerManagedRetry: true });
    assert.equal(resMissing.ok, false);
    assert.equal(resMissing.status, 400);
    assert.equal(resMissing.error, "Missing guildId/userId/accessToken");
});

test("Join Campaign: command, panel interactions, and service validation remain available", async () => {
    const prevOwner = process.env.OWNER_ID;
    process.env.OWNER_ID = "test-owner";
    const repository = database.repositories.joinCampaign;
    const channelId = `join_panel_always_${Date.now()}`;
    const messageId = `join_panel_message_${Date.now()}`;

    try {
        let commandPayload = null;
        const mockCommandInteraction = {
            guild: { id: "123456789012345678" },
            guildId: "123456789012345678",
            channelId,
            user: { id: "test-owner" },
            options: { getString: () => null },
            channel: { messages: { delete: async () => {} } },
            reply: async (payload) => {
                commandPayload = payload;
                return { id: messageId };
            }
        };
        await handleJoinPanelCommand(mockCommandInteraction, {});
        assert.ok(commandPayload);
        assert.equal(repository.findPanelByChannelId(channelId)?.messageId, messageId);

        let shownModal = null;
        const mockButtonInteraction = {
            customId: PANEL_IDS.BTN_START,
            user: { id: "test-owner" },
            channelId,
            isStringSelectMenu: () => false,
            isButton: () => true,
            isModalSubmit: () => false,
            showModal: async (modal) => { shownModal = modal; }
        };
        await handleJoinCampaignInteraction(mockButtonInteraction, {});
        assert.ok(shownModal);

        const stageRes = await joinCampaignService.stageCampaign({
            client: { guilds: { cache: new Map() } },
            repository,
            mode: modeRegistry.getMode("ALL_TO_TARGET"),
            baseConfig: { targetGuildId: "invalid" }
        });
        assert.equal(stageRes.ok, false);
        assert.match(stageRes.error, /17–22 หลัก/);

        const startRes = await joinCampaignService.confirmAndStartCampaign({
            stageId: "missing_stage",
            client: {},
            repository
        });
        assert.equal(startRes.ok, false);
        assert.match(startRes.error, /หมดอายุ/);
    } finally {
        repository.deletePanelByChannelId(channelId);
        if (prevOwner !== undefined) {
            process.env.OWNER_ID = prevOwner;
        } else {
            delete process.env.OWNER_ID;
        }
    }
});

test("Join Campaign: stage and confirmation start a worker using runtime validation only", async () => {
    const prevAllowedGuilds = process.env.JOIN_CAMPAIGN_ALLOWED_GUILDS;
    process.env.JOIN_CAMPAIGN_ALLOWED_GUILDS = "";
    const repository = database.repositories.joinCampaign;
    const targetGuildId = "123456789012345678";
    const targetGuild = {
        id: targetGuildId,
        name: "Target Server",
        memberCount: 1,
        members: {
            me: { permissions: { has: () => true } },
            fetch: async () => new Map()
        }
    };
    const client = {
        guilds: {
            cache: new Map([[targetGuildId, targetGuild]])
        }
    };
    const tokenManager = {
        listAccessTokenCandidates: async () => [
            { discord: { userId: "ready_candidate" } }
        ]
    };
    const originalStartWorker = campaignWorker.startWorker;
    let startedJob = null;
    campaignWorker.startWorker = async ({ job }) => {
        startedJob = job;
        return { ok: true, jobId: job.id };
    };

    try {
        const stage = await joinCampaignService.stageCampaign({
            client,
            repository,
            mode: modeRegistry.getMode("ALL_TO_TARGET"),
            baseConfig: { targetGuildId },
            requestedAmount: "1",
            tokenManager
        });
        assert.equal(stage.ok, true, stage.error);

        const result = await joinCampaignService.confirmAndStartCampaign({
            stageId: stage.stageId,
            client,
            repository,
            tokenManager
        });
        assert.equal(result.ok, true);
        assert.equal(startedJob.targetGuildId, targetGuildId);
    } finally {
        campaignWorker.startWorker = originalStartWorker;
        if (startedJob) {
            repository.markJobCompleted(startedJob.id);
        }
        if (prevAllowedGuilds !== undefined) {
            process.env.JOIN_CAMPAIGN_ALLOWED_GUILDS = prevAllowedGuilds;
        } else {
            delete process.env.JOIN_CAMPAIGN_ALLOWED_GUILDS;
        }
    }
});

test("Join Campaign: Worker fetches target guild on cache miss and fails closed if guild cannot be resolved", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = "worker_missing_guild_" + Date.now();
    const job = repo.createJob({
        id: testJobId,
        guildId: "123456789012345678",
        channelId: "channel_1",
        mode: "ALL_TO_TARGET",
        sourceGuildId: null,
        targetGuildId: "999999999999999999",
        status: "RUNNING",
        requestedAmount: 5,
        selectedAmount: 5,
        joinedCount: 0
    });

    const mockClient = {
        guilds: {
            cache: new Map(),
            fetch: async (id) => {
                if (id === "999999999999999999") return null;
                throw new Error("Guild not found");
            }
        }
    };

    await assert.rejects(async () => {
        await campaignWorker.startWorker({
            job,
            client: mockClient,
            repository: repo,
            targetMemberIds: null
        });
        await campaignWorker.waitForCompletion();
    }, (err) => {
        return String(err.message).includes("ไม่พบเซิร์ฟเวอร์ปลายทาง");
    });

    const finishedJob = repo.findJobById(testJobId);
    assert.equal(finishedJob.status, "FAILED");
    assert.match(finishedJob.lastError, /ไม่พบเซิร์ฟเวอร์ปลายทาง/);
});

test("Join Campaign: Adaptive worker caps 429 rate limit retries and marks item failed", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = "worker_429_cap_" + Date.now();
    const job = repo.createJob({
        id: testJobId,
        guildId: "123456789012345678",
        channelId: "channel_1",
        mode: "ALL_TO_TARGET",
        sourceGuildId: null,
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 1,
        selectedAmount: 1,
        joinedCount: 0
    });

    repo.createItems(testJobId, [
        { userId: "rate_limited_user", tokenField: "oauth" }
    ]);

    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", {
                    id: "123456789012345678",
                    memberCount: 1,
                    members: {
                        fetch: async () => new Map(),
                        cache: new Map()
                    }
                }]
            ])
        }
    };

    const originalAddMember = discordApi.addMemberToGuild;
    let callCount = 0;
    discordApi.addMemberToGuild = async () => {
        callCount++;
        return {
            ok: false,
            status: 429,
            error: "You are being rate limited.",
            retryAfter: 0.05
        };
    };

    try {
        await campaignWorker.startWorker({
            job,
            client: mockClient,
            repository: repo,
            targetMemberIds: new Set(),
            concurrency: 1,
            delayMs: 10,
            tokenManager: {
                getAccessToken: async () => ({ ok: true, accessToken: "mock_tok" }),
                listAccessTokenCandidates: async () => ({ candidates: [], hasMore: false })
            }
        });
        await campaignWorker.waitForCompletion();
    } finally {
        discordApi.addMemberToGuild = originalAddMember;
    }

    const finishedJob = repo.findJobById(testJobId);
    assert.equal(finishedJob.status, "FAILED");
    assert.equal(finishedJob.joinedCount, 0);
    assert.ok(callCount <= 4);
    assert.ok(finishedJob.retryCount > 0);
    const item = repo.db.prepare("SELECT * FROM join_campaign_items WHERE campaign_id = ?").get(testJobId);
    assert.equal(item.status, "failed");
    assert.equal(item.last_error, "rate_limit_retries_exceeded");
});

test("Join Campaign: Startup recovery fails closed and marks job FAILED when worker start fails", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = "rec_fail_job_" + Date.now();
    repo.createJob({
        id: testJobId,
        guildId: "123456789012345678",
        channelId: "channel_1",
        mode: "ALL_TO_TARGET",
        sourceGuildId: null,
        targetGuildId: "invalid_guild_recovery",
        status: "RUNNING",
        requestedAmount: 10,
        selectedAmount: 10,
        joinedCount: 0
    });

    const mockClient = {
        guilds: {
            cache: new Map(),
            fetch: async () => { throw new Error("Network offline during recovery"); }
        }
    };

    const recoveryResult = await runStartupRecovery({
        client: mockClient,
        repository: repo
    });
    assert.equal(recoveryResult.recovered, false);
    assert.ok(recoveryResult.error);

    const failedJob = repo.findJobById(testJobId);
    assert.equal(failedJob.status, "FAILED");
    assert.ok(failedJob.completedAt > 0);
    assert.match(failedJob.lastError, /ไม่พบเซิร์ฟเวอร์ปลายทาง|Network offline during recovery/);
});

test("Join Campaign: Preflight strictly validates requested amount and bot member permissions", async () => {
    const prevAllowedGuilds = process.env.JOIN_CAMPAIGN_ALLOWED_GUILDS;
    process.env.JOIN_CAMPAIGN_ALLOWED_GUILDS = "";
    try {
        const targetGuild = {
            id: "123456789012345678",
            name: "Target Server",
            members: {
                me: {
                    permissions: {
                        has: () => true
                    }
                },
                fetchMe: async () => ({
                    permissions: {
                        has: () => true
                    }
                }),
                list: async () => new Map()
            }
        };
        const mockClient = {
            user: { id: "bot_123" },
            guilds: {
                cache: new Map([["123456789012345678", targetGuild]])
            }
        };

        const mockTokenManager = {
            listAccessTokenCandidates: async () => ({
                candidates: [{ userId: "eligible_user_1", tokenField: "oauth" }],
                hasMore: false
            })
        };

        // Invalid target guild snowflake format rejected
        const validateTargetSnowflakeRes = await validateGuildTargets({
            mode: { requiresSource: false },
            client: mockClient,
            baseConfig: { targetGuildId: "12345" }
        });
        assert.equal(validateTargetSnowflakeRes.ok, false);
        assert.equal(validateTargetSnowflakeRes.error, "ไอดีเซิร์ฟเวอร์ปลายทางต้องเป็นตัวเลข 17–22 หลัก");

        // Invalid source guild snowflake format rejected when mode requires source
        const validateSourceSnowflakeRes = await validateGuildTargets({
            mode: { requiresSource: true },
            client: mockClient,
            baseConfig: { targetGuildId: "123456789012345678", sourceGuildId: "invalid_source" }
        });
        assert.equal(validateSourceSnowflakeRes.ok, false);
        assert.equal(validateSourceSnowflakeRes.error, "ไอดีเซิร์ฟเวอร์ต้นทางต้องเป็นตัวเลข 17–22 หลัก");

        // Missing permissions in target guild fails validation
        const validateMissingPermsRes = await validateGuildTargets({
            mode: { requiresSource: false },
            client: {
                user: { id: "bot_123" },
                guilds: {
                    cache: new Map([["123456789012345678", {
                        id: "123456789012345678",
                        name: "Target Server",
                        members: { me: null, fetchMe: async () => null }
                    }]])
                }
            },
            baseConfig: { targetGuildId: "123456789012345678" }
        });
        assert.equal(validateMissingPermsRes.ok, false);
        assert.match(validateMissingPermsRes.error, /ไม่สามารถตรวจสอบสิทธิ์ของบอท/);

        // Requested amount 0 rejected
        const runResZero = await runPreflight({
            mode: { requiresSource: false },
            client: mockClient,
            baseConfig: { targetGuildId: "123456789012345678" },
            tokenManager: mockTokenManager,
            requestedAmount: "0"
        });
        assert.equal(runResZero.ok, false);
        assert.match(runResZero.error, /มากกว่า 0/);

        // Negative requested amount rejected
        const runResNegative = await runPreflight({
            mode: { requiresSource: false },
            client: mockClient,
            baseConfig: { targetGuildId: "123456789012345678" },
            tokenManager: mockTokenManager,
            requestedAmount: "-5"
        });
        assert.equal(runResNegative.ok, false);
        assert.match(runResNegative.error, /จำนวนเต็มบวก/);

        // Non-numeric requested amount rejected
        const runResAlpha = await runPreflight({
            mode: { requiresSource: false },
            client: mockClient,
            baseConfig: { targetGuildId: "123456789012345678" },
            tokenManager: mockTokenManager,
            requestedAmount: "abc"
        });
        assert.equal(runResAlpha.ok, false);
        assert.match(runResAlpha.error, /จำนวนเต็มบวก/);

        // Blank requested amount defaults to readyCount (1)
        const runResBlank = await runPreflight({
            mode: { requiresSource: false },
            client: mockClient,
            baseConfig: { targetGuildId: "123456789012345678" },
            tokenManager: mockTokenManager,
            requestedAmount: ""
        });
        assert.equal(runResBlank.ok, true);
        assert.equal(runResBlank.requestedQuota, 1);
    } finally {
        if (prevAllowedGuilds !== undefined) {
            process.env.JOIN_CAMPAIGN_ALLOWED_GUILDS = prevAllowedGuilds;
        } else {
            delete process.env.JOIN_CAMPAIGN_ALLOWED_GUILDS;
        }
    }
});

test("P0 audit: seenUsers ownership ensures new candidates are enqueued and not skipped", async () => {
    const repo = database.repositories.joinCampaign;
    const jobId = "camp_test_p0_seen_" + Date.now();
    repo.createJob({
        id: jobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 5,
        selectedAmount: 5
    });

    const candidateDocs = [
        { userId: "candidate_alpha", tokenField: "oauth" },
        { userId: "candidate_beta", tokenField: "oauth" },
        { userId: "candidate_gamma", tokenField: "oauth" }
    ];

    // Real-like tokenManager that respects the contract: seenUsers is read-only exclusion check, not mutated
    const seenTracker = new Set();
    const tokenManager = {
        listAccessTokenCandidates: async ({ seenUsers }) => {
            // Must NOT mutate caller's seenUsers
            const candidates = candidateDocs.filter(d => !(seenUsers instanceof Set && seenUsers.has(d.userId)));
            return {
                candidates,
                hasMore: false
            };
        },
        getAccessToken: async () => ({ accessToken: "valid_token" })
    };

    const targetGuild = {
        id: "123456789012345678",
        name: "Target Server",
        members: {
            list: async () => new Map()
        }
    };

    const mockClient = {
        guilds: {
            cache: new Map([["123456789012345678", targetGuild]])
        }
    };

    const joinedUsers = [];
    const mockDiscord = {
        addMemberToGuild: async (guildId, userId) => {
            joinedUsers.push(userId);
            return { status: 201 };
        }
    };

    const workerResult = await campaignWorker.startWorker({
        job: {
            id: jobId,
            mode: "ALL_TO_TARGET",
            targetGuildId: "123456789012345678",
            requestedAmount: 3,
            currentConcurrency: 2
        },
        client: mockClient,
        repository: repo,
        tokenManager,
        discord: mockDiscord,
        config: { maxConcurrency: 2, maxRateLimitRetries: 3 }
    });

    await workerResult.workerPromise;

    const job = repo.findJobById(jobId);
    assert.equal(job.status, "COMPLETED");
    assert.equal(job.joinedCount, 3);
    assert.deepEqual(joinedUsers.sort(), ["candidate_alpha", "candidate_beta", "candidate_gamma"].sort());
});

test("P1 audit: graceful shutdown sets status to INTERRUPTED without completedAt and allows resume", async () => {
    const repo = database.repositories.joinCampaign;
    const jobId = "camp_test_shutdown_interrupt_" + Date.now();
    repo.createJob({
        id: jobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 10,
        selectedAmount: 10
    });

    const targetGuild = {
        id: "123456789012345678",
        name: "Target Server",
        members: {
            list: async () => new Map()
        }
    };
    const mockClient = {
        guilds: {
            cache: new Map([["123456789012345678", targetGuild]])
        }
    };

    const tokenManager = {
        listAccessTokenCandidates: async () => ({
            candidates: Array.from({ length: 10 }, (_, i) => ({ userId: `user_${i}`, tokenField: "oauth" })),
            hasMore: false
        }),
        getAccessToken: async () => ({ accessToken: "valid_token" })
    };

    let joined = 0;
    const mockDiscord = {
        addMemberToGuild: async () => {
            joined++;
            if (joined === 2) {
                // Signal graceful shutdown mid-run
                campaignWorker.stopCurrentWorker();
            }
            return { status: 201 };
        }
    };

    const workerResult = await campaignWorker.startWorker({
        job: {
            id: jobId,
            mode: "ALL_TO_TARGET",
            targetGuildId: "123456789012345678",
            requestedAmount: 10,
            currentConcurrency: 1
        },
        client: mockClient,
        repository: repo,
        tokenManager,
        discord: mockDiscord,
        config: { maxConcurrency: 1, maxRateLimitRetries: 3 }
    });

    await workerResult.workerPromise;

    const job = repo.findJobById(jobId);
    assert.equal(job.status, "INTERRUPTED");
    assert.equal(job.completedAt, null);

    // findActiveRunningJob must find the INTERRUPTED job for auto-resume
    const resumable = repo.findActiveRunningJob();
    assert.ok(resumable);
    assert.equal(resumable.id, jobId);
});

test("P2 audit: createItems returns exact inserted count and getTrackedUserIds works", () => {
    const repo = database.repositories.joinCampaign;
    const campaignId = "camp_test_create_count_" + Date.now();

    const insertedFirst = repo.createItems(campaignId, [
        { userId: "u1", tokenField: "oauth" },
        { userId: "u2", tokenField: "oauth" }
    ]);
    assert.equal(insertedFirst, 2);

    // Insert with duplicates ignored
    const insertedSecond = repo.createItems(campaignId, [
        { userId: "u2", tokenField: "oauth" }, // duplicate -> ignored
        { userId: "u3", tokenField: "oauth" }  // new -> inserted
    ]);
    assert.equal(insertedSecond, 1);

    const tracked = repo.getTrackedUserIds(campaignId);
    const completed = repo.getCompletedUserIds(campaignId);
    assert.equal(tracked.size, 3);
    assert.deepEqual(Array.from(tracked).sort(), ["u1", "u2", "u3"].sort());
    assert.deepEqual(Array.from(completed).sort(), ["u1", "u2", "u3"].sort());
});

test("P1 audit: confirmAndStartCampaign fails closed and creates no job when fresh target member fetch throws", async () => {
    const repo = database.repositories.joinCampaign;
    const mode = modeRegistry.getMode("ALL_TO_TARGET");

    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", {
                    id: "123456789012345678",
                    name: "Target Server",
                    members: {
                        me: { permissions: { has: () => true } },
                        // fetch throws error simulating Discord API network failure
                        fetch: async () => {
                            const err = new Error("Discord API 503 Service Unavailable");
                            err.code = "FETCH_MEMBERS_FAILED";
                            throw err;
                        }
                    }
                }]
            ])
        }
    };

    const mockTokenManager = {
        listAccessTokenCandidates: async () => ({
            candidates: [{ userId: "u1", tokenField: "oauth" }],
            hasMore: false
        }),
        getAccessToken: async () => ({ accessToken: "valid_token" })
    };

    // Stage session with preflight
    const stageResult = await joinCampaignService.stageCampaign({
        client: {
            guilds: {
                cache: new Map([
                    ["123456789012345678", {
                        id: "123456789012345678",
                        name: "Target Server",
                        memberCount: 1,
                        members: {
                            me: { permissions: { has: () => true } },
                            fetch: async () => new Map()
                        }
                    }]
                ])
            }
        },
        repository: repo,
        mode,
        baseConfig: { targetGuildId: "123456789012345678" },
        requestedAmount: "10",
        tokenManager: mockTokenManager
    });

    assert.ok(stageResult.ok);
    const stageId = stageResult.stageId;

    // Confirm execution when client fresh member fetch fails
    const confirmResult = await joinCampaignService.confirmAndStartCampaign({
        stageId,
        client: mockClient,
        repository: repo,
        tokenManager: mockTokenManager
    });

    // Must fail closed with error
    assert.equal(confirmResult.ok, false);
    assert.ok(confirmResult.error.includes("ไม่สามารถตรวจสอบรายชื่อสมาชิกปัจจุบัน"));

    // No active or running job must be created in SQLite
    const active = repo.findActiveRunningJob();
    assert.equal(active, null);
});

test("P1 audit: worker interrupted sleep wakes immediately during long 429 backoff when stopCurrentWorker is called", async () => {
    const repo = database.repositories.joinCampaign;
    const jobId = "camp_test_sleep_wake_" + Date.now();

    repo.createJob({
        id: jobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "STAGE",
        requestedAmount: 10
    });

    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", {
                    id: "123456789012345678",
                    name: "Target Server",
                    memberCount: 1,
                    members: { fetch: async () => new Map() }
                }]
            ])
        }
    };

    const tokenManager = {
        listAccessTokenCandidates: async () => ({
            candidates: [{ userId: "user_429", tokenField: "oauth" }],
            hasMore: false
        }),
        getAccessToken: async () => ({ accessToken: "valid_token" })
    };

    const mockDiscord = {
        addMemberToGuild: async () => {
            // Simulate 429 with 300-second retryAfter
            return { status: 429, retryAfter: 300000 };
        }
    };

    const workerResult = await campaignWorker.startWorker({
        job: {
            id: jobId,
            mode: "ALL_TO_TARGET",
            targetGuildId: "123456789012345678",
            requestedAmount: 10,
            currentConcurrency: 1
        },
        client: mockClient,
        repository: repo,
        tokenManager,
        discord: mockDiscord,
        config: { maxConcurrency: 1, maxRateLimitRetries: 3 }
    });

    // Wait a brief tick for the 429 to register and worker to enter backoff sleep
    await new Promise(r => setTimeout(r, 60));

    const startTime = Date.now();
    // Signal graceful shutdown while worker is sleeping in 300-second backoff
    campaignWorker.stopCurrentWorker();

    await workerResult.workerPromise;
    const elapsed = Date.now() - startTime;

    // Worker must wake up and resolve promptly (well within 1000ms, not 300,000ms!)
    assert.ok(elapsed < 1000, `Worker took ${elapsed}ms to exit, expected < 1000ms`);

    const job = repo.findJobById(jobId);
    assert.equal(job.status, "INTERRUPTED");
    assert.equal(job.completedAt, null);
});

test("P1 audit: quota met takes precedence over guild full error (status COMPLETED)", async () => {
    const repo = database.repositories.joinCampaign;
    const jobId = "camp_test_quota_precedence_" + Date.now();

    repo.createJob({
        id: jobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "STAGE",
        requestedAmount: 2
    });

    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", {
                    id: "123456789012345678",
                    name: "Target Server",
                    memberCount: 1,
                    members: { fetch: async () => new Map() }
                }]
            ])
        }
    };

    const tokenManager = {
        listAccessTokenCandidates: async () => ({
            candidates: [
                { userId: "u1", tokenField: "oauth" },
                { userId: "u2", tokenField: "oauth" },
                { userId: "u3", tokenField: "oauth" }
            ],
            hasMore: false
        }),
        getAccessToken: async () => ({ accessToken: "valid_token" })
    };

    const mockDiscord = {
        addMemberToGuild: async (targetGuildId, userId) => {
            if (userId === "u3") {
                // Returns 30019 (guild full) concurrently
                return { status: 400, code: 30019, error: { code: 30019, message: "Maximum number of server members reached" } };
            }
            // u1 and u2 succeed, fulfilling requestedAmount = 2
            return { status: 201 };
        }
    };

    const workerResult = await campaignWorker.startWorker({
        job: {
            id: jobId,
            mode: "ALL_TO_TARGET",
            targetGuildId: "123456789012345678",
            requestedAmount: 2,
            currentConcurrency: 4
        },
        client: mockClient,
        repository: repo,
        tokenManager,
        discord: mockDiscord,
        config: { maxConcurrency: 4, maxRateLimitRetries: 1 }
    });

    await workerResult.workerPromise;

    const job = repo.findJobById(jobId);
    assert.equal(job.joinedCount, 2);
    // When joinedCount meets requestedQuota, status MUST be COMPLETED even if a concurrent task encountered code 30019
    assert.equal(job.status, "COMPLETED");
});

test("P2 audit: candidate query skips tokens with refreshFailCount >= failMax matching getAccessToken contract", async () => {
    const mockModel = {
        find: () => ({
            select: () => ({
                sort: () => ({
                    limit: () => ({
                        lean: async () => [
                            {
                                _id: "doc1",
                                discord: { userId: "user_exhausted" },
                                oauth: {
                                    encryptedAccessToken: "enc_acc",
                                    encryptedRefreshToken: "enc_ref",
                                    refreshFailCount: 5,
                                    scope: "guilds.join"
                                }
                            },
                            {
                                _id: "doc2",
                                discord: { userId: "user_valid" },
                                oauth: {
                                    encryptedAccessToken: "enc_acc_2",
                                    encryptedRefreshToken: "enc_ref_2",
                                    refreshFailCount: 0,
                                    scope: "guilds.join"
                                }
                            }
                        ]
                    })
                })
            })
        })
    };

    const oauthTokenManager = require("../tokens/oauthTokenManager");
    const result = await oauthTokenManager.listAccessTokenCandidates({
        allowAllGuilds: true,
        model: mockModel,
        env: { OAUTH_TOKEN_REFRESH_FAIL_MAX: "3" }
    });

    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].userId, "user_valid");
});

test("P2 audit: confirmAndStartCampaign fails closed when fresh ready count is 0", async () => {
    const repo = database.repositories.joinCampaign;
    const mode = modeRegistry.getMode("ALL_TO_TARGET");

    const mockTokenManager = {
        listAccessTokenCandidates: async () => ({
            candidates: [{ userId: "u1", tokenField: "oauth" }],
            hasMore: false
        }),
        getAccessToken: async () => ({ accessToken: "valid_token" })
    };

    // Stage session with preflight where target has 0 member candidates
    const stageResult = await joinCampaignService.stageCampaign({
        client: {
            guilds: {
                cache: new Map([
                    ["123456789012345678", {
                        id: "123456789012345678",
                        name: "Target Server",
                        memberCount: 1,
                        members: {
                            me: { permissions: { has: () => true } },
                            fetch: async () => new Map()
                        }
                    }]
                ])
            }
        },
        repository: repo,
        mode,
        baseConfig: { targetGuildId: "123456789012345678" },
        requestedAmount: "10",
        tokenManager: mockTokenManager
    });

    assert.ok(stageResult.ok);
    const stageId = stageResult.stageId;

    // Simulate that by confirm-time, u1 has joined the target server (fresh fetch returns u1)
    const mockClientWithU1 = {
        guilds: {
            cache: new Map([
                ["123456789012345678", {
                    id: "123456789012345678",
                    name: "Target Server",
                    memberCount: 1,
                    members: {
                        me: { permissions: { has: () => true } },
                        fetch: async () => new Map([["u1", { id: "u1" }]])
                    }
                }]
            ])
        }
    };

    const confirmResult = await joinCampaignService.confirmAndStartCampaign({
        stageId,
        client: mockClientWithU1,
        repository: repo,
        tokenManager: mockTokenManager
    });

    assert.equal(confirmResult.ok, false);
    assert.match(confirmResult.error, /ไม่พบสมาชิกที่พร้อมดึงเข้าเซิร์ฟเวอร์/);

    const active = repo.findActiveRunningJob();
    assert.equal(active, null);
});

test("P2 audit: JoinCampaignRepository countPendingItems supports status parameter and separates pending from processing", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = "camp_count_test_" + Date.now();

    repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 10,
        selectedAmount: 5
    });

    repo.createItems(testJobId, [
        { userId: "user_p1", tokenField: "oauth" },
        { userId: "user_p2", tokenField: "oauth" },
        { userId: "user_p3", tokenField: "oauth" }
    ]);

    // Claim one item so it becomes 'processing'
    const claimed = repo.claimNextPendingItem(testJobId, 30000);
    assert.ok(claimed);

    // Default countPendingItems should count only 'pending' items (2 items)
    const pendingOnly = repo.countPendingItems(testJobId);
    assert.equal(pendingOnly, 2);

    // countPendingItems with 'all' should count pending + processing (3 items)
    const allActive = repo.countPendingItems(testJobId, "all");
    assert.equal(allActive, 3);
});

test("P1 audit #1: Early-return outcomes immediately checkpoint job counters and reconcile on restart", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = "camp_early_return_" + Date.now();

    const job = repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 10,
        selectedAmount: 5
    });

    const targetMemberIds = new Set(["already_u1", "already_u2"]);

    // Stream yields 2 already_member candidates and 1 token_unavailable candidate
    const mockTokenManager = {
        listAccessTokenCandidates: async () => ({
            candidates: [
                { userId: "already_u1", tokenField: "oauth" },
                { userId: "already_u2", tokenField: "oauth" },
                { userId: "no_token_u3", tokenField: "oauth" }
            ],
            hasMore: false
        }),
        getAccessToken: async ({ userId }) => {
            if (userId === "no_token_u3") return { accessToken: null };
            return { accessToken: "valid" };
        }
    };

    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", {
                    id: "123456789012345678",
                    name: "Target Server",
                    members: { fetch: async () => new Map() }
                }]
            ])
        }
    };

    // Run worker
    const startResult = await campaignWorker.startWorker({
        job,
        client: mockClient,
        repository: repo,
        tokenManager: mockTokenManager,
        targetMemberIds,
        discord: { addMemberToGuild: async () => ({ ok: true, status: 201 }) }
    });

    await startResult.workerPromise;

    // Verify SQLite job counters are immediately updated despite early returns
    const finalJob = repo.findJobById(testJobId);
    assert.equal(finalJob.alreadyCount, 2, "already_count should be 2 in SQLite");
    assert.equal(finalJob.failedCount, 1, "failed_count should be 1 in SQLite");
    assert.equal(finalJob.processedCount, 3, "processed_count should be 3 in SQLite");

    // Test reconcileJobCounters recovers exact counts from items
    const reconciled = repo.reconcileJobCounters(testJobId);
    assert.equal(reconciled.alreadyCount, 2);
    assert.equal(reconciled.failedCount, 1);
    assert.equal(reconciled.processedCount, 3);
});

test("P1 audit #2: Item lease renewal heartbeat and local in-flight tracking prevent duplicate claim", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = "camp_lease_test_" + Date.now();

    repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 5,
        selectedAmount: 5
    });

    repo.createItems(testJobId, [
        { userId: "u_slow", tokenField: "oauth" }
    ]);

    // Claim item with 120s base lease
    const claimed = repo.claimNextPendingItem(testJobId, 120000);
    assert.ok(claimed);
    assert.equal(claimed.userId, "u_slow");
    assert.ok(claimed.leasedUntil > Date.now());

    // Test renewItemLease extends lease further
    const initialLeasedUntil = claimed.leasedUntil;
    const renewed = repo.renewItemLease(testJobId, "u_slow", 180000);
    assert.equal(renewed, true);

    const reloadedItem = repo.db.prepare("SELECT leased_until FROM join_campaign_items WHERE campaign_id = ? AND user_id = ?").get(testJobId, "u_slow");
    assert.ok(reloadedItem.leased_until > initialLeasedUntil);
});

test("P1 audit #3: started_by_channel_id is persisted on job and panel retains activeJobId on INTERRUPTED", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = "camp_panel_persist_" + Date.now();
    const testChannelId = "chan_987654321";

    const job = repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 10,
        selectedAmount: 5,
        startedByChannelId: testChannelId
    });

    assert.equal(job.startedByChannelId, testChannelId, "startedByChannelId must be persisted in SQLite");

    // Save panel associated with this job
    repo.savePanel({
        messageId: "msg_123",
        channelId: testChannelId,
        guildId: "123456789012345678",
        mode: "ALL_TO_TARGET",
        activeJobId: testJobId,
        lastReadyCount: 5
    });

    // Verify findPanelByActiveJobId locates the panel
    const foundPanel = repo.findPanelByActiveJobId(testJobId);
    assert.ok(foundPanel);
    assert.equal(foundPanel.channelId, testChannelId);

    // Call _finishPanelUpdate with INTERRUPTED status
    let editedPayload = null;
    const mockChannel = {
        messages: {
            fetch: async () => ({
                edit: async (payload) => { editedPayload = payload; }
            })
        }
    };
    const mockClient = {
        channels: { fetch: async () => mockChannel },
        guilds: { cache: new Map() }
    };

    await campaignWorker._finishPanelUpdate({
        job,
        client: mockClient,
        repository: repo,
        mode: modeRegistry.getMode("ALL_TO_TARGET"),
        joinedCount: 3,
        alreadyCount: 1,
        failedCount: 0,
        finalStatus: "INTERRUPTED",
        targetGuildName: "Target Guild",
        tokenManager: {}
    });

    // Verify that panel retains activeJobId = testJobId (NOT cleared to null) because campaign is INTERRUPTED
    const updatedPanel = repo.findPanelByChannelId(testChannelId);
    assert.equal(updatedPanel.activeJobId, testJobId, "INTERRUPTED panel must keep activeJobId to resume");
    assert.match(updatedPanel.lastStatusSummary, /หยุดชั่วคราวเพื่อรีสตาร์ต/);
});

test("P1 audit #4: sendFinalSummaryEmbed formats INTERRUPTED with blurple color and pause/auto-resume wording", async () => {
    let sentPayload = null;
    const https = require("node:https");
    const origRequest = https.request;

    https.request = (url, options, callback) => {
        return {
            write: (data) => {
                try { sentPayload = JSON.parse(data); } catch (_) {}
            },
            end: () => {
                if (callback) {
                    callback({
                        statusCode: 204,
                        resume: () => {}
                    });
                }
            },
            on: () => {},
            destroy: () => {}
        };
    };

    try {
        await sendFinalSummaryEmbed({
            webhookUrl: "https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz_12345",
            mode: modeRegistry.getMode("ALL_TO_TARGET"),
            targetGuildName: "Target Guild",
            targetGuildId: "123456789012345678",
            requestedQuota: 100,
            joinedCount: 35,
            alreadyCount: 10,
            failedCount: 5,
            processedCount: 50,
            durationMs: 12000,
            finalStatus: "INTERRUPTED",
            statusReason: "บอทปิดระบบชั่วคราว"
        });

        assert.ok(sentPayload, "Webhook payload must be sent");
        assert.ok(sentPayload.embeds && sentPayload.embeds.length > 0);
        const embed = sentPayload.embeds[0];

        assert.equal(embed.color, 0x5865F2, "INTERRUPTED embed color must be Blurple (0x5865F2)");
        assert.match(embed.title, /หยุดชั่วคราวเพื่อรีสตาร์ต/);
        assert.match(embed.description, /กลับมาทำงานต่ออัตโนมัติ/);
        assert.ok(!embed.title.includes("เสร็จสิ้นสมบูรณ์"), "INTERRUPTED must not say finished successfully");

        const statusField = embed.fields.find(f => f.name.includes("สถานะสุดท้าย"));
        assert.ok(statusField);
        assert.match(statusField.value, /หยุดชั่วคราว \(รอทำต่ออัตโนมัติ\)/);
    } finally {
        https.request = origRequest;
    }
});

test("P2 audit #22: handleJoinPanelCommand rejects creating new panel if campaign is currently running", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = "camp_running_lock_" + Date.now();

    repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 10,
        selectedAmount: 5
    });

    let replyData = null;
    const mockInteraction = {
        guild: { id: "123456789012345678" },
        user: { id: "123456789012345678" },
        channelId: "chan_active",
        options: {
            getString: () => null
        },
        reply: async (data) => {
            replyData = data;
            return data;
        }
    };

    process.env.OWNER_ID = "123456789012345678";

    await handleJoinPanelCommand(mockInteraction, {});

    assert.ok(replyData, "Reply must be sent");
    assert.equal(replyData.flags, MessageFlags.Ephemeral);
    assert.match(replyData.content, /กำลังมีงานดึงสมาชิกทำงานอยู่ในระบบ/);
});

test("P2 audit #23: tokenManager.getAccessToken receives marginMs configured from refreshMarginMs", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = "camp_margin_test_" + Date.now();

    const job = repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 1,
        selectedAmount: 1
    });

    let passedMarginMs = null;
    const mockTokenManager = {
        listAccessTokenCandidates: async () => ({
            candidates: [{ userId: "u_margin", tokenField: "oauth" }],
            hasMore: false
        }),
        getAccessToken: async (opts) => {
            passedMarginMs = opts.marginMs;
            return { accessToken: "valid_token" };
        }
    };

    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", {
                    id: "123456789012345678",
                    name: "Target Server",
                    members: { fetch: async () => new Map() }
                }]
            ])
        }
    };

    const startResult = await campaignWorker.startWorker({
        job,
        client: mockClient,
        repository: repo,
        tokenManager: mockTokenManager,
        targetMemberIds: new Set(),
        discord: { addMemberToGuild: async () => ({ ok: true, status: 201 }) }
    });

    await startResult.workerPromise;

    const { getJoinCampaignConfig } = require("../features/joinCampaign/config");
    const expectedMargin = getJoinCampaignConfig().refreshMarginMs;
    assert.equal(passedMarginMs, expectedMargin, "marginMs must match JOIN_CAMPAIGN_REFRESH_MARGIN_MS");
});

test("P2 audit #27: runStartupRecovery prevents concurrent execution via activeRecoveryPromise", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = "rec_concurrent_" + Date.now();

    repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "INTERRUPTED",
        requestedAmount: 10,
        selectedAmount: 5
    });

    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", {
                    id: "123456789012345678",
                    name: "Target",
                    memberCount: 1,
                    members: { fetch: async () => new Map() }
                }]
            ])
        }
    };

    const mockTokenManager = {
        listAccessTokenCandidates: async () => ({ candidates: [], hasMore: false }),
        getAccessToken: async () => ({ accessToken: "t" })
    };

    // Trigger two recoveries concurrently
    const promise1 = runStartupRecovery({ client: mockClient, repository: repo, tokenManager: mockTokenManager, discord: {} });
    const promise2 = runStartupRecovery({ client: mockClient, repository: repo, tokenManager: mockTokenManager, discord: {} });

    // Both should return the same active promise
    assert.strictEqual(promise1, promise2, "Concurrent recoveries must return identical in-flight promise");

    const [res1, res2] = await Promise.all([promise1, promise2]);
    assert.equal(res1.recovered, true);
    assert.equal(res2.recovered, true);

    await campaignWorker.waitForCompletion();
});

test("P1 audit: Hard crash mid-processing before terminal outcome correctly recovers processedCount on restart", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = "hard_crash_job_" + Date.now();

    const job = repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 3,
        selectedAmount: 3,
        joinedCount: 0,
        processedCount: 0
    });

    // Create 3 candidate items
    repo.createItems(testJobId, [
        { userId: "crash_user_1", tokenField: "oauth" },
        { userId: "crash_user_2", tokenField: "oauth" },
        { userId: "crash_user_3", tokenField: "oauth" }
    ]);

    // Simulate Item 1 completed normally
    const item1 = repo.claimNextPendingItem(testJobId);
    assert.ok(item1);
    assert.equal(item1.userId, "crash_user_1");
    repo.updateItemStatus(testJobId, "crash_user_1", "joined");
    repo.updateJob(testJobId, { joinedCount: 1, processedCount: 1 });

    // Simulate Item 2 claimed for processing, but process CRASHES before recordItemOutcome / checkpoint
    const item2 = repo.claimNextPendingItem(testJobId);
    assert.ok(item2);
    assert.equal(item2.userId, "crash_user_2");
    assert.ok(item2.processingStartedAt > 0, "processingStartedAt must be recorded in SQLite on claim");
    assert.equal(item2.attempts, 1);
    assert.equal(item2.status, "processing");

    // At the moment of crash, job.processedCount is still 1 in SQLite, but item2 was claimed!
    const jobBeforeRecovery = repo.findJobById(testJobId);
    assert.equal(jobBeforeRecovery.processedCount, 1);

    // Simulate Restart Recovery
    const reconciled = repo.reconcileJobCounters(testJobId);
    assert.ok(reconciled);
    assert.equal(reconciled.joinedCount, 1);
    assert.equal(reconciled.processedCount, 2, "reconcileJobCounters must count item2 because processing_started_at is set");

    // Release leases back to pending for resumed worker
    repo.releaseExpiredLeases(testJobId, true);
    const item2Row = repo.db.prepare("SELECT * FROM join_campaign_items WHERE campaign_id = ? AND user_id = ?").get(testJobId, "crash_user_2");
    assert.equal(item2Row.status, "pending");
    assert.ok(item2Row.processing_started_at > 0, "processing_started_at must be preserved after lease release");

    // Resumed worker picks up the campaign
    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", {
                    id: "123456789012345678",
                    name: "Target Server",
                    members: { fetch: async () => new Map() }
                }]
            ])
        }
    };
    const mockTokenManager = {
        listAccessTokenCandidates: async () => ({ candidates: [], hasMore: false }),
        getAccessToken: async () => ({ accessToken: "valid_token" })
    };

    const startResult = await campaignWorker.startWorker({
        job: reconciled,
        client: mockClient,
        repository: repo,
        tokenManager: mockTokenManager,
        targetMemberIds: new Set(["crash_user_1"]),
        discord: { addMemberToGuild: async () => ({ ok: true, status: 201 }) }
    });

    await startResult.workerPromise;

    const finalJob = repo.findJobById(testJobId);
    assert.equal(finalJob.status, "COMPLETED");
    assert.equal(finalJob.joinedCount, 3, "All 3 items should join (1 prior + 2 resumed)");
    assert.equal(finalJob.processedCount, 3, "Processed count should accurately reflect 3 distinct users without duplicate counting");
});

test("P1 audit: confirmAndStartCampaign failure when startWorker throws marks job FAILED and clears panel activeJobId", async () => {
    const repo = database.repositories.joinCampaign;
    const channelId = "chan_fail_test_" + Date.now();
    const messageId = "msg_fail_test_" + Date.now();

    // Persist panel
    repo.savePanel({
        messageId,
        channelId,
        guildId: "123456789012345678",
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        activeJobId: null,
        requestedAmount: 5,
        lastReadyCount: 10,
        lastStatusSummary: null
    });

    // Mock client with target guild and channel
    let editedPayload = null;
    const mockMessage = {
        id: messageId,
        edit: async (payload) => {
            editedPayload = payload;
            return mockMessage;
        }
    };
    const mockChannel = {
        id: channelId,
        messages: {
            fetch: async (id) => (id === messageId ? mockMessage : null)
        }
    };
    const mockClient = {
        channels: {
            fetch: async (id) => (id === channelId ? mockChannel : null)
        },
        guilds: {
            cache: new Map([
                ["123456789012345678", {
                    id: "123456789012345678",
                    name: "Target Server",
                    memberCount: 1,
                    members: {
                        me: { permissions: { has: () => true } },
                        fetch: async () => new Map()
                    }
                }]
            ])
        }
    };

    const mockTokenManager = {
        listAccessTokenCandidates: async () => ({
            candidates: [{ userId: "u1", tokenField: "oauth" }],
            hasMore: false
        }),
        getAccessToken: async () => ({ accessToken: "t" })
    };

    // Stage a campaign
    const stageResult = await joinCampaignService.stageCampaign({
        client: mockClient,
        repository: repo,
        mode: modeRegistry.getMode("ALL_TO_TARGET"),
        baseConfig: { targetGuildId: "123456789012345678" },
        requestedAmount: 5,
        startedByUserId: "admin1",
        channelId,
        tokenManager: mockTokenManager
    });
    assert.equal(stageResult.ok, true);

    // Mock startWorker to throw an error
    const origStartWorker = campaignWorker.startWorker.bind(campaignWorker);
    campaignWorker.startWorker = async () => {
        throw new Error("Simulated worker start explosion");
    };

    try {
        const confirmResult = await joinCampaignService.confirmAndStartCampaign({
            stageId: stageResult.stageId,
            client: mockClient,
            repository: repo,
            tokenManager: mockTokenManager
        });

        assert.equal(confirmResult.ok, false);
        assert.match(confirmResult.error, /Simulated worker start explosion/);

        // Verify SQLite panel state: activeJobId must NOT point to the failed job!
        const updatedPanel = repo.findPanelByChannelId(channelId);
        assert.ok(updatedPanel);
        assert.equal(updatedPanel.activeJobId, null, "Panel activeJobId must be cleared to null on worker start failure");
        assert.match(updatedPanel.lastStatusSummary, /เกิดข้อผิดพลาด/);

        // Verify Discord message was edited with error payload
        assert.ok(editedPayload, "Panel message on Discord must be edited to show error");
    } finally {
        campaignWorker.startWorker = origStartWorker;
    }
});

test("P2 audit: Real lease heartbeat renewal extends leased_until and prevents concurrent claim", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = "heartbeat_test_" + Date.now();

    const job = repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 1,
        selectedAmount: 1
    });

    repo.createItems(testJobId, [{ userId: "hb_user", tokenField: "oauth" }]);

    let initialLeaseUntil = 0;
    let renewedLeaseUntil = 0;
    let concurrentClaimResult = "UNTESTED";

    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", {
                    id: "123456789012345678",
                    name: "Target Server",
                    members: { fetch: async () => new Map() }
                }]
            ])
        }
    };

    const mockTokenManager = {
        listAccessTokenCandidates: async () => ({
            candidates: [{ userId: "hb_user", tokenField: "oauth" }],
            hasMore: false
        }),
        getAccessToken: async () => ({ accessToken: "t" })
    };

    // Spy on claimNextPendingItem to capture initialLeaseUntil
    const origClaim = repo.claimNextPendingItem.bind(repo);
    repo.claimNextPendingItem = (...args) => {
        const item = origClaim(...args);
        if (item && item.userId === "hb_user" && initialLeaseUntil === 0) {
            initialLeaseUntil = item.leasedUntil;
        }
        return item;
    };

    // Spy on renewItemLease
    const origRenew = repo.renewItemLease.bind(repo);
    let renewPromiseResolve;
    const renewCalled = new Promise(resolve => { renewPromiseResolve = resolve; });

    repo.renewItemLease = (jId, uId, extMs) => {
        const res = origRenew(jId, uId, extMs);
        const item = repo.db.prepare("SELECT leased_until FROM join_campaign_items WHERE campaign_id = ? AND user_id = ?").get(jId, uId);
        renewedLeaseUntil = item.leased_until;
        renewPromiseResolve();
        return res;
    };

    // Override setInterval in worker task so heartbeat fires quickly in test
    const origSetInterval = global.setInterval;
    global.setInterval = (fn, _ms) => {
        return origSetInterval(fn, 10); // fire every 10ms instead of 15s for fast test
    };

    try {
        const startResult = await campaignWorker.startWorker({
            job,
            client: mockClient,
            repository: repo,
            tokenManager: mockTokenManager,
            targetMemberIds: new Set(),
            discord: {
                addMemberToGuild: async () => {
                    // Wait for heartbeat renew to trigger
                    await renewCalled;

                    // Concurrently attempt to claim item while heartbeat is renewing
                    const claim = repo.claimNextPendingItem(testJobId);
                    concurrentClaimResult = claim; // should be null!

                    return { ok: true, status: 201 };
                }
            }
        });

        await startResult.workerPromise;

        assert.ok(initialLeaseUntil > 0, "initialLeaseUntil must be captured on claim");
        assert.ok(renewedLeaseUntil > initialLeaseUntil, "Heartbeat must extend leased_until");
        assert.strictEqual(concurrentClaimResult, null, "Concurrent worker must NOT be able to claim item while heartbeat lease is active");
    } finally {
        global.setInterval = origSetInterval;
        repo.renewItemLease = origRenew;
        repo.claimNextPendingItem = origClaim;
    }
});

test("P2 audit: handleJoinPanelCommand rejects when active job has INTERRUPTED status", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = "camp_interrupted_lock_" + Date.now();

    repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "INTERRUPTED",
        requestedAmount: 10,
        selectedAmount: 5
    });

    let replyData = null;
    const mockInteraction = {
        guild: { id: "123456789012345678" },
        user: { id: "123456789012345678" },
        channelId: "chan_active_interrupted",
        options: {
            getString: () => null
        },
        reply: async (data) => {
            replyData = data;
            return data;
        }
    };

    process.env.OWNER_ID = "123456789012345678";

    await handleJoinPanelCommand(mockInteraction, {});

    assert.ok(replyData, "Reply must be sent");
    assert.equal(replyData.flags, MessageFlags.Ephemeral);
    assert.match(replyData.content, /กำลังมีงานดึงสมาชิก.*INTERRUPTED/);
});

test("P2 audit: stopCurrentWorker aborts in-flight task via AbortSignal cleanly", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = "abort_test_" + Date.now();

    const job = repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 5,
        selectedAmount: 5
    });

    repo.createItems(testJobId, [{ userId: "u_abort", tokenField: "oauth" }]);

    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", {
                    id: "123456789012345678",
                    name: "Target Server",
                    members: { fetch: async () => new Map() }
                }]
            ])
        }
    };

    const mockTokenManager = {
        listAccessTokenCandidates: async () => ({ candidates: [], hasMore: false }),
        getAccessToken: async () => ({ accessToken: "valid_token" })
    };

    let signalObserved = null;
    let taskAborted = false;

    const startResult = await campaignWorker.startWorker({
        job,
        client: mockClient,
        repository: repo,
        tokenManager: mockTokenManager,
        targetMemberIds: new Set(),
        discord: {
            addMemberToGuild: async (_gId, _uId, _tok, opts) => {
                signalObserved = opts?.signal;
                assert.ok(signalObserved, "AbortSignal must be passed to addMemberToGuild");

                return new Promise((resolve, reject) => {
                    opts.signal.addEventListener("abort", () => {
                        taskAborted = true;
                        const err = new Error("The operation was aborted");
                        err.name = "AbortError";
                        reject(err);
                    });
                });
            }
        }
    });

    // Give worker microtasks to enter addMemberToGuild
    await new Promise(resolve => setTimeout(resolve, 50));

    // Call stopCurrentWorker while task is in flight
    campaignWorker.stopCurrentWorker();

    await startResult.workerPromise;

    assert.equal(taskAborted, true, "In-flight task must observe abort signal event");
    const updatedJob = repo.findJobById(testJobId);
    assert.equal(updatedJob.status, "INTERRUPTED", "Stopping worker must transition job to INTERRUPTED");
});

test("P2 audit: tokenManager.getAccessToken receives AbortSignal and stops worker cleanly without marking item failed", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = "tok_abort_test_" + Date.now();

    const job = repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 5,
        selectedAmount: 5
    });

    repo.createItems(testJobId, [{ userId: "u_tok_abort", tokenField: "oauth" }]);

    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", {
                    id: "123456789012345678",
                    name: "Target Server",
                    members: { fetch: async () => new Map() }
                }]
            ])
        }
    };

    let signalReceived = null;
    let tokenRetrievalAborted = false;

    const mockTokenManager = {
        listAccessTokenCandidates: async () => ({ candidates: [], hasMore: false }),
        getAccessToken: async (opts) => {
            signalReceived = opts?.signal;
            assert.ok(signalReceived, "tokenManager.getAccessToken must receive AbortSignal from worker");

            return new Promise((resolve) => {
                opts.signal.addEventListener("abort", () => {
                    tokenRetrievalAborted = true;
                    const err = new Error("The operation was aborted");
                    err.name = "AbortError";
                    resolve({ ok: false, code: "aborted", error: err });
                });
            });
        }
    };

    let apiCalled = false;

    const startResult = await campaignWorker.startWorker({
        job,
        client: mockClient,
        repository: repo,
        tokenManager: mockTokenManager,
        targetMemberIds: new Set(),
        discord: {
            addMemberToGuild: async () => {
                apiCalled = true;
                return { ok: true, status: 201 };
            }
        }
    });

    // Give worker microtasks to enter getAccessToken
    await new Promise(resolve => setTimeout(resolve, 50));

    // Call stopCurrentWorker while getAccessToken is in flight
    campaignWorker.stopCurrentWorker();

    await startResult.workerPromise;

    assert.equal(tokenRetrievalAborted, true, "In-flight getAccessToken must receive abort event on stop");
    assert.equal(apiCalled, false, "Discord API should not be called when token retrieval was aborted");

    // Item must NOT be marked as failed
    const item = repo.db.prepare("SELECT * FROM join_campaign_items WHERE campaign_id = ? AND user_id = ?").get(testJobId, "u_tok_abort");
    assert.notEqual(item.status, "failed", "Aborted token retrieval must NOT mark item as failed");

    const updatedJob = repo.findJobById(testJobId);
    assert.equal(updatedJob.status, "INTERRUPTED", "Worker must shut down with INTERRUPTED status");
});

test("P2 audit: oauthTokenManager.getAccessToken aborts without penalizing token with markRefreshFailure", async () => {
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const oauthTokenManager = require("../tokens/oauthTokenManager");
    const { encryptToken } = require("../verification/utils/crypto");
    const testUserId = "user_abort_guard_" + Date.now();
    const abortController = new AbortController();

    let updateCount = 0;
    const mockModel = {
        findOne: () => ({
            select: () => ({
                lean: async () => ({
                    _id: "mongo_doc_id",
                    discord: { userId: testUserId },
                    oauth: {
                        expiresAt: Date.now() - 10000, // Expired -> triggers refresh
                        encryptedRefreshToken: encryptToken("valid_refresh_secret"),
                        refreshFailCount: 0
                    }
                })
            })
        }),
        findById: () => ({
            select: () => ({
                lean: async () => ({
                    _id: "mongo_doc_id",
                    discord: { userId: testUserId },
                    oauth: {
                        expiresAt: Date.now() - 10000,
                        encryptedRefreshToken: encryptToken("valid_refresh_secret"),
                        refreshFailCount: 0
                    }
                })
            })
        }),
        updateOne: async () => {
            updateCount++;
            return { modifiedCount: 1 };
        }
    };

    const mockDiscord = {
        refreshToken: async (_tok, _uri, opts) => {
            assert.ok(opts?.signal, "discord.refreshToken must receive signal");
            return new Promise((_, reject) => {
                opts.signal.addEventListener("abort", () => {
                    const err = new Error("The operation was aborted");
                    err.name = "AbortError";
                    reject(err);
                });
            });
        }
    };

    // Run getAccessToken with signal
    const promise = oauthTokenManager.getAccessToken({
        userId: testUserId,
        model: mockModel,
        discord: mockDiscord,
        signal: abortController.signal
    });

    // Abort after small delay
    await new Promise(r => setTimeout(r, 20));
    abortController.abort();

    const res = await promise;

    assert.equal(res.ok, false);
    assert.equal(res.code, "aborted");
    assert.equal(updateCount, 0, "Aborted token refresh must NOT write failure or increment refreshFailCount in MongoDB");
});

test("P2 audit: withTokenRefreshLock unblocks immediately when signal aborts and releases lock gate", async () => {
    const oauthTokenManager = require("../tokens/oauthTokenManager");
    const testKey = "lock_test_" + Date.now();
    const controller = new AbortController();

    let releaseFirst;
    const firstAcquired = new Promise(resolve => { releaseFirst = resolve; });

    // First lock holder holds the lock
    const firstLockPromise = oauthTokenManager.withOAuthTokenStateLock(testKey, async () => {
        releaseFirst();
        await new Promise(resolve => setTimeout(resolve, 100));
        return "first_done";
    });

    await firstLockPromise;

    // Concurrently queue second lock with an abort signal
    let secondStarted = false;
    const secondController = new AbortController();
    secondController.abort(); // already aborted

    await assert.rejects(
        async () => {
            await oauthTokenManager.withOAuthTokenStateLock(testKey, async () => {
                secondStarted = true;
            }, secondController.signal);
        },
        /operation was aborted/i
    );

    assert.equal(secondStarted, false, "Aborted lock must not execute fn");

    // Third call should acquire lock immediately without deadlock
    const thirdResult = await oauthTokenManager.withOAuthTokenStateLock(testKey, async () => {
        return "third_success";
    });

    assert.equal(thirdResult, "third_success", "Subsequent lock call must succeed without deadlock");
});

test("P2 audit: discordAPI.refreshToken forwards AbortSignal and aborts in-flight network request", async () => {
    const discordApi = require("../verification/utils/discordAPI");
    const controller = new AbortController();

    controller.abort(); // Pre-aborted

    await assert.rejects(
        async () => {
            await discordApi.refreshToken("mock_refresh_token", "https://redirect.com", { signal: controller.signal });
        },
        /This operation was aborted/
    );
});

test("P1 regression: candidate cursor is checkpointed to last safely consumed candidate, preventing skip on crash", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = `crash_cursor_${Date.now()}`;

    const job = repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "RUNNING",
        requestedAmount: 150,
        selectedAmount: 150,
        joinedCount: 0
    });

    // 200 candidates available in MongoDB page (rec_001 .. rec_200)
    const allCandidates = Array.from({ length: 200 }, (_, i) => {
        const num = String(i + 1).padStart(3, "0");
        return {
            _id: `rec_${num}`,
            recordId: `rec_${num}`,
            userId: `user_${num}`,
            tokenField: "oauth"
        };
    });

    const queriedAfterIds = [];

    const mockTokenManager = {
        listAccessTokenCandidates: async ({ afterId, limit = 200 } = {}) => {
            queriedAfterIds.push(afterId || null);
            let filtered = allCandidates;
            if (afterId) {
                filtered = allCandidates.filter(c => c._id > afterId);
            }
            const candidates = filtered.slice(0, limit);
            const nextCursor = candidates.length > 0 ? candidates[candidates.length - 1]._id : null;
            return {
                candidates,
                nextCursor,
                hasMore: filtered.length > limit
            };
        },
        getAccessToken: async ({ userId, tokenField }) => {
            return { ok: true, accessToken: `mock_tok_${userId}` };
        }
    };

    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", { id: "123456789012345678", name: "Target" }]
            ])
        }
    };

    // First run: Worker loads first queue top-up (100 candidates from 200-candidate page)
    // Then immediately stop to simulate crash after consuming only the first 100 items.
    let addedCount = 0;
    const startResult = await campaignWorker.startWorker({
        job,
        client: mockClient,
        repository: repo,
        tokenManager: mockTokenManager,
        targetMemberIds: new Set(),
        config: { batchSize: 200, maxConcurrency: 2 },
        discord: {
            addMemberToGuild: async () => {
                addedCount++;
                if (addedCount === 5) {
                    // Simulate crash/interruption while worker has only consumed first batch of items
                    campaignWorker.stopCurrentWorker();
                }
                return { ok: true, status: 201 };
            }
        }
    });

    await startResult.workerPromise;

    // Verify SQLite state after crash:
    const jobAfterCrash = repo.findJobById(testJobId);
    assert.equal(jobAfterCrash.status, "INTERRUPTED", "Job must be marked INTERRUPTED on stop");

    // CRUCIAL P1 INVARIANT: candidateCursor must NOT be "rec_200" (end of Mongo page)!
    // It must strictly be "rec_100" (the last safely consumed candidate)!
    assert.equal(
        jobAfterCrash.candidateCursor,
        "rec_100",
        "candidate_cursor must be checkpointed only up to last consumed candidate (rec_100), NOT page end (rec_200)"
    );

    // Verify 100 items were enqueued in join_campaign_items (not 200)
    const itemsInDb = repo.db.prepare("SELECT count(*) as count FROM join_campaign_items WHERE campaign_id = ?").get(testJobId);
    assert.equal(itemsInDb.count, 100, "Initial top-up should have enqueued exactly 100 items");

    // NOW SIMULATE RESUME:
    // Update job status back to RUNNING as startup recovery would do
    repo.updateJob(testJobId, { status: "RUNNING" });
    const resumedJob = repo.findJobById(testJobId);

    // Start worker again on resumed job
    const resumeResult = await campaignWorker.startWorker({
        job: resumedJob,
        client: mockClient,
        repository: repo,
        tokenManager: mockTokenManager,
        targetMemberIds: new Set(),
        config: { batchSize: 200, maxConcurrency: 4 },
        discord: {
            addMemberToGuild: async () => {
                return { ok: true, status: 201 };
            }
        }
    });

    // Let resumed worker process remaining items and top-up candidates 101-200
    await resumeResult.workerPromise;

    // Verify that mockTokenManager was queried with afterId = 'rec_100' upon resume!
    assert.ok(
        queriedAfterIds.includes("rec_100"),
        "On resume, candidate query must start from 'rec_100' so candidates 101-200 are retrieved"
    );

    // Check all enqueued items: items 101-150 (up to requested amount 150) must exist in DB!
    const allEnqueued = repo.db.prepare("SELECT user_id FROM join_campaign_items WHERE campaign_id = ?").all(testJobId);
    const enqueuedUserSet = new Set(allEnqueued.map(r => r.user_id));

    assert.ok(enqueuedUserSet.has("user_101"), "user_101 must not be skipped!");
    assert.ok(enqueuedUserSet.has("user_102"), "user_102 must not be skipped!");
    assert.ok(enqueuedUserSet.has("user_150"), "user_150 must not be skipped!");

    const finalJob = repo.findJobById(testJobId);
    assert.equal(finalJob.status, "COMPLETED", "Resumed job should complete successfully");
    assert.equal(finalJob.joinedCount, 150, "Requested quota of 150 must be completely fulfilled");
});

test("P2 regression: strict tokenField validation rejects invalid values fail-closed", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = `strict_tok_${Date.now()}`;

    repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "STAGE",
        requestedAmount: 10,
        selectedAmount: 10
    });

    const badItems = [
        { userId: "bad_user_1", tokenField: "bearer" },
        { userId: "bad_user_2", tokenField: "" },
        { userId: "bad_user_3", tokenField: null },
        { userId: "bad_user_4" }, // missing tokenField
        { userId: "bad_user_5", tokenField: "adminOAuth" }, // adminOAuth is retired
        { userId: "good_user_1", tokenField: "oauth" }
    ];

    const inserted = repo.createItems(testJobId, badItems);
    assert.equal(inserted, 1, "Only items with strict oauth tokenField should be inserted");

    const inDb = repo.db.prepare("SELECT user_id, token_field FROM join_campaign_items WHERE campaign_id = ?").all(testJobId);
    assert.equal(inDb.length, 1);
    assert.deepEqual(inDb.map(r => r.user_id), ["good_user_1"]);
});

test("P2 regression: batchLogger sendFinalSummaryEmbed with INTERRUPTED status uses valid refresh emoji and never outputs undefined", async () => {
    const emojis = require("../features/joinCampaign/ui/emojis");
    const { sendFinalSummaryEmbed } = require("../features/joinCampaign/worker/batchLogger");
    const https = require("node:https");

    // Verify ui/emojis defines refresh
    assert.ok(emojis.refresh, "emojis.refresh must be defined");
    assert.equal(typeof emojis.refresh, "string");
    assert.notEqual(emojis.refresh, "undefined");

    let sentPayload = null;
    const origRequest = https.request;
    https.request = (url, options, callback) => {
        return {
            write: (data) => {
                try { sentPayload = JSON.parse(data); } catch (_) {}
            },
            end: () => {
                if (callback) {
                    callback({
                        statusCode: 204,
                        resume: () => {}
                    });
                }
            },
            on: () => {},
            destroy: () => {}
        };
    };

    try {
        await sendFinalSummaryEmbed({
            webhookUrl: "https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz_12345",
            mode: { label: "ทั้งระบบ -> ปลายทาง" },
            targetGuildName: "Target Server",
            targetGuildId: "123456789012345678",
            requestedQuota: 10,
            joinedCount: 5,
            alreadyCount: 0,
            failedCount: 0,
            processedCount: 5,
            durationMs: 1000,
            finalStatus: "INTERRUPTED"
        });

        assert.ok(sentPayload, "Webhook payload must be sent");
        const embed = sentPayload.embeds?.[0];
        assert.ok(embed, "Embed must be present");
        assert.ok(embed.title, "Title must be present");

        // Critical assertion: title must not contain 'undefined'
        assert.equal(embed.title.includes("undefined"), false, "Title must NOT contain 'undefined'");
        assert.ok(embed.title.includes("รายงานสถานะการดึงสมาชิก (หยุดชั่วคราวเพื่อรีสตาร์ต)"));
        assert.equal(embed.color, 0x5865F2, "Interrupted color must be blurple (0x5865F2)");
    } finally {
        https.request = origRequest;
    }
});

test("P1 Audit: runStartupRecovery automatically recovers hard-crashed orphaned RUNNING job", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = "rec_hardcrash_" + Date.now();

    // 1. Simulate hard crash: Job left with status 'RUNNING' in SQLite
    repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        targetGuildName: "Recovery Target Guild",
        status: "RUNNING",
        requestedAmount: 20,
        selectedAmount: 20,
        joinedCount: 5,
        alreadyCount: 0,
        failedCount: 0,
        processedCount: 5,
        recoveryCount: 0
    });

    // 2. Add an item leased in 'processing' status (as if worker was mid-flight during kill)
    repo.createItems(testJobId, [
        { userId: "midflight_user_1", tokenField: "oauth" },
        { userId: "midflight_user_2", tokenField: "oauth" }
    ]);
    const leasedItem = repo.claimNextPendingItem(testJobId, 60000);
    assert.ok(leasedItem, "Item must be claimed");
    assert.equal(leasedItem.status, "processing");

    const mockClient = {
        guilds: {
            cache: new Map([
                ["123456789012345678", {
                    id: "123456789012345678",
                    name: "Recovery Target Guild",
                    memberCount: 5,
                    members: { fetch: async () => new Map() }
                }]
            ])
        }
    };

    const mockTokenManager = {
        listAccessTokenCandidates: async () => ({ candidates: [], hasMore: false }),
        getAccessToken: async () => ({ accessToken: "test_token" })
    };

    // 3. Boot triggers runStartupRecovery
    const originalStartWorker = campaignWorker.startWorker;
    let resumedJob = null;
    campaignWorker.startWorker = async ({ job }) => {
        resumedJob = job;
        return { workerPromise: Promise.resolve() };
    };
    let recoveryResult;
    try {
        recoveryResult = await runStartupRecovery({
            client: mockClient,
            repository: repo,
            tokenManager: mockTokenManager
        });
    } finally {
        campaignWorker.startWorker = originalStartWorker;
    }

    assert.equal(recoveryResult.recovered, true, "Hard-crashed job must be recovered");
    assert.equal(recoveryResult.jobId, testJobId);
    assert.equal(resumedJob.id, testJobId, "Recovered job must be handed to the worker");

    // 4. Recovery count must have been incremented
    const updatedJob = repo.findJobById(testJobId);
    assert.equal(updatedJob.recoveryCount, 1, "recoveryCount must be incremented to 1");

    // 5. Leased items must have been released back to pending
    const pendingCount = repo.countPendingItems(testJobId, "pending");
    assert.equal(pendingCount, 2, "Both items (including mid-flight leased) must be reset to pending");

    // 6. Cleanup
    repo.markJobCompleted(testJobId);
});

test("P1 regression: startup recovery automatically resumes an INTERRUPTED campaign", async () => {
    const repo = database.repositories.joinCampaign;
    const testJobId = "rec_interrupted_" + Date.now();
    repo.createJob({
        id: testJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        status: "INTERRUPTED",
        requestedAmount: 10,
        selectedAmount: 10,
        joinedCount: 4,
        recoveryCount: 0
    });

    const originalStartWorker = campaignWorker.startWorker;
    let resumedJob = null;
    campaignWorker.startWorker = async ({ job }) => {
        resumedJob = job;
        return { workerPromise: Promise.resolve() };
    };

    try {
        const recoveryResult = await runStartupRecovery({ repository: repo });

        assert.equal(recoveryResult.recovered, true);
        assert.equal(recoveryResult.jobId, testJobId);
        assert.equal(resumedJob.id, testJobId);
        assert.equal(resumedJob.status, "RUNNING");

        const updatedJob = repo.findJobById(testJobId);
        assert.equal(updatedJob.status, "RUNNING");
        assert.equal(updatedJob.recoveryCount, 1);
    } finally {
        campaignWorker.startWorker = originalStartWorker;
        repo.markJobCompleted(testJobId);
    }
});

test("P1 Audit: runStartupRecovery cleanly expires orphaned STAGE job and unblocks new campaigns", async () => {
    const repo = database.repositories.joinCampaign;
    const stagedJobId = "stage_crash_" + Date.now();
    const testChannelId = "chan_stage_" + Date.now();

    // 1. Simulate process crash while a modal / preflight was staged
    repo.createJob({
        id: stagedJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        targetGuildName: "Stage Target",
        status: "STAGE",
        requestedAmount: 50,
        selectedAmount: 50,
        joinedCount: 0,
        startedByChannelId: testChannelId
    });

    repo.savePanel({
        channelId: testChannelId,
        messageId: "msg_stage_1",
        guildId: "123456789012345678",
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        activeJobId: stagedJobId,
        lastStatusSummary: "กำลังเตรียมการ..."
    });

    const mockClient = {
        channels: {
            fetch: async () => null
        }
    };

    // 2. Boot triggers runStartupRecovery
    const recoveryResult = await runStartupRecovery({
        client: mockClient,
        repository: repo
    });

    assert.equal(recoveryResult.recovered, false);
    assert.equal(recoveryResult.reason, "staged_job_expired", "STAGE job must be expired on startup");
    assert.equal(recoveryResult.jobId, stagedJobId);

    // 3. Staged job must be marked FAILED in SQLite
    const jobInDb = repo.findJobById(stagedJobId);
    assert.equal(jobInDb.status, "FAILED");
    assert.equal(jobInDb.lastError, "staged_job_expired");

    // 4. Panel activeJobId must be cleared
    const panel = repo.findPanelByChannelId(testChannelId);
    assert.equal(panel.activeJobId, null, "Panel activeJobId must be reset to null");

    // 5. Creating a new campaign must now succeed without ACTIVE_CAMPAIGN_EXISTS
    const newJobId = "new_job_after_stage_" + Date.now();
    const newJob = repo.createJob({
        id: newJobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        targetGuildName: "Stage Target",
        status: "RUNNING",
        requestedAmount: 10,
        selectedAmount: 10
    });
    assert.ok(newJob, "New campaign must be accepted after expired stage job cleanup");
    repo.markJobCompleted(newJobId);
});

test("P2 Audit: sanitizeUserFacingError handles Discord API 50001, 10004, and database error sanitization", () => {
    // Discord API error 50001 (Missing Access)
    const accessErr = sanitizeUserFacingError("DiscordAPIError[50001]: Missing Access");
    assert.match(accessErr, /บอทไม่มีสิทธิ์ที่จำเป็น/);

    // Discord API error 50013 (Missing Permissions)
    const permErr = sanitizeUserFacingError("DiscordAPIError[50013]: Missing Permissions");
    assert.match(permErr, /บอทไม่มีสิทธิ์ที่จำเป็น/);

    // Discord API error 10004 (Unknown Guild)
    const guildErr = sanitizeUserFacingError("DiscordAPIError[10004]: Unknown Guild");
    assert.match(guildErr, /ไม่พบเซิร์ฟเวอร์ปลายทาง/);

    // Technical stack trace leakage prevention
    const stackErr = sanitizeUserFacingError("Error: connect ECONNREFUSED 127.0.0.1:27017\n    at TCPConnectWrap.afterConnect");
    assert.equal(stackErr.includes("127.0.0.1"), false, "Must not leak internal IP addresses");
    assert.equal(stackErr.includes("TCPConnectWrap"), false, "Must not leak internal stack traces");
});

test("Join Campaign: handleJoinPanelCommand defers reply and transitions via editReply to prevent timeouts", async () => {
    const channelId = `defer_chan_${Date.now()}`;
    const messageId = `defer_msg_${Date.now()}`;
    let deferred = false;
    let editedPayload = null;

    process.env.OWNER_ID = "123456789012345678";

    const mockInteraction = {
        guild: { id: "123456789012345678" },
        guildId: "123456789012345678",
        channelId,
        user: { id: "123456789012345678" },
        options: { getString: () => null },
        channel: { messages: { delete: async () => {} } },
        deferred: false,
        reply: async () => ({ id: messageId }),
        deferReply: async () => {
            deferred = true;
            mockInteraction.deferred = true;
            return true;
        },
        editReply: async (payload) => {
            editedPayload = payload;
            return { id: messageId };
        }
    };

    const repo = database.repositories.joinCampaign;
    await handleJoinPanelCommand(mockInteraction, {});

    assert.equal(deferred, true, "Must defer reply to show thinking state");
    assert.ok(editedPayload, "Must transition via editReply");
    assert.ok(editedPayload.embeds?.length === 1);
    assert.equal(repo.findPanelByChannelId(channelId)?.messageId, messageId);
});

test("Join Campaign: error 30001 (user guild cap) and 30005 (roles cap) do not halt campaign as SERVER_FULL", async () => {
    const repo = database.repositories.joinCampaign;
    const jobId = `non_guild_full_${Date.now()}`;

    const job = repo.createJob({
        id: jobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        targetGuildName: "Target",
        status: "RUNNING",
        requestedAmount: 1,
        selectedAmount: 3
    });

    const tokenManager = {
        listAccessTokenCandidates: async () => ({
            candidates: [
                { userId: "u_30001", tokenField: "oauth" },
                { userId: "u_30005", tokenField: "oauth" },
                { userId: "u_ok", tokenField: "oauth" }
            ],
            hasMore: false
        }),
        getAccessToken: async () => ({ accessToken: "tok" })
    };

    const mockDiscord = {
        addMemberToGuild: async (_guildId, userId) => {
            if (userId === "u_30001") return { ok: false, status: 400, error: { code: 30001, message: "Maximum number of guilds reached (100)" } };
            if (userId === "u_30005") return { ok: false, status: 400, error: { code: 30005, message: "Maximum number of guild roles reached (250)" } };
            return { ok: true, status: 201 };
        }
    };

    const mockClient = {
        guilds: { cache: new Map([["123456789012345678", { id: "123456789012345678", name: "Target" }]]) }
    };

    await campaignWorker.startWorker({
        job,
        client: mockClient,
        repository: repo,
        tokenManager,
        discord: mockDiscord,
        targetMemberIds: new Set(),
        config: { maxConcurrency: 1, maxRateLimitRetries: 1 }
    });
    await campaignWorker.waitForCompletion();

    const finished = repo.findJobById(jobId);
    assert.equal(finished.status, "COMPLETED");
    assert.equal(finished.joinedCount, 1);
    assert.equal(finished.failedCount, 2);
});

test("Join Campaign: HTTP 401/50025 triggers one forceRefresh retry and succeeds with fresh token", async () => {
    const repo = database.repositories.joinCampaign;
    const jobId = `force_refresh_401_${Date.now()}`;

    const job = repo.createJob({
        id: jobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        targetGuildName: "Target",
        status: "RUNNING",
        requestedAmount: 1,
        selectedAmount: 1
    });

    const getTokenCalls = [];
    const tokenManager = {
        listAccessTokenCandidates: async () => ({
            candidates: [{ userId: "u_stale_401", tokenField: "oauth" }],
            hasMore: false
        }),
        getAccessToken: async ({ forceRefresh }) => {
            getTokenCalls.push(Boolean(forceRefresh));
            return { accessToken: forceRefresh ? "fresh_tok" : "stale_tok" };
        }
    };

    const mockDiscord = {
        addMemberToGuild: async (_guildId, _userId, accessToken) => {
            if (accessToken === "stale_tok") {
                return { ok: false, status: 401, error: { code: 50025, message: "Invalid OAuth2 access token" } };
            }
            return { ok: true, status: 201 };
        }
    };

    const mockClient = {
        guilds: { cache: new Map([["123456789012345678", { id: "123456789012345678", name: "Target" }]]) }
    };

    await campaignWorker.startWorker({
        job,
        client: mockClient,
        repository: repo,
        tokenManager,
        discord: mockDiscord,
        targetMemberIds: new Set(),
        config: { maxConcurrency: 1, maxRateLimitRetries: 1 }
    });
    await campaignWorker.waitForCompletion();

    const finished = repo.findJobById(jobId);
    assert.equal(finished.status, "COMPLETED");
    assert.equal(finished.joinedCount, 1);
    assert.deepEqual(getTokenCalls, [false, true]);
});

test("Join Campaign: confirmAndStartCampaign preserves stageId on transient snapshot error and blocks concurrent double-click", async () => {
    const repo = database.repositories.joinCampaign;
    let shouldFailFetch = true;
    const mockTargetGuild = {
        id: "123456789012345678",
        name: "Target Server",
        memberCount: 5,
        members: {
            me: { permissions: { has: () => true } },
            fetch: async () => {
                if (shouldFailFetch) throw new Error("transient gateway timeout");
                return new Map();
            }
        }
    };
    const mockClient = {
        guilds: {
            cache: new Map([["123456789012345678", mockTargetGuild]]),
            fetch: async () => mockTargetGuild
        }
    };
    const tokenManager = {
        listAccessTokenCandidates: async () => ({
            candidates: [{ userId: "u_confirm_retry", tokenField: "oauth" }],
            hasMore: false
        }),
        getAccessToken: async () => ({ accessToken: "tok" })
    };

    shouldFailFetch = false;
    const staged = await joinCampaignService.stageCampaign({
        client: mockClient,
        repository: repo,
        mode: modeRegistry.getMode("ALL_TO_TARGET"),
        baseConfig: { targetGuildId: "123456789012345678" },
        requestedAmount: 1,
        tokenManager
    });
    assert.equal(staged.ok, true);

    // Transient failure during confirm refresh should NOT consume stageId
    shouldFailFetch = true;
    const failConfirm = await joinCampaignService.confirmAndStartCampaign({
        stageId: staged.stageId,
        client: mockClient,
        repository: repo,
        tokenManager
    });
    assert.equal(failConfirm.ok, false);
    assert.equal(failConfirm.error.includes("หมดอายุ"), false);

    // Retry with same stageId now succeeds, and concurrent double-click is rejected
    shouldFailFetch = false;
    const [res1, res2] = await Promise.all([
        joinCampaignService.confirmAndStartCampaign({
            stageId: staged.stageId,
            client: mockClient,
            repository: repo,
            tokenManager,
            discord: { addMemberToGuild: async () => ({ ok: true, status: 201 }) }
        }),
        joinCampaignService.confirmAndStartCampaign({
            stageId: staged.stageId,
            client: mockClient,
            repository: repo,
            tokenManager,
            discord: { addMemberToGuild: async () => ({ ok: true, status: 201 }) }
        })
    ]);

    const okCount = [res1, res2].filter(r => r.ok).length;
    const rejectCount = [res1, res2].filter(r => !r.ok).length;
    assert.equal(okCount, 1);
    assert.equal(rejectCount, 1);
    await campaignWorker.waitForCompletion();
});

test("Join Campaign: runStartupRecovery catches post-resume worker rejection without unhandledRejection", async () => {
    const repo = database.repositories.joinCampaign;
    const jobId = `rec_post_fail_${Date.now()}`;
    repo.createJob({
        id: jobId,
        mode: "ALL_TO_TARGET",
        targetGuildId: "123456789012345678",
        targetGuildName: "Target",
        status: "INTERRUPTED",
        requestedAmount: 5,
        selectedAmount: 5
    });

    const mockTargetGuild = {
        id: "123456789012345678",
        name: "Target",
        memberCount: 1,
        members: { fetch: async () => new Map() }
    };
    const mockClient = {
        guilds: {
            cache: new Map([["123456789012345678", mockTargetGuild]]),
            fetch: async () => mockTargetGuild
        }
    };

    const brokenTokenManager = {
        listAccessTokenCandidates: async () => {
            throw new Error("mongo crashed mid-run");
        }
    };

    let unhandledTriggered = false;
    const onUnhandled = () => { unhandledTriggered = true; };
    process.on("unhandledRejection", onUnhandled);
    try {
        const res = await runStartupRecovery({
            client: mockClient,
            repository: repo,
            tokenManager: brokenTokenManager
        });
        assert.equal(res.recovered, true);
        await res.workerPromise.catch(() => {});
        await new Promise(r => setTimeout(r, 20));
        assert.equal(unhandledTriggered, false);
        assert.equal(repo.findJobById(jobId)?.status, "FAILED");
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("Join Campaign: panelBuilder shows prompt when unconfigured and status-matched emoji on lastStatusSummary", () => {
    const allMode = modeRegistry.getMode("ALL_TO_TARGET");
    const unconfiguredPayload = buildPanelPayload({
        mode: allMode,
        panelState: { mode: "ALL_TO_TARGET", targetGuildId: null }
    });
    const readyField = unconfiguredPayload.embeds[0].data.fields.find(f => f.name.includes("สมาชิกพร้อมดึงเข้า"));
    assert.equal(readyField.value, "รอระบุเซิร์ฟเวอร์ปลายทาง");

    const failedPayload = buildPanelPayload({
        mode: allMode,
        panelState: {
            mode: "ALL_TO_TARGET",
            targetGuildId: "123456789012345678",
            lastStatusSummary: "เกิดข้อผิดพลาด **0** คน"
        }
    });
    const statusField = failedPayload.embeds[0].data.fields.find(f => f.name.includes("สถานะล่าสุด"));
    assert.equal(statusField.name.includes("✅"), false);
});

test("Join Campaign: 2-layer flow transforms launcher panel into status panel on setup modal submit", async () => {
    const prevOwner = process.env.OWNER_ID;
    const ownerId = "123456789012345678";
    process.env.OWNER_ID = ownerId;
    const oauthTokenManager = require("../tokens/oauthTokenManager");
    const origListCandidates = oauthTokenManager.listAccessTokenCandidates;
    oauthTokenManager.listAccessTokenCandidates = async () => ({
        candidates: [{ userId: "cand_layer_1", tokenField: "oauth", scope: "identify guilds.join" }],
        hasMore: false,
        nextCursor: null
    });
    const repo = database.repositories.joinCampaign;
    const channelId = `two_layer_chan_${Date.now()}`;
    const messageId = `two_layer_msg_${Date.now()}`;
    const targetGuildId = "123456789012345678";
    const sourceGuildId = "987654321098765432";

    let currentMessagePayload = null;
    const mockTargetGuild = {
        id: targetGuildId,
        name: "Target Guild",
        memberCount: 2,
        members: {
            me: { permissions: { has: () => true } },
            fetch: async () => new Map()
        }
    };
    const mockClient = {
        channels: {
            fetch: async () => ({
                messages: {
                    fetch: async () => ({
                        edit: async (payload) => { currentMessagePayload = payload; }
                    })
                }
            })
        },
        guilds: {
            cache: new Map([[targetGuildId, mockTargetGuild]]),
            fetch: async (id) => (id === targetGuildId ? mockTargetGuild : null)
        }
    };

    try {
        // 1. /join-panel creates Layer 1 Launcher
        await handleJoinPanelCommand({
            guild: { id: targetGuildId },
            guildId: targetGuildId,
            channelId,
            user: { id: ownerId },
            channel: { messages: { delete: async () => {} } },
            deferred: false,
            deferReply: async function () { this.deferred = true; },
            editReply: async (payload) => {
                currentMessagePayload = payload;
                return { id: messageId };
            }
        }, mockClient);

        assert.equal(currentMessagePayload.components.length, 2);
        assert.equal(currentMessagePayload.components[1].components[0].data.label, "เริ่มตั้งค่าการดึงคน");
        assert.match(currentMessagePayload.embeds[0].data.title, /Phomueangtai จัดการดึงสมาชิกเข้าเซิร์ฟเวอร์/);

        // 2. Select GUILD_TO_GUILD in dropdown updates Layer 1 without modal
        await handleJoinCampaignInteraction({
            customId: PANEL_IDS.SELECT_MODE,
            user: { id: ownerId },
            channelId,
            guildId: targetGuildId,
            values: ["GUILD_TO_GUILD"],
            message: { id: messageId },
            isStringSelectMenu: () => true,
            isButton: () => false,
            isModalSubmit: () => false,
            update: async (payload) => { currentMessagePayload = payload; }
        }, mockClient);

        assert.equal(repo.findPanelByChannelId(channelId)?.mode, "GUILD_TO_GUILD");

        // 3. Click setup button opens GUILD_TO_GUILD modal (2 fields)
        let shownModal = null;
        await handleJoinCampaignInteraction({
            customId: PANEL_IDS.BTN_SETUP,
            user: { id: ownerId },
            channelId,
            guildId: targetGuildId,
            isStringSelectMenu: () => false,
            isButton: () => true,
            isModalSubmit: () => false,
            showModal: async (modal) => { shownModal = modal; }
        }, mockClient);

        assert.ok(shownModal);
        assert.equal(shownModal.data.custom_id, `${CUSTOM_IDS.MODAL_SETUP_PREFIX}GUILD_TO_GUILD`);
        assert.equal(shownModal.components.length, 2);

        // 4. Submit setup modal transforms same message into Layer 2 Status Panel
        await handleJoinCampaignInteraction({
            customId: `${CUSTOM_IDS.MODAL_SETUP_PREFIX}GUILD_TO_GUILD`,
            user: { id: ownerId },
            channelId,
            guildId: targetGuildId,
            isStringSelectMenu: () => false,
            isButton: () => false,
            isModalSubmit: () => true,
            deferReply: async () => {},
            editReply: async () => {},
            fields: {
                getTextInputValue: (id) => (id === CUSTOM_IDS.FIELD_SOURCE ? sourceGuildId : targetGuildId)
            }
        }, mockClient);

        assert.equal(currentMessagePayload.embeds[0].data.title, "<:check_pmt:1553835205553553599> ข้อมูลและควบคุมการดึงสมาชิก");
        assert.equal(currentMessagePayload.embeds[0].data.description, undefined);
        assert.equal(currentMessagePayload.embeds[0].data.image?.url, "attachment://join-panel-banner.gif");
        assert.equal(currentMessagePayload.components.length, 1);
        assert.equal(currentMessagePayload.components[0].components[0].data.custom_id, PANEL_IDS.BTN_START);
    } finally {
        oauthTokenManager.listAccessTokenCandidates = origListCandidates;
        repo.deletePanelByChannelId(channelId);
        if (prevOwner !== undefined) process.env.OWNER_ID = prevOwner;
        else delete process.env.OWNER_ID;
    }
});

test("Join Campaign: Worker classifies HTTP 204 as already_member rather than joined", async () => {
    const repo = database.repositories.joinCampaign;
    const oauthTokenManager = require("../tokens/oauthTokenManager");
    const origListCandidates = oauthTokenManager.listAccessTokenCandidates;
    const origGetAccessToken = oauthTokenManager.getAccessToken;

    const jobId = `job_204_${Date.now()}`;
    const targetGuildId = "123456789012345678";

    oauthTokenManager.listAccessTokenCandidates = async () => ({
        candidates: [
            { userId: "u_existing_204", tokenField: "oauth", scope: "identify guilds.join", recordId: "rec_1" },
            { userId: "u_new_201", tokenField: "oauth", scope: "identify guilds.join", recordId: "rec_2" }
        ],
        hasMore: false,
        nextCursor: "rec_2"
    });
    oauthTokenManager.getAccessToken = async ({ userId }) => ({
        ok: true,
        accessToken: `tok_${userId}`
    });

    const mockDiscord = {
        addMemberToGuild: async (_guildId, userId) => {
            if (userId === "u_existing_204") {
                return { ok: true, status: 204 };
            }
            return { ok: true, status: 201 };
        }
    };
    const mockClient = {
        channels: { fetch: async () => null },
        guilds: {
            cache: new Map([[targetGuildId, { id: targetGuildId, name: "Target Guild" }]]),
            fetch: async () => ({ id: targetGuildId, name: "Target Guild" })
        }
    };

    try {
        const job = repo.createJob({
            id: jobId,
            mode: "ALL_TO_TARGET",
            targetGuildId,
            targetGuildName: "Target Guild",
            status: "RUNNING",
            requestedAmount: 1,
            selectedAmount: 2
        });

        const { workerPromise } = await campaignWorker.startWorker({
            job,
            client: mockClient,
            repository: repo,
            discord: mockDiscord,
            targetMemberIds: new Set()
        });
        await workerPromise;

        const finished = repo.findJobById(jobId);
        assert.equal(finished.status, "COMPLETED");
        assert.equal(finished.joinedCount, 1);
        assert.equal(finished.alreadyCount, 1);
        assert.equal(finished.failedCount, 0);
    } finally {
        oauthTokenManager.listAccessTokenCandidates = origListCandidates;
        oauthTokenManager.getAccessToken = origGetAccessToken;
    }
});

test("Join Campaign: Preflight accepts formatted amounts and falls back to REST member list", async () => {
    const oauthTokenManager = require("../tokens/oauthTokenManager");
    const origListCandidates = oauthTokenManager.listAccessTokenCandidates;
    oauthTokenManager.listAccessTokenCandidates = async () => ({
        candidates: Array.from({ length: 5 }, (_, i) => ({
            userId: `u_fmt_${i}`,
            tokenField: "oauth",
            scope: "identify guilds.join",
            recordId: `rec_fmt_${i}`
        })),
        hasMore: false,
        nextCursor: null
    });

    const targetGuildId = "123456789012345678";
    const mockGuild = {
        id: targetGuildId,
        name: "REST Fallback Guild",
        memberCount: 25,
        members: {
            me: { permissions: { has: () => true } },
            fetch: async () => { throw new Error("Gateway member chunk timeout"); },
            list: async () => new Map([["u_fmt_0", { id: "u_fmt_0" }]])
        }
    };
    const mockClient = {
        guilds: {
            cache: new Map([[targetGuildId, mockGuild]]),
            fetch: async () => mockGuild
        }
    };

    try {
        const res = await runPreflight({
            client: mockClient,
            mode: modeRegistry.getMode("ALL_TO_TARGET"),
            baseConfig: { targetGuildId },
            requestedAmount: "1,000"
        });
        assert.equal(res.ok, true);
        assert.equal(res.readyCount, 4);
        assert.equal(res.requestedQuota, 1000);
    } finally {
        oauthTokenManager.listAccessTokenCandidates = origListCandidates;
    }
});

test("Join Campaign: commandHandler falls back when AttachFiles fails and setup infers mode from message", async () => {
    const repo = database.repositories.joinCampaign;
    const ownerId = "999000111222333444";
    const prevOwner = process.env.OWNER_ID;
    process.env.OWNER_ID = ownerId;
    const channelId = `fallback_chan_${Date.now()}`;
    let sentPayload = null;

    try {
        // 1. AttachFiles 50013 fallback in commandHandler
        await handleJoinPanelCommand({
            guild: { id: "123456789012345678" },
            guildId: "123456789012345678",
            channelId,
            user: { id: ownerId },
            channel: { messages: { delete: async () => {} } },
            deferred: false,
            deferReply: async function () { this.deferred = true; },
            editReply: async (payload) => {
                if (payload.files?.length) {
                    const err = new Error("Missing Permissions");
                    err.code = 50013;
                    throw err;
                }
                sentPayload = payload;
                return { id: "msg_fallback_1" };
            }
        });
        assert.ok(sentPayload);
        assert.equal(sentPayload.files, undefined);
        assert.equal(sentPayload.components.length, 2);

        // 2. If panel record is missing from DB, _handleSetupButton infers GUILD_TO_GUILD from message components
        repo.deletePanelByChannelId(channelId);
        const launcherG2G = buildLauncherPanelPayload({ mode: modeRegistry.getMode("GUILD_TO_GUILD") });
        let shownModal = null;
        await handleJoinCampaignInteraction({
            customId: PANEL_IDS.BTN_SETUP,
            user: { id: ownerId },
            channelId,
            guildId: "123456789012345678",
            message: { id: "msg_fallback_1", components: launcherG2G.components },
            isStringSelectMenu: () => false,
            isButton: () => true,
            isModalSubmit: () => false,
            showModal: async (modal) => { shownModal = modal; }
        }, {});
        assert.ok(shownModal);
        assert.equal(shownModal.data.custom_id, `${CUSTOM_IDS.MODAL_SETUP_PREFIX}GUILD_TO_GUILD`);
        assert.equal(shownModal.components.length, 2);
    } finally {
        repo.deletePanelByChannelId(channelId);
        if (prevOwner !== undefined) process.env.OWNER_ID = prevOwner;
        else delete process.env.OWNER_ID;
    }
});

test("Join Campaign: commands.cleanupGuild removes join_campaign_panels for departed guild", async () => {
    const repo = database.repositories.joinCampaign;
    const commands = require("../commands");
    const sessionManager = require("../voiceWorker/sessionManager");
    const voiceAdmin = require("../features/voiceAdmin");

    const origDeleteOne = sessionManager.PanelStateModel.deleteOne;
    const origClearVoiceAdmin = voiceAdmin.clearGuildData;
    sessionManager.PanelStateModel.deleteOne = async () => ({ deletedCount: 0 });
    voiceAdmin.clearGuildData = async () => {};

    const departedGuildId = `departed_guild_${Date.now()}`;
    const activeGuildId = `active_guild_${Date.now()}`;

    try {
        repo.savePanel({
            messageId: `msg_dep_${Date.now()}`,
            channelId: "chan_dep_1",
            guildId: departedGuildId,
            mode: "ALL_TO_TARGET"
        });
        repo.savePanel({
            messageId: `msg_act_${Date.now()}`,
            channelId: "chan_act_1",
            guildId: activeGuildId,
            mode: "ALL_TO_TARGET"
        });

        await commands.cleanupGuild(departedGuildId);
        assert.equal(repo.findPanelByChannelId("chan_dep_1"), null, "Departed guild panels should be removed");
        assert.ok(repo.findPanelByChannelId("chan_act_1"), "Other guild panels must be preserved");
    } finally {
        sessionManager.PanelStateModel.deleteOne = origDeleteOne;
        voiceAdmin.clearGuildData = origClearVoiceAdmin;
        repo.deletePanelsByGuildId(departedGuildId);
        repo.deletePanelsByGuildId(activeGuildId);
    }
});

test("Join Campaign: Worker coordinates Bot REST 429 backoff and quarantine with tokenCoordinator", async () => {
    const repo = database.repositories.joinCampaign;
    const oauthTokenManager = require("../tokens/oauthTokenManager");
    const { TokenCoordinator } = require("../tokens/tokenCoordinator");
    const origListCandidates = oauthTokenManager.listAccessTokenCandidates;
    const origGetAccessToken = oauthTokenManager.getAccessToken;

    const coordinator = new TokenCoordinator();
    const botToken = "mock-bot-rest-token-xyz";
    const targetGuildId = "123456789012345678";
    const mockClient = {
        channels: { fetch: async () => null },
        guilds: {
            cache: new Map([[targetGuildId, { id: targetGuildId, name: "Target Guild" }]]),
            fetch: async () => ({ id: targetGuildId, name: "Target Guild" })
        }
    };

    try {
        // 1. Worker emits 429 backoff to tokenCoordinator and honors pre-existing backoff
        oauthTokenManager.listAccessTokenCandidates = async () => ({
            candidates: [{ userId: "u_rl_1", tokenField: "oauth", scope: "identify guilds.join", recordId: "rec_rl_1" }],
            hasMore: false,
            nextCursor: "rec_rl_1"
        });
        oauthTokenManager.getAccessToken = async () => ({ ok: true, accessToken: "oauth_tok_1" });

        let attempts = 0;
        let sawSharedBackoff = false;
        let observedTokenType = "unknown";
        const rateLimitEvents = [];
        coordinator.on("token:rate_limited", (evt) => rateLimitEvents.push(evt));

        // Pre-seed a short backoff from another subsystem before worker starts
        coordinator.applyTokenBackoff(botToken, 320, { subsystem: "dmBroadcast", reason: "429_test" });
        const startAt = Date.now();

        const mockDiscord429 = {
            getBotToken: () => botToken,
            addMemberToGuild: async () => {
                observedTokenType = coordinator.getTokenType(botToken);
                attempts++;
                if (attempts === 1) {
                    sawSharedBackoff = Date.now() - startAt >= 280;
                    return {
                        ok: false,
                        status: 429,
                        retryAfter: 300,
                        headers: { get: (k) => (k === "x-ratelimit-scope" ? "global" : null) },
                        error: { retry_after: 0.3, global: true }
                    };
                }
                return { ok: true, status: 201 };
            }
        };

        const job1 = repo.createJob({
            id: `job_coord_429_${Date.now()}`,
            mode: "ALL_TO_TARGET",
            targetGuildId,
            targetGuildName: "Target Guild",
            status: "RUNNING",
            requestedAmount: 1,
            selectedAmount: 1
        });

        const { workerPromise: wp1 } = await campaignWorker.startWorker({
            job: job1,
            client: mockClient,
            repository: repo,
            discord: mockDiscord429,
            tokenCoordinator: coordinator,
            targetMemberIds: new Set()
        });
        await wp1;

        const done1 = repo.findJobById(job1.id);
        assert.equal(done1.status, "COMPLETED");
        assert.equal(sawSharedBackoff, true, "Worker must honor pre-existing tokenCoordinator backoff");
        assert.equal(observedTokenType, "bot");
        assert.equal(coordinator.hasActivity(botToken, "joinCampaign"), false, "Activity must be released on completion");
        assert.ok(rateLimitEvents.some(e => e.subsystem === "joinCampaign" && e.reason === "429_global_rate_limit"));

        // 2. Quarantined bot token halts worker cleanly as FAILED
        coordinator.quarantineToken(botToken, "Bot token 401 unauthorized");
        const job2 = repo.createJob({
            id: `job_coord_quar_${Date.now()}`,
            mode: "ALL_TO_TARGET",
            targetGuildId,
            targetGuildName: "Target Guild",
            status: "RUNNING",
            requestedAmount: 1,
            selectedAmount: 1
        });
        const { workerPromise: wp2 } = await campaignWorker.startWorker({
            job: job2,
            client: mockClient,
            repository: repo,
            discord: mockDiscord429,
            tokenCoordinator: coordinator,
            targetMemberIds: new Set()
        });
        await wp2;

        const done2 = repo.findJobById(job2.id);
        assert.equal(done2.status, "FAILED");
        assert.match(done2.lastError || "", /กักกัน/);
    } finally {
        coordinator.reset();
        oauthTokenManager.listAccessTokenCandidates = origListCandidates;
        oauthTokenManager.getAccessToken = origGetAccessToken;
    }
});

test("Join Campaign: Codex P1 / CodeRabbit #3/#4/#5 — bot 401/50014 isolation, backoff wait before retry, refill race guard, and banner fallback", async () => {
    const repo = database.repositories.joinCampaign;
    const coordinator = require("../tokens/tokenCoordinator");
    const oauthTokenManager = require("../tokens/oauthTokenManager");
    const origListCandidates = oauthTokenManager.listAccessTokenCandidates;
    const origGetAccessToken = oauthTokenManager.getAccessToken;
    const origInterval = global.setInterval;
    coordinator.reset();

    try {
        // 1. CodeRabbit #3: Launcher fallback with allowAttachmentReference: false omits attachment:// image, while edit preserves it
        const modeAll = modeRegistry.getMode("ALL_TO_TARGET");
        const fallbackLauncher = buildLauncherPanelPayload({
            mode: modeAll,
            includeFiles: false,
            allowAttachmentReference: false
        });
        assert.equal(fallbackLauncher.files, undefined);
        assert.notEqual(fallbackLauncher.embeds[0].data.image?.url, "attachment://join-panel-banner.gif");

        const editPanel = buildPanelPayload({
            mode: modeAll,
            panelState: { mode: "ALL_TO_TARGET", targetGuildId: "123456789012345678" },
            includeFiles: false
        });
        assert.equal(editPanel.embeds[0].data.image?.url, "attachment://join-panel-banner.gif");

        // 2. Codex P1: Bot-auth 401 (code 0/50014) must NOT force-refresh candidate OAuth token and halts worker as FAILED
        const botToken = "bot-auth-fail-tok-1";
        let forceRefreshCalled = 0;
        oauthTokenManager.listAccessTokenCandidates = async () => ({
            candidates: [
                { userId: "u_bot_401_1", tokenField: "oauth" },
                { userId: "u_bot_401_2", tokenField: "oauth" }
            ],
            hasMore: false
        });
        oauthTokenManager.getAccessToken = async ({ forceRefresh }) => {
            if (forceRefresh) forceRefreshCalled += 1;
            return { accessToken: "valid_user_oauth_tok" };
        };

        const jobBotAuth = repo.createJob({
            id: `job_bot_auth_${Date.now()}`,
            mode: "ALL_TO_TARGET",
            targetGuildId: "123456789012345678",
            targetGuildName: "Target Guild",
            status: "RUNNING",
            requestedAmount: 2,
            selectedAmount: 2
        });

        await campaignWorker.startWorker({
            job: jobBotAuth,
            client: { guilds: { cache: new Map([["123456789012345678", { id: "123456789012345678", name: "Target Guild" }]]) } },
            repository: repo,
            discord: {
                getBotToken: () => botToken,
                addMemberToGuild: async () => ({ ok: false, status: 401, error: { code: 50014, message: "Invalid authentication token" } })
            },
            tokenCoordinator: coordinator,
            targetMemberIds: new Set(),
            config: { maxConcurrency: 1 }
        });
        await campaignWorker.waitForCompletion();

        const finishedBotAuth = repo.findJobById(jobBotAuth.id);
        assert.equal(forceRefreshCalled, 0, "Bot auth failure must never force-refresh candidate OAuth tokens");
        assert.equal(finishedBotAuth.status, "FAILED");
        assert.equal(coordinator.isQuarantined(botToken), true, "Invalid bot token must be quarantined in coordinator");
        coordinator.reset();

        // 3. CodeRabbit #4: Forced-refresh retry after 50025 awaits backoff set while token refresh was pending
        const backoffToken = "bot-refresh-backoff-tok";
        let retrySentAt = 0;
        let backoffUntil = 0;
        oauthTokenManager.listAccessTokenCandidates = async () => ({
            candidates: [{ userId: "u_refresh_wait", tokenField: "oauth" }],
            hasMore: false
        });
        oauthTokenManager.getAccessToken = async ({ forceRefresh }) => {
            if (forceRefresh) {
                coordinator.applyTokenBackoff(backoffToken, 160, { subsystem: "test", reason: "429_rate_limit" });
                backoffUntil = Number(coordinator.getTokenBackoffState(backoffToken)?.backoffUntil || 0);
                return { accessToken: "fresh_after_backoff" };
            }
            return { accessToken: "stale_before_refresh" };
        };

        const jobRetryBackoff = repo.createJob({
            id: `job_retry_bo_${Date.now()}`,
            mode: "ALL_TO_TARGET",
            targetGuildId: "123456789012345678",
            targetGuildName: "Target Guild",
            status: "RUNNING",
            requestedAmount: 1,
            selectedAmount: 1
        });
        await campaignWorker.startWorker({
            job: jobRetryBackoff,
            client: { guilds: { cache: new Map([["123456789012345678", { id: "123456789012345678", name: "Target Guild" }]]) } },
            repository: repo,
            discord: {
                getBotToken: () => backoffToken,
                addMemberToGuild: async (_g, _u, tok) => {
                    if (tok === "stale_before_refresh") {
                        return { ok: false, status: 401, error: { code: 50025, message: "Invalid OAuth2 access token" } };
                    }
                    retrySentAt = Date.now();
                    return { ok: true, status: 201 };
                }
            },
            tokenCoordinator: coordinator,
            targetMemberIds: new Set(),
            config: { maxConcurrency: 1 }
        });
        await campaignWorker.waitForCompletion();
        assert.ok(backoffUntil > 0, "Expected coordinator backoffUntil deadline to be captured");
        assert.ok(retrySentAt >= backoffUntil, `Forced-refresh retry sent at ${retrySentAt} before backoffUntil ${backoffUntil}`);
        coordinator.reset();

        // 4. CodeRabbit #5: Completing quota while _refillCandidateQueue awaits stream overlaps active join and finishes COMPLETED
        let refillGateResolve;
        const refillGate = new Promise(resolve => { refillGateResolve = resolve; });
        let refillStartedResolve;
        const refillStarted = new Promise(resolve => { refillStartedResolve = resolve; });
        let join61GateResolve;
        const join61Gate = new Promise(resolve => { join61GateResolve = resolve; });
        let join61StartedResolve;
        const join61Started = new Promise(resolve => { join61StartedResolve = resolve; });
        let workerPromise = null;

        try {
            let refillCalls = 0;
            let refill2Resolved = false;
            const initialPageCandidates = Array.from({ length: 100 }, (_, idx) => ({
                _id: `c${idx + 1}`,
                recordId: `c${idx + 1}`,
                userId: `u_quota_${idx + 1}`,
                tokenField: "oauth"
            }));
            const jobRaceGuard = repo.createJob({
                id: `job_race_guard_${Date.now()}`,
                mode: "ALL_TO_TARGET",
                targetGuildId: "123456789012345678",
                targetGuildName: "Target Guild",
                status: "RUNNING",
                requestedAmount: 61,
                selectedAmount: 100
            });
            oauthTokenManager.listAccessTokenCandidates = async ({ afterId } = {}) => {
                refillCalls += 1;
                if (!afterId && refillCalls === 1) {
                    return {
                        candidates: initialPageCandidates,
                        hasMore: true,
                        nextCursor: "c100"
                    };
                }
                refillStartedResolve();
                await refillGate;
                refill2Resolved = true;
                return { candidates: [], hasMore: false };
            };
            oauthTokenManager.getAccessToken = async () => ({ accessToken: "ok_tok" });

            ({ workerPromise } = await campaignWorker.startWorker({
                job: jobRaceGuard,
                client: { guilds: { cache: new Map([["123456789012345678", { id: "123456789012345678", name: "Target Guild" }]]) } },
                repository: repo,
                discord: {
                    addMemberToGuild: async (_guildId, userId) => {
                        if (userId === "u_quota_61") {
                            join61StartedResolve();
                            await join61Gate;
                        }
                        return { ok: true, status: 201 };
                    }
                },
                tokenCoordinator: coordinator,
                targetMemberIds: new Set(),
                config: { maxConcurrency: 1, progressEvery: 1000 }
            }));

            const earlyWorkerExit = workerPromise.then(
                () => { throw new Error("Worker completed before join61Started and refillStarted were entered"); },
                (err) => { throw err; }
            );
            await Promise.race([
                Promise.all([join61Started, refillStarted]),
                earlyWorkerExit,
                new Promise((_, rej) => setTimeout(() => rej(new Error("Timed out waiting for join61Started and refillStarted")), 1500))
            ]);
            assert.equal(refillCalls, 2, "Second refill must start while active join 61 is in flight");
            assert.equal(refill2Resolved, false, "Second refill must remain open before join 61 completes");

            join61GateResolve();
            const deadlineMs = Date.now() + 1000;
            while ((repo.findJobById(jobRaceGuard.id)?.joinedCount || 0) < 61 && Date.now() < deadlineMs) {
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            assert.equal(repo.findJobById(jobRaceGuard.id)?.joinedCount, 61, "Active join must reach quota while refill is open");
            assert.equal(refill2Resolved, false, "Refill must still overlap quota completion before gate release");
            const overlapVerified = true;

            refillGateResolve();
            await Promise.race([
                workerPromise,
                new Promise((_, rej) => setTimeout(() => rej(new Error("Worker hung on Promise.race([])")), 1500))
            ]);
            assert.equal(overlapVerified, true);
            assert.equal(repo.findJobById(jobRaceGuard.id)?.status, "COMPLETED");
        } finally {
            join61GateResolve?.();
            refillGateResolve?.();
            if (workerPromise) {
                await Promise.race([
                    workerPromise.catch(() => {}),
                    new Promise(resolve => setTimeout(resolve, 1500))
                ]);
            }
        }
    } finally {
        global.setInterval = origInterval;
        coordinator.reset();
        oauthTokenManager.listAccessTokenCandidates = origListCandidates;
        oauthTokenManager.getAccessToken = origGetAccessToken;
    }
});

test("Join Campaign: Coverage & Sonar edge paths across batchLogger, modes, cleanupGuild, commandHandler, and service", async () => {
    const https = require("node:https");
    const { EventEmitter } = require("node:events");
    const batchLogger = require("../features/joinCampaign/worker/batchLogger");
    const commands = require("../commands");
    const { handleJoinPanelCommand } = require("../features/joinCampaign/handlers/commandHandler");
    const sessionManager = require("../voiceWorker/sessionManager");
    const voiceAdmin = require("../features/voiceAdmin");
    const webhooks = require("../core/webhooks");
    const oauthTokenManager = require("../tokens/oauthTokenManager");
    const repo = database.repositories.joinCampaign;

    const origHttpsRequest = https.request;
    const origSendWebhookEvent = webhooks.sendWebhookEvent;
    const origDeletePanels = repo.deletePanelsByGuildId;
    const origDeleteOne = sessionManager.PanelStateModel.deleteOne;
    const origClearVoice = voiceAdmin.clearGuildData;
    const origListCandidates = oauthTokenManager.listAccessTokenCandidates;
    const origGetAccessToken = oauthTokenManager.getAccessToken;
    const prevOwner = process.env.OWNER_ID;

    let sentWebhookBody = null;
    const webhookAlerts = [];
    https.request = (_url, _opts, cb) => {
        const req = new EventEmitter();
        req.write = (chunk) => { sentWebhookBody = String(chunk); };
        req.destroy = () => {};
        req.end = () => {
            const res = new EventEmitter();
            res.statusCode = 204;
            res.resume = () => {};
            process.nextTick(() => cb(res));
        };
        return req;
    };
    webhooks.sendWebhookEvent = async (evt) => {
        webhookAlerts.push(evt);
        return true;
    };

    try {
        // 1. batchLogger.sendBatchLog bounds mentions to <=1500 chars & dispatchSystemicAlert sends CRITICAL event
        const manyItems = Array.from({ length: 120 }, (_, i) => ({ userId: `100000000000000${String(i).padStart(3, "0")}` }));
        await batchLogger.sendBatchLog({
            webhookUrl: "https://discord.com/api/webhooks/123456789012345678/valid_token_abc",
            mode: modeRegistry.getMode("ALL_TO_TARGET"),
            batchNumber: 1,
            items: manyItems,
            joinedCount: 120,
            alreadyCount: 0,
            failedCount: 0,
            targetGuildName: "Target"
        });
        assert.ok(sentWebhookBody && sentWebhookBody.length < 2000);
        await batchLogger.sendBatchLog({ webhookUrl: "invalid-url", batchNumber: 2, items: manyItems, joinedCount: 0, alreadyCount: 0, failedCount: 0 });
        batchLogger.dispatchSystemicAlert({ code: "join_campaign.test_alert", title: "Test Alert", description: "desc", details: { id: "j1" } });
        assert.equal(webhookAlerts.length, 1);

        // 2. guildToGuildMode.formatPanelFields handles pending target count (readyCount=null with targetGuildId)
        const g2gFields = modeRegistry.getMode("GUILD_TO_GUILD").formatPanelFields({
            panelState: { sourceGuildId: "111222333444555666", targetGuildId: "999888777666555444" },
            readyCount: null
        });
        assert.equal(g2gFields.find(f => f.name.includes("พร้อมดึง"))?.value, "กำลังตรวจสอบ...");

        // 3. commands.cleanupGuild handles empty guildId and DB delete failure gracefully
        sessionManager.PanelStateModel.deleteOne = async () => ({ deletedCount: 0 });
        voiceAdmin.clearGuildData = async () => {};
        await commands.cleanupGuild("");
        repo.deletePanelsByGuildId = () => { throw new Error("unexpected sqlite failure"); };
        await commands.cleanupGuild("guild_cleanup_err");
        repo.deletePanelsByGuildId = origDeletePanels;

        // 4. commandHandler validation (no guild, non-owner, fetchReply path, non-50013 rethrow)
        const appConfig = require("../config.json");
        const ownerId = appConfig.system?.ownerId || "661415152146710558";
        process.env.OWNER_ID = ownerId;
        let replyErr = null;
        await handleJoinPanelCommand({
            guild: null,
            user: { id: ownerId },
            reply: async (p) => { replyErr = p; }
        });
        assert.match(replyErr.content, /ช่องแชทของเซิร์ฟเวอร์/);

        await handleJoinPanelCommand({
            guild: { id: "g1" },
            user: { id: "not_owner_xyz" },
            reply: async (p) => { replyErr = p; }
        });
        assert.match(replyErr.content, /เจ้าของบอท/);

        const nonPermChannelId = `chan_cmd_${Date.now()}`;
        let fetchedReply = false;
        await handleJoinPanelCommand({
            guild: { id: "123456789012345678" },
            channelId: nonPermChannelId,
            channel: { messages: { delete: async () => {} } },
            user: { id: ownerId },
            deferred: false,
            replied: false,
            deferReply: async () => {},
            reply: async () => {},
            fetchReply: async () => { fetchedReply = true; return { id: `msg_fetch_${Date.now()}` }; }
        });
        assert.equal(fetchedReply, true);
        repo.deletePanelByChannelId(nonPermChannelId);

        await assert.rejects(
            () => handleJoinPanelCommand({
                guild: { id: "123456789012345678" },
                channelId: "chan_err_rethrow",
                channel: { messages: { delete: async () => {} } },
                user: { id: ownerId },
                deferred: true,
                deferReply: async () => {},
                editReply: async () => { throw Object.assign(new Error("Unknown Channel"), { code: 10003 }); }
            }),
            /Unknown Channel/
        );

        // 5. confirmAndStartCampaign readyCount=0 returns retryable=false, and candidate missing-token finishes cleanly via _handleNoClaimedItem
        const mockGuild = {
            id: "123456789012345678",
            name: "Target",
            memberCount: 1,
            members: { me: { permissions: { has: () => true } }, fetch: async () => new Map() }
        };
        const mockClient = { guilds: { cache: new Map([[mockGuild.id, mockGuild]]), fetch: async () => mockGuild } };
        let emptyStageCandidates = false;
        oauthTokenManager.listAccessTokenCandidates = async () => ({
            candidates: emptyStageCandidates ? [] : [{ userId: "u_zero_later", tokenField: "oauth" }],
            hasMore: false
        });
        const stageZero = await joinCampaignService.stageCampaign({
            client: mockClient,
            repository: repo,
            mode: modeRegistry.getMode("ALL_TO_TARGET"),
            baseConfig: { targetGuildId: mockGuild.id },
            requestedAmount: 1,
            tokenManager: oauthTokenManager
        });
        assert.equal(stageZero.ok, true);
        emptyStageCandidates = true;
        const zeroRes = await joinCampaignService.confirmAndStartCampaign({
            stageId: stageZero.stageId,
            client: mockClient,
            repository: repo,
            tokenManager: oauthTokenManager
        });
        assert.equal(zeroRes.ok, false);
        assert.equal(zeroRes.retryable, false);

        // Candidate unavailable token hits _executeCandidateJoinWorkflow !tokenRes.ok & _handleNoClaimedItem exhausted path
        oauthTokenManager.listAccessTokenCandidates = async () => ({
            candidates: [{ userId: "u_missing_tok", tokenField: "oauth" }],
            hasMore: false
        });
        oauthTokenManager.getAccessToken = async () => ({ ok: false, error: "token_revoked" });
        const jobUnavailable = repo.createJob({
            id: `job_unavail_${Date.now()}`,
            mode: "ALL_TO_TARGET",
            targetGuildId: mockGuild.id,
            targetGuildName: "Target",
            status: "RUNNING",
            requestedAmount: 1,
            selectedAmount: 1
        });
        await campaignWorker.startWorker({
            job: jobUnavailable,
            client: mockClient,
            repository: repo,
            tokenManager: oauthTokenManager,
            discord: { addMemberToGuild: async () => ({ ok: true, status: 201 }) },
            targetMemberIds: new Set(),
            config: { maxConcurrency: 1 }
        });
        await campaignWorker.waitForCompletion();
        assert.equal(repo.findJobById(jobUnavailable.id)?.status, "FAILED");
    } finally {
        https.request = origHttpsRequest;
        webhooks.sendWebhookEvent = origSendWebhookEvent;
        repo.deletePanelsByGuildId = origDeletePanels;
        sessionManager.PanelStateModel.deleteOne = origDeleteOne;
        voiceAdmin.clearGuildData = origClearVoice;
        oauthTokenManager.listAccessTokenCandidates = origListCandidates;
        oauthTokenManager.getAccessToken = origGetAccessToken;
        if (prevOwner !== undefined) process.env.OWNER_ID = prevOwner;
        else delete process.env.OWNER_ID;
    }
});

test("Join Campaign: Worker publishes 429 backoff past maxRateLimitRetries, rechecks backoff before first add, and honors live quarantine", async () => {
    const repo = database.repositories.joinCampaign;
    const coordinator = require("../tokens/tokenCoordinator");
    const oauthTokenManager = require("../tokens/oauthTokenManager");
    const { awaitSharedBotBackoff } = require("../features/joinCampaign/worker/coordinatorBridge");
    const origListCandidates = oauthTokenManager.listAccessTokenCandidates;
    const origGetAccessToken = oauthTokenManager.getAccessToken;
    coordinator.reset();

    try {
        // 1. 429 beyond maxRateLimitRetries still updates ctx.backoffUntil and publishes to coordinator
        const terminalRlToken = "bot-terminal-429-tok";
        const ctx = { consecutiveSuccesses: 2, currentConcurrency: 4, backoffUntil: 0 };
        const rateLimitRetries = new Map([["u_rl_cap", 1]]);
        const outcomes = [];
        await campaignWorker._handleRateLimitResponse({
            res: { status: 429, retryAfter: 30000, error: { retry_after: 30 } },
            userId: "u_rl_cap",
            ctx,
            config: { maxRateLimitRetries: 1 },
            minConcurrency: 1,
            rateLimitRetries,
            recordItemOutcome: async (entry) => outcomes.push(entry),
            tokenCoordinator: coordinator,
            botToken: terminalRlToken
        });
        assert.equal(outcomes[0]?.status, "failed");
        assert.equal(outcomes[0]?.error, "rate_limit_retries_exceeded");
        assert.ok(ctx.backoffUntil >= Date.now() + 25000, "ctx.backoffUntil must be set even when candidate fails on max retries");
        const coordState = coordinator.getTokenBackoffState(terminalRlToken);
        assert.ok(coordState.remainingMs >= 25000, `Coordinator backoff must be published on terminal 429, got ${coordState.remainingMs}ms`);
        coordinator.reset();

        // 2. First _performGuildAdd rechecks shared backoff set while OAuth token lookup was pending
        const firstAddToken = "bot-first-add-backoff-tok";
        let firstAddSentAt = 0;
        let firstBackoffUntil = 0;
        oauthTokenManager.listAccessTokenCandidates = async () => ({
            candidates: [{ userId: "u_first_bo", tokenField: "oauth" }],
            hasMore: false
        });
        oauthTokenManager.getAccessToken = async () => {
            coordinator.applyTokenBackoff(firstAddToken, 150, { subsystem: "test", reason: "429_rate_limit" });
            firstBackoffUntil = Number(coordinator.getTokenBackoffState(firstAddToken)?.backoffUntil || 0);
            return { accessToken: "oauth_first_tok" };
        };
        const jobFirstBackoff = repo.createJob({
            id: `job_first_bo_${Date.now()}`,
            mode: "ALL_TO_TARGET",
            targetGuildId: "123456789012345678",
            targetGuildName: "Target Guild",
            status: "RUNNING",
            requestedAmount: 1,
            selectedAmount: 1
        });
        await campaignWorker.startWorker({
            job: jobFirstBackoff,
            client: { guilds: { cache: new Map([["123456789012345678", { id: "123456789012345678", name: "Target Guild" }]]) } },
            repository: repo,
            discord: {
                getBotToken: () => firstAddToken,
                addMemberToGuild: async () => {
                    firstAddSentAt = Date.now();
                    return { ok: true, status: 201 };
                }
            },
            tokenCoordinator: coordinator,
            targetMemberIds: new Set(),
            config: { maxConcurrency: 1, progressEvery: 1000 }
        });
        await campaignWorker.waitForCompletion();
        assert.ok(firstBackoffUntil > 0);
        assert.ok(firstAddSentAt >= firstBackoffUntil, `First guild add sent at ${firstAddSentAt} before backoffUntil ${firstBackoffUntil}`);
        coordinator.reset();

        // 3. awaitSharedBotBackoff stops when coordinator quarantines bot token mid-wait
        const qToken = "bot-live-quarantine-tok";
        const qCtx = { isBotQuarantined: false, isGuildFull: false, backoffUntil: Date.now() + 80 };
        setTimeout(() => {
            coordinator.quarantineToken(qToken, "quarantined_by_other_subsystem");
        }, 15);
        const stoppedByQuarantine = await awaitSharedBotBackoff({
            ctx: qCtx,
            tokenCoordinator: coordinator,
            botToken: qToken,
            sleepFn: (ms) => new Promise(resolve => setTimeout(resolve, ms)),
            isStoppingFn: () => false
        });
        assert.equal(stoppedByQuarantine, true);
        assert.equal(qCtx.isBotQuarantined, true);
    } finally {
        coordinator.reset();
        oauthTokenManager.listAccessTokenCandidates = origListCandidates;
        oauthTokenManager.getAccessToken = origGetAccessToken;
    }
});




