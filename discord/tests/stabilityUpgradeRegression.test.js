"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { VoiceConnectionStatus } = require("@discordjs/voice");

const config = require("../config.json");
const lifecycle = require("../voiceWorker/lifecycle");
const { waitForTargetVoice } = require("../voiceWorker/lifecycleCleanup");
const sessionManager = require("../voiceWorker/sessionManager");
const { SESSION_ERROR_KEYS, getSessionErrorMessage } = require("../sessions/sessionErrors");
const dmService = require("../dm/service");
const voiceDm = require("../voiceWorker/dm");
const commands = require("../commands");
const panelViews = require("../commands/panelViews");
const panelInteractions = require("../commands/panelInteractions");
const { IDS, PREFIXES } = require("../commands/customIds");
const { isVoicePanelControl } = require("../guards/commandGuards");
const notifications = require("../voiceWorker/notifications");
const questSession = require("../quest/core/questSession");
const questDm = require("../quest/core/questDm");
const runnerStatusHeader = require("../quest/core/runnerStatusHeader");
const runnerManager = require("../quest/core/runnerManager");
const runnerSchedule = require("../quest/core/runnerSchedule");
const scheduledRunnerStore = require("../quest/core/scheduledRunnerStore");
const questCommand = require("../commands/quest");
const { checkProtectedCommandAccess } = require("../index/events/interactions");
const tokenCoordinator = require("../tokens/tokenCoordinator");

test("Phase 1: executePassiveReconnect resets reconnecting=false on timeout and unblocks health check", async () => {
    const { executePassiveReconnect, processSessionHealthCheck } = lifecycle._test;
    const origGetSession = sessionManager.getSession;

    const sessionId = "vc_passive_timeout_unblock";
    const fakeSession = {
        sessionId,
        tokenHash: "hash-passive-1",
        serverId: "guild-1",
        voiceId: "voice-1",
        state: "active",
        reconnecting: true,
        urgentRecovery: false,
        connection: null,
        client: { isReady: () => true }
    };

    let destroyed = false;
    const fakeConn = {
        state: { status: VoiceConnectionStatus.Disconnected },
        destroy() {
            destroyed = true;
            this.state.status = VoiceConnectionStatus.Destroyed;
        },
        on() {},
        off() {},
        once() {},
        removeListener() {}
    };

    sessionManager.getSession = (id) => (id === sessionId ? fakeSession : null);

    try {
        await executePassiveReconnect({
            connection: fakeConn,
            sessionId,
            client: fakeSession.client,
            session: fakeSession,
            reconnectAttempts: 1
        });

        assert.equal(destroyed, true);
        assert.equal(fakeSession.connection, null);
        assert.equal(fakeSession.reconnecting, false);
        assert.equal(fakeSession._passiveReconnectStartedAt, null);
        assert.equal(fakeSession.urgentRecovery, true);

        let scheduled = false;
        const ran = processSessionHealthCheck(sessionId, fakeSession, Date.now(), {
            getSessionTokenHash: () => fakeSession.tokenHash,
            isSessionLocked: () => false,
            scheduleHealthRecovery: () => {
                scheduled = true;
                return true;
            }
        });
        assert.equal(ran, true);
        assert.equal(scheduled, true);
    } finally {
        sessionManager.getSession = origGetSession;
    }
});

test("Phase 1: processSessionHealthCheck auto-heals stale reconnecting flag when unlocked past grace period", () => {
    const { processSessionHealthCheck } = lifecycle._test;
    const now = Date.now();
    const staleSession = {
        sessionId: "vc_stale_reconnect",
        tokenHash: "hash-stale-1",
        serverId: "guild-1",
        voiceId: "voice-1",
        state: "active",
        reconnecting: true,
        urgentRecovery: false,
        recoveryState: {
            phase: "degraded",
            lastAttemptAt: now - 30_000
        },
        client: { isReady: () => true },
        connection: null
    };

    let scheduled = 0;
    const res = processSessionHealthCheck("vc_stale_reconnect", staleSession, now, {
        getSessionTokenHash: () => staleSession.tokenHash,
        isSessionLocked: () => false,
        scheduleHealthRecovery: () => {
            scheduled++;
            return true;
        }
    });

    assert.equal(res, true);
    assert.equal(scheduled, 1);
    assert.equal(staleSession.reconnecting, false);
});

test("Phase 1: forceReconnectSession coalesces concurrent requests under an exclusive session lock", async () => {
    let recoverCalls = 0;
    let lockedDuringRecover = false;
    let locked = false;

    const session = {
        sessionId: "vc_coalesce_1",
        state: "active",
        client: { isReady: () => true },
        connection: { state: { status: VoiceConnectionStatus.Disconnected }, destroy() {} },
        recoveryState: { phase: "degraded", attempts: 2, hibernateUntil: null }
    };

    const deps = {
        getSession: (id) => (id === session.sessionId ? session : null),
        getSessionTokenHash: () => "hash-coalesce",
        lockSession: () => {
            if (locked) return false;
            locked = true;
            return true;
        },
        unlockSession: () => {
            locked = false;
        },
        readyStatus: VoiceConnectionStatus.Ready,
        recoverSessionConnection: async () => {
            recoverCalls++;
            lockedDuringRecover = locked;
            await new Promise((resolve) => setTimeout(resolve, 35));
            session.connection = { state: { status: VoiceConnectionStatus.Ready } };
        }
    };

    const [resA, resB] = await Promise.all([
        lifecycle.forceReconnectSession(session.sessionId, deps),
        lifecycle.forceReconnectSession(session.sessionId, deps)
    ]);

    assert.equal(recoverCalls, 1);
    assert.equal(lockedDuringRecover, true);
    assert.equal(locked, false);
    assert.equal(session.reconnecting, false);
    assert.deepEqual(resA, { ok: true, ready: true });
    assert.deepEqual(resB, { ok: true, ready: true });
});

test("Phase 2: sessionErrors resolves newly added voice keys and colon-prefixed variants", () => {
    const expectedKeys = [
        SESSION_ERROR_KEYS.TOKEN_QUARANTINED,
        SESSION_ERROR_KEYS.VOICE_PERMISSION_DENIED,
        SESSION_ERROR_KEYS.VOICE_QUEUE_BUSY,
        SESSION_ERROR_KEYS.VOICE_TARGET_NOT_CONFIRMED,
        SESSION_ERROR_KEYS.VOICE_CONNECTION_FAILED,
        SESSION_ERROR_KEYS.SESSION_NOT_FOUND
    ];

    for (const key of expectedKeys) {
        const msg = getSessionErrorMessage(key, config);
        assert.ok(msg, `Expected Thai message for key ${key}`);
    }

    const prefixed = getSessionErrorMessage("TOKEN_QUARANTINED: token invalid rate limit", config);
    assert.match(prefixed, /Token นี้ถูกพักชั่วคราว/);
});

test("Phase 2: waitForTargetVoice confirms ready connection under lean cache while still rejecting wrong channel", async () => {
    const leanClientWithNullChannel = {
        user: { id: "u-lean" },
        guilds: {
            cache: new Map([
                ["g-lean", {
                    members: { me: { voice: { channelId: null } } },
                    voiceStates: { cache: new Map() }
                }]
            ])
        }
    };
    const session = { serverId: "g-lean", voiceId: "v-target" };
    const readyConn = {
        state: { status: VoiceConnectionStatus.Ready },
        joinConfig: { channelId: "v-target" }
    };

    const okRes = await waitForTargetVoice(leanClientWithNullChannel, session, 20, readyConn);
    assert.equal(okRes.inTargetChannel, true);
    assert.equal(okRes.channelSource, "connection_state");

    const wrongChannelClient = {
        user: { id: "u-lean" },
        guilds: {
            cache: new Map([
                ["g-lean", {
                    members: { me: { voice: { channelId: "v-wrong" } } },
                    voiceStates: { cache: new Map() }
                }]
            ])
        }
    };
    const badRes = await waitForTargetVoice(wrongChannelClient, session, 20, readyConn);
    assert.equal(badRes.inTargetChannel, false);
    assert.equal(badRes.channelId, "v-wrong");
});

test("Phase 2: batch handleModal preserves Thai error reason without stripping Thai words", async () => {
    const voiceWorker = require("../voiceWorker/index");
    const origEnsure = voiceWorker.ensureVoiceSession;
    const validServer = "123456789012345678";
    const validVoice = "876543210987654321";
    const t1 = `${"x".repeat(24)}.${"y".repeat(6)}.${"1".repeat(27)}`;
    const t2 = `${"x".repeat(24)}.${"y".repeat(6)}.${"2".repeat(27)}`;

    let replyPayload = null;
    const interaction = {
        customId: IDS.MODAL_START,
        fields: {
            getTextInputValue(id) {
                if (id === IDS.FIELD_TOKEN) return `${t1}\n${t2}`;
                if (id === IDS.FIELD_SERVER_ID) return validServer;
                if (id === IDS.FIELD_VOICE_ID) return validVoice;
                return "";
            }
        },
        user: { id: "owner-1", tag: "Owner#0001", displayAvatarURL: () => null },
        guild: { id: validServer },
        deferReply: async () => {},
        editReply: async (payload) => {
            replyPayload = payload;
            return payload;
        }
    };

    voiceWorker.ensureVoiceSession = async ({ token: supplied }) => {
        if (supplied === t1) {
            return { ok: false, action: "VOICE_TARGET_NOT_CONFIRMED" };
        }
        return {
            ok: true,
            sessionId: "sess-batch-ok",
            session: { accountTag: "AltBatch#0001", voiceId: validVoice },
            action: "created"
        };
    };

    try {
        await panelInteractions.handleModal(interaction, { guilds: { cache: new Map() } }, { updatePanel: async () => {} });
        assert.ok(replyPayload?.content);
        assert.match(replyPayload.content, /ลำดับที่ 1: ยืนยันการเข้าห้องเสียงเป้าหมายไม่ทันเวลา/);
        assert.doesNotMatch(replyPayload.content, /ลำดับที่ 1: การเข้าห้องเสียงเป้าหมาย/);
    } finally {
        voiceWorker.ensureVoiceSession = origEnsure;
    }
});

test("Phase 3: flushVoiceLogDM keeps tracker message on transient edit failure and skips outbox retry queue", async () => {
    dmService._test.resetTestState();
    dmService._test.setDatabaseReadyForTest(false);

    const ownerId = "owner-dm-transient";
    const sessionMap = new Map([
        ["s1", {
            sessionId: "s1",
            ownerId,
            serverId: "guild-1",
            voiceId: "voice-1",
            accountTag: "dektest",
            state: "active",
            connection: { state: { status: "ready" } }
        }]
    ]);

    const transientErr = Object.assign(new Error("Client network socket disconnected"), { code: "ECONNRESET" });
    const fakeTrackerMessage = {
        id: "msg-live-1",
        async edit() {
            throw transientErr;
        }
    };

    voiceDm.ownerLogTrackers.set(ownerId, {
        ownerId,
        message: fakeTrackerMessage,
        timer: null,
        inFlight: null,
        waiters: []
    });

    try {
        const res = await voiceDm.flushVoiceLogDM(ownerId, { allSessions: sessionMap });
        assert.equal(res.status, "failed");
        assert.equal(res.retryDeferred, true);
        assert.equal(voiceDm.ownerLogTrackers.get(ownerId).message, fakeTrackerMessage);
        assert.equal(dmService._test.volatileOutbox.size, 0);

        // Permanent 10008 Unknown Message clears stale tracker message, and failed send does not queue into volatileOutbox
        voiceDm.ownerLogTrackers.get(ownerId).message = {
            id: "msg-deleted",
            async edit() {
                throw Object.assign(new Error("Unknown Message"), { code: 10008 });
            }
        };
        const fallbackSendRes = await voiceDm.flushVoiceLogDM(ownerId, { allSessions: sessionMap });
        assert.equal(fallbackSendRes.status, "failed");
        assert.equal(voiceDm.ownerLogTrackers.get(ownerId).message, null);
        assert.equal(dmService._test.volatileOutbox.size, 0);
    } finally {
        voiceDm.ownerLogTrackers.delete(ownerId);
        dmService._test.resetTestState();
    }
});

