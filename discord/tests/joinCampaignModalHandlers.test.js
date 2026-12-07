"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");

const testDir = path.join(os.tmpdir(), "temp-jc-modal-test-" + Date.now());
fs.mkdirSync(testDir, { recursive: true });
const testDbPath = path.join(testDir, "test.sqlite");
process.env.SQLITE_DB_PATH = testDbPath;

const { runMigrations } = require("../../database/sqlite/migrations/migrationRunner");
const { openDatabase, closeDatabase } = require("../../database/sqlite/connection");
const testDb = openDatabase({ path: testDbPath });
runMigrations(testDb);

const { CUSTOM_IDS } = require("../features/joinCampaign/ui/modals");
const { IDS: PANEL_IDS } = require("../features/joinCampaign/ui/panelBuilder");
const { IDS: CONFIRM_IDS } = require("../features/joinCampaign/ui/confirmationBuilder");
const { isJoinCampaignInteraction, handleJoinCampaignInteraction } = require("../features/joinCampaign/handlers/interactionRouter");
const { handleModalSubmit } = require("../features/joinCampaign/handlers/modalSubmitHandler");
const joinCampaignService = require("../features/joinCampaign/services/joinCampaignService");
const campaignWorker = require("../features/joinCampaign/worker/campaignWorker");
const oauthTokenManager = require("../tokens/oauthTokenManager");
const database = require("../../database/index");
const config = require("../config.json");

const originalListCandidates = oauthTokenManager.listAccessTokenCandidates;
const originalGetAccessToken = oauthTokenManager.getAccessToken;

test.before(() => {
    oauthTokenManager.listAccessTokenCandidates = async () => ({
        candidates: [{ userId: "100", tokenField: "oauth", scope: "identify guilds.join" }],
        hasMore: false,
        nextCursor: null
    });
    oauthTokenManager.getAccessToken = async () => ({
        ok: false,
        code: "token_unavailable"
    });
});

test.after(() => {
    oauthTokenManager.listAccessTokenCandidates = originalListCandidates;
    oauthTokenManager.getAccessToken = originalGetAccessToken;
    closeDatabase();
    delete process.env.SQLITE_DB_PATH;
    try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
});

