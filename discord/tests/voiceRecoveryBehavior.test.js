"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const lifecycle = require("../voiceWorker/lifecycle");

function recoverySession() {
    return {
        sessionId: "session-recovery",
        serverId: "guild-1",
        voiceId: "voice-1",
        reconnecting: true,
        client: null,
        connection: null
    };
}

test("exhausted voice recovery tears down resources and always releases ownership", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const session = recoverySession();
    let connectionDestroyed = false;
    session.connection = { destroy() { connectionDestroyed = true; } };
    const calls = [];

    await lifecycle.recoverSessionConnection(session.sessionId, "token-hash", {
        getSession: () => session,
        isShuttingDown: () => false,
        isSessionRunnable: () => true,
        recordRecoveryAttempt: async () => ({ attempts: 3 }),
        maxReconnectAttempts: 3,
        stopNaturalTimer: id => calls.push(["natural", id]),
        stopAutoDeafTimer: id => calls.push(["autoDeaf", id]),
        clearReconnect: id => calls.push(["clear", id]),
        recoveryTimestamps: new Map([[session.sessionId, 1]]),
        markTerminal: async () => calls.push(["terminal"]),
        markSessionFailed: async () => calls.push(["failed"]),
        getSessionClientFromPool: () => ({ id: "pooled-client" }),
        cleanupSessionClientIfUnused: (...args) => calls.push(["cleanup", args[4]]),
        unlockSession: id => calls.push(["unlock", id])
    });

    assert.equal(connectionDestroyed, true);
    assert.equal(session.connection, null);
    assert.equal(session.reconnecting, false);
    assert.deepEqual(calls, [
        ["natural", session.sessionId],
        ["autoDeaf", session.sessionId],
        ["clear", session.sessionId],
        ["terminal"],
        ["failed"],
        ["cleanup", "health-recovery-exhausted"],
        ["unlock", session.sessionId]
    ]);
});

test("voice recovery with an unavailable token marks failure and never tries to reconnect", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const session = recoverySession();
    const calls = [];

    await lifecycle.recoverSessionConnection(session.sessionId, "token-hash", {
        getSession: () => session,
        isShuttingDown: () => false,
        isSessionRunnable: () => true,
        recordRecoveryAttempt: async () => ({ attempts: 1 }),
        maxReconnectAttempts: 3,
        randomInt: () => 0,
        delay: async () => {},
        getSessionClientFromPool: () => null,
        getSessionToken: () => null,
        markSessionFailed: async (...args) => calls.push(["failed", args[1]]),
        connectToVoice: async () => {
            throw new Error("connect must not run without a token");
        },
        unlockSession: () => calls.push(["unlock"])
    });

    assert.equal(session.reconnecting, false);
    assert.deepEqual(calls, [
        ["failed", "token_unavailable"],
        ["unlock"]
    ]);
});

test("successful voice recovery reconnects, marks ready, restarts timers, and releases ownership", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const session = recoverySession();
    session.client = { isReady: () => true };
    const connection = { joinConfig: { channelId: session.voiceId } };
    const calls = [];

    await lifecycle.recoverSessionConnection(session.sessionId, "token-hash", {
        getSession: () => session,
        isShuttingDown: () => false,
        isSessionRunnable: () => true,
        recordRecoveryAttempt: async () => ({ attempts: 1 }),
        maxReconnectAttempts: 3,
        randomInt: () => 0,
        delay: async () => {},
        connectToVoice: async () => connection,
        getSelfVoiceStateInfo: () => ({ channelId: session.voiceId, channelSource: "test" }),
        markReady: async (_id, payload) => calls.push(["ready", payload.actualChannelId]),
        startNaturalTimer: id => calls.push(["natural", id]),
        startAutoDeafTimer: id => calls.push(["autoDeaf", id]),
        unlockSession: id => calls.push(["unlock", id])
    });

    assert.equal(session.connection, connection);
    assert.equal(session.reconnecting, false);
    assert.deepEqual(calls, [
        ["ready", session.voiceId],
        ["natural", session.sessionId],
        ["autoDeaf", session.sessionId],
        ["unlock", session.sessionId]
    ]);
});