test("Phase 3: sendVoiceTerminalDM deduplicates identical terminal alerts inside window", async () => {
    dmService._test.resetTestState();
    dmService._test.setDatabaseReadyForTest(false);
    let sends = 0;
    dmService.configure({
        client: {
            isReady: () => true,
            users: {
                cache: new Map([["owner-term", { send: async () => ({ id: `dm-${++sends}` }) }]]),
                fetch: async () => null
            }
        }
    });

    try {
        const first = await voiceDm.sendVoiceTerminalDM("owner-term", "LOGIN_FAILED", "vc_dup");
        const second = await voiceDm.sendVoiceTerminalDM("owner-term", "LOGIN_FAILED", "vc_dup");
        assert.equal(first.status, "sent");
        assert.equal(second.status, "skipped");
        assert.equal(second.reason, "duplicate");
        assert.equal(sends, 1);

        // Incident-scoped terminal delivery: two incidents of the same type for one session in the same bucket both deliver,
        // while a repeat of either incident is suppressed.
        const inc1First = await voiceDm.sendVoiceEventDM({
            ownerId: "owner-term",
            type: "RECOVERY_EXHAUSTED",
            sessionId: "vc_inc_scope",
            incidentId: "inc-alpha"
        });
        const inc2First = await voiceDm.sendVoiceEventDM({
            ownerId: "owner-term",
            type: "RECOVERY_EXHAUSTED",
            sessionId: "vc_inc_scope",
            incidentId: "inc-beta"
        });
        const inc1Repeat = await voiceDm.sendVoiceEventDM({
            ownerId: "owner-term",
            type: "RECOVERY_EXHAUSTED",
            sessionId: "vc_inc_scope",
            incidentId: "inc-alpha"
        });
        const inc2Repeat = await voiceDm.sendVoiceEventDM({
            ownerId: "owner-term",
            type: "RECOVERY_EXHAUSTED",
            sessionId: "vc_inc_scope",
            incidentId: "inc-beta"
        });
        assert.equal(inc1First.status, "sent");
        assert.equal(inc2First.status, "sent");
        assert.equal(inc1Repeat.status, "skipped");
        assert.equal(inc1Repeat.reason, "duplicate");
        assert.equal(inc2Repeat.status, "skipped");
        assert.equal(inc2Repeat.reason, "duplicate");
        assert.equal(sends, 3);
    } finally {
        dmService._test.resetTestState();
    }
});

test("Phase 4: updatePanel keeps banner attachment, buildVoiceStatusControls hides arrows for single session, and reconnect error refreshes UI", async () => {
    const guildId = "guild-panel-test";
    const originalSave = sessionManager.savePanelState;
    const editedPayloads = [];

    commands.getPanelMessages().set(guildId, {
        id: "panel-msg-1",
        guild: { id: guildId },
        channel: { id: "ch-1" },
        edit: async (payload) => {
            editedPayloads.push(payload);
            return {};
        }
    });
    sessionManager.savePanelState = async () => true;

    try {
        const updated = await commands.updatePanel(guildId);
        assert.equal(updated, true);
        assert.equal(editedPayloads.length, 1);
        assert.ok(Array.isArray(editedPayloads[0].files) && editedPayloads[0].files.length === 1);
        const embedJson = editedPayloads[0].embeds[0].toJSON();
        assert.doesNotMatch(embedJson.footer?.text || "", /กำลังออนไลน์อยู่ทั้งหมด/);
    } finally {
        commands.getPanelMessages().delete(guildId);
        sessionManager.savePanelState = originalSave;
    }

    const singleControls = panelViews.buildVoiceStatusControls({ sessionId: "vc_1", connection: { state: { status: "ready" } } }, 0, 1).toJSON();
    assert.equal(singleControls.components.some((c) => c.custom_id.startsWith(PREFIXES.STATUS_PAGE)), false);

    const multiControls = panelViews.buildVoiceStatusControls({ sessionId: "vc_1", connection: { state: { status: "ready" } } }, 0, 2).toJSON();
    assert.equal(multiControls.components.filter((c) => c.custom_id.startsWith(PREFIXES.STATUS_PAGE)).length, 2);

    // retirePreviousPanel keeps new panel when old panel edit throws 50013
    const oldErr = Object.assign(new Error("Missing Permissions"), { code: 50013 });
    let followUpMsg = null;
    let deletedNew = false;
    const retired = await commands._test.retirePreviousPanel(
        {
            guild: { id: guildId },
            followUp: async (p) => { followUpMsg = p; }
        },
        { id: "old-msg", edit: async () => { throw oldErr; } },
        { id: "new-msg", delete: async () => { deletedNew = true; } }
    );
    assert.equal(retired, false);
    assert.equal(deletedNew, false);
    assert.match(followUpMsg?.content || "", /สร้างแผงควบคุมใหม่สำเร็จแล้ว/);

    // handleStatusReconnectButton refreshes status embed even when reconnect fails
    const voiceWorker = require("../voiceWorker/index");
    const origForce = voiceWorker.forceReconnectSession;
    const origGetSession = sessionManager.getSession;
    const targetSession = { sessionId: "vc_refresh", ownerId: "owner-1", serverId: guildId, state: "active", reconnecting: true };
    sessionManager.getSession = (id) => (id === "vc_refresh" ? targetSession : null);
    voiceWorker.forceReconnectSession = async () => ({ ok: false, error: "Temporary outage" });

    let followUpText = null;
    let editReplyPayload = null;
    try {
        await panelInteractions._test.handleStatusReconnectButton(
            {
                user: { id: "owner-1" },
                guild: { id: guildId },
                deferUpdate: async () => {},
                followUp: async (p) => { followUpText = p.content; },
                editReply: async (p) => { editReplyPayload = p; }
            },
            `${PREFIXES.STATUS_RECONNECT}vc_refresh`,
            "owner-1",
            { getGlobalVoiceSessions: () => [targetSession], updatePanel: async () => true }
        );
        assert.match(followUpText || "", /Temporary outage/);
        assert.ok(editReplyPayload?.embeds?.length === 1);
    } finally {
        voiceWorker.forceReconnectSession = origForce;
        sessionManager.getSession = origGetSession;
    }
});

test("Phase 5: fetchQuests preserves ECONNRESET without falling back to deprecated /users/@me/quests unless 404, and oneshot retries transient errors", async () => {
    const origExec = tokenCoordinator.executeWithToken;
    const origFetch = globalThis.fetch;

    tokenCoordinator.executeWithToken = async (_token, _sub, fn) => fn();

    // Case A: /quests/@me hits ECONNRESET -> must NOT fallback to /users/@me/quests
    const pathsAttempted = [];
    globalThis.fetch = async (url) => {
        pathsAttempted.push(url);
        throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    };

    try {
        await assert.rejects(
            () => questSession.fetchQuests("token-a", new AbortController().signal),
            (err) => err.code === "ECONNRESET"
        );
        assert.equal(pathsAttempted.length, 4); // 1 initial + 3 httpRetry retries ONLY on /quests/@me
        assert.ok(pathsAttempted.every((u) => u.endsWith("/quests/@me")));

        // Case B: /quests/@me returns 404 -> falls back cleanly to /users/@me/quests
        const fallbackPaths = [];
        globalThis.fetch = async (url) => {
            fallbackPaths.push(url);
            if (url.endsWith("/quests/@me")) {
                return {
                    ok: false,
                    status: 404,
                    headers: { get: () => "application/json" },
                    text: async () => JSON.stringify({ message: "Unknown" })
                };
            }
            return {
                ok: true,
                status: 200,
                headers: { get: () => "application/json" },
                text: async () => JSON.stringify({ quests: [] })
            };
        };

        const quests = await questSession.fetchQuests("token-a", new AbortController().signal);
        assert.deepEqual(quests, []);
        assert.ok(fallbackPaths.some((u) => u.endsWith("/quests/@me")));
        assert.ok(fallbackPaths.some((u) => u.endsWith("/users/@me/quests")));
    } finally {
        tokenCoordinator.executeWithToken = origExec;
        globalThis.fetch = origFetch;
    }

    // One-shot transient retry helper
    let calls = 0;
    const logs = [];
    const outcome = await runnerSchedule.runOneShotRoundWithTransientRetry({
        runRound: async () => {
            calls++;
            if (calls === 1) throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" });
            return { attempted: false, progressed: false, supportedCount: 0 };
        },
        isTransientError: questSession.isTransientNetworkError,
        username: "dektest",
        addLog: (msg) => logs.push(msg),
        render: async () => {},
        sleep: async () => {},
        delaysMs: [10, 20]
    });
    assert.equal(calls, 2);
    assert.deepEqual(outcome, { attempted: false, progressed: false, supportedCount: 0 });
    assert.match(logs[0] || "", /NETWORK RETRY/);

    // Permanent 404 is NOT treated as transient
    assert.equal(questSession.isTransientNetworkError(new questSession.DiscordApiError(404, "/quests/@me", {})), false);
    assert.equal(questSession.isTransientNetworkError(new questSession.DiscordApiError(502, "/quests/@me", {})), true);
});

test("Audit Fix 1: sessionManager.createSession enforces maxSessions atomically under concurrent calls", async () => {
    const origFindOne = sessionManager.BotSettingsModel.findOne;
    const origUpdateOne = sessionManager.SessionModel.updateOne;
    const token1 = `${"m".repeat(24)}.${"n".repeat(6)}.${"1".repeat(27)}`;
    const token2 = `${"m".repeat(24)}.${"n".repeat(6)}.${"2".repeat(27)}`;

    sessionManager._test.setDbConnectedForTest(true);
    sessionManager._test.sessions.set("existing_slot", {
        sessionId: "existing_slot",
        state: "active",
        tokenHash: "other-hash",
        serverId: "guild-cap"
    });
    sessionManager.BotSettingsModel.findOne = async ({ key }) => {
        await new Promise((r) => setTimeout(r, 25));
        return key === "maxSessions" ? { value: 2 } : null;
    };
    sessionManager.SessionModel.updateOne = async () => ({ acknowledged: true });

    try {
        const results = await Promise.allSettled([
            sessionManager.createSession(token1, "guild-cap", "voice-1", "Guild", "owner-1", null, "Owner"),
            sessionManager.createSession(token2, "guild-cap", "voice-1", "Guild", "owner-1", null, "Owner")
        ]);

        const fulfilled = results.filter((r) => r.status === "fulfilled");
        const rejected = results.filter((r) => r.status === "rejected");
        assert.equal(fulfilled.length, 1);
        assert.equal(rejected.length, 1);
        assert.equal(rejected[0].reason.message, "SYSTEM_LIMIT");
    } finally {
        sessionManager._test.sessions.delete("existing_slot");
        for (const id of Array.from(sessionManager._test.sessions.keys())) {
            if (id.startsWith("vc_")) sessionManager._test.sessions.delete(id);
        }
        sessionManager._test.clearSettingCacheForTest("maxSessions");
        sessionManager.BotSettingsModel.findOne = origFindOne;
        sessionManager.SessionModel.updateOne = origUpdateOne;
        sessionManager._test.setDbConnectedForTest(false);
    }
});

test("Audit Fix 2: login network/timeout failures classify as VOICE_CONNECTION_FAILED and resolve Thai network error", async () => {
    const origMarkTerminal = notifications.markTerminal;
    const recordedTypes = [];
    notifications.markTerminal = async (_id, type) => {
        recordedTypes.push(type);
        return { status: "sent" };
    };

    try {
        await lifecycle._test.notifyStartFailure("sess-net-1", new Error("LOGIN_TIMEOUT"));
        await lifecycle._test.notifyStartFailure("sess-net-2", new Error("Client network socket disconnected before secure TLS connection was established"));
        await lifecycle._test.notifyStartFailure("sess-bad-tok", new Error("401: Unauthorized"));

        assert.deepEqual(recordedTypes, [
            notifications.EVENTS.VOICE_CONNECTION_FAILED,
            notifications.EVENTS.VOICE_CONNECTION_FAILED,
            notifications.EVENTS.LOGIN_FAILED
        ]);
    } finally {
        notifications.markTerminal = origMarkTerminal;
    }

    const tlsMsg = getSessionErrorMessage("Client network socket disconnected before secure TLS connection was established", config);
    assert.match(tlsMsg, /เครือข่าย Discord ได้ชั่วคราว/);
    assert.equal(getSessionErrorMessage(SESSION_ERROR_KEYS.NETWORK_CONNECT_FAILED, config), tlsMsg);
});

test("Audit Fix 3 & 5: updateAllPanels updates all guild panels, handleStopAllButton syncs DM callers, and isVoicePanelControl covers reconnect", async () => {
    const originalSave = sessionManager.savePanelState;
    const editedGuilds = [];
    commands.getPanelMessages().set("g-sync-1", {
        id: "m1",
        guild: { id: "g-sync-1" },
        channel: { id: "c1" },
        edit: async () => { editedGuilds.push("g-sync-1"); return {}; }
    });
    commands.getPanelMessages().set("g-sync-2", {
        id: "m2",
        guild: { id: "g-sync-2" },
        channel: { id: "c2" },
        edit: async () => { editedGuilds.push("g-sync-2"); return {}; }
    });
    sessionManager.savePanelState = async () => true;

    try {
        const res = await commands.updateAllPanels();
        assert.equal(res.updated, 2);
        assert.deepEqual(editedGuilds.sort(), ["g-sync-1", "g-sync-2"]);
    } finally {
        commands.getPanelMessages().delete("g-sync-1");
        commands.getPanelMessages().delete("g-sync-2");
        sessionManager.savePanelState = originalSave;
    }

    // DM-originated BTN_STOP_ALL (no interaction.guild) calls updateAllPanels instead of dropping sync
    const voiceWorker = require("../voiceWorker/index");
    const origStopSession = voiceWorker.stopSession;
    voiceWorker.stopSession = async () => true;
    let allSynced = false;

    try {
        await panelInteractions.handleButton(
            {
                customId: IDS.BTN_STOP_ALL,
                user: { id: "dm-owner" },
                guild: null,
                deferReply: async () => {},
                editReply: async () => ({})
            },
            {},
            "dm-owner",
            {
                getGlobalVoiceSessions: () => [{ sessionId: "vc_dm_stop", ownerId: "dm-owner", state: "active" }],
                updateAllPanels: async () => { allSynced = true; return { updated: 1 }; }
            }
        );
        assert.equal(allSynced, true);
    } finally {
        voiceWorker.stopSession = origStopSession;
    }

    assert.equal(isVoicePanelControl(`${PREFIXES.STATUS_RECONNECT}vc_1`, IDS, PREFIXES), true);
});

