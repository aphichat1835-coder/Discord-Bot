'use strict';

const { VoiceConnectionStatus } = require("@discordjs/voice");
const sessionManager = require("./sessionManager");
const notifications = require("./notifications");
const { EVENTS } = notifications;
const {
    CONFIG,
    config,
    RECOVERY_COOLDOWN_MS,
    randomInt,
    delay
} = require("./config");
const {
    st,
    recoveryTimestamps,
    hibernateTimers
} = require("./state");
const {
    startNaturalTimer,
    stopNaturalTimer
} = require("./natural");
const {
    startAutoDeafTimer,
    stopAutoDeafTimer
} = require("./autoDeaf");
const { recoveryQueue } = require("./queue");
const tokenCoordinator = require("../tokens/tokenCoordinator");
const { sanitizeLogText } = require("../core/safeLogger");
const {
    sanitizeLifecycleError,
    isSessionRunnable,
    lockSession,
    unlockSession,
    getSessionLockOwner,
    isSessionLocked,
    getSessionToken,
    getSessionTokenHash,
    getSessionClientFromPool,
    cleanupSessionClientIfUnused,
    clearReconnect
} = require("./session");
const {
    getSelfVoiceStateInfo,
    isTargetVoiceConnectionFallbackValid,
    destroyConnectionObject
} = require("./lifecycleCleanup");

function clearHibernateTimer(sessionId) {
    const timer = hibernateTimers.get(sessionId);
    if (timer) {
        clearTimeout(timer);
        hibernateTimers.delete(sessionId);
    }
}

function resolveHibernatePauseMs(cycle) {
    if (cycle === 2) {
        return 10 * 60 * 1000;
    }
    return 5 * 60 * 1000;
}

async function handleHibernateTransition(sessionId, tokenHash, session, currentCycle, deps = {}) {
    const nextCycle = currentCycle + 1;
    const pauseMs = resolveHibernatePauseMs(nextCycle);
    const hibernateUntil = Date.now() + pauseMs;
    const recordHibernate = deps.recordHibernateCycle || notifications.recordHibernateCycle;

    console.log(`[WORKER] 💤 Max burst attempts reached for ${sanitizeLogText(sessionId)}. Entering Hibernate Cycle ${nextCycle}: pausing for ${pauseMs / 60000} minutes.`);

    if (session?.connection) {
        try { session.connection.destroy(); } catch {}
        session.connection = null;
    }
    if (session) {
        session.reconnecting = false;
    }

    if (recordHibernate) {
        await recordHibernate(sessionId, nextCycle, hibernateUntil).catch(() => {});
    }

    clearHibernateTimer(sessionId);

    const setTimer = deps.setTimeout || setTimeout;
    const wakeTimer = setTimer(() => {
        hibernateTimers.delete(sessionId);
        const currentSession = sessionManager.getSession(sessionId);
        if (!currentSession || st.isShuttingDown) return;
        console.log(`[WORKER] ⏰ Hibernate pause ended for ${sanitizeLogText(sessionId)}. Resuming recovery queue...`);
        if (currentSession.recoveryState) {
            currentSession.recoveryState.phase = "degraded";
            currentSession.recoveryState.attempts = 0;
            currentSession.recoveryState.hibernateUntil = null;
        }
        const runHealthCheck = typeof deps.healthCheck === "function"
            ? deps.healthCheck
            : () => require("./lifecycle").healthCheck?.();
        try {
            const p = runHealthCheck();
            if (p?.catch) {
                p.catch(err => {
                    console.warn(`[WORKER] ⚠️ Background health check promise rejection on hibernate resume: ${err?.message}`);
                });
            }
        } catch (err) {
            console.warn(`[WORKER] ⚠️ Synchronous health check error on hibernate resume: ${err?.message}`);
        }
    }, pauseMs);
    wakeTimer.unref?.();
    hibernateTimers.set(sessionId, wakeTimer);
}

function resolveRecoveryExhaustionDeps(deps = {}) {
    return {
        stopNatural: deps.stopNaturalTimer || stopNaturalTimer,
        stopAutoDeaf: deps.stopAutoDeafTimer || stopAutoDeafTimer,
        clearRecovery: deps.clearReconnect || clearReconnect,
        recoveryMap: deps.recoveryTimestamps || recoveryTimestamps,
        markTerminal: deps.markTerminal || notifications.markTerminal,
        markFailed: deps.markSessionFailed || sessionManager.markSessionFailed?.bind(sessionManager),
        getPooledClient: deps.getSessionClientFromPool || getSessionClientFromPool,
        cleanupClient: deps.cleanupSessionClientIfUnused || cleanupSessionClientIfUnused,
        deleteSession: deps.deleteSession || sessionManager.deleteSession?.bind(sessionManager),
        cleanupSessionNotif: deps.cleanupSessionNotification || notifications.cleanupSession
    };
}