test("exhausted voice recovery triggers deleteSession to prevent ghost retention", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const session = recoverySession();
    const calls = [];

    await lifecycle.recoverSessionConnection(session.sessionId, "token-hash", {
        getSession: () => session,
        isShuttingDown: () => false,
        isSessionRunnable: () => true,
        recordRecoveryAttempt: async () => ({ attempts: 3 }),
        maxReconnectAttempts: 3,
        stopNaturalTimer: id => calls.push(["natural", id]),
        stopAutoDeafTimer: id => calls.push(["autoDeaf", id]),
        clearReconnect: id => calls.push(["clear", id]),
        recoveryTimestamps: new Map([[session.sessionId, 1]]),
        markTerminal: async () => calls.push(["terminal"]),
        markSessionFailed: async () => calls.push(["failed"]),
        getSessionClientFromPool: () => null,
        cleanupSessionClientIfUnused: () => calls.push(["cleanup"]),
        deleteSession: async id => {
            calls.push(["deleteSession", id]);
            return true;
        },
        cleanupSessionNotification: id => calls.push(["cleanupNotif", id]),
        unlockSession: id => calls.push(["unlock", id])
    });

    assert.deepEqual(calls, [
        ["natural", session.sessionId],
        ["autoDeaf", session.sessionId],
        ["clear", session.sessionId],
        ["terminal"],
        ["failed"],
        ["cleanup"],
        ["cleanupNotif", session.sessionId],
        ["deleteSession", session.sessionId],
        ["unlock", session.sessionId]
    ]);
});

test("stopSession on already-failed session force-deletes cleanly without STOP_FAILED error", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const sessionManager = require("../voiceWorker/sessionManager");
    const testSessionId = "session-already-failed-test";
    const testSession = {
        sessionId: testSessionId,
        serverId: "guild-fail-1",
        voiceId: "voice-fail-1",
        state: "failed",
        stoppedReason: "max_reconnect_attempts",
        client: null,
        connection: null
    };

    sessionManager.getAllSessions().set(testSessionId, testSession);
    const stopped = await lifecycle.stopSession(testSessionId);

    assert.equal(stopped, true);
    assert.equal(sessionManager.getAllSessions().has(testSessionId), false);
});

test("lifecycle.recoverSessionConnection injects default connectToVoice when deps omit it", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const sessionManager = require("../voiceWorker/sessionManager");
    const session = recoverySession();
    session.client = { isReady: () => true, guilds: { cache: new Map(), fetch: async () => null } };
    const originalError = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args.join(" "));

    sessionManager.getAllSessions().set(session.sessionId, session);
    try {
        await lifecycle.recoverSessionConnection(session.sessionId, "token-hash", {
            getSession: () => session,
            isShuttingDown: () => false,
            isSessionRunnable: () => true,
            verifyTargetVoiceChannel: async () => ({ ok: true }),
            recordRecoveryAttempt: async () => ({ attempts: 1 }),
            maxReconnectAttempts: 3,
            randomInt: () => 0,
            delay: async () => {},
            unlockSession: () => {}
        });
    } finally {
        sessionManager.getAllSessions().delete(session.sessionId);
        console.error = originalError;
    }

    assert.equal(
        errors.some(line => line.includes("connect is not a function")),
        false,
        "Default connectToVoice dependency must be wired when omitted"
    );
    assert.equal(
        errors.some(line => line.includes("GUILD_NOT_FOUND")),
        true,
        "Recovery should invoke real connectToVoice and reach guild lookup"
    );
});