test("Quest Log Fixes: permanent vs transient edit errors, NETWORK_ERROR embed, and single-edit on fatal failure with thumbnail", async () => {
    // 1. Transient errors do NOT clear liveMsg; permanent 10008/10003/50007/404 do
    assert.equal(questDm.isPermanentLiveMessageError(Object.assign(new Error("socket"), { code: "ECONNRESET" })), false);
    assert.equal(questDm.isPermanentLiveMessageError(Object.assign(new Error("timeout"), { status: 503 })), false);
    assert.equal(questDm.isPermanentLiveMessageError(Object.assign(new Error("Unknown Message"), { code: 10008 })), true);
    assert.equal(questDm.isPermanentLiveMessageError(Object.assign(new Error("Unknown Channel"), { code: 10003 })), true);
    assert.equal(questDm.isPermanentLiveMessageError(Object.assign(new Error("Cannot DM"), { code: 50007 })), true);

    // 2. NETWORK_ERROR embed renders clear network outage copy & thumbnail
    const netEmbed = runnerStatusHeader.buildQuestErrorEmbed({
        errorType: "NETWORK_ERROR",
        username: "dekquest",
        avatarUrl: "https://cdn.discordapp.com/avatars/123/abc.png"
    }).toJSON();
    assert.match(netEmbed.description, /เครือข่ายหรือ Discord ขัดข้องชั่วคราว \(Token ปกติ\)/);
    assert.equal(netEmbed.thumbnail?.url, "https://cdn.discordapp.com/avatars/123/abc.png");

    // 3. startRunner edits liveMsg only ONCE on fatal failure (no double-edit) and keeps avatar thumbnail
    const origExec = tokenCoordinator.executeWithToken;
    const origFetch = globalThis.fetch;
    tokenCoordinator.executeWithToken = async (_tok, _sub, fn) => fn();
    globalThis.fetch = async () => ({
        ok: false,
        status: 404,
        headers: { get: () => "application/json" },
        text: async () => JSON.stringify({ message: "Not Found" })
    });

    let sendCount = 0;
    let editCount = 0;
    const sentPayloads = [];
    const editedPayloads = [];
    const cachedCdnUrl = "https://cdn.discordapp.com/attachments/1/2/line.png";
    const liveMsgObj = {
        attachments: new Map([["att-line-1", { id: "att-line-1", name: "line.png", url: cachedCdnUrl }]]),
        async edit(payload) {
            editCount++;
            editedPayloads.push(payload);
            return liveMsgObj;
        }
    };
    const mockClient = {
        channels: {
            cache: new Map([["ch-quest-log", {
                isTextBased: () => true,
                async send(payload) {
                    sendCount++;
                    sentPayloads.push(payload);
                    return liveMsgObj;
                }
            }]])
        }
    };

    try {
        const bufA = runnerStatusHeader.getQuestLogLineBuffer();
        const bufB = runnerStatusHeader.getQuestLogLineBuffer();
        assert.ok(Buffer.isBuffer(bufA) && bufA.length > 0);
        assert.equal(bufA, bufB);

        const { task } = await runnerManager.startRunner({
            jobKey: "test-quest-single-edit",
            ownerId: "owner-q1",
            userToken: "fake.quest.token",
            logChannelId: "ch-quest-log",
            client: mockClient,
            mode: "oneshot",
            accountId: "acc-q1",
            username: "dekquest",
            avatarUrl: "https://cdn.discordapp.com/avatars/123/abc.png"
        });
        await task;

        assert.equal(sendCount, 1);
        assert.equal(editCount, 1);
        assert.equal(sentPayloads[0].files?.[0]?.name, runnerStatusHeader.QUEST_LOG_LINE_ATTACHMENT_NAME);
        assert.equal(sentPayloads[0].embeds[0].toJSON().image?.url, "attachment://line.png");
        // Subsequent edits reuse existing attachment via pure JSON (no file re-upload)
        assert.equal(editedPayloads[0].files, undefined);
        assert.deepEqual(editedPayloads[0].attachments, [{ id: "att-line-1" }]);
        const finalEmbed = editedPayloads[0].embeds[0].toJSON();
        assert.equal(finalEmbed.image?.url, cachedCdnUrl);
        assert.equal(finalEmbed.thumbnail?.url, "https://cdn.discordapp.com/avatars/123/abc.png");
    } finally {
        tokenCoordinator.executeWithToken = origExec;
        globalThis.fetch = origFetch;
    }

    // 4. Every Quest Log embed template sets attachment://line.png and deliverQuestLogPayload falls back on 50013
    const templates = [
        runnerStatusHeader.buildOneShotCheckingEmbed({ username: "u" }),
        runnerStatusHeader.buildOneShotProgressEmbed({ username: "u", totalQuests: 2, completedQuests: 1 }),
        runnerStatusHeader.buildOneShotCompletedEmbed({ username: "u", totalQuests: 1, completedQuests: 1, completedQuestList: ["Q1"] }),
        runnerStatusHeader.buildAutoDailyEmbed({ username: "u", status: "running" }),
        runnerStatusHeader.buildQuestErrorEmbed({ errorType: "EXECUTION_FAILED", username: "u" })
    ];
    for (const tpl of templates) {
        assert.equal(tpl.toJSON().image?.url, "attachment://line.png");
    }

    const fallbackAttempts = [];
    await runnerStatusHeader.deliverQuestLogPayload(
        async (payload) => {
            fallbackAttempts.push(payload);
            if (payload.files) {
                throw Object.assign(new Error("Missing Permissions"), { code: 50013 });
            }
            return "ok";
        },
        ({ hasImageAttachment }) => runnerStatusHeader.buildOneShotCheckingEmbed({ username: "u", hasImageAttachment })
    );
    assert.equal(fallbackAttempts.length, 2);
    assert.equal(fallbackAttempts[0].files?.length, 1);
    assert.equal(fallbackAttempts[1].files, undefined);
    assert.equal(fallbackAttempts[1].embeds[0].toJSON().image, undefined);
});

test("questSession.classifyQuestStartupFetchError distinguishes auth/quarantine vs transient/429 errors", () => {
    const emojis = { ERR: "❌", WARN: "⚠️" };
    const authRes = questSession.classifyQuestStartupFetchError(
        0,
        Object.assign(new Error("401 Unauthorized"), { status: 401 }),
        emojis
    );
    assert.ok(authRes.line.includes("❌"));
    assert.match(authRes.statusText, /Token|โทเค็น|ไม่ถูกต้อง|หมดอายุ/i);

    const netRes = questSession.classifyQuestStartupFetchError(
        1,
        Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
        emojis
    );
    assert.ok(netRes.line.includes("⚠️"));
    assert.match(netRes.statusText, /เครือข่าย|เชื่อมต่อ/i);

    const rateRes = questSession.classifyQuestStartupFetchError(
        2,
        Object.assign(new Error("Service Unavailable"), { status: 503 }),
        emojis
    );
    assert.ok(rateRes.line.includes("⚠️"));
    assert.match(rateRes.statusText, /เครือข่าย|ชั่วคราว|503|Discord/i);
});

test("runnerStatusHeader.buildOneShotCompletedEmbed clamps description <= 4096 chars", () => {
    const longQuests = Array.from({ length: 120 }, (_, i) => `Quest #${i + 1} - ${"X".repeat(60)}`);
    const embed = runnerStatusHeader.buildOneShotCompletedEmbed({
        username: "clamped_user",
        totalQuests: longQuests.length,
        completedQuests: longQuests.length,
        completedQuestList: longQuests,
        issues: Array.from({ length: 40 }, (_, i) => `Issue #${i + 1} - ${"Y".repeat(50)}`),
        hasImageAttachment: false,
    });
    const json = embed.toJSON();
    assert.ok(json.description.includes("Quest #1"), "Expected completedQuestList entries to render");
    assert.ok(json.description.endsWith("\n…(มีรายการเพิ่มเติม)"), "Expected clamped description truncation marker");
    assert.ok(json.description.length <= 4096, `Expected <= 4096, got ${json.description.length}`);
});

async function withFreshModules(moduleRelPaths, fn) {
    const entries = moduleRelPaths.map((rel) => {
        const resolved = require.resolve(rel);
        return { rel, resolved, cached: require.cache[resolved] };
    });
    for (const entry of entries) {
        delete require.cache[entry.resolved];
    }
    // eslint-disable-next-line security/detect-non-literal-require
    const loaded = entries.map((entry) => require(entry.rel)); // nosemgrep -- fixed test module array
    try {
        return await fn(loaded);
    } finally {
        for (const mod of loaded) {
            if (typeof mod?.shutdownRunners === "function") {
                await mod.shutdownRunners(200).catch(() => {});
            }
        }
        for (const entry of entries) {
            if (entry.cached) {
                require.cache[entry.resolved] = entry.cached;
            } else {
                delete require.cache[entry.resolved];
            }
        }
    }
}

function makeFakeDiscordToken(idSeed) {
    const b64Id = Buffer.from(String(idSeed)).toString("base64").replace(/=+$/, "");
    return `${b64Id}.XXXXXX.YYYYYYYYYYYYYYYYYYYYYYYYYYY`;
}

test("checkProtectedCommandAccess rejects non-owner on quest and allows owner", async () => {
    const { getConfiguredOwnerIds } = require("../core/env");
    const ownerId = getConfiguredOwnerIds(config)[0] || "661415152146710558";
    const replies = [];
    const nonOwnerInteraction = {
        guild: { id: "g-test-1" },
        commandName: "quest",
        isAutocomplete: () => false,
        isChatInputCommand: () => true,
        user: { id: "not-the-owner-999" },
        member: null,
        replied: false,
        deferred: false,
        reply: async (payload) => replies.push(payload),
    };
    const denied = await checkProtectedCommandAccess(nonOwnerInteraction, config, null);
    assert.deepEqual(denied, { allowed: false });
    assert.equal(replies.length, 1);

    const ownerInteraction = {
        guild: { id: "g-test-1" },
        commandName: "quest",
        isAutocomplete: () => false,
        isChatInputCommand: () => true,
        user: { id: ownerId },
        member: null,
        reply: async () => {
            throw new Error("should not deny owner");
        },
    };
    const allowed = await checkProtectedCommandAccess(ownerInteraction, config, null);
    assert.deepEqual(allowed, { allowed: true });
});

test("runnerManager.startUserQuestSession rejects invalid token format, classifies ECONNRESET, and rolls back scheduled record on startRunner error", async () => {
    const origFetchMe = questSession.fetchMe;
    const origFetchQuests = questSession.fetchQuests;
    const origUpsert = scheduledRunnerStore.upsertScheduledRunner;
    const origDelete = scheduledRunnerStore.deleteScheduledRunner;
    const origSendNoQuestsDm = questDm.sendNoQuestsDM;

    const deletedCalls = [];
    try {
        questDm.sendNoQuestsDM = async () => {};
        questSession.fetchQuests = async () => [];
        questSession.fetchMe = async () => {
            throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        };

        await withFreshModules(["../quest/core/runnerManager"], async ([freshRunnerManager]) => {
            const invalidRes = await freshRunnerManager.startUserQuestSession({
                tokens: ["not-a-valid-token"],
                mode: "oneshot",
                invokerId: "u1",
                invokerTag: "u1#0001",
                guildId: "g1",
                channelId: "c1",
                client: {
                    channels: { cache: new Map(), fetch: async () => null },
                    users: { fetch: async () => ({ id: "u1", createDM: async () => ({ isTextBased: () => true, send: async () => ({ edit: async () => {} }) }) }) },
                },
            });
            const invalidStarted = invalidRes.filter((r) => r.started);
            assert.equal(invalidStarted.length, 0);
            assert.equal(invalidRes.length, 1);

            const netRes = await freshRunnerManager.startUserQuestSession({
                tokens: [makeFakeDiscordToken("111111111111111111")],
                mode: "oneshot",
                invokerId: "u1",
                invokerTag: "u1#0001",
                guildId: "g1",
                channelId: "c1",
                client: {
                    channels: { cache: new Map(), fetch: async () => null },
                    users: { fetch: async () => ({ id: "u1", createDM: async () => ({ isTextBased: () => true, send: async () => ({ edit: async () => {} }) }) }) },
                },
            });
            assert.equal(netRes[0].started, false);
            assert.match(netRes[0].line, /เชื่อมต่อ Discord ไม่สำเร็จชั่วคราว|เครือข่าย/);
        });

        questSession.fetchMe = async () => ({ id: "acc-rollback", username: "rollback_user", avatar: null });
        scheduledRunnerStore.upsertScheduledRunner = async () => ({
            record: { _id: "sched-rollback-1", ownerId: "u1", accountId: "acc-rollback" },
            createdNew: true,
        });
        scheduledRunnerStore.deleteScheduledRunner = async (id, ownerId) => {
            deletedCalls.push([id, ownerId]);
            return true;
        };

        await withFreshModules(["../quest/core/runnerManager"], async ([freshRunnerManager]) => {
            // Pre-start an unrelated scheduled runner occupying jobKey scheduled:sched-rollback-1
            const blockerRunner = await freshRunnerManager.startRunner({
                jobKey: "scheduled:sched-rollback-1",
                ownerId: "u1",
                userToken: makeFakeDiscordToken("222222222222222222"),
                mode: "scheduled",
                scheduleId: "sched-rollback-1",
                accountId: "acc-existing-blocker",
                username: "blocker_user",
                avatarUrl: "https://cdn.discordapp.com/embed/avatars/0.png",
                client: {
                    channels: { cache: new Map(), fetch: async () => null },
                    users: { fetch: async () => ({ id: "u1", createDM: async () => ({ isTextBased: () => true, send: async () => ({ edit: async () => {} }) }) }) },
                },
            });

            const rollbackRes = await freshRunnerManager.startUserQuestSession({
                tokens: [makeFakeDiscordToken("333333333333333333")],
                mode: "scheduled",
                invokerId: "u1",
                invokerTag: "u1#0001",
                guildId: "g1",
                channelId: "c1",
                client: {
                    channels: { cache: new Map(), fetch: async () => null },
                    users: { fetch: async () => ({ id: "u1", createDM: async () => ({ isTextBased: () => true, send: async () => ({ edit: async () => {} }) }) }) },
                },
            });
            assert.equal(rollbackRes[0].started, false);
            assert.deepEqual(deletedCalls, [["sched-rollback-1", "u1"]]);

            blockerRunner.controller.abort();
            await blockerRunner.task.catch(() => {});
        });
    } finally {
        questSession.fetchMe = origFetchMe;
        questSession.fetchQuests = origFetchQuests;
        scheduledRunnerStore.upsertScheduledRunner = origUpsert;
        scheduledRunnerStore.deleteScheduledRunner = origDelete;
        questDm.sendNoQuestsDM = origSendNoQuestsDm;
    }
});