async function handleRecoveryExhaustion(sessionId, tokenHash, session, recovery, deps = {}) {
    const d = resolveRecoveryExhaustionDeps(deps);

    d.stopNatural(sessionId);
    d.stopAutoDeaf(sessionId);
    d.clearRecovery(sessionId);
    d.recoveryMap.delete(sessionId);
    if (session.connection) {
        try {
            session.connection.destroy();
        } catch (error) {
            console.warn(`[HEARTBEAT] ⚠️ Failed to destroy exhausted connection. session=${sanitizeLogText(sessionId)} code=${sanitizeLifecycleError(error?.code || error?.name)}`);
        }
        session.connection = null;
    }
    await d.markTerminal(sessionId, EVENTS.RECOVERY_EXHAUSTED, {
        attempts: recovery.attempts,
        reason: "ระบบลองกู้คืนครบจำนวนที่กำหนดแล้ว แต่ยังยืนยันการเชื่อมต่อไม่ได้"
    });
    await d.markFailed?.(sessionId, "max_reconnect_attempts", null, "health recovery exhausted");
    const clientRef = session.client || d.getPooledClient(sessionId, session, tokenHash);
    d.cleanupClient(tokenHash, clientRef, sessionId, session, "health-recovery-exhausted");
    d.cleanupSessionNotif?.(sessionId);
    if (d.deleteSession) {
        await d.deleteSession(sessionId).catch(() => false);
    }
}

async function resolveRecoveryClient(sessionId, session, tokenHash, deps = {}) {
    const getPooledClient = deps.getSessionClientFromPool || getSessionClientFromPool;
    const resolveToken = deps.getSessionToken || getSessionToken;
    const login = deps.resolveOrLoginSessionClient;
    const markFailed = deps.markSessionFailed || sessionManager.markSessionFailed?.bind(sessionManager);

    if (!session.client) session.client = getPooledClient(sessionId, session, tokenHash);
    if (session.client?.isReady?.()) return true;

    const token = resolveToken(sessionId);
    if (!token) {
        if (markFailed) {
            await markFailed(
                sessionId,
                "token_unavailable",
                null,
                "health recovery could not decrypt the stored token"
            ).catch(() => false);
        }
        return false;
    }

    if (login) {
        await login(sessionId, session, tokenHash, token);
    }
    return session.client?.isReady?.() === true;
}

const activeConnectionOwners = new WeakMap();

function _isConnectionClaimedByCurrentOwner(latestSession, conn, expectedOwnerToken) {
    if (!latestSession || !conn) return false;
    if (latestSession.connection === conn) return true;
    const connOwnerToken = activeConnectionOwners.get(conn) || conn._recoveryOwnerToken;
    const latestOwnerToken = latestSession._recoveryOwnerToken;
    return Boolean(connOwnerToken && latestOwnerToken && connOwnerToken === latestOwnerToken && connOwnerToken !== expectedOwnerToken);
}

function _cleanupStaleReturnedConnection(getSession, sessionId, conn, expectedOwnerToken) {
    if (!conn) return;
    if (_isConnectionClaimedByCurrentOwner(getSession(sessionId), conn, expectedOwnerToken)) return;
    try { destroyConnectionObject(conn); } catch {}
}

async function _publishRestoredVoiceSession(sessionId, session, conn, deps) {
    console.log(`[HEARTBEAT] 💖 Restored connection for ${sanitizeLogText(sessionId)}.`);
    const inspectVoice = deps.getSelfVoiceStateInfo || getSelfVoiceStateInfo;
    const voiceInfo = inspectVoice(session.client, session);
    const markReady = deps.markReady || notifications.markReady;
    const expectedEpoch = deps._expectedEpoch;
    const expectedOwnerToken = deps._recoveryOwnerToken || null;
    await markReady(sessionId, {
        actualChannelId: voiceInfo.channelId || conn?.joinConfig?.channelId,
        actualChannelSource: voiceInfo.channelSource || "connection_state",
        verifiedAt: Date.now(),
        reason: "ระบบกู้คืนสำเร็จและยืนยันตำแหน่งในช่องเสียงแล้ว",
        ...(expectedEpoch !== undefined && expectedEpoch !== null ? { expectedEpoch } : {}),
        ...(expectedOwnerToken ? { expectedOwnerToken } : {})
    });

    (deps.startNaturalTimer || startNaturalTimer)(sessionId);
    (deps.startAutoDeafTimer || startAutoDeafTimer)(sessionId);
}