test("lifecycle.healthCheck wires default recovery dependencies and reaches connectToVoice", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const sessionManager = require("../voiceWorker/sessionManager");
    const { recoveryQueue } = require("../voiceWorker/queue");
    const sessionId = "vc_healthcheck_default_deps_test";
    let guildFetchCount = 0;
    const session = {
        sessionId,
        serverId: "guild-missing",
        voiceId: "voice-missing",
        tokenHash: "token-hash-healthcheck",
        state: "active",
        reconnecting: false,
        client: {
            isReady: () => true,
            guilds: {
                cache: new Map(),
                fetch: async () => {
                    guildFetchCount++;
                    if (guildFetchCount === 1) {
                        return {
                            id: "guild-missing",
                            channels: {
                                cache: new Map(),
                                fetch: async () => ({ id: "voice-missing", isVoice: () => true })
                            }
                        };
                    }
                    return null;
                }
            }
        },
        connection: null
    };
    const originalError = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args.join(" "));

    sessionManager.getAllSessions().set(sessionId, session);
    try {
        await lifecycle.healthCheck();
        const waitDeadline = Date.now() + 5000;
        while (Date.now() < waitDeadline) {
            if (recoveryQueue.pending === 0 && !session.reconnecting && errors.some(line => line.includes(sessionId))) {
                break;
            }
            await new Promise(resolve => setTimeout(resolve, 25));
        }
    } finally {
        sessionManager.getAllSessions().delete(sessionId);
        console.error = originalError;
    }

    assert.equal(
        errors.some(line => line.includes("connectToVoice dependency is missing")),
        false,
        "healthCheck recovery must supply default connectToVoice dependency"
    );
    assert.equal(
        errors.some(line => line.includes("connect is not a function")),
        false,
        "healthCheck recovery must never fail with connect is not a function"
    );
    assert.equal(
        errors.some(line => line.includes("GUILD_NOT_FOUND")),
        true,
        "healthCheck recovery must finish queued jitter and invoke real connectToVoice"
    );
});

test("restoreRecoveryVoiceConnection rejects missing connectToVoice dependency", async () => {
    await assert.rejects(
        () => lifecycle._test.restoreRecoveryVoiceConnection("s1", "hash1", { client: {} }, {}),
        /connectToVoice dependency is missing/
    );
});