test("runnerManager.startRunner oneshot preserves partial completed quest and issues across logout without overwriting final summary", async () => {
    const origFetchMe = questSession.fetchMe;
    const origFetchQuests = questSession.fetchQuests;
    const origEnrollQuest = questSession.enrollQuest;
    const origRunVideoQuest = questSession.runVideoQuest;
    const origFetchFreshQuest = questSession.fetchFreshQuest;
    const origWaitForQuestState = questSession.waitForQuestState;
    const origClaimQuest = questSession.claimQuest;
    const origFetchUserStatus = questSession.fetchUserStatus;
    const origRestoreUserStatus = questSession.restoreUserStatus;
    const origSendSummaryDm = questDm.sendQuestSummaryDM;
    const origSendNoQuestsDm = questDm.sendNoQuestsDM;
    const origSendAuthFailDm = questDm.sendQuestAuthFailureDM;

    const liveEdits = [];
    const liveMsg = {
        id: "live-msg-1",
        edit: async (payload) => {
            liveEdits.push(payload);
            return liveMsg;
        },
        delete: async () => {},
    };
    const fakeChannel = {
        id: "ch-1",
        isTextBased: () => true,
        send: async (payload) => {
            liveEdits.push(payload);
            return liveMsg;
        },
    };
    const fakeClient = {
        channels: {
            cache: new Map([["ch-1", fakeChannel]]),
            fetch: async () => fakeChannel,
        },
        users: {
            fetch: async () => ({ id: "owner-1", createDM: async () => fakeChannel }),
        },
    };

    try {
        questSession.fetchMe = async () => ({ id: "acc-preserve-1", username: "preserve_user", avatar: null });
        questSession.fetchUserStatus = async () => null;
        questSession.restoreUserStatus = async () => true;
        questDm.sendNoQuestsDM = async () => {};
        questDm.sendQuestAuthFailureDM = async () => {};
        questSession.claimQuest = async () => ({ claimed: true });

        let q1Enrolled = false;
        let q1Done = false;
        let q2Failed = false;
        const makeQ1 = () => ({
            id: "q1",
            name: "Watch Video",
            eventName: "WATCH_VIDEO",
            secondsNeeded: 10,
            progressSecs: q1Done ? 10 : 0,
            progress: q1Done ? 100 : 0,
            enrolled: q1Enrolled || q1Done,
            completed: q1Done,
            claimed: q1Done,
            expiresAtMs: Date.now() + 86400000,
        });
        const makeQ2 = () => ({
            id: "q2",
            name: "Watch B Fail",
            eventName: "WATCH_VIDEO",
            secondsNeeded: 10,
            progressSecs: 0,
            progress: 0,
            enrolled: false,
            completed: false,
            claimed: false,
            expiresAtMs: Date.now() + 86400000,
        });

        questSession.fetchQuests = async () => {
            const list = [makeQ1()];
            if (!q2Failed) list.push(makeQ2());
            return list;
        };
        questSession.enrollQuest = async (_tok, questId) => {
            if (questId === "q2") {
                q2Failed = true;
                throw new questSession.QuestCompatibilityError("Enroll rejected in test", { status: 400 });
            }
            if (questId === "q1") q1Enrolled = true;
            return true;
        };
        questSession.runVideoQuest = async (_tok, quest, _sig, onProg) => {
            if (quest?.id === "q1") {
                q1Done = true;
                if (typeof onProg === "function") await onProg(makeQ1());
            }
            return { completed: true, progressSecs: 10 };
        };
        questSession.fetchFreshQuest = async (_tok, questId) => {
            if (questId === "q1") return makeQ1();
            return makeQ2();
        };
        questSession.waitForQuestState = async (_tok, questId) => (questId === "q1" ? makeQ1() : makeQ2());

        await withFreshModules(["../quest/core/runnerManager"], async ([freshRunnerManager]) => {
            const runner = await freshRunnerManager.startRunner({
                jobKey: "job-oneshot-preserve-test",
                ownerId: "owner-1",
                userToken: makeFakeDiscordToken("444444444444444444"),
                mode: "oneshot",
                logChannelId: "ch-1",
                accountId: "acc-preserve-1",
                username: "preserve_user",
                avatarUrl: "https://cdn.discordapp.com/embed/avatars/0.png",
                client: fakeClient,
            });
            await runner.task;
        });

        assert.ok(liveEdits.length >= 2, "Expected liveMsg to receive initial send + final summary edit");
        const lastEdit = liveEdits[liveEdits.length - 1];
        const desc = lastEdit.embeds[0].toJSON().description;
        assert.ok(desc.includes("Watch Video"), `Expected completed quest in final embed, got:\n${desc}`);
        assert.ok(desc.includes("Watch B Fail"), `Expected issues preserved in final embed, got:\n${desc}`);
        assert.match(desc, /เสร็จสิ้นแล้ว/);
    } finally {
        questSession.fetchMe = origFetchMe;
        questSession.fetchQuests = origFetchQuests;
        questSession.enrollQuest = origEnrollQuest;
        questSession.runVideoQuest = origRunVideoQuest;
        questSession.fetchFreshQuest = origFetchFreshQuest;
        questSession.waitForQuestState = origWaitForQuestState;
        questSession.claimQuest = origClaimQuest;
        questSession.fetchUserStatus = origFetchUserStatus;
        questSession.restoreUserStatus = origRestoreUserStatus;
        questDm.sendQuestSummaryDM = origSendSummaryDm;
        questDm.sendNoQuestsDM = origSendNoQuestsDm;
        questDm.sendQuestAuthFailureDM = origSendAuthFailDm;
    }
});

test("commands/quest handles 50013 banner fallback, stop panel listing active one-shot jobs, selecting job:<key>, and modal cleanToken", async () => {
    const origGetUserJobs = runnerManager.getUserJobs;
    const origStopJob = runnerManager.stopJob;
    const origListScheduled = scheduledRunnerStore.listScheduledRunners;
    const origStartUserSession = runnerManager.startUserQuestSession;
    const { getConfiguredOwnerIds } = require("../core/env");
    const ownerId = getConfiguredOwnerIds(config)[0] || "661415152146710558";

    try {
        runnerManager.getUserJobs = () => [
            {
                key: "oneshot_key_1",
                mode: "oneshot",
                username: "active_oneshot_user",
                accountId: "acc-os-1",
            },
        ];
        scheduledRunnerStore.listScheduledRunners = async () => [];
        const stoppedKeys = [];
        runnerManager.stopJob = (_ownerId, key) => {
            stoppedKeys.push(key);
            return true;
        };
        let capturedTokens = null;
        runnerManager.startUserQuestSession = async ({ tokens }) => {
            capturedTokens = tokens;
            return [{ started: true, line: "✅ started" }];
        };

        await withFreshModules(["../quest", "../commands/quest"], async ([_freshQuestIdx, freshQuestCommand]) => {
            // 1. handleQuestCommand 50013 fallback
            const commandReplies = [];
            await freshQuestCommand.handleQuestCommand({
                user: { id: ownerId },
                options: {
                    getSubcommand: () => "panel",
                    getBoolean: () => false,
                    getChannel: () => null,
                },
                deferred: true,
                replied: false,
                deferReply: async () => {},
                editReply: async (payload) => {
                    commandReplies.push(payload);
                    if (payload.files) {
                        throw Object.assign(new Error("Missing Permissions"), { code: 50013 });
                    }
                },
                reply: async (payload) => {
                    commandReplies.push(payload);
                },
            });
            assert.equal(commandReplies.length, 2);
            assert.ok(commandReplies[0].files?.length >= 1);
            assert.equal(commandReplies[1].files, undefined);

            // 2. handleQuestButton stop panel lists active one-shot + Refresh button
            const stopBtnReplies = [];
            await freshQuestCommand.handleQuestButton({
                customId: IDS.BTN_QUEST_STOP,
                user: { id: "u-stop-1" },
                deferred: true,
                replied: false,
                deferReply: async () => {},
                editReply: async (payload) => stopBtnReplies.push(payload),
            });
            assert.equal(stopBtnReplies.length, 1);
            const rows = stopBtnReplies[0].components;
            const selectMenuJson = rows[0].components[0].toJSON();
            assert.equal(selectMenuJson.options[0].value, "job:oneshot_key_1");
            const btnIds = rows[1].components.map((c) => c.toJSON().custom_id);
            assert.ok(btnIds.includes(IDS.BTN_QUEST_REFRESH));
            assert.ok(btnIds.includes(IDS.BTN_QUEST_STOP_ALL));

            // 3. handleQuestSelect stops individual job:<key>
            const selectUpdates = [];
            await freshQuestCommand.handleQuestSelect({
                customId: IDS.SELECT_QUEST_STOP,
                user: { id: "u-stop-1" },
                values: ["job:oneshot_key_1"],
                deferred: true,
                replied: false,
                deferUpdate: async () => {},
                editReply: async (payload) => selectUpdates.push(payload),
            });
            assert.deepEqual(stoppedKeys, ["oneshot_key_1"]);
            assert.equal(selectUpdates.length, 1);

            // 4. handleQuestModalSubmit normalizes wrapped tokens with cleanToken
            const wrappedFakeToken = makeFakeDiscordToken("111111111111111111");
            await freshQuestCommand.handleQuestModalSubmit({
                customId: `${IDS.MODAL_QUEST_PREFIX}oneshot`,
                user: { id: "u-modal-1", tag: "u-modal-1#0", displayAvatarURL: () => null },
                guildId: "g-1",
                guild: { name: "G", iconURL: () => null },
                channelId: "c-1",
                channel: { name: "general" },
                client: {},
                fields: {
                    getTextInputValue: () => `\`"${wrappedFakeToken}"\``,
                },
                deferred: true,
                replied: false,
                deferReply: async () => {},
                editReply: async () => {},
            });
            assert.deepEqual(capturedTokens, [wrappedFakeToken]);
        });
    } finally {
        runnerManager.getUserJobs = origGetUserJobs;
        runnerManager.stopJob = origStopJob;
        scheduledRunnerStore.listScheduledRunners = origListScheduled;
        runnerManager.startUserQuestSession = origStartUserSession;
    }
});