async function restoreRecoveryVoiceConnection(sessionId, tokenHash, session, deps = {}) {
    const connect = deps.connectToVoice;
    if (typeof connect !== "function") {
        throw new TypeError("connectToVoice dependency is missing");
    }
    const { getSession, shuttingDown } = resolveRecoveryDeps(deps);
    const expectedSession = deps._expectedSession || session;
    const expectedEpoch = deps._expectedEpoch;
    const expectedOwnerToken = deps._recoveryOwnerToken || null;
    const conn = await connect(session.client, session.serverId, session.voiceId, tokenHash, sessionId, deps);
    if (shuttingDown() || !isRecoveryOwnerCurrent(getSession, sessionId, expectedSession, expectedEpoch, expectedOwnerToken)) {
        _cleanupStaleReturnedConnection(getSession, sessionId, conn, expectedOwnerToken);
        return false;
    }
    if (conn) {
        if (expectedOwnerToken) activeConnectionOwners.set(conn, expectedOwnerToken);
        session.connection = conn;
    }

    await _publishRestoredVoiceSession(sessionId, session, conn, deps);
    return true;
}

function releaseRecoveryOwnership(sessionId, deps = {}, ownerCheck = null) {
    const getSession = deps.getSession || sessionManager.getSession.bind(sessionManager);
    const unlock = deps.unlockSession || unlockSession;
    const latest = getSession(sessionId);
    if (ownerCheck && latest) {
        if (!isRecoveryOwnerCurrent(
            () => latest,
            sessionId,
            ownerCheck.expectedSession,
            ownerCheck.expectedEpoch,
            ownerCheck.expectedOwnerToken
        )) {
            return false;
        }
    }
    if (latest) {
        latest.reconnecting = false;
        if (!ownerCheck?.expectedOwnerToken || latest._recoveryOwnerToken === ownerCheck.expectedOwnerToken) {
            latest._recoveryOwnerToken = null;
        }
    }
    unlock(sessionId, ownerCheck?.expectedOwnerToken || undefined);
    return true;
}

function resolveMaxHibernateCycles(deps) {
    if (deps.maxHibernateCycles !== undefined) {
        return deps.maxHibernateCycles;
    }
    if (deps.recordRecoveryAttempt) {
        return 0;
    }
    return Infinity;
}

function isSessionEligibleForRecovery(session, shuttingDown, runnable) {
    if (!session || shuttingDown() || !runnable(session)) {
        return false;
    }
    const nowMs = Date.now();
    if (session.recoveryState?.phase === "hibernate" && nowMs < (session.recoveryState.hibernateUntil || 0)) {
        return false;
    }
    return true;
}

async function performRecoveryPreflight(sessionId, tokenHash, session, deps, ownerCheck = null) {
    if (!session.client?.isReady?.()) return true;
    const preflightCheck = deps.verifyTargetVoiceChannel;
    if (typeof preflightCheck !== "function") return true;

    const shouldCheckOwner = Boolean(ownerCheck || typeof deps.getSession === "function");
    const getSession = deps.getSession || sessionManager.getSession.bind(sessionManager);
    const expectedSession = ownerCheck?.expectedSession || session;
    const expectedEpoch = ownerCheck?.expectedEpoch ?? Number(session?._recoveryEpoch || 0);
    const expectedOwnerToken = ownerCheck?.expectedOwnerToken ?? session?._recoveryOwnerToken ?? null;

    const preflight = await preflightCheck(session.client, session);
    if (shouldCheckOwner && !isRecoveryOwnerCurrent(getSession, sessionId, expectedSession, expectedEpoch, expectedOwnerToken)) {
        return false;
    }
    if (!preflight.ok && preflight.reason !== "CLIENT_NOT_READY") {
        console.warn(`[HEARTBEAT] 🛑 Pre-flight failed in recovery for ${sanitizeLogText(sessionId)}: ${preflight.reason}`);
        const preflightHandler = deps.handlePreflightFailure;
        if (typeof preflightHandler === "function") {
            await preflightHandler(sessionId, tokenHash, session, session.client, "channel_not_found", deps);
        }
        return false;
    }
    return true;
}