test("Voice recovery & natural timer regression suite: epoch 0, ownership preservation, startup lock, lean readiness, natural guard", async () => {
    const { VoiceConnectionStatus } = require("@discordjs/voice");
    const lifecycleRecovery = require("../voiceWorker/lifecycleRecovery");
    const { isSessionConnectionReady } = lifecycle._test;
    const { naturalRunning, naturalTimers } = require("../voiceWorker/state");
    const { stopNaturalTimer, stopAllNaturalTimers } = require("../voiceWorker/natural");

    // 1) epoch 0 is enforced when forceReconnect increments epoch while health recovery runs
    const session = {
        sessionId: "vc_epoch_0",
        tokenHash: "hash-epoch-0",
        serverId: "g-1",
        voiceId: "v-1",
        state: "active",
        reconnecting: true,
        _recoveryEpoch: 0,
        client: { isReady: () => true },
        connection: null
    };
    let locked = true;
    let connectDestroyed = false;
    let markReadyCalled = false;
    const staleConn = {
        state: { status: VoiceConnectionStatus.Ready },
        joinConfig: { channelId: "v-1" },
        destroy() {
            connectDestroyed = true;
            this.state.status = VoiceConnectionStatus.Destroyed;
        }
    };

    const recoveryDeps = {
        getSession: () => session,
        isShuttingDown: () => false,
        isSessionRunnable: () => true,
        maxReconnectAttempts: 5,
        delay: async () => {
            session._recoveryEpoch = 1;
            session._recoveryOwnerToken = Symbol("force");
        },
        randomInt: () => 1,
        recordRecoveryAttempt: async () => ({ attempts: 1 }),
        unlockSession: () => { locked = false; },
        connectToVoice: async () => staleConn,
        markReady: async () => { markReadyCalled = true; }
    };
    await lifecycleRecovery.recoverSessionConnection(session.sessionId, session.tokenHash, {
        ...recoveryDeps,
        _expectedEpoch: 0,
        _expectedSession: session
    });
    assert.equal(locked, true, "Stale epoch 0 recovery must not release newer force reconnect lock");
    assert.equal(markReadyCalled, false);

    // 2) Post-connect epoch change inside restoreRecoveryVoiceConnection destroys genuinely orphaned connection
    session._recoveryEpoch = 2;
    const ownerTok = Symbol("owner2");
    session._recoveryOwnerToken = ownerTok;
    const published = await lifecycleRecovery.restoreRecoveryVoiceConnection(session.sessionId, session.tokenHash, session, {
        getSession: () => session,
        isShuttingDown: () => false,
        _expectedSession: session,
        _expectedEpoch: 2,
        _recoveryOwnerToken: ownerTok,
        connectToVoice: async () => {
            session._recoveryEpoch = 3;
            return staleConn;
        },
        markReady: async () => { markReadyCalled = true; },
        startNaturalTimer: () => {},
        startAutoDeafTimer: () => {}
    });
    assert.equal(published, false);
    assert.equal(connectDestroyed, true);
    assert.equal(markReadyCalled, false);

    // 3) Stale recovery does NOT destroy a shared connection already claimed by newer forceReconnect owner
    let sharedDestroyed = false;
    const sharedConn = {
        state: { status: VoiceConnectionStatus.Ready },
        joinConfig: { channelId: "v-1" },
        destroy() { sharedDestroyed = true; }
    };
    const staleOwner = Symbol("stale_owner");
    const forceOwner = Symbol("force_owner");
    session._recoveryEpoch = 4;
    session._recoveryOwnerToken = staleOwner;
    session.connection = null;
    const staleOutcome = await lifecycleRecovery.restoreRecoveryVoiceConnection(session.sessionId, session.tokenHash, session, {
        getSession: () => session,
        isShuttingDown: () => false,
        _expectedSession: session,
        _expectedEpoch: 4,
        _recoveryOwnerToken: staleOwner,
        connectToVoice: async () => {
            session._recoveryEpoch = 5;
            session._recoveryOwnerToken = forceOwner;
            sharedConn._recoveryOwnerToken = forceOwner;
            return sharedConn;
        },
        markReady: async () => {},
        startNaturalTimer: () => {},
        startAutoDeafTimer: () => {}
    });
    assert.equal(staleOutcome, false);
    assert.equal(sharedDestroyed, false, "Stale recovery must not destroy connection owned by active force reconnect");

    // 4) forceReconnectSession rejects instead of stealing an active startSession lock
    session._startupLockOwner = Symbol("startup");
    const forceBlocked = await lifecycleRecovery.forceReconnectSession(session.sessionId, {
        getSession: () => session,
        getSessionTokenHash: () => session.tokenHash,
        lockSession: () => false,
        unlockSession: () => { throw new Error("Must not unlock active startSession"); }
    });
    assert.equal(forceBlocked.ok, false);
    delete session._startupLockOwner;

    // 5) Shared lean-cache readiness rule
    const leanSession = {
        serverId: "g-lean",
        voiceId: "v-target",
        client: {
            user: { id: "u-lean" },
            isReady: () => true,
            guilds: {
                cache: new Map([
                    ["g-lean", {
                        members: { me: { voice: { channelId: null } } },
                        voiceStates: { cache: new Map() }
                    }]
                ])
            }
        },
        connection: { state: { status: VoiceConnectionStatus.Ready }, joinConfig: { channelId: "v-target" } }
    };
    assert.equal(isSessionConnectionReady(leanSession, VoiceConnectionStatus.Ready), true);

    leanSession.client.guilds.cache.get("g-lean").voiceStates.cache.set("u-lean", { channelId: null });
    assert.equal(isSessionConnectionReady(leanSession, VoiceConnectionStatus.Ready), false);

    // 6) stopNaturalTimer and stopAllNaturalTimers clear timers while preserving in-flight naturalRunning guard
    try {
        const fakeTimerA = setTimeout(() => {}, 60000);
        fakeTimerA.unref?.();
        naturalTimers.set("vc_nat_guard", fakeTimerA);
        naturalRunning.add("vc_nat_guard");
        stopNaturalTimer("vc_nat_guard");
        assert.equal(naturalTimers.has("vc_nat_guard"), false);
        assert.equal(naturalRunning.has("vc_nat_guard"), true);

        const fakeTimerB = setTimeout(() => {}, 60000);
        fakeTimerB.unref?.();
        naturalTimers.set("vc_nat_guard", fakeTimerB);
        stopAllNaturalTimers();
        assert.equal(naturalTimers.has("vc_nat_guard"), false);
        assert.equal(naturalRunning.has("vc_nat_guard"), true);
    } finally {
        const leftover = naturalTimers.get("vc_nat_guard");
        if (leftover) clearTimeout(leftover);
        naturalTimers.delete("vc_nat_guard");
        naturalRunning.delete("vc_nat_guard");
    }

    // 7) Disconnect handler guard prevents clearStaleReconnectingFlag from clearing reconnecting mid-wait
    const { beginDisconnectGuard, isDisconnectGuardCurrent, endDisconnectGuard } = require("../voiceWorker/session");
    const sessGuard = {
        sessionId: "vc_dc_guard",
        reconnecting: true,
        _passiveReconnectStartedAt: Date.now() - 60000,
        tokenHash: "h-dc",
        state: "active",
        client: { isReady: () => false },
        connection: null
    };
    const { token: dcTok } = beginDisconnectGuard("vc_dc_guard", sessGuard);
    assert.equal(isDisconnectGuardCurrent("vc_dc_guard", sessGuard, dcTok), true);
    let recoveryScheduled = false;
    lifecycleRecovery.processSessionHealthCheck("vc_dc_guard", sessGuard, Date.now(), {
        getSessionTokenHash: () => "h-dc",
        isSessionLocked: () => false,
        isSessionRunnable: () => true,
        scheduleHealthRecovery: () => {
            recoveryScheduled = true;
            return false;
        }
    });
    assert.equal(recoveryScheduled, false);
    assert.equal(sessGuard.reconnecting, true);
    endDisconnectGuard("vc_dc_guard", sessGuard, dcTok, { clearReconnecting: true });
    assert.equal(sessGuard.reconnecting, false);
    assert.equal(isDisconnectGuardCurrent("vc_dc_guard", sessGuard, dcTok), false);
});