test("Bot API endpoints in tokenChecker and tokenProfileHelper target v10 with live discord.js User-Agent and safe clientProfile env parsing", async () => {
    const clientProfile = require("../quest/core/clientProfile");
    const tokenChecker = require("../features/tokenChecker");
    const tokenProfileHelper = require("../tokens/coordinator/tokenProfileHelper");
    const { version: djsVersion } = require("discord.js");

    assert.equal(clientProfile.getDiscordBotUserAgent(), `DiscordBot (https://github.com/discordjs/discord.js, ${djsVersion})`);
    const botHeaders = clientProfile.buildBotHeaders("abc.def.ghi");
    assert.equal(botHeaders.Authorization, "Bot abc.def.ghi");
    assert.equal(botHeaders["User-Agent"], clientProfile.getDiscordBotUserAgent());

    const endpoints = tokenChecker._test.DISCORD_API_ENDPOINTS;
    assert.equal(endpoints.get("botUserMe"), "https://discord.com/api/v10/users/@me");
    assert.equal(endpoints.get("botAppMe"), "https://discord.com/api/v10/oauth2/applications/@me");
    assert.equal(endpoints.get("botGuilds"), "https://discord.com/api/v10/users/@me/guilds");
    assert.equal(endpoints.get("userMe"), "https://discord.com/api/v9/users/@me");
    assert.equal(endpoints.get("billingSubs"), "https://discord.com/api/v9/users/@me/billing/subscriptions");

    const origBuildEnv = process.env.DISCORD_BUILD_NUMBER;
    process.env.DISCORD_BUILD_NUMBER = "not-a-number";
    try {
        await withFreshModules(["../quest/core/clientProfile"], async ([freshProfile]) => {
            assert.equal(freshProfile.liveProfile.buildNumber, 572700);
        });
    } finally {
        if (origBuildEnv === undefined) delete process.env.DISCORD_BUILD_NUMBER;
        else process.env.DISCORD_BUILD_NUMBER = origBuildEnv;
    }

    const origFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
        calls.push({ url, headers: init?.headers || {} });
        if (url.includes("/api/v9/users/@me")) {
            return { ok: false, status: 401, json: async () => null };
        }
        return {
            ok: true,
            status: 200,
            json: async () => ({ id: "999999999999999999", username: "bot_v10", bot: true }),
        };
    };

    try {
        const res = await tokenChecker.fetchDiscordBot("bot-tok");
        assert.equal(res.ok, true);
        assert.equal(calls[0].url, "https://discord.com/api/v10/users/@me");
        assert.equal(calls[0].headers["User-Agent"], clientProfile.getDiscordBotUserAgent());

        calls.length = 0;
        const fakeTok = makeFakeDiscordToken("666666666666666666");
        const profile = await tokenProfileHelper.fetchTokenProfileLive(fakeTok);
        assert.equal(profile?.isBot, true);
        assert.equal(calls[0].url, "https://discord.com/api/v9/users/@me");
        assert.equal(calls[1].url, "https://discord.com/api/v10/users/@me");
        assert.equal(calls[1].headers["User-Agent"], clientProfile.getDiscordBotUserAgent());
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("Phase A/B/C: RateLimiter 429 seconds heuristic, abortable sleep, and DM outbox retention on zero upsert", async () => {
    const { parseRetryAfterFromHeadersAndData } = require("../quest/utils/httpRetry");
    const rateLimiterMod = require("../tokens/coordinator/rateLimiter");
    const executionMod = require("../tokens/coordinator/execution");

    // 30 seconds in body should map to ~30100ms, NOT 300ms (previous >= 20 bug)
    const retryInfoMs = parseRetryAfterFromHeadersAndData(
        { "retry-after": "30", "x-ratelimit-remaining": "0" },
        { retry_after: 30 }
    );
    assert.equal(retryInfoMs, 30000);
    assert.equal(rateLimiterMod._parse429WaitMs({ retryAfterMs: 30000 }), 30100);
    assert.equal(rateLimiterMod._parse429WaitMs({ data: { retry_after: 30 } }), 30100);
    assert.equal(
        rateLimiterMod._parse429WaitMs({ headers: { "x-ratelimit-reset-after": "2.5" } }),
        2600
    );

    // AbortSignal aborts 429 backoff sleep immediately without waiting full cooldown
    const ac = new AbortController();
    const origConsoleWarn = console.warn;
    console.warn = () => {};
    try {
        const startedAt = Date.now();
        setTimeout(() => ac.abort(), 15);
        await assert.rejects(
            () => tokenCoordinator.executeWithToken(
                makeFakeDiscordToken("777777777777777777"),
                "quest",
                async () => {
                    throw Object.assign(new Error("Too Many Requests"), { status: 429, retryAfterMs: 60000 });
                },
                { maxRetries: 1, signal: ac.signal }
            ),
            (err) => err?.name === "AbortError"
        );
        assert.ok(Date.now() - startedAt < 500, "429 retry sleep should abort well before 60s");
    } finally {
        console.warn = origConsoleWarn;
        tokenCoordinator.reset();
    }

    // dmService must keep volatile record if updateOne affects 0 rows
    const volatileOutbox = dmService._test.volatileOutbox;
    volatileOutbox.clear();
    const origDbReady = dmService._test.databaseReady;
    const dmModel = require("../dm/model");
    const origUpdateOne = dmModel.updateOne;
    dmService._test.setDatabaseReadyForTest(true);
    let upsertFlags = null;
    dmModel.updateOne = async (_filter, _update, opts) => {
        upsertFlags = opts;
        return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
    };
    try {
        volatileOutbox.set("evt-keep", {
            eventKey: "evt-keep",
            recipientId: "123456789012345678",
            category: "system",
            payload: { content: "hi" },
            expiresAt: new Date(Date.now() + 60000)
        });
        await dmService.persistVolatileOutbox();
        assert.equal(upsertFlags?.upsert, true);
        assert.equal(volatileOutbox.has("evt-keep"), true);

        dmModel.updateOne = async () => ({ matchedCount: 0, modifiedCount: 0, upsertedCount: 1 });
        await dmService.persistVolatileOutbox();
        assert.equal(volatileOutbox.has("evt-keep"), false);
    } finally {
        dmModel.updateOne = origUpdateOne;
        dmService._test.setDatabaseReadyForTest(null);
        volatileOutbox.clear();
        void origDbReady;
    }
});

test("Phase B/C: httpCompression, CSP nonce injection, shutdown mutating API guard, and SQLite StatementCache", () => {
    const zlib = require("node:zlib");
    const {
        applySecurityHeaders,
        applyReadinessShutdownGuard
    } = require("../core/http");
    const { createCompressionMiddleware } = require("../core/httpCompression");
    const { StatementCache } = require("../../database/sqlite/utils/statementCache");

    // 1) Security headers: CSP nonce + HSTS on production HTTPS
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
        const headers = new Map();
        const req = { secure: true, headers: {} };
        const res = {
            locals: {},
            setHeader: (k, v) => headers.set(k.toLowerCase(), v),
            getHeader: (k) => headers.get(k.toLowerCase()),
            send: (body) => body
        };
        applySecurityHeaders(req, res, () => {});
        const nonce = res.locals.cspNonce;
        assert.ok(typeof nonce === "string" && nonce.length >= 16);
        assert.equal(headers.get("strict-transport-security"), "max-age=31536000; includeSubDomains");

        const htmlOut = res.send("<html><body><script>console.log(1)</script></body></html>");
        assert.ok(htmlOut.includes(`<script nonce="${nonce}">`));
        assert.ok(headers.get("content-security-policy").includes(`'nonce-${nonce}'`));
    } finally {
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;
    }

    // 2) Compression middleware compresses large payloads and skips SSE
    const compress = createCompressionMiddleware({ thresholdBytes: 128 });
    {
        const headers = new Map([["content-type", "application/json; charset=utf-8"]]);
        let sentBody = null;
        const res = {
            headersSent: false,
            setHeader: (k, v) => headers.set(k.toLowerCase(), v),
            getHeader: (k) => headers.get(k.toLowerCase()),
            removeHeader: (k) => headers.delete(k.toLowerCase()),
            send: (body) => { sentBody = body; return body; }
        };
        compress({ method: "GET", path: "/api/status", headers: { "accept-encoding": "gzip" } }, res, () => {});
        const largeJson = JSON.stringify({ items: Array.from({ length: 40 }, (_, i) => `row-${i}`) });
        res.send(largeJson);
        assert.equal(headers.get("content-encoding"), "gzip");
        assert.ok(Buffer.isBuffer(sentBody));
        assert.equal(zlib.gunzipSync(sentBody).toString("utf8"), largeJson);
    }
    {
        let nextCalled = false;
        const origSend = () => {};
        const res = { send: origSend };
        compress({ method: "GET", path: "/api/events", headers: { "accept-encoding": "gzip" } }, res, () => {
            nextCalled = true;
        });
        assert.equal(nextCalled, true);
        assert.strictEqual(res.send, origSend);
    }

    // 3) Shutdown guard blocks /auth/* and mutating /api/* with 503 while leaving GET /api/* alone
    const prevShuttingDown = global.__APP_SHUTTING_DOWN;
    global.__APP_SHUTTING_DOWN = true;
    try {
        const makeRes = () => {
            let statusCode = 200;
            let jsonBody = null;
            return {
                status: (code) => { statusCode = code; return { json: (b) => { jsonBody = b; return b; } }; },
                result: () => ({ statusCode, jsonBody })
            };
        };

        const postAuthRes = makeRes();
        applyReadinessShutdownGuard({ method: "POST", path: "/auth/pin" }, postAuthRes, () => {
            assert.fail("POST /auth/pin should be rejected during shutdown");
        });
        assert.equal(postAuthRes.result().statusCode, 503);

        const postApiRes = makeRes();
        applyReadinessShutdownGuard({ method: "POST", path: "/api/voice/start" }, postApiRes, () => {
            assert.fail("Mutating API should be rejected during shutdown");
        });
        assert.equal(postApiRes.result().statusCode, 503);

        let getApiAllowed = false;
        applyReadinessShutdownGuard({ method: "GET", path: "/api/status" }, makeRes(), () => {
            getApiAllowed = true;
        });
        assert.equal(getApiAllowed, true);
    } finally {
        global.__APP_SHUTTING_DOWN = prevShuttingDown;
    }

    // 4) StatementCache prepares once per (db, sql) pair
    const cache = new StatementCache();
    let prepareCalls = 0;
    const fakeDb = { prepare: (sql) => ({ sql, n: ++prepareCalls }) };
    const s1 = cache.prepare(fakeDb, "SELECT 1");
    const s2 = cache.prepare(fakeDb, "SELECT 1");
    assert.strictEqual(s1, s2);
    assert.equal(prepareCalls, 1);
});

test("Phase B/C: IP lookup single-flight deduplication, componentsV2, slash command contexts, telemetry & JSON logs", async () => {
    const ipUtils = require("../verification/utils/ipUtils");
    const { MessageFlags, InteractionContextType, ApplicationIntegrationType } = require("discord.js");
    const {
        buildContainerCard,
        buildThumbnailSection,
        buildComponentsV2Payload,
        buildLabelModal
    } = require("../core/componentsV2");
    const { slashCommandsData } = require("../commands/registry");
    const { registerCommandsWithRetry } = require("../commands/registration");
    const {
        registerRealtimeAndMetricsRoutes,
        buildPrometheusMetricsText
    } = require("../index/telemetryEndpoints");
    const safeLogger = require("../core/safeLogger");

    // 1) IP single-flight dedupe
    ipUtils.stopLookupCacheCleanup();
    const origFetch = globalThis.fetch;
    const origEncryptionKey = process.env.ENCRYPTION_KEY;
    const origApiSecret = process.env.API_SECRET;
    process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    process.env.API_SECRET = "test-api-secret-for-ip-lookup-hash";
    let fetchCount = 0;
    globalThis.fetch = async () => {
        fetchCount++;
        await new Promise((r) => setTimeout(r, 20));
        return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-length": "120" }),
            text: async () => JSON.stringify({
                status: "success",
                country: "Thailand",
                countryCode: "TH",
                city: "Bangkok",
                isp: "AIS Fibre",
                org: "AIS",
                proxy: false,
                hosting: false,
                mobile: false
            })
        };
    };
    try {
        const [a, b] = await Promise.all([
            ipUtils.lookupIP("1.1.1.1"),
            ipUtils.lookupIP("1.1.1.1")
        ]);
        assert.equal(a.countryCode, "TH");
        assert.equal(b.countryCode, "TH");
        // Single logical lookup fans out to configured providers at most once (<= 3 provider calls total, not 2x)
        assert.ok(fetchCount >= 1 && fetchCount <= 3, `expected deduplicated lookup fetches, got ${fetchCount}`);
    } finally {
        globalThis.fetch = origFetch;
        if (origEncryptionKey === undefined) delete process.env.ENCRYPTION_KEY;
        else process.env.ENCRYPTION_KEY = origEncryptionKey;
        if (origApiSecret === undefined) delete process.env.API_SECRET;
        else process.env.API_SECRET = origApiSecret;
        ipUtils.cleanupLookupCache();
    }

    // 2) Components V2 + LabelModal + Slash Contexts + registration hash skip
    const card = buildContainerCard({
        accentColor: "#6366f1",
        sections: [buildThumbnailSection({ lines: ["**Status**", "Online"], thumbnailUrl: "https://cdn.discordapp.com/embed/avatars/0.png" })],
        textBlocks: ["Token Hub Healthy"]
    });
    const payload = buildComponentsV2Payload({ containers: [card], ephemeral: true });
    assert.equal((payload.flags & MessageFlags.IsComponentsV2) !== 0, true);
    assert.equal((payload.flags & MessageFlags.Ephemeral) !== 0, true);
    const modal = buildLabelModal({
        customId: "test_modal",
        title: "Test",
        fields: [{ customId: "f1", label: "Field 1", description: "Desc 1" }]
    });
    assert.equal(modal.toJSON().custom_id, "test_modal");

    const slashData = slashCommandsData;
    assert.ok(slashData.length > 0);
    for (const cmd of slashData) {
        assert.deepEqual(cmd.contexts, [InteractionContextType.Guild]);
        assert.deepEqual(cmd.integrationTypes, [ApplicationIntegrationType.GuildInstall]);
    }

    let commandSetCalls = 0;
    const mockAppClient = {
        commands: {
            set: async () => { commandSetCalls++; }
        }
    };
    const r1 = await registerCommandsWithRetry({ application: mockAppClient, payload: slashData, skipIfUnchanged: true });
    const r2 = await registerCommandsWithRetry({ application: mockAppClient, payload: slashData, skipIfUnchanged: true });
    assert.equal(r1.ok, true);
    assert.equal(r1.skipped, false);
    assert.equal(r2.ok, true);
    assert.equal(r2.skipped, true);
    assert.equal(commandSetCalls, 1);

    // 3) Telemetry routes + Prometheus metrics + JSON logging
    const metricsText = buildPrometheusMetricsText({
        sessionManager: { getAllSessions: () => new Map([["s1", {}]]), systemMetrics: { requests: 7, errors: 1, reconnects: 2 } },
        client: { guilds: { cache: new Map([["g1", {}]]) } },
        dmService: { getDiagnostics: () => ({ volatileOutbox: 3 }) },
        tokenCoordinator: { getStatusSummary: () => ({ activeTokens: 4, quarantinedCount: 1 }) }
    });
    assert.match(metricsText, /voice_sessions_active 1/);
    assert.match(metricsText, /token_hub_active_tokens 4/);
    assert.match(metricsText, /dm_outbox_volatile_size 3/);

    const routes = new Map();
    const fakeExpressApp = { get: (path, fn) => routes.set(path, fn) };
    const telemetryHandle = registerRealtimeAndMetricsRoutes({
        app: fakeExpressApp,
        checkAuth: () => true,
        sessionManager: { getAllSessions: () => new Map(), systemMetrics: { requests: 0, errors: 0, reconnects: 0 } },
        voiceWorker: { getVoiceLogs: () => [{ type: "connect", account: "a" }] },
        webLogs: [{ type: "info", time: "12:00", msg: "boot" }],
        MAX_LOGS: 50,
        client: { guilds: { cache: new Map() } },
        config: {},
        botReadyAt: Date.now(),
        serializeVoiceSession: (s) => s,
        getSessionToken: () => null,
        buildRuntimeStatusPayload: () => ({ ready: true }),
        dmService: { getDiagnostics: () => ({ volatileOutbox: 0 }) },
        tokenCoordinator
    });
    assert.equal(routes.has("/api/logs/voice"), true);
    assert.equal(routes.has("/api/events"), true);
    assert.equal(routes.has("/metrics"), true);
    telemetryHandle.closeAllStreams();

    const prevLogFormat = process.env.LOG_FORMAT;
    process.env.LOG_FORMAT = "json";
    try {
        const line = safeLogger.formatStructured("warn", "TEST_EVENT", { detail: "ok" });
        const parsed = JSON.parse(line);
        assert.equal(parsed.level, "WARN");
        assert.equal(parsed.event, "TEST_EVENT");
        assert.equal(parsed.detail, "ok");
    } finally {
        if (prevLogFormat === undefined) delete process.env.LOG_FORMAT;
        else process.env.LOG_FORMAT = prevLogFormat;
    }
});