async function checkRecoveryAttemptLimits(sessionId, tokenHash, session, deps, maxAttempts, ownerCheck = null) {
    const shouldCheckOwner = Boolean(ownerCheck || typeof deps.getSession === "function");
    const getSession = deps.getSession || sessionManager.getSession.bind(sessionManager);
    const expectedSession = ownerCheck?.expectedSession || session;
    const expectedEpoch = ownerCheck?.expectedEpoch ?? Number(session?._recoveryEpoch || 0);
    const expectedOwnerToken = ownerCheck?.expectedOwnerToken ?? session?._recoveryOwnerToken ?? null;
    const recordAttempt = deps.recordRecoveryAttempt || notifications.recordRecoveryAttempt;
    const recovery = await recordAttempt(sessionId, { cause: "health_check" });
    if (shouldCheckOwner && !isRecoveryOwnerCurrent(getSession, sessionId, expectedSession, expectedEpoch, expectedOwnerToken)) {
        return false;
    }
    if (Number(recovery?.attempts || 0) < maxAttempts) {
        return true;
    }
    const hibernateCycle = Number(session.recoveryState?.hibernateCycle || 0);
    const maxHibernateCycles = resolveMaxHibernateCycles(deps);
    if (maxHibernateCycles > 0 && hibernateCycle < maxHibernateCycles) {
        const hibernateHandler = deps.handleHibernateTransition || handleHibernateTransition;
        await hibernateHandler(sessionId, tokenHash, session, hibernateCycle, deps);
        return false;
    }
    await handleRecoveryExhaustion(sessionId, tokenHash, session, recovery, deps);
    return false;
}

function resolveRecoveryDeps(deps = {}) {
    return {
        getSession: deps.getSession || sessionManager.getSession.bind(sessionManager),
        shuttingDown: deps.isShuttingDown || (() => st.isShuttingDown),
        runnable: deps.isSessionRunnable || isSessionRunnable,
        maxAttempts: deps.maxReconnectAttempts || CONFIG.MAX_RECONNECT_ATTEMPTS,
        wait: deps.delay || delay,
        jitter: deps.randomInt || randomInt
    };
}

function isPostJitterSessionValid(session, shuttingDown, runnable) {
    if (!session || shuttingDown()) return false;
    return Boolean(runnable(session));
}

const STALE_RECONNECT_GRACE_MS = 20000;
const forceReconnectFlights = new Map();

function isRecoveryOwnerCurrent(getSession, sessionId, expectedSession, expectedEpoch, expectedOwnerToken = null) {
    const current = getSession(sessionId);
    if (!current) return false;
    if (expectedSession && current !== expectedSession) return false;
    if (expectedEpoch !== undefined && expectedEpoch !== null && Number(current._recoveryEpoch || 0) !== expectedEpoch) {
        return false;
    }
    if (expectedOwnerToken && current._recoveryOwnerToken !== expectedOwnerToken) {
        return false;
    }
    return true;
}

function isEpochCurrent(getSession, sessionId, expectedEpoch, expectedSession = null, expectedOwnerToken = null) {
    if (expectedEpoch === undefined || expectedEpoch === null) {
        return !expectedSession && !expectedOwnerToken
            ? true
            : isRecoveryOwnerCurrent(getSession, sessionId, expectedSession, null, expectedOwnerToken);
    }
    return isRecoveryOwnerCurrent(getSession, sessionId, expectedSession, expectedEpoch, expectedOwnerToken);
}

async function recoverSessionConnection(sessionId, tokenHash, deps = {}) {
    const { getSession, shuttingDown, runnable, maxAttempts, wait, jitter } = resolveRecoveryDeps(deps);
    const initialSession = getSession(sessionId);
    const expectedSession = deps._expectedSession || initialSession;
    const entryEpoch = deps._expectedEpoch ?? Number(initialSession?._recoveryEpoch || 0);
    const expectedOwnerToken = deps._recoveryOwnerToken || null;
    const ownerCheck = { expectedSession, expectedEpoch: entryEpoch, expectedOwnerToken };
    try {
        if (!isSessionEligibleForRecovery(initialSession, shuttingDown, runnable)) return;
        if (!isRecoveryOwnerCurrent(getSession, sessionId, expectedSession, entryEpoch, expectedOwnerToken)) return;

        if (!await performRecoveryPreflight(sessionId, tokenHash, initialSession, deps, ownerCheck)) return;

        if (!await checkRecoveryAttemptLimits(sessionId, tokenHash, initialSession, deps, maxAttempts, ownerCheck)) return;

        await wait(jitter(1000, 3000));

        if (shuttingDown() || !isEpochCurrent(getSession, sessionId, entryEpoch, expectedSession, expectedOwnerToken)) return;

        const latest = getSession(sessionId);
        if (!isPostJitterSessionValid(latest, shuttingDown, runnable)) return;

        if (!await resolveRecoveryClient(sessionId, latest, tokenHash, deps)) return;
        if (!isEpochCurrent(getSession, sessionId, entryEpoch, expectedSession, expectedOwnerToken)) return;
        await restoreRecoveryVoiceConnection(sessionId, tokenHash, latest, {
            ...deps,
            _expectedSession: expectedSession,
            _expectedEpoch: entryEpoch,
            _recoveryOwnerToken: expectedOwnerToken
        });

    } catch (e) {
        console.error(`[HEARTBEAT] 💔 Recovery failed for ${sanitizeLogText(sessionId)}: ${e.message}`);
    } finally {
        releaseRecoveryOwnership(sessionId, deps, ownerCheck);
    }
}