test("voiceDM & passiveTimeout helpers preserve distinct incident identities and safely clean up timeouts", async () => {
    const dmSender = require("../voiceWorker/dm");
    const dmService = require("../dm");
    const origSend = dmService.send;
    const sentKeys = [];
    dmService.send = async (req) => {
        sentKeys.push(req.eventKey);
        return { status: "sent" };
    };
    try {
        await dmSender.sendVoiceEventDM({ ownerId: "o1", type: "LOGIN_FAILED", sessionId: "same-sess", notificationEventKey: "gen1:inc1:LOGIN_FAILED" });
        await dmSender.sendVoiceEventDM({ ownerId: "o1", type: "LOGIN_FAILED", sessionId: "same-sess", notificationEventKey: "gen2:inc2:LOGIN_FAILED" });
        assert.equal(sentKeys.length, 2);
        assert.notEqual(sentKeys[0], sentKeys[1]);
    } finally {
        dmService.send = origSend;
    }

    const lifecycleRecovery = require("../voiceWorker/lifecycleRecovery");
    const fakeSess = { reconnecting: true, state: "active", connection: null };
    const tok = Symbol("passive");
    fakeSess._passiveReconnectToken = tok;
    let destroyed = false;
    lifecycleRecovery.handlePassiveReconnectTimeout({
        connection: { state: { status: "ready" }, destroy() { destroyed = true; } },
        sessionId: "s-timeout",
        session: fakeSess,
        activeSession: fakeSess,
        passiveAttemptToken: tok,
        triggerHealthCheck: async () => {}
    });
    assert.equal(destroyed, true);
    assert.equal(fakeSess.reconnecting, false);
    lifecycleRecovery.clearPassiveAttemptOwner("s-timeout", fakeSess, fakeSess, tok);
    assert.equal(fakeSess._passiveReconnectToken, null);
});