test("discordBuilders re-exports Components V2 builders", () => {
    const discordBuilders = require("../core/discordBuilders");
    assert.equal(typeof discordBuilders.buildContainerCard, "function");
    assert.equal(typeof discordBuilders.buildLabelModal, "function");
    assert.equal(typeof discordBuilders.buildComponentsV2Payload, "function");
});

test("runnerManager.startRunner oneshot isolates exhausted transient errors on first quest and continues second quest", async () => {
    const origFetchMe = questSession.fetchMe;
    const origFetchQuests = questSession.fetchQuests;
    const origEnrollQuest = questSession.enrollQuest;
    const origRunVideoQuest = questSession.runVideoQuest;
    const origFetchFreshQuest = questSession.fetchFreshQuest;
    const origWaitForQuestState = questSession.waitForQuestState;
    const origClaimQuest = questSession.claimQuest;
    const origFetchUserStatus = questSession.fetchUserStatus;
    const origRestoreUserStatus = questSession.restoreUserStatus;
    const origRunWithRetry = runnerSchedule.runOneShotRoundWithTransientRetry;
    const origSendSummaryDm = questDm.sendQuestSummaryDM;
    const origSendNoQuestsDm = questDm.sendNoQuestsDM;
    const origSendAuthFailDm = questDm.sendQuestAuthFailureDM;

    const liveEdits = [];
    const liveMsg = {
        id: "live-msg-transient-isolation",
        edit: async (payload) => {
            liveEdits.push(payload);
            return liveMsg;
        },
        delete: async () => {},
    };
    const fakeChannel = {
        id: "ch-iso-1",
        isTextBased: () => true,
        send: async (payload) => {
            liveEdits.push(payload);
            return liveMsg;
        },
    };
    const fakeClient = {
        channels: {
            cache: new Map([["ch-iso-1", fakeChannel]]),
            fetch: async () => fakeChannel,
        },
        users: {
            fetch: async () => ({ id: "owner-1", createDM: async () => fakeChannel }),
        },
    };

    try {
        runnerSchedule.runOneShotRoundWithTransientRetry = (opts) =>
            origRunWithRetry({ ...opts, delaysMs: [1, 1] });
        questSession.fetchMe = async () => ({ id: "acc-iso-1", username: "iso_user", avatar: null });
        questSession.fetchUserStatus = async () => null;
        questSession.restoreUserStatus = async () => true;
        questDm.sendNoQuestsDM = async () => {};
        questDm.sendQuestAuthFailureDM = async () => {};
        questSession.claimQuest = async () => ({ claimed: true });

        let q2Done = false;
        const q1 = {
            id: "q-iso-1",
            name: "First Transient Quest",
            eventName: "WATCH_VIDEO",
            secondsNeeded: 10,
            progressSecs: 0,
            progress: 0,
            enrolled: true,
            completed: false,
            claimed: false,
            expiresAtMs: Date.now() + 86400000,
        };
        const makeQ2 = () => ({
            id: "q-iso-2",
            name: "Second Healthy Quest",
            eventName: "WATCH_VIDEO",
            secondsNeeded: 10,
            progressSecs: q2Done ? 10 : 0,
            progress: q2Done ? 100 : 0,
            enrolled: true,
            completed: q2Done,
            claimed: q2Done,
            expiresAtMs: Date.now() + 86400000,
        });

        questSession.fetchQuests = async () => [q1, makeQ2()];
        questSession.fetchFreshQuest = async (_tok, questId) => {
            if (questId === "q-iso-1") {
                throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
            }
            return makeQ2();
        };
        questSession.enrollQuest = async () => true;
        questSession.runVideoQuest = async (_tok, quest, _sig, onProg) => {
            if (quest?.id === "q-iso-2") {
                q2Done = true;
                if (typeof onProg === "function") await onProg(makeQ2());
            }
            return { completed: true, progressSecs: 10 };
        };
        questSession.waitForQuestState = async (_tok, questId) => (questId === "q-iso-2" ? makeQ2() : q1);

        await withFreshModules(["../quest/core/runnerManager"], async ([freshRunnerManager]) => {
            const runner = await freshRunnerManager.startRunner({
                jobKey: "job-oneshot-transient-isolation",
                ownerId: "owner-1",
                userToken: makeFakeDiscordToken("555555555555555555"),
                mode: "oneshot",
                logChannelId: "ch-iso-1",
                accountId: "acc-iso-1",
                username: "iso_user",
                avatarUrl: "https://cdn.discordapp.com/embed/avatars/0.png",
                client: fakeClient,
            });
            await runner.task;
        });

        const lastEdit = liveEdits[liveEdits.length - 1];
        const desc = lastEdit.embeds[0].toJSON().description;
        assert.equal(q2Done, true, "Expected the second quest to run to completion");
        assert.ok(desc.includes("Second Healthy Quest"), `Expected second quest completed in final embed, got:\n${desc}`);
        assert.ok(desc.includes("First Transient Quest"), `Expected failed first quest reported in final embed, got:\n${desc}`);
    } finally {
        runnerSchedule.runOneShotRoundWithTransientRetry = origRunWithRetry;
        questSession.fetchMe = origFetchMe;
        questSession.fetchQuests = origFetchQuests;
        questSession.enrollQuest = origEnrollQuest;
        questSession.runVideoQuest = origRunVideoQuest;
        questSession.fetchFreshQuest = origFetchFreshQuest;
        questSession.waitForQuestState = origWaitForQuestState;
        questSession.claimQuest = origClaimQuest;
        questSession.fetchUserStatus = origFetchUserStatus;
        questSession.restoreUserStatus = origRestoreUserStatus;
        questDm.sendQuestSummaryDM = origSendSummaryDm;
        questDm.sendNoQuestsDM = origSendNoQuestsDm;
        questDm.sendQuestAuthFailureDM = origSendAuthFailDm;
    }
});

test("scheduledRunnerStore & runnerManager: lookup errors propagate and existing schedule is restored on startRunner failure", async () => {
    const repoFacade = require("../../database/repositories/quest");
    const origGetRepo = repoFacade.getScheduledRunnerRepository;
    const origFetchMe = questSession.fetchMe;

    let currentDoc = {
        _id: "sched-existing-1",
        ownerId: "u-sched-restore",
        guildId: "g-old",
        channelId: "c-old",
        accountId: "acc-restore-1",
        username: "old_name",
        token_ciphertext: "old-ct",
        token_iv: "old-iv",
        token_tag: "old-tag",
        token_salt: "old-salt",
        mode: "scheduled",
        enabled: false,
        lastError: "previous_err",
        nextCheckAt: null
    };
    const updateHistory = [];
    let shouldFailFind = true;

    repoFacade.getScheduledRunnerRepository = () => ({
        findOne: async () => {
            if (shouldFailFind) throw new Error("SQLITE_BUSY");
            return { ...currentDoc };
        },
        updateById: async (id, patch) => {
            updateHistory.push({ id, patch });
            currentDoc = { ...currentDoc, ...patch };
            return { ...currentDoc };
        },
        create: async (doc) => ({ _id: "unexpected", ...doc })
    });

    try {
        await assert.rejects(
            () => scheduledRunnerStore.upsertScheduledRunner({
                ownerId: "u-sched-restore",
                guildId: "g-new",
                channelId: "c-new",
                accountId: "acc-restore-1",
                username: "new_name",
                token: makeFakeDiscordToken("666666666666666666")
            }),
            /SQLITE_BUSY/
        );

        shouldFailFind = false;
        questSession.fetchMe = async () => ({ id: "acc-restore-1", username: "new_name", avatar: null });
        await withFreshModules(["../quest/core/runnerManager"], async ([freshRunnerManager]) => {
            // Pre-occupy scheduled:sched-existing-1 so startRunner throws
            const blocker = await freshRunnerManager.startRunner({
                jobKey: "scheduled:sched-existing-1",
                ownerId: "u-sched-restore",
                userToken: makeFakeDiscordToken("777777777777777777"),
                mode: "scheduled",
                scheduleId: "sched-existing-1",
                accountId: "acc-blocker",
                username: "blocker",
                avatarUrl: "https://cdn.discordapp.com/embed/avatars/0.png",
                client: {
                    channels: { cache: new Map(), fetch: async () => null },
                    users: { fetch: async () => ({ id: "u-sched-restore", createDM: async () => ({ isTextBased: () => true, send: async () => ({ edit: async () => {} }) }) }) }
                }
            });

            const res = await freshRunnerManager.startUserQuestSession({
                tokens: [makeFakeDiscordToken("666666666666666666")],
                mode: "scheduled",
                invokerId: "u-sched-restore",
                invokerTag: "u#1",
                guildId: "g-new",
                channelId: "c-new",
                logChannelId: "c-new",
                client: {
                    channels: { cache: new Map(), fetch: async () => null },
                    users: { fetch: async () => ({ id: "u-sched-restore", createDM: async () => ({ isTextBased: () => true, send: async () => ({ edit: async () => {} }) }) }) }
                }
            });
            assert.equal(res[0].started, false);
            assert.equal(currentDoc.token_ciphertext, "old-ct");
            assert.equal(currentDoc.enabled, false);
            assert.equal(currentDoc.channelId, "c-old");

            blocker.controller.abort();
            await blocker.task.catch(() => {});
        });
    } finally {
        repoFacade.getScheduledRunnerRepository = origGetRepo;
        questSession.fetchMe = origFetchMe;
    }
});

test("panelInteractions: handleStopAllButton retries briefly locked sessions without retrying failed/unprotected stop", async () => {
    const panelInteractions = require("../commands/panelInteractions");
    const { IDS } = require("../commands/customIds");
    const voiceWorker = require("../voiceWorker/index");
    const sessionManager = require("../voiceWorker/sessionManager");
    const origStopSession = voiceWorker.stopSession;
    const origGetSession = sessionManager.getSession;
    const origIsLocked = sessionManager.isSessionLocked;
    let calls = 0;
    let lockedFlag = true;
    voiceWorker.stopSession = async () => {
        calls++;
        if (calls === 1) return false;
        lockedFlag = false;
        return true;
    };
    sessionManager.getSession = () => ({ sessionId: "s-busy", ownerId: "u1" });
    sessionManager.isSessionLocked = () => lockedFlag;

    let replyContent = "";
    try {
        await panelInteractions.handleButton(
            {
                customId: IDS.BTN_STOP_ALL,
                user: { id: "u1" },
                deferReply: async () => {},
                editReply: async ({ content }) => { replyContent = content; }
            },
            null,
            null,
            {
                getGlobalVoiceSessions: () => [{ sessionId: "s-busy", ownerId: "u1", state: "active" }],
                updatePanel: async () => {},
                updateAllPanels: async () => ({ updated: 0 })
            }
        );
        assert.equal(calls, 2);
        assert.match(replyContent, /ปิดผู้ใช้งานในขอบเขตนี้ 1 รายการเรียบร้อย/);
    } finally {
        voiceWorker.stopSession = origStopSession;
        sessionManager.getSession = origGetSession;
        sessionManager.isSessionLocked = origIsLocked;
    }
});