function scheduleHealthRecovery(sessionId, session, tokenHash, now, deps = {}) {
    const lock = deps.lockSession || lockSession;
    const ownerToken = Symbol("health_recovery");
    if (!lock(sessionId, ownerToken, "recovery")) return false;

    const enqueueEpoch = Number(session?._recoveryEpoch || 0);
    session.reconnecting = true;
    session._recoveryOwnerToken = ownerToken;
    const recoveryMap = deps.recoveryTimestamps || recoveryTimestamps;
    recoveryMap.set(sessionId, now);
    notifications.beginIncident(sessionId, { cause: "health_check" }).catch(() => {});

    console.log(`[HEARTBEAT] 🩺 Queueing dead connection recovery for ${sanitizeLogText(sessionId)}...`);

    const queue = deps.recoveryQueue || recoveryQueue;
    const queuedDeps = {
        ...deps,
        _expectedEpoch: enqueueEpoch,
        _expectedSession: session,
        _recoveryOwnerToken: ownerToken
    };
    queue.add(() => (deps.recoverSessionConnection || recoverSessionConnection)(sessionId, tokenHash, queuedDeps)).catch((e) => {
        console.error(`[HEARTBEAT] 💔 Recovery queue failed for ${sanitizeLogText(sessionId)}: ${e.message}`);
        releaseRecoveryOwnership(sessionId, deps, {
            expectedSession: session,
            expectedEpoch: enqueueEpoch,
            expectedOwnerToken: ownerToken
        });
    });

    return true;
}

function advanceHibernationState(session, now) {
    if (session.recoveryState?.phase !== "hibernate") return false;
    if (now < (session.recoveryState.hibernateUntil || 0)) {
        return true;
    }
    session.recoveryState.phase = "degraded";
    session.recoveryState.hibernateUntil = null;
    return false;
}

function safeRejoinConnection(connection, channelId) {
    if (!connection || typeof connection.rejoin !== "function") return;
    try {
        connection.rejoin({
            channelId,
            selfMute: true,
            selfDeaf: true
        });
    } catch {}
}

function handleWrongChannelState(sessionId, session, deps = {}) {
    const inspectVoice = deps.getSelfVoiceStateInfo || getSelfVoiceStateInfo;
    const voiceInfo = inspectVoice(session.client, session);
    if (voiceInfo?.inspectable && voiceInfo.inTargetGuild && !voiceInfo.inTargetChannel) {
        console.log(`[HEARTBEAT] 🧲 Bot in wrong channel (${voiceInfo.channelId}) — returning to target channel ${session.voiceId} (${sanitizeLogText(sessionId)})`);
        safeRejoinConnection(session.connection, session.voiceId);
    }
}

function isSessionConnectionReady(session, readyStatus, deps = {}) {
    const clientReady = session?.client?.isReady?.() === true;
    const connStatus = session?.connection?.state?.status;
    if (!clientReady || connStatus !== readyStatus) return false;

    const inspectVoice = deps.getSelfVoiceStateInfo || getSelfVoiceStateInfo;
    const voiceInfo = inspectVoice(session.client, session);
    if (!voiceInfo?.inspectable) {
        return isTargetVoiceConnectionFallbackValid(voiceInfo, session, session?.connection, readyStatus);
    }
    if (!voiceInfo.inTargetGuild) {
        const coordinator = deps.tokenCoordinator || tokenCoordinator;
        const tokenHash = deps.getSessionTokenHash?.(session) || session?.tokenHash;
        if (coordinator?.shouldDebounceVoiceHealthCheck?.(tokenHash)) {
            const now = Date.now();
            if (!session._lastVoiceFlickerAt) {
                session._lastVoiceFlickerAt = now;
                console.log(`[WORKER] ⏳ Quest active for ${sanitizeLogText(session?.id || '')}: applying voice debounce grace`);
                return true;
            }
            if (now - session._lastVoiceFlickerAt < 10000) {
                return true;
            }
        }
        return false;
    }
    if (session) session._lastVoiceFlickerAt = 0;
    return true;
}

