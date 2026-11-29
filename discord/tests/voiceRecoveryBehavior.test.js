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