test("panelInteractions: stopSessionWithBusyRetry covers lock clearing, persistent lock, disappearing session, unlocked false, and generation mismatch", async () => {
    const panelInteractions = require("../commands/panelInteractions");
    const { IDS } = require("../commands/customIds");
    const voiceWorker = require("../voiceWorker/index");
    const voiceLifecycle = require("../voiceWorker/lifecycle");
    const sessionManager = require("../voiceWorker/sessionManager");
    const origStopSession = voiceWorker.stopSession;
    const origGetSession = sessionManager.getSession;
    const origIsLocked = sessionManager.isSessionLocked;

    async function runStopAllCase({ initialSessions, getSessionImpl, isLockedImpl, stopSessionImpl }) {
        let calls = 0;
        let lastOptions = null;
        let replyContent = "";
        voiceWorker.stopSession = async (id, opts) => {
            calls++;
            lastOptions = opts;
            return stopSessionImpl(calls, id, opts);
        };
        sessionManager.getSession = getSessionImpl;
        sessionManager.isSessionLocked = isLockedImpl;

        await panelInteractions.handleButton(
            {
                customId: IDS.BTN_STOP_ALL,
                user: { id: "u1" },
                deferReply: async () => {},
                editReply: async ({ content }) => { replyContent = content; }
            },
            null,
            null,
            {
                getGlobalVoiceSessions: () => initialSessions,
                updatePanel: async () => {},
                updateAllPanels: async () => ({ updated: 0 })
            }
        );
        return { calls, lastOptions, replyContent };
    }

    try {
        // 1. Lock clears on retry -> 2 calls, 1 stopped / 0 failed
        let lockClearsFlag = true;
        const case1 = await runStopAllCase({
            initialSessions: [{ sessionId: "s-clear", ownerId: "u1", state: "active", lifecycleGeneration: "gen-clear" }],
            getSessionImpl: () => ({ sessionId: "s-clear", ownerId: "u1", lifecycleGeneration: "gen-clear" }),
            isLockedImpl: () => lockClearsFlag,
            stopSessionImpl: (attempt) => {
                if (attempt === 1) return false;
                lockClearsFlag = false;
                return true;
            }
        });
        assert.equal(case1.calls, 2);
        assert.equal(case1.lastOptions?.expectedGeneration, "gen-clear");
        assert.match(case1.replyContent, /1 รายการเรียบร้อย/);

        // 2. Persistent lock -> max 4 calls, 0 stopped / 1 failed
        const case2 = await runStopAllCase({
            initialSessions: [{ sessionId: "s-persist", ownerId: "u1", state: "active", lifecycleGeneration: "gen-persist" }],
            getSessionImpl: () => ({ sessionId: "s-persist", ownerId: "u1", lifecycleGeneration: "gen-persist" }),
            isLockedImpl: () => true,
            stopSessionImpl: () => false
        });
        assert.equal(case2.calls, 4);
        assert.match(case2.replyContent, /หยุดสำเร็จ 0 รายการ \/ ล้มเหลว 1 รายการ/);

        // 3. Disappearing session -> 1 call, stops retrying, 0 stopped / 1 failed
        let disappearCalls = 0;
        const case3 = await runStopAllCase({
            initialSessions: [{ sessionId: "s-vanish", ownerId: "u1", state: "active", lifecycleGeneration: "gen-vanish" }],
            getSessionImpl: () => (disappearCalls === 0 ? { sessionId: "s-vanish", ownerId: "u1", lifecycleGeneration: "gen-vanish" } : null),
            isLockedImpl: () => true,
            stopSessionImpl: () => {
                disappearCalls++;
                return false;
            }
        });
        assert.equal(case3.calls, 1);
        assert.match(case3.replyContent, /หยุดสำเร็จ 0 รายการ \/ ล้มเหลว 1 รายการ/);

        // 4. Unlocked false result -> 1 call, no retry, 0 stopped / 1 failed
        const case4 = await runStopAllCase({
            initialSessions: [{ sessionId: "s-unlocked", ownerId: "u1", state: "active", lifecycleGeneration: "gen-unlocked" }],
            getSessionImpl: () => ({ sessionId: "s-unlocked", ownerId: "u1", lifecycleGeneration: "gen-unlocked" }),
            isLockedImpl: () => false,
            stopSessionImpl: () => false
        });
        assert.equal(case4.calls, 1);
        assert.match(case4.replyContent, /หยุดสำเร็จ 0 รายการ \/ ล้มเหลว 1 รายการ/);

        // 5. Replacement session with new lifecycleGeneration -> stops retrying immediately after 1st attempt
        let replacedGen = "gen-old";
        const case5 = await runStopAllCase({
            initialSessions: [{ sessionId: "s-replaced", ownerId: "u1", state: "active", lifecycleGeneration: "gen-old" }],
            getSessionImpl: () => ({ sessionId: "s-replaced", ownerId: "u1", lifecycleGeneration: replacedGen }),
            isLockedImpl: () => true,
            stopSessionImpl: () => {
                replacedGen = "gen-new";
                return false;
            }
        });
        assert.equal(case5.calls, 1);
        assert.match(case5.replyContent, /หยุดสำเร็จ 0 รายการ \/ ล้มเหลว 1 รายการ/);

        // 6. voiceWorker/lifecycle.stopSession itself rejects stale expectedGeneration
        sessionManager.getSession = () => ({ sessionId: "s-direct", ownerId: "u1", lifecycleGeneration: "gen-current" });
        const staleStop = await voiceLifecycle.stopSession("s-direct", { expectedGeneration: "gen-stale" });
        assert.equal(staleStop, false);
    } finally {
        voiceWorker.stopSession = origStopSession;
        sessionManager.getSession = origGetSession;
        sessionManager.isSessionLocked = origIsLocked;
    }
});

test("runnerManager: non-transient QuestCompatibilityError propagates without marking pending quests retry-exhausted, and transient terminal edit preserves liveMsg", async () => {
    const origFetchMe = questSession.fetchMe;
    const origFetchQuests = questSession.fetchQuests;
    const origEnrollQuest = questSession.enrollQuest;
    const origRunVideoQuest = questSession.runVideoQuest;
    const origFetchFreshQuest = questSession.fetchFreshQuest;
    const origWaitForQuestState = questSession.waitForQuestState;
    const origClaimQuest = questSession.claimQuest;
    const origFetchUserStatus = questSession.fetchUserStatus;
    const origRestoreUserStatus = questSession.restoreUserStatus;
    const origSendSummaryDm = questDm.sendQuestSummaryDM;
    const origSendNoQuestsDm = questDm.sendNoQuestsDM;
    const origSendAuthFailDm = questDm.sendQuestAuthFailureDM;

    const sentPayloads = [];
    const editPayloads = [];
    let editAttempt = 0;
    const fakeLiveMsg = {
        id: "live-msg-terminal-retry",
        edit: async (payload) => {
            editAttempt++;
            if (editAttempt === 2) {
                throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
            }
            editPayloads.push(payload);
            return fakeLiveMsg;
        },
        delete: async () => {}
    };
    const fakeChannel = {
        id: "ch-compat-1",
        isTextBased: () => true,
        send: async (payload) => {
            sentPayloads.push(payload);
            return fakeLiveMsg;
        }
    };
    const fakeClient = {
        channels: {
            cache: new Map([["ch-compat-1", fakeChannel]]),
            fetch: async () => fakeChannel
        },
        users: {
            fetch: async () => ({ id: "owner-1", createDM: async () => fakeChannel })
        }
    };

    try {
        questSession.fetchMe = async () => ({ id: "acc-compat-1", username: "compat_user", avatar: null });
        questSession.fetchUserStatus = async () => null;
        questSession.restoreUserStatus = async () => true;
        questDm.sendNoQuestsDM = async () => {};
        questDm.sendQuestSummaryDM = async () => {};
        questDm.sendQuestAuthFailureDM = async () => {};

        let q1Done = false;
        let fetchCount = 0;
        const makeQ1 = () => ({
            id: "q-compat-1",
            name: "Healthy First Quest",
            eventName: "WATCH_VIDEO",
            secondsNeeded: 10,
            progressSecs: q1Done ? 10 : 0,
            progress: q1Done ? 100 : 0,
            enrolled: true,
            completed: q1Done,
            claimed: q1Done,
            expiresAtMs: Date.now() + 86400000
        });
        const q2Pending = {
            id: "q-compat-2",
            name: "Pending Second Quest",
            eventName: "WATCH_VIDEO",
            secondsNeeded: 10,
            progressSecs: 0,
            progress: 0,
            enrolled: true,
            completed: false,
            claimed: false,
            expiresAtMs: Date.now() + 86400000
        };

        questSession.fetchQuests = async () => {
            fetchCount++;
            if (fetchCount === 1) return [makeQ1(), q2Pending];
            throw new questSession.QuestCompatibilityError("Incompatible quest payload");
        };
        questSession.fetchFreshQuest = async (_tok, questId) => (questId === "q-compat-1" ? makeQ1() : q2Pending);
        questSession.enrollQuest = async () => true;
        questSession.runVideoQuest = async (_tok, quest) => {
            if (quest?.id === "q-compat-1") q1Done = true;
            return { completed: true, progressSecs: 10 };
        };
        questSession.waitForQuestState = async () => makeQ1();
        questSession.claimQuest = async () => ({ claimed: true });

        await withFreshModules(["../quest/core/runnerManager"], async ([freshRunnerManager]) => {
            const runner = await freshRunnerManager.startRunner({
                jobKey: "job-oneshot-compat-err",
                ownerId: "owner-1",
                userToken: makeFakeDiscordToken("666666666666666666"),
                mode: "oneshot",
                logChannelId: "ch-compat-1",
                accountId: "acc-compat-1",
                username: "compat_user",
                avatarUrl: "https://cdn.discordapp.com/embed/avatars/0.png",
                client: fakeClient
            });
            await runner.task;
        });

        // Quest 1 completed, then subsequent fetchQuests threw QuestCompatibilityError while Quest 2 remained pending:
        // guard must propagate to handleExecutionFailure (EXECUTION_FAILED) without marking Quest 2 retry-exhausted.
        assert.equal(q1Done, true);
        assert.ok(fetchCount >= 2);
        assert.equal(sentPayloads.length, 1);
        assert.ok(editPayloads.length >= 1);
        const lastEmbedDesc = editPayloads.at(-1)?.embeds?.[0]?.toJSON()?.description || "";
        assert.match(lastEmbedDesc, /เกิดข้อผิดพลาดของระบบdiscord/);
        assert.doesNotMatch(lastEmbedDesc, /เชื่อมต่อขัดข้องชั่วคราวหลังลองซ้ำไม่สำเร็จ/);

        // Also verify deliverTerminalLiveEdit preserves liveMsg on ECONNRESET by exercising abort path on an active runner
        sentPayloads.length = 0;
        editPayloads.length = 0;
        editAttempt = 0;
        let unblockFetch;
        questSession.fetchQuests = (_tok, sig) => new Promise((_resolve, reject) => {
            unblockFetch = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            sig?.addEventListener?.("abort", unblockFetch, { once: true });
        });
        // Make editAttempt 1 (initializeRunnerSession -> flush -> liveMsg already exists from send) succeed,
        // then editAttempt 1 on terminal abort fail with ECONNRESET, then fallback flush edit succeeds on SAME liveMsg
        let terminalFailOnce = true;
        fakeLiveMsg.edit = async (payload) => {
            const desc = payload?.embeds?.[0]?.toJSON?.()?.description || "";
            if (terminalFailOnce && desc.includes("ผู้ใช้สั่งหยุดการทำงานของ Quest แล้ว")) {
                terminalFailOnce = false;
                throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
            }
            editPayloads.push(payload);
            return fakeLiveMsg;
        };

        await withFreshModules(["../quest/core/runnerManager"], async ([freshRunnerManager]) => {
            const runner = await freshRunnerManager.startRunner({
                jobKey: "job-oneshot-abort-transient-edit",
                ownerId: "owner-1",
                userToken: makeFakeDiscordToken("777777777777777777"),
                mode: "oneshot",
                logChannelId: "ch-compat-1",
                accountId: "acc-compat-1",
                username: "compat_user",
                avatarUrl: "https://cdn.discordapp.com/embed/avatars/0.png",
                client: fakeClient
            });
            await new Promise((r) => setTimeout(r, 30));
            runner.controller.abort();
            await runner.task;
        });

        assert.equal(terminalFailOnce, false, "deliverTerminalLiveEdit should hit the transient ECONNRESET once");
        assert.equal(sentPayloads.length, 1, "Transient terminal-edit failure must keep liveMsg and not send a duplicate message");
        assert.ok(editPayloads.some((p) => (p?.embeds?.[0]?.toJSON?.()?.description || "").includes("ผู้ใช้สั่งหยุดการทำงานของ Quest แล้ว")));
    } finally {
        questSession.fetchMe = origFetchMe;
        questSession.fetchQuests = origFetchQuests;
        questSession.enrollQuest = origEnrollQuest;
        questSession.runVideoQuest = origRunVideoQuest;
        questSession.fetchFreshQuest = origFetchFreshQuest;
        questSession.waitForQuestState = origWaitForQuestState;
        questSession.claimQuest = origClaimQuest;
        questSession.fetchUserStatus = origFetchUserStatus;
        questSession.restoreUserStatus = origRestoreUserStatus;
        questDm.sendQuestSummaryDM = origSendSummaryDm;
        questDm.sendNoQuestsDM = origSendNoQuestsDm;
        questDm.sendQuestAuthFailureDM = origSendAuthFailDm;
    }
});