function isOnRecoveryCooldown(sessionId, now, deps = {}) {
    const recoveryMap = deps.recoveryTimestamps || recoveryTimestamps;
    const lastRecovered = recoveryMap.get(sessionId) || 0;
    return (now - lastRecovered) < (deps.recoveryCooldownMs || RECOVERY_COOLDOWN_MS);
}

function syncSessionClientFromPool(sessionId, session, tokenHash, deps = {}) {
    const getPooledClient = deps.getSessionClientFromPool || getSessionClientFromPool;
    const pooledClient = getPooledClient(sessionId, session, tokenHash);
    if (!session.client && pooledClient) session.client = pooledClient;
}

function clearStaleReconnectingFlag(sessionId, session, now, locked) {
    if (!session?.reconnecting || locked || session._disconnectHandlerToken) return false;
    const passiveStartedAt = Number(session._passiveReconnectStartedAt || 0);
    const refTimestamp = passiveStartedAt || Number(session.recoveryState?.lastAttemptAt || session.recoveryState?.openedAt || 0);
    if (!refTimestamp || (now - refTimestamp) < STALE_RECONNECT_GRACE_MS) {
        return false;
    }
    console.warn(`[HEARTBEAT] 🩺 Detected stale reconnecting flag for ${sanitizeLogText(sessionId)} (${Math.round((now - refTimestamp) / 1000)}s) — unblocking recovery.`);
    session.reconnecting = false;
    session._passiveReconnectStartedAt = null;
    session.urgentRecovery = true;
    return true;
}

function processSessionHealthCheck(sessionId, session, now, deps = {}) {
    const runnable = deps.isSessionRunnable || isSessionRunnable;
    if (!runnable(session) || advanceHibernationState(session, now)) return false;

    const resolveTokenHash = deps.getSessionTokenHash || getSessionTokenHash;
    const tokenHash = resolveTokenHash(sessionId, session);
    if (!tokenHash) return false;

    syncSessionClientFromPool(sessionId, session, tokenHash, deps);

    const readyStatus = deps.readyStatus || VoiceConnectionStatus.Ready;
    const needsRecovery = !isSessionConnectionReady(session, readyStatus, deps);
    const locked = (deps.isSessionLocked || isSessionLocked)(sessionId);
    if (needsRecovery) {
        clearStaleReconnectingFlag(sessionId, session, now, locked);
    }

    const isUrgent = Boolean(session.urgentRecovery);
    session.urgentRecovery = false;

    if (!needsRecovery) {
        handleWrongChannelState(sessionId, session, deps);
        (deps.touchSession || sessionManager.touchSession)(sessionId);
        return false;
    }

    const onCooldown = isOnRecoveryCooldown(sessionId, now, deps);
    if ((isUrgent || !onCooldown) && !session.reconnecting && !locked) {
        return (deps.scheduleHealthRecovery || scheduleHealthRecovery)(sessionId, session, tokenHash, now, deps);
    }
    return false;
}

function _acquireForceReconnectLock(sessionId, session, forceOwnerToken, deps = {}) {
    const lock = deps.lockSession || lockSession;
    const unlock = deps.unlockSession || unlockSession;
    const getLockOwner = deps.getSessionLockOwner || (typeof deps.lockSession === "function" ? null : getSessionLockOwner);
    if (lock(sessionId, forceOwnerToken, "force_reconnect")) return { ok: true };
    if (session._startupLockOwner || session.loginGeneration) {
        return { ok: false, error: "Session กำลังเริ่มเชื่อมต่ออยู่ กรุณารอสักครู่แล้วลองใหม่" };
    }
    if (session._stopLockOwner) {
        return { ok: false, error: "Session กำลังหยุดการทำงานอยู่ กรุณารอสักครู่แล้วลองใหม่" };
    }
    const holder = typeof getLockOwner === "function" ? getLockOwner(sessionId) : null;
    if (holder) {
        if (holder.kind !== "recovery") {
            return { ok: false, error: "ไม่สามารถล็อก Session สำหรับเชื่อมใหม่ได้ในขณะนี้" };
        }
        // Override only a verified recovery lock so active stop/startup/other locks remain intact.
        unlock(sessionId, holder.owner);
    } else if (session._recoveryOwnerToken || session.reconnecting) {
        unlock(sessionId);
    } else {
        return { ok: false, error: "ไม่สามารถล็อก Session สำหรับเชื่อมใหม่ได้ในขณะนี้" };
    }
    if (!lock(sessionId, forceOwnerToken, "force_reconnect")) {
        return { ok: false, error: "ไม่สามารถล็อก Session สำหรับเชื่อมใหม่ได้ในขณะนี้" };
    }
    return { ok: true };
}