test("Join Campaign: Interaction Router and Modal Submit Handlers Suite", async (t) => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const ownerId = config.system?.ownerId || "123456789012345678";

    function createMockInteraction(overrides = {}) {
        return {
            customId: "",
            channelId: "chan_jc_1",
            guildId: "guild_jc_1",
            user: { id: ownerId },
            replied: false,
            deferred: false,
            deferredUpdate: false,
            replyPayload: null,
            deferOptions: null,
            modalShown: null,
            updatePayload: null,
            editReplyPayload: null,
            fields: {
                getTextInputValue: () => ""
            },
            isStringSelectMenu: () => false,
            isButton: () => false,
            isModalSubmit: () => false,
            async reply(payload) {
                this.replied = true;
                this.replyPayload = payload;
            },
            async deferReply(opts) {
                this.deferred = true;
                this.deferOptions = opts;
            },
            async deferUpdate() {
                this.deferred = true;
                this.deferredUpdate = true;
            },
            async editReply(payload) {
                this.editReplyPayload = payload;
            },
            async showModal(modal) {
                this.modalShown = modal;
            },
            async update(payload) {
                this.updatePayload = payload;
            },
            ...overrides
        };
    }

    async function waitForEditEntry(handlerPromise, entryPromise, label, timeoutMs = 1500) {
        let handlerSettled = false;
        let handlerErr = null;
        const settledSignal = handlerPromise.then(
            () => { handlerSettled = true; return "settled"; },
            (err) => { handlerSettled = true; handlerErr = err; return "settled"; }
        );
        const outcome = await Promise.race([
            entryPromise.then(() => "entered"),
            settledSignal,
            new Promise((_, rej) => setTimeout(() => rej(new Error(`Timed out waiting for ${label}`)), timeoutMs))
        ]);
        if (handlerErr) throw handlerErr;
        if (outcome !== "entered" || handlerSettled) {
            throw new Error(`${label} settled before entering editReply`);
        }
    }

    await t.test("1. isJoinCampaignInteraction matches valid customIds", () => {
        assert.equal(isJoinCampaignInteraction({ customId: "other_button" }), false);
        assert.equal(isJoinCampaignInteraction({ customId: PANEL_IDS.SELECT_MODE }), true);
        assert.equal(isJoinCampaignInteraction({ customId: PANEL_IDS.BTN_SETUP }), true);
        assert.equal(isJoinCampaignInteraction({ customId: PANEL_IDS.BTN_START }), true);
        assert.equal(isJoinCampaignInteraction({ customId: `${CONFIRM_IDS.BTN_CONFIRM_PREFIX}stage_1` }), true);
        assert.equal(isJoinCampaignInteraction({ customId: `${CUSTOM_IDS.MODAL_SETUP_PREFIX}all_to_target` }), true);
        assert.equal(isJoinCampaignInteraction({ customId: CUSTOM_IDS.MODAL_START }), true);
    });

    await t.test("2. Non-owner interaction is rejected with ephemeral error", async () => {
        const interaction = createMockInteraction({
            customId: PANEL_IDS.BTN_START,
            user: { id: "not_the_owner" },
            isButton: () => true
        });

        const handled = await handleJoinCampaignInteraction(interaction, {});
        assert.equal(handled, true);
        assert.ok(interaction.replied);
        assert.match(interaction.replyPayload.content, /เจ้าของบอท/);
    });

    await t.test("3. Mode select updates launcher panel and setup button opens mode-specific modal", async () => {
        const repo = database.repositories.joinCampaign;
        repo.savePanel({
            messageId: "msg_launcher_1",
            channelId: "chan_jc_1",
            guildId: "guild_jc_1",
            mode: "ALL_TO_TARGET"
        });

        const interactionSelect = createMockInteraction({
            customId: PANEL_IDS.SELECT_MODE,
            values: ["GUILD_TO_GUILD"],
            message: { id: "msg_launcher_1" },
            isStringSelectMenu: () => true
        });

        const handledSelect = await handleJoinCampaignInteraction(interactionSelect, {});
        assert.equal(handledSelect, true);
        assert.equal(interactionSelect.modalShown, null);
        assert.ok(interactionSelect.updatePayload);
        assert.equal(repo.findPanelByChannelId("chan_jc_1")?.mode, "GUILD_TO_GUILD");

        const interactionSetup = createMockInteraction({
            customId: PANEL_IDS.BTN_SETUP,
            isButton: () => true
        });
        const handledSetup = await handleJoinCampaignInteraction(interactionSetup, {});
        assert.equal(handledSetup, true);
        assert.ok(interactionSetup.modalShown);
        assert.equal(interactionSetup.modalShown.data.custom_id, `${CUSTOM_IDS.MODAL_SETUP_PREFIX}GUILD_TO_GUILD`);
        assert.equal(interactionSetup.modalShown.components.length, 2);
    });

    await t.test("4. Start button interaction handling", async () => {
        // When already running
        campaignWorker._activeWorkerPromise = Promise.resolve();
        const interactionRunning = createMockInteraction({
            customId: PANEL_IDS.BTN_START,
            isButton: () => true
        });
        await handleJoinCampaignInteraction(interactionRunning, {});
        assert.ok(interactionRunning.replied);
        assert.match(interactionRunning.replyPayload.content, /กำลังทำงานอยู่/);
        campaignWorker._activeWorkerPromise = null;

        // When panel has no targetGuildId, shows setup modal
        const interactionNoTarget = createMockInteraction({
            customId: PANEL_IDS.BTN_START,
            isButton: () => true
        });
        await handleJoinCampaignInteraction(interactionNoTarget, {});
        assert.ok(interactionNoTarget.modalShown);

        // When panel has targetGuildId, shows start options modal
        const repo = database.repositories.joinCampaign;
        repo.savePanel({
            channelId: interactionNoTarget.channelId,
            guildId: "guild_jc_1",
            mode: "all_to_target",
            targetGuildId: "999888777666555444"
        });

        const interactionReady = createMockInteraction({
            customId: PANEL_IDS.BTN_START,
            isButton: () => true
        });
        await handleJoinCampaignInteraction(interactionReady, {});
        assert.ok(interactionReady.modalShown);
    });

    await t.test("5. Confirm button interaction handling (success and failure)", async () => {
        const mockTargetGuild = {
            id: "999888777666555444",
            name: "Target Server",
            memberCount: 10,
            members: {
                me: { permissions: { has: () => true } },
                fetch: async () => new Map()
            }
        };

        const mockClient = {
            channels: { fetch: async () => null },
            guilds: {
                cache: new Map([["999888777666555444", mockTargetGuild]]),
                fetch: async () => mockTargetGuild
            }
        };

        // Failure case (must call deferUpdate before responding via editReply and clear stale embeds)
        const interactionFail = createMockInteraction({
            customId: `${CONFIRM_IDS.BTN_CONFIRM_PREFIX}missing_stage_id`,
            isButton: () => true
        });
        await handleJoinCampaignInteraction(interactionFail, mockClient);
        assert.equal(interactionFail.deferredUpdate, true);
        assert.ok(interactionFail.editReplyPayload);
        assert.deepEqual(interactionFail.editReplyPayload.embeds, []);
        assert.deepEqual(interactionFail.editReplyPayload.components, []);
        assert.match(interactionFail.editReplyPayload.content, /ไม่สามารถเริ่มงานได้/);

        // Success case using service.stageCampaign
        const { getMode } = require("../features/joinCampaign/modes/modeRegistry");
        const stageRes = await joinCampaignService.stageCampaign({
            client: mockClient,
            repository: database.repositories.joinCampaign,
            mode: getMode("all_to_target"),
            baseConfig: { targetGuildId: "999888777666555444" },
            requestedAmount: 5,
            startedByUserId: ownerId,
            channelId: "chan_jc_1"
        });
        assert.equal(stageRes.ok, true);

        const interactionSuccess = createMockInteraction({
            customId: `${CONFIRM_IDS.BTN_CONFIRM_PREFIX}${stageRes.stageId}`,
            isButton: () => true
        });
        await handleJoinCampaignInteraction(interactionSuccess, mockClient);
        assert.equal(interactionSuccess.deferredUpdate, true);
        assert.ok(interactionSuccess.editReplyPayload);
        assert.match(interactionSuccess.editReplyPayload.content, /เริ่มดึงสมาชิก/);
        await campaignWorker.waitForCompletion();

        // Start button must also block when SQLite has an INTERRUPTED job while worker is idle
        const interruptedJobId = `job_interrupted_${Date.now()}`;
        database.repositories.joinCampaign.createJob({
            id: interruptedJobId,
            mode: "ALL_TO_TARGET",
            targetGuildId: "999888777666555444",
            status: "INTERRUPTED",
            requestedAmount: 5,
            selectedAmount: 5
        });
        const interactionInterrupted = createMockInteraction({
            customId: PANEL_IDS.BTN_START,
            isButton: () => true
        });
        await handleJoinCampaignInteraction(interactionInterrupted, mockClient);
        assert.ok(interactionInterrupted.replied);
        assert.match(interactionInterrupted.replyPayload.content, /กำลังทำงานอยู่/);
        database.repositories.joinCampaign.db.prepare("DELETE FROM join_campaign_jobs WHERE id = ?").run(interruptedJobId);
    });

    await t.test("6. handleModalSubmit: Setup modal submit handling", async () => {
        let editedMessage = null;
        const mockTargetGuild = {
            id: "999888777666555444",
            name: "Target Server",
            memberCount: 10,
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
                            edit: async (payload) => { editedMessage = payload; }
                        })
                    }
                })
            },
            guilds: {
                cache: new Map([["999888777666555444", mockTargetGuild]]),
                fetch: async () => mockTargetGuild
            }
        };

        // Validation failure (invalid guild id)
        const interactionBadGuild = createMockInteraction({
            customId: `${CUSTOM_IDS.MODAL_SETUP_PREFIX}all_to_target`,
            isModalSubmit: () => true,
            fields: {
                getTextInputValue: (field) => field === CUSTOM_IDS.FIELD_TARGET ? "invalid_guild" : ""
            }
        });
        await handleModalSubmit(interactionBadGuild, mockClient);
        assert.ok(interactionBadGuild.deferred);
        assert.match(interactionBadGuild.editReplyPayload.content, /ไม่สามารถตั้งค่าได้/);

        // Validation success
        const interactionGood = createMockInteraction({
            customId: `${CUSTOM_IDS.MODAL_SETUP_PREFIX}all_to_target`,
            isModalSubmit: () => true,
            message: { id: "msg_panel_1" },
            fields: {
                getTextInputValue: (field) => field === CUSTOM_IDS.FIELD_TARGET ? "999888777666555444" : ""
            }
        });
        await handleModalSubmit(interactionGood, mockClient);
        assert.ok(interactionGood.editReplyPayload);
        assert.match(interactionGood.editReplyPayload.content, /บันทึกการตั้งค่าเรียบร้อยแล้ว/);
        assert.ok(editedMessage);
    });

    await t.test("7. handleModalSubmit: Start modal submit handling", async () => {
        // No panel configured
        const interactionNoPanel = createMockInteraction({
            customId: CUSTOM_IDS.MODAL_START,
            channelId: "unconfigured_channel_99",
            isModalSubmit: () => true
        });
        await handleModalSubmit(interactionNoPanel, {});
        assert.ok(interactionNoPanel.replied);
        assert.match(interactionNoPanel.replyPayload.content, /กำหนดเซิร์ฟเวอร์ก่อนเริ่ม/);

        // Panel configured - staging execution
        const repo = database.repositories.joinCampaign;
        repo.savePanel({
            channelId: "chan_jc_1",
            guildId: "guild_jc_1",
            mode: "all_to_target",
            targetGuildId: "999888777666555444"
        });

        const mockTargetGuild = {
            id: "999888777666555444",
            name: "Target Server",
            memberCount: 10,
            members: {
                me: { permissions: { has: () => true } },
                fetch: async () => new Map()
            }
        };

        const mockClient = {
            guilds: {
                cache: new Map([["999888777666555444", mockTargetGuild]]),
                fetch: async () => mockTargetGuild
            }
        };

        const interactionStart = createMockInteraction({
            customId: CUSTOM_IDS.MODAL_START,
            channelId: "chan_jc_1",
            isModalSubmit: () => true,
            fields: {
                getTextInputValue: (field) => field === CUSTOM_IDS.FIELD_AMOUNT ? "10" : ""
            }
        });

        await handleModalSubmit(interactionStart, mockClient);
        assert.ok(interactionStart.deferred);
        assert.ok(interactionStart.editReplyPayload);
    });

    await t.test("9. joinCampaignService getStatus and getRecentCampaigns format dashboard objects", () => {
        // Null repository
        const emptyStatus = joinCampaignService.getStatus(null);
        assert.equal(emptyStatus.isRunning, false);
        assert.equal(emptyStatus.active, null);

        const mockJob = {
            id: "job_active_1",
            mode: "all_to_target",
            targetGuildId: "123456789012345678",
            targetGuildName: "Target Guild",
            sourceGuildId: "234567890123456789",
            sourceGuildName: "Source Guild",
            status: "RUNNING",
            requestedAmount: 50,
            joinedCount: 10,
            alreadyCount: 5,
            failedCount: 1,
            processedCount: 16,
            retryCount: 2,
            currentConcurrency: 3,
            currentThroughput: 1.5,
            createdAt: Date.now() - 60000,
            completedAt: null
        };

        const mockRepo = {
            findActiveRunningJob: () => mockJob,
            listRecentJobs: () => [mockJob],
            getMetrics: () => ({
                totalJobs: 1,
                totalCampaigns: 1,
                totalJoined: 10,
                totalProcessed: 16,
                totalFailed: 1,
                successRatePercent: 90
            })
        };

        const status = joinCampaignService.getStatus(mockRepo);
        assert.equal(status.isRunning, true);
        assert.ok(status.active);
        assert.equal(status.active.id, "job_active_1");
        assert.equal(status.active.status, "running");
        assert.equal(status.active.joinedCount, 10);
        assert.equal(status.active.alreadyCount, 5);
        assert.equal(status.active.failedCount, 1);
        assert.equal(status.active.requestedAmount, 50);
        assert.equal(status.last, null);
        assert.equal(status.lastCompletedJob, null);

        // INTERRUPTED job must not leak into last / lastCompletedJob
        const interruptedRepo = {
            findActiveRunningJob: () => ({ ...mockJob, status: "INTERRUPTED" }),
            listRecentJobs: () => [{ ...mockJob, status: "INTERRUPTED" }],
            getMetrics: mockRepo.getMetrics
        };
        const interruptedStatus = joinCampaignService.getStatus(interruptedRepo);
        assert.equal(interruptedStatus.active.status, "interrupted");
        assert.equal(interruptedStatus.last, null);
        assert.equal(interruptedStatus.lastCompletedJob, null);

        const recent = joinCampaignService.getHistory(mockRepo);
        assert.equal(recent.length, 1);
        assert.equal(recent[0].id, "job_active_1");
        assert.equal(recent[0].joinedCount, 10);
    });

    await t.test("10. joinCampaignService getMetrics handles null and repository delegation", () => {
        const emptyMetrics = joinCampaignService.getMetrics(null);
        assert.deepEqual(emptyMetrics, {
            totalJobs: 0,
            totalCampaigns: 0,
            totalJoined: 0,
            totalProcessed: 0,
            totalFailed: 0,
            successRatePercent: 0
        });

        const mockRepo = {
            getMetrics: () => ({
                totalJobs: 5,
                totalCampaigns: 5,
                totalJoined: 100,
                totalProcessed: 120,
                totalFailed: 20,
                successRatePercent: 83.3
            })
        };

        const metrics = joinCampaignService.getMetrics(mockRepo);
        assert.equal(metrics.totalJobs, 5);
        assert.equal(metrics.totalJoined, 100);
        assert.equal(metrics.successRatePercent, 83.3);
    });

    await t.test("11. CodeRabbit #1 & #2: retryable confirm preserves button and modal submit never saves deleted panel row", async () => {
        const repo = database.repositories.joinCampaign;
        const channelId = `chan_stale_${Date.now()}`;
        repo.savePanel({
            messageId: "msg_M2_current",
            channelId,
            guildId: "guild_jc_1",
            mode: "ALL_TO_TARGET"
        });

        let syncedMessageId = null;
        const mockTargetGuild = {
            id: "999888777666555444",
            name: "Target Server",
            memberCount: 5,
            members: {
                me: { permissions: { has: () => true } },
                fetch: async () => new Map()
            }
        };
        const mockClient = {
            channels: {
                fetch: async () => ({
                    messages: {
                        fetch: async (msgId) => {
                            syncedMessageId = msgId;
                            return { edit: async () => {} };
                        }
                    }
                })
            },
            guilds: {
                cache: new Map([["999888777666555444", mockTargetGuild]]),
                fetch: async () => mockTargetGuild
            }
        };

        // Modal originated from older deleted M1 must update M2 and never create a row for M1
        const modalFromDeletedM1 = createMockInteraction({
            customId: `${CUSTOM_IDS.MODAL_SETUP_PREFIX}ALL_TO_TARGET`,
            channelId,
            message: { id: "msg_M1_deleted" },
            isModalSubmit: () => true,
            fields: {
                getTextInputValue: (field) => field === CUSTOM_IDS.FIELD_TARGET ? "999888777666555444" : ""
            }
        });
        await handleModalSubmit(modalFromDeletedM1, mockClient);
        assert.equal(syncedMessageId, "msg_M2_current");
        assert.equal(repo.findPanelByMessageId("msg_M1_deleted"), null);
        assert.equal(repo.findPanelByChannelId(channelId)?.messageId, "msg_M2_current");

        // CodeRabbit #1: Transient refresh failure on confirm preserves confirm button for retry
        let failFetch = false;
        mockTargetGuild.members.fetch = async () => {
            if (failFetch) throw new Error("temporary fetch timeout");
            return new Map();
        };
        const { getMode } = require("../features/joinCampaign/modes/modeRegistry");
        const stageRes = await joinCampaignService.stageCampaign({
            client: mockClient,
            repository: repo,
            mode: getMode("ALL_TO_TARGET"),
            baseConfig: { targetGuildId: "999888777666555444" },
            requestedAmount: 1,
            startedByUserId: ownerId,
            channelId
        });
        assert.equal(stageRes.ok, true);

        failFetch = true;
        const confirmFailRetryable = createMockInteraction({
            customId: `${CONFIRM_IDS.BTN_CONFIRM_PREFIX}${stageRes.stageId}`,
            channelId,
            isButton: () => true
        });
        await handleJoinCampaignInteraction(confirmFailRetryable, mockClient);
        assert.equal(confirmFailRetryable.editReplyPayload.components.length, 1, "Retryable failure must preserve confirm button");
        assert.equal(
            confirmFailRetryable.editReplyPayload.components[0].components[0].data.custom_id,
            `${CONFIRM_IDS.BTN_CONFIRM_PREFIX}${stageRes.stageId}`
        );

        // Retry with same preserved button succeeds once network recovers
        failFetch = false;
        const confirmRetrySuccess = createMockInteraction({
            customId: `${CONFIRM_IDS.BTN_CONFIRM_PREFIX}${stageRes.stageId}`,
            channelId,
            isButton: () => true
        });
        await handleJoinCampaignInteraction(confirmRetrySuccess, mockClient);
        assert.match(confirmRetrySuccess.editReplyPayload.content, /เริ่มดึงสมาชิก/);
        await campaignWorker.waitForCompletion();
    });

    await t.test("12. CodeRabbit & Codex guards: late retryable confirm never restores button, stale mode select rejected, and banner-free fallback preserved", async () => {
        const repo = database.repositories.joinCampaign;
        const channelId = `chan_guard_${Date.now()}`;
        const { getMode } = require("../features/joinCampaign/modes/modeRegistry");

        // 1. Stale mode select on old M1 while M2 is active in SQLite is rejected cleanly
        repo.savePanel({
            messageId: "msg_M2_active",
            channelId,
            guildId: "guild_jc_1",
            mode: "ALL_TO_TARGET"
        });
        const staleSelect = createMockInteraction({
            customId: PANEL_IDS.SELECT_MODE,
            channelId,
            values: ["GUILD_TO_GUILD"],
            message: { id: "msg_M1_stale", attachments: [] },
            isStringSelectMenu: () => true
        });
        await handleJoinCampaignInteraction(staleSelect, {});
        assert.equal(staleSelect.replied, true);
        assert.equal(staleSelect.updatePayload, null);
        assert.equal(repo.findPanelByChannelId(channelId)?.mode, "ALL_TO_TARGET");
        assert.equal(repo.findPanelByMessageId("msg_M1_stale"), null);

        // 2. Attachment-free fallback preserved on mode select and setup modal sync, while banner attachment is kept when present
        const noBannerSelect = createMockInteraction({
            customId: PANEL_IDS.SELECT_MODE,
            channelId,
            values: ["GUILD_TO_GUILD"],
            message: { id: "msg_M2_active", attachments: [] },
            isStringSelectMenu: () => true
        });
        await handleJoinCampaignInteraction(noBannerSelect, {});
        assert.ok(noBannerSelect.updatePayload?.embeds?.[0], "Mode select must produce an embed payload");
        assert.notEqual(noBannerSelect.updatePayload.embeds[0].data?.image?.url, "attachment://join-panel-banner.gif");

        const withBannerSelect = createMockInteraction({
            customId: PANEL_IDS.SELECT_MODE,
            channelId,
            values: ["ALL_TO_TARGET"],
            message: { id: "msg_M2_active", attachments: [{ name: "join-panel-banner.gif" }] },
            isStringSelectMenu: () => true
        });
        await handleJoinCampaignInteraction(withBannerSelect, {});
        assert.equal(withBannerSelect.updatePayload?.embeds?.[0]?.data?.image?.url, "attachment://join-panel-banner.gif");

        let syncedNoBannerPayload = null;
        const mockTargetGuild = {
            id: "999888777666555444",
            name: "Target Server",
            memberCount: 5,
            members: {
                me: { permissions: { has: () => true } },
                fetch: async () => new Map()
            }
        };
        const mockClientNoBanner = {
            channels: {
                fetch: async () => ({
                    messages: {
                        fetch: async () => ({
                            attachments: new Map(),
                            edit: async (payload) => { syncedNoBannerPayload = payload; }
                        })
                    }
                })
            },
            guilds: {
                cache: new Map([["999888777666555444", mockTargetGuild]]),
                fetch: async () => mockTargetGuild
            }
        };
        const setupModalNoBanner = createMockInteraction({
            customId: `${CUSTOM_IDS.MODAL_SETUP_PREFIX}ALL_TO_TARGET`,
            channelId,
            isModalSubmit: () => true,
            fields: {
                getTextInputValue: (field) => field === CUSTOM_IDS.FIELD_TARGET ? "999888777666555444" : ""
            }
        });
        await handleModalSubmit(setupModalNoBanner, mockClientNoBanner);
        assert.ok(syncedNoBannerPayload?.embeds?.[0], "Setup synchronization must edit the panel with an embed");
        assert.notEqual(syncedNoBannerPayload.embeds[0].data?.image?.url, "attachment://join-panel-banner.gif");

        // 3. Late retryable confirm response cannot restore confirm controls after campaign has started
        let releaseFirstFetch;
        let firstFetchEnteredResolve;
        const firstFetchEntered = new Promise(resolve => { firstFetchEnteredResolve = resolve; });
        let click2EnteredEditResolve;
        const click2EnteredEdit = new Promise(resolve => { click2EnteredEditResolve = resolve; });
        let releaseClick2Edit;
        const click2EditGate = new Promise(resolve => { releaseClick2Edit = resolve; });
        let fetchCalls = 0;
        mockTargetGuild.members.fetch = async () => {
            fetchCalls += 1;
            if (fetchCalls === 2) {
                firstFetchEnteredResolve();
                await new Promise(resolve => { releaseFirstFetch = resolve; });
            }
            return new Map();
        };
        const raceStage = await joinCampaignService.stageCampaign({
            client: mockClientNoBanner,
            repository: repo,
            mode: getMode("ALL_TO_TARGET"),
            baseConfig: { targetGuildId: "999888777666555444" },
            requestedAmount: 1,
            startedByUserId: ownerId,
            channelId
        });
        assert.equal(raceStage.ok, true);

        const sharedMessageHistory = [];
        const click1 = createMockInteraction({
            customId: `${CONFIRM_IDS.BTN_CONFIRM_PREFIX}${raceStage.stageId}`,
            channelId,
            isButton: () => true,
            editReply: async (payload) => {
                sharedMessageHistory.push({ who: "click1", payload });
                click1.editReplyPayload = payload;
            }
        });
        const click2 = createMockInteraction({
            customId: `${CONFIRM_IDS.BTN_CONFIRM_PREFIX}${raceStage.stageId}`,
            channelId,
            isButton: () => true,
            editReply: async (payload) => {
                click2EnteredEditResolve();
                await click2EditGate;
                sharedMessageHistory.push({ who: "click2", payload });
                click2.editReplyPayload = payload;
            }
        });

        let p1 = null;
        let p2 = null;
        try {
            p1 = handleJoinCampaignInteraction(click1, mockClientNoBanner);
            await Promise.race([
                firstFetchEntered,
                p1.then(() => { throw new Error("click1 settled before entering refresh fetch"); }),
                new Promise((_, rej) => setTimeout(() => rej(new Error("Timed out waiting for firstFetchEntered")), 1500))
            ]);
            p2 = handleJoinCampaignInteraction(click2, mockClientNoBanner);
            await waitForEditEntry(p2, click2EnteredEdit, "click2 editReply");
            releaseFirstFetch();

            const startDeadline = Date.now() + 1000;
            while (!joinCampaignService.isStageStarted(raceStage.stageId) && Date.now() < startDeadline) {
                await new Promise(resolve => setTimeout(resolve, 2));
            }
            assert.equal(joinCampaignService.isStageStarted(raceStage.stageId), true, "Click 1 must start stage while click 2 edit is in flight");
            releaseClick2Edit();

            await Promise.all([p1, p2]);
            await campaignWorker.waitForCompletion();

            const finalEdit = sharedMessageHistory[sharedMessageHistory.length - 1];
            assert.equal(finalEdit.who, "click1", "Terminal success edit must be the final message state");
            assert.deepEqual(finalEdit.payload.components, []);
            assert.match(finalEdit.payload.content, /เริ่มดึงสมาชิก/);
        } finally {
            releaseFirstFetch?.();
            releaseClick2Edit?.();
            await Promise.allSettled([p1, p2].filter(Boolean));
            await campaignWorker.waitForCompletion();
        }
    });

    await t.test("13. CodeRabbit follow-up guards: phase/active-job mode guard, savePanel preservation, non-retryable/running-panel guards, queue rejection, and Start prompt", async () => {
        const repo = database.repositories.joinCampaign;
        const { buildPanelPayload } = require("../features/joinCampaign/ui/panelBuilder");
        const { getMode } = require("../features/joinCampaign/modes/modeRegistry");

        // 1. Unconfigured status panel directs user to click Start
        const unconfiguredPanel = buildPanelPayload({
            mode: getMode("ALL_TO_TARGET"),
            panelState: { mode: "ALL_TO_TARGET", targetGuildId: null }
        });
        const readinessField = unconfiguredPanel.embeds[0].data.fields.find(f => f.name.includes("สถานะความพร้อม"));
        assert.match(readinessField.value, /เริ่มดึงสมาชิก/);

        // 2. savePanel preserves omitted fields instead of overwriting with NULL
        const chPreserved = `chan_preserve_${Date.now()}`;
        repo.savePanel({
            messageId: "msg_preserve_1",
            channelId: chPreserved,
            guildId: "guild_jc_1",
            mode: "ALL_TO_TARGET",
            sourceGuildId: "111222333444555666",
            targetGuildId: "999888777666555444",
            activeJobId: "job_keep_1",
            requestedAmount: 50,
            lastReadyCount: 42,
            lastStatusSummary: "สำเร็จแล้ว"
        });
        const preserved = repo.savePanel({
            messageId: "msg_preserve_1",
            channelId: chPreserved,
            guildId: "guild_jc_1",
            mode: "GUILD_TO_GUILD"
        });
        assert.equal(preserved.mode, "GUILD_TO_GUILD");
        assert.equal(preserved.sourceGuildId, "111222333444555666");
        assert.equal(preserved.targetGuildId, "999888777666555444");
        assert.equal(preserved.activeJobId, "job_keep_1");
        assert.equal(preserved.requestedAmount, 50);
        assert.equal(preserved.lastReadyCount, 42);
        assert.equal(preserved.lastStatusSummary, "สำเร็จแล้ว");

        // 3. Mode select rejected after setup completed (even with matching messageId) and during active job
        const configuredSelect = createMockInteraction({
            customId: PANEL_IDS.SELECT_MODE,
            channelId: chPreserved,
            values: ["ALL_TO_TARGET"],
            message: { id: "msg_preserve_1", attachments: [] },
            isStringSelectMenu: () => true
        });
        await handleJoinCampaignInteraction(configuredSelect, {});
        assert.equal(configuredSelect.replied, true);
        assert.equal(configuredSelect.updatePayload, null);
        assert.equal(repo.findPanelByChannelId(chPreserved)?.targetGuildId, "999888777666555444");

        campaignWorker._activeWorkerPromise = Promise.resolve();
        try {
            const activeJobSelect = createMockInteraction({
                customId: PANEL_IDS.SELECT_MODE,
                channelId: chPreserved,
                values: ["ALL_TO_TARGET"],
                message: { id: "msg_preserve_1" },
                isStringSelectMenu: () => true
            });
            await handleJoinCampaignInteraction(activeJobSelect, {});
            assert.equal(activeJobSelect.replied, true);
            assert.match(activeJobSelect.replyPayload.content, /กำลังทำงานอยู่/);
        } finally {
            campaignWorker._activeWorkerPromise = null;
        }

        // 4. Duplicate confirm arriving after stage deletion (non-retryable expired error) does not overwrite terminal success,
        //    and fast-finishing job does not get overwritten back to RUNNING by _updateMainPanelRunningState
        const chFast = `chan_fast_${Date.now()}`;
        const fastPanelEdits = [];
        repo.savePanel({
            messageId: "msg_fast_panel",
            channelId: chFast,
            guildId: "guild_jc_1",
            mode: "ALL_TO_TARGET",
            targetGuildId: "999888777666555444",
            lastReadyCount: 1
        });
        const fastGuild = {
            id: "999888777666555444",
            name: "Fast Guild",
            memberCount: 1,
            members: { me: { permissions: { has: () => true } }, fetch: async () => new Map() }
        };
        const fastClient = {
            channels: {
                fetch: async () => ({
                    messages: {
                        fetch: async () => ({
                            attachments: [],
                            edit: async (payload) => { fastPanelEdits.push(payload); }
                        })
                    }
                })
            },
            guilds: {
                cache: new Map([["999888777666555444", fastGuild]]),
                fetch: async () => fastGuild
            }
        };
        const fastStage = await joinCampaignService.stageCampaign({
            client: fastClient,
            repository: repo,
            mode: getMode("ALL_TO_TARGET"),
            baseConfig: { targetGuildId: "999888777666555444" },
            requestedAmount: 1,
            startedByUserId: ownerId,
            channelId: chFast
        });
        assert.equal(fastStage.ok, true);

        let click1EnteredEditResolve;
        const click1EnteredEdit = new Promise(resolve => { click1EnteredEditResolve = resolve; });
        let click1ConfirmEditResolve;
        const click1ConfirmEditGate = new Promise(resolve => { click1ConfirmEditResolve = resolve; });
        const fastClick1 = createMockInteraction({
            customId: `${CONFIRM_IDS.BTN_CONFIRM_PREFIX}${fastStage.stageId}`,
            channelId: chFast,
            isButton: () => true,
            editReply: async (payload) => {
                click1EnteredEditResolve();
                await click1ConfirmEditGate;
                fastClick1.editReplyPayload = payload;
            }
        });
        let fastPromise = null;
        try {
            fastPromise = handleJoinCampaignInteraction(fastClick1, fastClient);
            await waitForEditEntry(fastPromise, click1EnteredEdit, "fastClick1 editReply");
            await campaignWorker.waitForCompletion();
            // Worker finished and marked job terminal BEFORE fastClick1's confirm edit & _updateMainPanelRunningState run
            click1ConfirmEditResolve();
            await fastPromise;
        } finally {
            click1ConfirmEditResolve?.();
            if (fastPromise) await Promise.allSettled([fastPromise]);
            await campaignWorker.waitForCompletion();
        }
        const runningOverwrites = fastPanelEdits.filter(p =>
            p.components?.[0]?.components?.[0]?.data?.custom_id === PANEL_IDS.BTN_RUNNING
        );
        assert.equal(runningOverwrites.length, 0, "Completed job panel must never be overwritten back to RUNNING");

        // Late second click returning non-retryable expired error is suppressed because stage already started
        const lateExpiredClick = createMockInteraction({
            customId: `${CONFIRM_IDS.BTN_CONFIRM_PREFIX}${fastStage.stageId}`,
            channelId: chFast,
            isButton: () => true
        });
        await handleJoinCampaignInteraction(lateExpiredClick, fastClient);
        assert.equal(lateExpiredClick.editReplyPayload, null, "Duplicate confirm for already-started stage must not write expired error");

        // 5. Rejected confirm edit does not leave an unhandled promise rejection from tracked cleanup
        let unhandledFired = false;
        const onUnhandled = () => { unhandledFired = true; };
        process.on("unhandledRejection", onUnhandled);
        try {
            const failingConfirm = createMockInteraction({
                customId: `${CONFIRM_IDS.BTN_CONFIRM_PREFIX}never_started_stage`,
                channelId: chFast,
                isButton: () => true,
                editReply: async () => {
                    throw new Error("Discord webhook expired");
                }
            });
            await assert.rejects(
                () => handleJoinCampaignInteraction(failingConfirm, fastClient),
                /Discord webhook expired/
            );
            await new Promise(resolve => setTimeout(resolve, 15));
            assert.equal(unhandledFired, false, "Queue cleanup must not leave a second unhandled rejection");
        } finally {
            process.off("unhandledRejection", onUnhandled);
        }
    });

    await t.test("14. Codex P2: concurrent confirm lock conflict keeps stage retryable and preserves confirm button", async () => {
        const repo = database.repositories.joinCampaign;
        const { getMode } = require("../features/joinCampaign/modes/modeRegistry");
        const channelId = `chan_conflict_${Date.now()}`;

        let enteredAResolve;
        const enteredA = new Promise(resolve => { enteredAResolve = resolve; });
        let releaseA;
        const gateA = new Promise(resolve => { releaseA = resolve; });
        let enteredBResolve;
        const enteredB = new Promise(resolve => { enteredBResolve = resolve; });
        let releaseB;
        const gateB = new Promise(resolve => { releaseB = resolve; });
        let fetchCount = 0;

        const targetGuild = {
            id: "999888777666555444",
            name: "Conflict Guild",
            memberCount: 2,
            members: {
                me: { permissions: { has: () => true } },
                fetch: async () => {
                    fetchCount += 1;
                    if (fetchCount === 3) {
                        enteredAResolve();
                        await gateA;
                    } else if (fetchCount === 4) {
                        enteredBResolve();
                        await gateB;
                    }
                    return new Map();
                }
            }
        };
        const mockClient = {
            channels: { fetch: async () => null },
            guilds: {
                cache: new Map([["999888777666555444", targetGuild]]),
                fetch: async () => targetGuild
            }
        };

        const stageA = await joinCampaignService.stageCampaign({
            client: mockClient,
            repository: repo,
            mode: getMode("ALL_TO_TARGET"),
            baseConfig: { targetGuildId: "999888777666555444" },
            requestedAmount: 1,
            startedByUserId: ownerId,
            channelId
        });
        const stageB = await joinCampaignService.stageCampaign({
            client: mockClient,
            repository: repo,
            mode: getMode("ALL_TO_TARGET"),
            baseConfig: { targetGuildId: "999888777666555444" },
            requestedAmount: 1,
            startedByUserId: ownerId,
            channelId
        });
        assert.equal(stageA.ok, true);
        assert.equal(stageB.ok, true);

        const confirmA = createMockInteraction({
            customId: `${CONFIRM_IDS.BTN_CONFIRM_PREFIX}${stageA.stageId}`,
            channelId,
            isButton: () => true
        });
        const confirmB = createMockInteraction({
            customId: `${CONFIRM_IDS.BTN_CONFIRM_PREFIX}${stageB.stageId}`,
            channelId,
            isButton: () => true
        });

        let pA = null;
        let pB = null;
        try {
            pA = handleJoinCampaignInteraction(confirmA, mockClient);
            await waitForEditEntry(pA, enteredA, "confirmA fetch");
            pB = handleJoinCampaignInteraction(confirmB, mockClient);
            await waitForEditEntry(pB, enteredB, "confirmB fetch");

            releaseA();
            await pA;
            assert.match(confirmA.editReplyPayload.content, /เริ่มดึงสมาชิก/);

            releaseB();
            await pB;
            assert.equal(confirmB.editReplyPayload.components.length, 1, "Conflicted stage must keep confirm button for retry");
            assert.equal(
                confirmB.editReplyPayload.components[0].components[0].data.custom_id,
                `${CONFIRM_IDS.BTN_CONFIRM_PREFIX}${stageB.stageId}`
            );
            assert.equal(joinCampaignService.isStageStarted(stageB.stageId), false);

            await campaignWorker.waitForCompletion();

            const confirmBRetry = createMockInteraction({
                customId: `${CONFIRM_IDS.BTN_CONFIRM_PREFIX}${stageB.stageId}`,
                channelId,
                isButton: () => true
            });
            await handleJoinCampaignInteraction(confirmBRetry, mockClient);
            assert.match(confirmBRetry.editReplyPayload.content, /เริ่มดึงสมาชิก/);
            await campaignWorker.waitForCompletion();
        } finally {
            releaseA?.();
            releaseB?.();
            await Promise.allSettled([pA, pB].filter(Boolean));
            await campaignWorker.waitForCompletion();
        }
    });

    await t.test("15. CodeRabbit round 3: failed launcher mode edit keeps old saved mode, and startWorker failure shows error without setting startedStageIds", async () => {
        const repo = database.repositories.joinCampaign;
        const { getMode } = require("../features/joinCampaign/modes/modeRegistry");

        // 1. Failed launcher interaction.update leaves previous mode intact in SQLite
        const chModeFail = `chan_mode_fail_${Date.now()}`;
        repo.savePanel({
            messageId: "msg_mode_fail",
            channelId: chModeFail,
            guildId: "guild_jc_1",
            mode: "ALL_TO_TARGET"
        });
        const failingSelect = createMockInteraction({
            customId: PANEL_IDS.SELECT_MODE,
            channelId: chModeFail,
            values: ["GUILD_TO_GUILD"],
            message: { id: "msg_mode_fail", attachments: [] },
            isStringSelectMenu: () => true,
            update: async () => {
                throw new Error("Discord message edit failed");
            }
        });
        await assert.rejects(() => handleJoinCampaignInteraction(failingSelect, {}), /Discord message edit failed/);
        assert.equal(repo.findPanelByChannelId(chModeFail)?.mode, "ALL_TO_TARGET", "Saved mode must not diverge when launcher update fails");

        // 1b. If savePanel fails AFTER interaction.update succeeds, launcher UI is restored to saved mode and mismatched Setup is blocked
        const origSavePanel = repo.savePanel;
        let restoredPayload = null;
        repo.savePanel = () => {
            throw new Error("SQLite write locked");
        };
        try {
            const selectSaveFail = createMockInteraction({
                customId: PANEL_IDS.SELECT_MODE,
                channelId: chModeFail,
                values: ["GUILD_TO_GUILD"],
                message: { id: "msg_mode_fail", attachments: [] },
                isStringSelectMenu: () => true,
                editReply: async (payload) => { restoredPayload = payload; }
            });
            await assert.rejects(() => handleJoinCampaignInteraction(selectSaveFail, {}), /SQLite write locked/);
            const selectComp = restoredPayload?.components?.[0]?.components?.[0];
            const selectOptions = selectComp?.toJSON?.()?.options || selectComp?.data?.options || [];
            assert.equal(selectOptions.find(opt => opt.default)?.value, "ALL_TO_TARGET", "Launcher must be restored to saved mode");

            // 1b-bis. When banner upload on editReply restore hits 50013 Missing Permissions, restore retries without files
            const restoreCalls = [];
            const selectSaveFail50013 = createMockInteraction({
                customId: PANEL_IDS.SELECT_MODE,
                channelId: chModeFail,
                values: ["GUILD_TO_GUILD"],
                message: {
                    id: "msg_mode_fail",
                    attachments: [{ name: "join-panel-banner.gif" }]
                },
                isStringSelectMenu: () => true,
                update: async (payload) => {
                    if (payload.files) {
                        const err = new Error("Missing Permissions");
                        err.code = 50013;
                        throw err;
                    }
                },
                editReply: async (payload) => {
                    restoreCalls.push(payload);
                    if (payload.files) {
                        const err = new Error("Missing Permissions");
                        err.code = 50013;
                        throw err;
                    }
                }
            });
            await assert.rejects(() => handleJoinCampaignInteraction(selectSaveFail50013, {}), /SQLite write locked/);
            assert.equal(restoreCalls.length, 2, "Launcher restore should retry without files on 50013");
            assert.equal(restoreCalls[1].files, undefined);

            // 1b-ter. If a newer mode commits while the first 50013 restore editReply is in flight, skip the banner-free retry
            const superseded50013Calls = [];
            const selectSuperseded50013 = createMockInteraction({
                customId: PANEL_IDS.SELECT_MODE,
                channelId: chModeFail,
                values: ["GUILD_TO_GUILD"],
                message: {
                    id: "msg_mode_fail",
                    attachments: [{ name: "join-panel-banner.gif" }]
                },
                isStringSelectMenu: () => true,
                update: async () => {},
                editReply: async (payload) => {
                    superseded50013Calls.push(payload);
                    if (payload.files) {
                        origSavePanel.call(repo, {
                            messageId: "msg_mode_fail",
                            channelId: chModeFail,
                            guildId: "guild_jc_1",
                            mode: "GUILD_TO_GUILD"
                        });
                        const err = new Error("Missing Permissions");
                        err.code = 50013;
                        throw err;
                    }
                }
            });
            await assert.rejects(() => handleJoinCampaignInteraction(selectSuperseded50013, {}), /SQLite write locked/);
            assert.equal(superseded50013Calls.length, 1, "Superseded 50013 restore must skip banner-free retry");
            assert.equal(repo.findPanelByChannelId(chModeFail)?.mode, "GUILD_TO_GUILD");

            // Reset chModeFail back to ALL_TO_TARGET for remaining assertions below
            origSavePanel.call(repo, {
                messageId: "msg_mode_fail",
                channelId: chModeFail,
                guildId: "guild_jc_1",
                mode: "ALL_TO_TARGET"
            });

            // 1c. If a newer selection already saved a different mode before savePanel failed, stale restore is skipped
            let supersededRestorePayload = null;
            repo.savePanel = () => {
                throw new Error("SQLite write locked");
            };
            const selectSuperseded = createMockInteraction({
                customId: PANEL_IDS.SELECT_MODE,
                channelId: chModeFail,
                values: ["GUILD_TO_GUILD"],
                message: { id: "msg_mode_fail", attachments: [] },
                isStringSelectMenu: () => true,
                update: async () => {
                    // Simulate newer selection committing while interaction.update was in flight
                    origSavePanel.call(repo, {
                        messageId: "msg_mode_fail",
                        channelId: chModeFail,
                        guildId: "guild_jc_1",
                        mode: "GUILD_TO_GUILD"
                    });
                },
                editReply: async (payload) => { supersededRestorePayload = payload; }
            });
            await assert.rejects(() => handleJoinCampaignInteraction(selectSuperseded, {}), /SQLite write locked/);
            assert.equal(supersededRestorePayload, null, "Superseded failed save must not restore stale mode over newer selection");
            assert.equal(repo.findPanelByChannelId(chModeFail)?.mode, "GUILD_TO_GUILD");

            // Restore chModeFail back to ALL_TO_TARGET for the mismatch check below
            origSavePanel.call(repo, {
                messageId: "msg_mode_fail",
                channelId: chModeFail,
                guildId: "guild_jc_1",
                mode: "ALL_TO_TARGET"
            });
        } finally {
            repo.savePanel = origSavePanel;
        }

        const mismatchedSetupClick = createMockInteraction({
            customId: PANEL_IDS.BTN_SETUP,
            channelId: chModeFail,
            isButton: () => true,
            message: {
                id: "msg_mode_fail",
                components: [{
                    components: [{
                        customId: PANEL_IDS.SELECT_MODE,
                        options: [
                            { value: "ALL_TO_TARGET", default: false },
                            { value: "GUILD_TO_GUILD", default: true }
                        ]
                    }]
                }]
            }
        });
        await handleJoinCampaignInteraction(mismatchedSetupClick, {});
        assert.equal(mismatchedSetupClick.modalShown, null, "Setup must not open modal when displayed mode mismatches saved mode");
        assert.equal(mismatchedSetupClick.replied, true);

        // 2. If startWorker throws, router displays failure error and clears confirm controls instead of suppressing via isStageStarted
        const chStartFail = `chan_start_fail_${Date.now()}`;
        const targetGuild = {
            id: "999888777666555444",
            name: "Start Fail Guild",
            memberCount: 2,
            members: {
                me: { permissions: { has: () => true } },
                fetch: async () => new Map()
            }
        };
        const mockClient = {
            channels: { fetch: async () => null },
            guilds: {
                cache: new Map([["999888777666555444", targetGuild]]),
                fetch: async () => targetGuild
            }
        };
        const stageFail = await joinCampaignService.stageCampaign({
            client: mockClient,
            repository: repo,
            mode: getMode("ALL_TO_TARGET"),
            baseConfig: { targetGuildId: "999888777666555444" },
            requestedAmount: 1,
            startedByUserId: ownerId,
            channelId: chStartFail
        });
        assert.equal(stageFail.ok, true);

        const origStartWorker = campaignWorker.startWorker;
        campaignWorker.startWorker = async () => {
            throw new Error("simulated worker startup crash");
        };
        try {
            const confirmStartFail = createMockInteraction({
                customId: `${CONFIRM_IDS.BTN_CONFIRM_PREFIX}${stageFail.stageId}`,
                channelId: chStartFail,
                isButton: () => true
            });
            await handleJoinCampaignInteraction(confirmStartFail, mockClient);
            assert.equal(joinCampaignService.isStageStarted(stageFail.stageId), false);
            assert.ok(confirmStartFail.editReplyPayload, "Failed start must deliver error response to router");
            assert.match(confirmStartFail.editReplyPayload.content, /ไม่สามารถเริ่มงานได้/);
            assert.deepEqual(confirmStartFail.editReplyPayload.components, []);
        } finally {
            campaignWorker.startWorker = origStartWorker;
        }
    });
});