test("commands/quest pagination keeps one-shot jobs selectable beyond 25 schedules, stopAll reports deletion failures, 50013 propagates, progress does not block admission, and questSession preserves >60s 429 cooldown", async () => {
    const origGetUserJobs = runnerManager.getUserJobs;
    const origStopJob = runnerManager.stopJob;
    const origStopAllForUser = runnerManager.stopAllForUser;
    const origStopScheduledAndDelete = runnerManager.stopScheduledJobAndDelete;
    const origListScheduled = scheduledRunnerStore.listScheduledRunners;
    const origDeleteScheduled = scheduledRunnerStore.deleteScheduledRunner;
    const origStartUserSession = runnerManager.startUserQuestSession;
    const { getConfiguredOwnerIds } = require("../core/env");
    const ownerId = getConfiguredOwnerIds(config)[0] || "661415152146710558";

    try {
        runnerManager.getUserJobs = () => [
            { key: "oneshot_full_menu", mode: "oneshot", username: "one_shot_vip", accountId: "acc-os" }
        ];
        scheduledRunnerStore.listScheduledRunners = async () => Array.from({ length: 25 }, (_, i) => ({
            _id: i + 1,
            username: `sched_${i + 1}`,
            nextCheckAt: null
        }));
        runnerManager.stopAllForUser = () => 1;
        runnerManager.stopJob = () => false;
        let stopDeleteCalls = 0;
        runnerManager.stopScheduledJobAndDelete = async (_owner, schedId) => {
            stopDeleteCalls += 1;
            if (schedId === "2") return { stopped: false, ok: false, deleted: false, missing: false, error: new Error("DB_BUSY") };
            return { stopped: false, ok: true, deleted: true, missing: false };
        };

        await withFreshModules(["../quest", "../commands/quest"], async ([_freshQuestIdx, freshQuestCommand]) => {
            // 1. 25 Auto Daily + 1 active One-Shot renders paginated stop menu with One-Shot selectable
            const pageReplies = [];
            await freshQuestCommand.handleQuestButton({
                customId: IDS.BTN_QUEST_STOP,
                user: { id: "u-full" },
                deferred: true,
                replied: false,
                deferReply: async () => {},
                editReply: async (payload) => pageReplies.push(payload)
            });
            const page0Menu = pageReplies[0].components[0].components[0].toJSON();
            assert.equal(page0Menu.options.some((o) => o.value === "job:oneshot_full_menu"), true);
            const page0Buttons = pageReplies[0].components[1].components.map((c) => c.toJSON().custom_id);
            assert.ok(page0Buttons.some((id) => id.includes(":next:1")));

            // 2. Stop All reports incomplete work and keeps Refresh/Stop All buttons when deletion fails
            const stopAllUpdates = [];
            await freshQuestCommand.handleQuestButton({
                customId: IDS.BTN_QUEST_STOP_ALL,
                user: { id: "u-full" },
                deferred: true,
                replied: false,
                deferUpdate: async () => {},
                editReply: async (payload) => stopAllUpdates.push(payload)
            });
            assert.equal(stopDeleteCalls, 25);
            assert.match(stopAllUpdates[0].content, /ตาราง Auto Daily ลบไม่สำเร็จ/);
            assert.equal(stopAllUpdates[0].components.length, 1);

            // 3. Failed 50013 bannerless retry propagates to error handler
            await assert.rejects(
                freshQuestCommand.handleQuestCommand({
                    user: { id: ownerId },
                    options: { getSubcommand: () => "panel", getBoolean: () => false, getChannel: () => null },
                    deferred: true,
                    replied: false,
                    deferReply: async () => {},
                    editReply: async (payload) => {
                        if (payload.files) throw Object.assign(new Error("Missing Permissions"), { code: 50013 });
                        throw new Error("Discord outage during fallback");
                    }
                }),
                /Discord outage during fallback/
            );

            // 4. Slow progress edit does not overwrite final modal reply
            let releaseSlowProgress;
            let markProgressEditEntered;
            let markStartupCompleted;
            const slowProgressGate = new Promise((resolve) => { releaseSlowProgress = resolve; });
            const progressEditEntered = new Promise((resolve) => { markProgressEditEntered = resolve; });
            const startupCompleted = new Promise((resolve) => { markStartupCompleted = resolve; });
            const modalEdits = [];
            const origDateNow = Date.now;
            let virtualNow = origDateNow();
            Date.now = () => virtualNow;
            runnerManager.startUserQuestSession = async ({ onProgress }) => {
                virtualNow += 2500;
                onProgress?.(1, 2);
                await progressEditEntered;
                markStartupCompleted();
                return [{ started: true, line: "FINAL_OK" }];
            };
            try {
                await withFreshModules(["../quest", "../commands/quest"], async ([_qIdx2, modalQuestCmd]) => {
                    const submitPromise = modalQuestCmd.handleQuestModalSubmit({
                        customId: IDS.MODAL_QUEST_RUN,
                        guildId: "g-1",
                        channelId: "c-1",
                        user: { id: ownerId, username: "owner" },
                        fields: { getTextInputValue: () => `${makeFakeDiscordToken("1")}\n${makeFakeDiscordToken("2")}` },
                        deferReply: async () => {},
                        editReply: async (payload) => {
                            if (String(payload.content).includes("1/2")) {
                                markProgressEditEntered();
                                await slowProgressGate;
                            }
                            modalEdits.push(payload.content);
                        }
                    });
                    await progressEditEntered;
                    await startupCompleted;
                    releaseSlowProgress();
                    await submitPromise;
                });
                assert.match(modalEdits[modalEdits.length - 1], /FINAL_OK/);
            } finally {
                Date.now = origDateNow;
            }
        });

        // 5. questSession._test.discordFetch preserves 65s retryAfterMs metadata on POST 429
        const tokenCoordinator = require("../tokens/tokenCoordinator");
        const origExecute = tokenCoordinator.executeWithToken;
        const originalFetch = global.fetch;
        try {
            tokenCoordinator.executeWithToken = async (_t, _s, fn) => fn();
            global.fetch = async () => ({
                ok: false,
                status: 429,
                headers: new Headers({ "Content-Type": "application/json" }),
                text: async () => JSON.stringify({ retry_after: 65 })
            });
            await assert.rejects(
                () => questSession._test.discordFetch(makeFakeDiscordToken("65"), "/quests/1/heartbeat", { method: "POST" }),
                (err) => Number(err?.retryAfterMs) === 65000
            );
        } finally {
            tokenCoordinator.executeWithToken = origExecute;
            global.fetch = originalFetch;
        }
    } finally {
        runnerManager.getUserJobs = origGetUserJobs;
        runnerManager.stopJob = origStopJob;
        runnerManager.stopAllForUser = origStopAllForUser;
        runnerManager.stopScheduledJobAndDelete = origStopScheduledAndDelete;
        scheduledRunnerStore.listScheduledRunners = origListScheduled;
        scheduledRunnerStore.deleteScheduledRunner = origDeleteScheduled;
        runnerManager.startUserQuestSession = origStartUserSession;
    }
});

test("PR #96 review regressions: JSON log redaction, quarantine recheck, quest 429 cooldowns, views top-edge follow", async () => {
    // 1. startupLogger redacts nested strings inside structured JSON console lines
    const startupLogger = require("../core/startupLogger");
    const origLogFormat = process.env.LOG_FORMAT;
    process.env.LOG_FORMAT = "json";
    try {
        const line = startupLogger.normalizeRuntimeLine(
            "log",
            JSON.stringify({
                level: "info",
                event: "test.audit",
                nested: { email: "alice@example.com", list: ["token=super_secret_token_value_12345"] },
                count: 3
            })
        );
        const parsed = JSON.parse(line);
        assert.equal(parsed.count, 3);
        assert.equal(parsed.nested.email.includes("alice@example.com"), false);
        assert.equal(parsed.nested.list[0].includes("super_secret_token_value_12345"), false);
    } finally {
        if (origLogFormat === undefined) delete process.env.LOG_FORMAT;
        else process.env.LOG_FORMAT = origLogFormat;
    }

    // 2. tokenCoordinator rechecks quarantine after acquiring rate-limit slot
    const tokenCoordinator = require("../tokens/tokenCoordinator");
    const fakeTok = makeFakeDiscordToken("q96");
    let opCalled = false;
    tokenCoordinator.reset();
    try {
        const origAcquire = tokenCoordinator._acquireRateLimitSlot;
        tokenCoordinator._acquireRateLimitSlot = async (hash) => {
            tokenCoordinator.quarantineToken(hash, "401 during wait");
        };
        try {
            await assert.rejects(
                () => tokenCoordinator.executeWithToken(fakeTok, "tokenChecker", async () => { opCalled = true; return "ok"; }),
                (err) => err?.code === "TOKEN_QUARANTINED"
            );
            assert.equal(opCalled, false);
        } finally {
            tokenCoordinator._acquireRateLimitSlot = origAcquire;
        }
    } finally {
        tokenCoordinator.reset();
    }

    // 3. questSession preserves >60s retry_after metadata and treats RATE_LIMIT_BACKOFF as transient
    const questSession = require("../quest/core/questSession");
    const runnerSchedule = require("../quest/core/runnerSchedule");
    assert.equal(questSession._test.mutationRetryDelayMs({ status: 429, retryAfterMs: 90000, data: { retry_after: 90 } }), 90000);
    assert.equal(questSession.isTransientNetworkError(Object.assign(new Error("backoff"), { code: "RATE_LIMIT_BACKOFF", backoffWaitMs: 30100 })), true);

    // 4. executeVerifiedMutation with coordinator enabled handles body-only 90s 429 without early failure
    const origFetch = global.fetch;
    const origSetTimeout = global.setTimeout;
    const origNow = Date.now;
    let fakeNow = origNow();
    const recordedSleeps = [];
    let fetchCount = 0;
    tokenCoordinator.reset();
    try {
        Date.now = () => fakeNow;
        global.setTimeout = (fn, ms, ...args) => {
            if (Number(ms) >= 300) {
                recordedSleeps.push(Number(ms));
                fakeNow += Number(ms);
                return origSetTimeout(fn, 0, ...args);
            }
            return origSetTimeout(fn, ms, ...args);
        };
        global.fetch = async () => {
            fetchCount += 1;
            if (fetchCount === 1) {
                return {
                    ok: false,
                    status: 429,
                    headers: new Headers({ "Content-Type": "application/json" }),
                    text: async () => JSON.stringify({ retry_after: 90 })
                };
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers({ "Content-Type": "application/json" }),
                text: async () => JSON.stringify({ ok: true })
            };
        };
        const res = await questSession._test.executeVerifiedMutation({
            perform: () => questSession._test.discordFetch(makeFakeDiscordToken("m90"), "/quests/1/heartbeat", { method: "POST" }),
            verify: async () => false
        });
        assert.deepEqual(res, { ok: true });
        assert.equal(fetchCount, 2);
        assert.ok(recordedSleeps.some((ms) => ms >= 90000), `Expected >=90s wait, got ${JSON.stringify(recordedSleeps)}`);
    } finally {
        Date.now = origNow;
        global.fetch = origFetch;
        global.setTimeout = origSetTimeout;
        tokenCoordinator.reset();
    }

    // 5. runOneShotRoundWithTransientRetry waits for long 429 cooldown instead of retrying at 8s
    const retryWaits = [];
    let rounds = 0;
    const roundRes = await runnerSchedule.runOneShotRoundWithTransientRetry({
        runRound: async () => {
            rounds += 1;
            if (rounds === 1) {
                const err = new Error("429");
                err.status = 429;
                err.retryAfterMs = 65000;
                throw err;
            }
            return { ok: true };
        },
        isTransientError: questSession.isTransientNetworkError,
        username: "u",
        sleep: async (ms) => { retryWaits.push(ms); }
    });
    assert.deepEqual(roundRes, { ok: true });
    assert.equal(retryWaits.length, 1);
    assert.ok(retryWaits[0] >= 65000, `Expected cooldown wait >=65000ms, got ${retryWaits[0]}`);

    // 6. views.js pageLogs uses top-edge auto-follow for newest-first ordering
    const { _test: viewsTest } = require("../index/views");
    const html = viewsTest.pageLogs([{ time: "10:00", type: "info", msg: "newest" }], 100);
    assert.match(html, /term\.scrollTop=0;/);
    assert.match(html, /const nearTop=term\.scrollTop<80;/);
    assert.match(html, /if\(nearTop\) term\.scrollTop=0;/);
});