function _prepareSessionForForceReconnect(sessionId, session, nextEpoch, forceOwnerToken) {
    session._recoveryEpoch = nextEpoch;
    session._recoveryOwnerToken = forceOwnerToken;
    clearHibernateTimer(sessionId);
    recoveryTimestamps.delete(sessionId);
    clearReconnect(sessionId);

    session.state = "active";
    delete session.failedReason;
    delete session.tokenInvalid;

    if (session.recoveryState) {
        session.recoveryState.phase = "recovering";
        session.recoveryState.attempts = 0;
        session.recoveryState.hibernateUntil = null;
        session.recoveryState.lastAttemptAt = Date.now();
    }
    session.reconnecting = true;
    session._passiveReconnectStartedAt = null;
    session._passiveReconnectToken = null;
    session._disconnectHandlerToken = null;
    session.urgentRecovery = false;
    session.lastActivity = Date.now();

    if (session.connection) {
        try { session.connection.destroy(); } catch {}
        session.connection = null;
    }
}

async function runExclusiveForceReconnect(sessionId, tokenHash, deps = {}) {
    const getSession = deps.getSession || sessionManager.getSession.bind(sessionManager);
    const session = getSession(sessionId);
    if (!session) return { ok: false, error: "ไม่พบ Session ในระบบ" };

    const forceOwnerToken = Symbol("force_reconnect");
    const lockResult = _acquireForceReconnectLock(sessionId, session, forceOwnerToken, deps);
    if (!lockResult.ok) return lockResult;

    const nextEpoch = Number(session._recoveryEpoch || 0) + 1;
    _prepareSessionForForceReconnect(sessionId, session, nextEpoch, forceOwnerToken);

    console.log(`[WORKER] 🚀 Force reconnect triggered for ${sanitizeLogText(sessionId)}`);

    try {
        const recover = deps.recoverSessionConnection || recoverSessionConnection;
        await recover(sessionId, tokenHash, {
            ...deps,
            _expectedEpoch: nextEpoch,
            _expectedSession: session,
            _recoveryOwnerToken: forceOwnerToken
        });
        const updated = getSession(sessionId);
        const readyStatus = deps.readyStatus || VoiceConnectionStatus.Ready;
        const isReady = updated?.client?.isReady?.() && updated?.connection?.state?.status === readyStatus;
        return { ok: true, ready: isReady };
    } catch (err) {
        console.error(`[WORKER] ❌ Force reconnect failed for ${sanitizeLogText(sessionId)}: ${err.message}`);
        return { ok: false, error: err.message };
    } finally {
        releaseRecoveryOwnership(sessionId, deps, {
            expectedSession: session,
            expectedEpoch: nextEpoch,
            expectedOwnerToken: forceOwnerToken
        });
    }
}

async function forceReconnectSession(sessionId, deps = {}) {
    const getSession = deps.getSession || sessionManager.getSession.bind(sessionManager);
    const session = getSession(sessionId);
    if (!session) {
        return { ok: false, error: "ไม่พบ Session ในระบบ" };
    }
    if (st.isShuttingDown) {
        return { ok: false, error: "ระบบกำลังปิดการทำงาน" };
    }

    const resolveTokenHash = deps.getSessionTokenHash || getSessionTokenHash;
    const tokenHash = resolveTokenHash(sessionId, session);
    if (!tokenHash) {
        return { ok: false, error: "ไม่พบ Token สำหรับ Session นี้" };
    }

    const existingFlight = forceReconnectFlights.get(sessionId);
    if (existingFlight) {
        console.log(`[WORKER] ⏳ Coalescing concurrent force reconnect for ${sanitizeLogText(sessionId)}`);
        return existingFlight;
    }

    const flightPromise = runExclusiveForceReconnect(sessionId, tokenHash, deps)
        .finally(() => {
            if (forceReconnectFlights.get(sessionId) === flightPromise) {
                forceReconnectFlights.delete(sessionId);
            }
        });
    forceReconnectFlights.set(sessionId, flightPromise);
    return flightPromise;
}

const IDLE_SETTING_CACHE_MISS = Symbol("idle_setting_cache_miss");