test("Voice locking, stale connect ownership, confirmation window, notifications, and live-log retry regressions", async () => {
    const sessionManager = require("../voiceWorker/sessionManager");
    const lifecycleRecovery = require("../voiceWorker/lifecycleRecovery");
    const { waitForTargetVoice } = require("../voiceWorker/lifecycleCleanup");
    const createNotifications = require("../voiceWorker/notifications").createVoiceNotificationSystem;
    const dmSender = require("../voiceWorker/dm");
    const dmService = require("../dm");

    // 1) stopSession lock cannot be replaced by forceReconnectSession and stop's unlock cannot release newer lock
    const stopOwner = Symbol("stop_lock_1");
    assert.equal(sessionManager.acquireSessionLock("sess-lock-stop", stopOwner, "stop"), true);
    try {
        const stopBlocked = await lifecycleRecovery.forceReconnectSession("sess-lock-stop", {
            getSession: () => ({
                sessionId: "sess-lock-stop",
                tokenHash: "h-stop",
                _stopLockOwner: stopOwner,
                reconnecting: false
            }),
            getSessionTokenHash: () => "h-stop"
        });
        assert.equal(stopBlocked.ok, false);
        assert.equal(sessionManager.getSessionLockOwner("sess-lock-stop")?.owner, stopOwner);
        assert.equal(sessionManager.releaseSessionLock("sess-lock-stop", Symbol("stale_other")), false);
        assert.equal(sessionManager.isSessionLocked("sess-lock-stop"), true);
    } finally {
        sessionManager.releaseSessionLock("sess-lock-stop", stopOwner);
    }

    // 2) Stale connectToVoice rejects if recovery owner changed during metadata await and never stamps newer connection
    const staleOwner = Symbol("stale_owner");
    const newerOwner = Symbol("newer_owner");
    const targetConn = { _recoveryOwnerToken: newerOwner, setMaxListeners() {}, on() {}, destroy() {} };
    const raceSess = {
        sessionId: "sess-connect-race",
        serverId: "g-race",
        voiceId: "v-race",
        _recoveryEpoch: 1,
        _recoveryOwnerToken: staleOwner,
        client: {
            user: { id: "u-race" },
            guilds: {
                cache: new Map([
                    ["g-race", {
                        id: "g-race",
                        voiceAdapterCreator: () => {},
                        channels: {
                            cache: new Map([["v-race", { id: "v-race", isVoice: () => true }]]),
                            fetch: async () => {
                                raceSess._recoveryEpoch = 2;
                                raceSess._recoveryOwnerToken = newerOwner;
                                return { id: "v-race", isVoice: () => true };
                            }
                        }
                    }]
                ]),
                fetch: async () => null
            }
        },
        connection: null
    };
    raceSess.client.guilds.cache.get("g-race").channels.cache.delete("v-race");
    let joinedCalled = false;
    await assert.rejects(
        lifecycle.connectToVoice(raceSess.client, "g-race", "v-race", "h-race", raceSess.sessionId, {
            getSession: () => raceSess,
            _expectedSession: raceSess,
            _expectedEpoch: 1,
            _recoveryOwnerToken: staleOwner,
            joinVoiceChannel: () => {
                joinedCalled = true;
                return targetConn;
            }
        }),
        /RECOVERY_SUPERSEDED/
    );
    assert.equal(joinedCalled, false);
    assert.equal(targetConn._recoveryOwnerToken, newerOwner);

    // 3) waitForTargetVoice honors inspectableTimeoutMs for inspectable non-target states
    let pollStep = 0;
    const guildState = {
        members: {
            me: {
                voice: {
                    get channelId() {
                        pollStep += 1;
                        return pollStep >= 2 ? "v-target" : "v-old";
                    }
                }
            }
        },
        voiceStates: { cache: new Map([["u-insp", { channelId: "v-old" }]]) }
    };
    const delayedClient = {
        user: { id: "u-insp" },
        guilds: { cache: new Map([["g-insp", guildState]]) }
    };
    const inspectResult = await waitForTargetVoice(
        delayedClient,
        { serverId: "g-insp", voiceId: "v-target" },
        20,
        { state: { status: "ready" }, joinConfig: { channelId: "v-target" } },
        { inspectableTimeoutMs: 400 }
    );
    assert.equal(inspectResult.inTargetChannel, true);

    // 4) beginIncident keeps openedAt reference and markReady skips stale owner transitions
    let fakeClock = 10000;
    const notifSess = {
        sessionId: "sess-notif-1",
        ownerId: "owner-1",
        reconnecting: true,
        _recoveryEpoch: 5,
        _recoveryOwnerToken: newerOwner,
        recoveryState: null
    };
    const notifMgr = createNotifications({
        sessionManager: { getSession: () => notifSess },
        dm: {
            createVoiceSnapshot: (s, t, ctx) => ({ s, t, ctx }),
            sendVoiceRecoveryTrackerDM: async () => {
                fakeClock += 4500;
                return null;
            },
            editVoiceRecoveryTrackerDM: async () => {},
            syncVoiceLogDM: async () => {}
        },
        now: () => fakeClock
    });
    await notifMgr.beginIncident("sess-notif-1", { cause: "health_check" });
    assert.equal(notifSess.recoveryState.lastAttemptAt, 10000);
    await notifMgr.cleanupSession("sess-notif-1");
    const staleMark = await notifMgr.markReady("sess-notif-1", { expectedEpoch: 4, expectedOwnerToken: staleOwner });
    assert.equal(staleMark.status, "skipped");
    assert.equal(notifSess.reconnecting, true);

    // 5) dm.syncVoiceLogDM schedules bounded re-sync on failed initial send, and skips permanent failure
    const origSend = dmService.send;
    let dmCalls = 0;
    const liveSessionsMap = new Map([
        ["s-retry", { sessionId: "s-retry", ownerId: "owner-retry", state: "active", tokenInvalid: false }]
    ]);
    let resolveRetrySend;
    const retrySendDone = new Promise((resolve) => { resolveRetrySend = resolve; });
    dmService.send = async () => {
        dmCalls += 1;
        if (dmCalls >= 2) {
            resolveRetrySend();
            return { status: "sent", message: { edit: async () => {} } };
        }
        return { status: "failed", reason: "TRANSIENT" };
    };
    try {
        const firstRes = await dmSender.syncVoiceLogDM("owner-retry", {
            immediate: true,
            retryDelayMs: 25,
            allSessions: liveSessionsMap
        });
        assert.equal(firstRes.status, "failed");
        let retryTimeout;
        await Promise.race([
            retrySendDone,
            new Promise((_, reject) => {
                retryTimeout = setTimeout(() => reject(new Error("Timed out waiting for bounded re-sync retry")), 2000);
                retryTimeout.unref?.();
            })
        ]);
        clearTimeout(retryTimeout);
        assert.ok(dmCalls >= 2, `Expected bounded re-sync retry after failure, got ${dmCalls} call(s)`);

        dmCalls = 0;
        const permSessionsMap = new Map([
            ["s-perm", { sessionId: "s-perm", ownerId: "owner-perm-fail", state: "active", tokenInvalid: false }]
        ]);
        dmService.send = async () => {
            dmCalls += 1;
            return { status: "failed", permanent: true, reason: "50007" };
        };
        try {
            const permRes = await dmSender.syncVoiceLogDM("owner-perm-fail", {
                immediate: true,
                retryDelayMs: 25,
                allSessions: permSessionsMap
            });
            assert.equal(permRes.status, "failed");
            await new Promise((r) => setTimeout(r, 90));
            assert.equal(dmCalls, 1, "Permanent send failure must not schedule retries");
        } finally {
            permSessionsMap.clear();
            await dmSender.syncVoiceLogDM("owner-perm-fail", { immediate: true, allSessions: permSessionsMap }).catch(() => {});
        }
    } finally {
        dmService.send = origSend;
        liveSessionsMap.clear();
        await dmSender.syncVoiceLogDM("owner-retry", { immediate: true, allSessions: liveSessionsMap }).catch(() => {});
    }
});