async function _resolveIdleMaxTimeoutMs(deps = {}) {
    const getCachedSetting = deps.getCachedSetting
        || (!deps.getSetting && typeof sessionManager.getCachedSetting === "function"
            ? sessionManager.getCachedSetting.bind(sessionManager)
            : null);
    const cachedHrs = getCachedSetting ? getCachedSetting("idleTimeoutHrs", IDLE_SETTING_CACHE_MISS) : IDLE_SETTING_CACHE_MISS;
    const getSetting = deps.getSetting || sessionManager.getSetting.bind(sessionManager);
    const savedHrs = (cachedHrs !== IDLE_SETTING_CACHE_MISS && cachedHrs !== undefined)
        ? cachedHrs
        : await getSetting("idleTimeoutHrs", null).catch(() => null);
    const parsedHrs = Number.parseInt(savedHrs, 10);
    return (savedHrs && parsedHrs > 0) ? parsedHrs * 3600000 : config.limits.idleTimeoutMs;
}

async function _stopIdleSessionEntry(stop, id, lastSeen, now) {
    console.log(`[CLEANUP] 🧹 Session ${id} idle for ${Math.round((now - lastSeen) / 3600000)}h — shutting down.`);
    try {
        const stopped = await stop(id, { notifyReason: "idle" });
        if (!stopped) {
            console.warn(`[CLEANUP] ⚠️ Idle cleanup could not stop ${id}; session remains visible for review.`);
        }
    } catch (err) {
        console.warn(`[CLEANUP] ⚠️ Error stopping idle session ${id}: ${err.message}`);
    }
}

async function cleanupIdleSessions(deps = {}) {
    const shuttingDown = deps.isShuttingDown ? deps.isShuttingDown() : st.isShuttingDown;
    if (shuttingDown) return;

    const now = Date.now();
    const maxIdle = await _resolveIdleMaxTimeoutMs(deps);
    const getAllSessions = deps.getAllSessions || sessionManager.getAllSessions.bind(sessionManager);
    const stop = deps.stopSession;

    const idleEntries = [];
    for (const [id, session] of getAllSessions()) {
        const lastSeen = session.lastActivity ?? session.startedAt;
        if (now - lastSeen > maxIdle) idleEntries.push({ id, lastSeen });
    }

    if (stop && idleEntries.length > 0) {
        await Promise.allSettled(idleEntries.map(({ id, lastSeen }) => _stopIdleSessionEntry(stop, id, lastSeen, now)));
    }
}

function isPassiveAttemptOwner(target, activeSession, passiveAttemptToken) {
    return Boolean(target && target === activeSession && target._passiveReconnectToken === passiveAttemptToken);
}

function clearPassiveAttemptOwner(sessionId, fallbackSession, activeSession, passiveAttemptToken) {
    const latestSess = sessionManager.getSession(sessionId) || fallbackSession;
    if (isPassiveAttemptOwner(latestSess, activeSession, passiveAttemptToken)) {
        latestSess._passiveReconnectStartedAt = null;
        latestSess._passiveReconnectToken = null;
    }
}

function handlePassiveReconnectTimeout({ connection, sessionId, session, activeSession, passiveAttemptToken, triggerHealthCheck }) {
    console.warn(`[WORKER] ⚡ Passive reconnect timed out for ${sanitizeLogText(sessionId)} — triggering urgent recovery.`);
    if (connection.state?.status !== VoiceConnectionStatus.Destroyed) {
        try { connection.destroy(); } catch {}
    }
    const sess = sessionManager.getSession(sessionId) || session;
    if (!isPassiveAttemptOwner(sess, activeSession, passiveAttemptToken)) return;

    if (sess.connection === connection || !sess.connection) {
        sess.connection = null;
    }
    sess.reconnecting = false;
    sess._passiveReconnectStartedAt = null;
    if (!st.isShuttingDown && isSessionRunnable(sess)) {
        sess.urgentRecovery = true;
        const recoveryTimer = setTimeout(() => triggerHealthCheck().catch(() => {}), 1000);
        recoveryTimer.unref?.();
    }
}

module.exports = {
    clearHibernateTimer,
    resolveHibernatePauseMs,
    handleHibernateTransition,
    resolveRecoveryExhaustionDeps,
    handleRecoveryExhaustion,
    resolveRecoveryClient,
    restoreRecoveryVoiceConnection,
    releaseRecoveryOwnership,
    resolveMaxHibernateCycles,
    isSessionEligibleForRecovery,
    performRecoveryPreflight,
    checkRecoveryAttemptLimits,
    resolveRecoveryDeps,
    isPostJitterSessionValid,
    recoverSessionConnection,
    scheduleHealthRecovery,
    advanceHibernationState,
    safeRejoinConnection,
    handleWrongChannelState,
    isSessionConnectionReady,
    isOnRecoveryCooldown,
    syncSessionClientFromPool,
    processSessionHealthCheck,
    forceReconnectSession,
    cleanupIdleSessions,
    isPassiveAttemptOwner,
    clearPassiveAttemptOwner,
    handlePassiveReconnectTimeout
};