test("voice recovery PR #96 regressions: preflight/attempt ownership guards and shared cleanup helper", async () => {
    const lifecycle = require("../voiceWorker/lifecycle");
    const lifecycleCleanup = require("../voiceWorker/lifecycleCleanup");
    const lifecycleRecovery = require("../voiceWorker/lifecycleRecovery");

    // 1) lifecycle.js reuses the single exported cleanupStaleConnectionIfPresent helper
    assert.equal(lifecycle._test.cleanupStaleConnectionIfPresent, lifecycleCleanup.cleanupStaleConnectionIfPresent);

    // 2) Ownership change during verifyTargetVoiceChannel skips handlePreflightFailure
    const ownerA = Symbol("owner_a");
    const ownerB = Symbol("owner_b");
    const sess = {
        sessionId: "vc_preflight_race",
        _recoveryEpoch: 1,
        _recoveryOwnerToken: ownerA,
        client: { isReady: () => true },
        recoveryState: { phase: "recovering", attempts: 0, hibernateCycle: 0 }
    };
    let preflightFailureCalled = false;
    const preflightRes = await lifecycleRecovery.performRecoveryPreflight(
        sess.sessionId,
        "hash-a",
        sess,
        {
            getSession: () => sess,
            verifyTargetVoiceChannel: async () => {
                sess._recoveryEpoch = 2;
                sess._recoveryOwnerToken = ownerB;
                return { ok: false, reason: "CHANNEL_NOT_FOUND" };
            },
            handlePreflightFailure: async () => {
                preflightFailureCalled = true;
            }
        },
        { expectedSession: sess, expectedEpoch: 1, expectedOwnerToken: ownerA }
    );
    assert.equal(preflightRes, false);
    assert.equal(preflightFailureCalled, false);

    // 3) Ownership change during recordRecoveryAttempt skips hibernate/exhaustion transition
    sess._recoveryEpoch = 2;
    sess._recoveryOwnerToken = ownerA;
    let hibernateCalled = false;
    const attemptRes = await lifecycleRecovery.checkRecoveryAttemptLimits(
        sess.sessionId,
        "hash-a",
        sess,
        {
            getSession: () => sess,
            maxHibernateCycles: 3,
            recordRecoveryAttempt: async () => {
                sess._recoveryEpoch = 3;
                sess._recoveryOwnerToken = ownerB;
                return { attempts: 99 };
            },
            handleHibernateTransition: async () => {
                hibernateCalled = true;
            }
        },
        3,
        { expectedSession: sess, expectedEpoch: 2, expectedOwnerToken: ownerA }
    );
    assert.equal(attemptRes, false);
    assert.equal(hibernateCalled, false);
});


