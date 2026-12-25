'use strict';

const { VoiceConnectionStatus, getVoiceConnection, generateDependencyReport } = require("@discordjs/voice");
const { sanitizeLifecycleError } = require("./session");
const { sanitizeLogText } = require("../core/safeLogger");
const { delay } = require("./config");
const { countOtherActiveSessionsForClient, cleanupSessionClientIfUnused, getSessionClientFromPool } = require("./session");

function getVoiceGroup(client, guildId, session = null) {
    const userId = client?.user?.id || session?.accountId;
    if (!userId || !guildId) return null;
    return `${userId}:${guildId}`;
}

function destroyConnectionObject(connection) {
    if (!connection || connection.state?.status === VoiceConnectionStatus.Destroyed) return false;
    connection.destroy();
    return true;
}

function resolveSelfMember(guild, userId) {
    if (!guild || !userId) return null;
    return guild.members?.me || guild.me || guild.members?.cache?.get?.(userId) || null;
}

function resolveVoiceChannelId(memberVoice, cachedState) {
    return memberVoice?.channelId ||
        memberVoice?.channel?.id ||
        cachedState?.channelId ||
        cachedState?.channel?.id ||
        null;
}

function getSelfVoiceStateInfo(client, session) {
    const guild = client?.guilds?.cache?.get?.(session?.serverId) || null;
    const userId = client?.user?.id || null;
    const member = resolveSelfMember(guild, userId);
    const memberVoice = member?.voice || null;
    const hasVoiceStatesCache = Boolean(guild?.voiceStates?.cache && typeof guild.voiceStates.cache.get === "function");
    const cachedState = hasVoiceStatesCache && userId ? guild.voiceStates.cache.get(userId) : null;
    const voiceState = cachedState || memberVoice || null;
    const channelId = resolveVoiceChannelId(memberVoice, cachedState);
    const inTargetChannel = Boolean(channelId && String(channelId) === String(session?.voiceId));
    const observedLeave = Boolean(guild && !channelId && (cachedState != null || (!hasVoiceStatesCache && memberVoice)));
    const inspectable = Boolean(guild && (channelId || observedLeave));

    return {
        inspectable,
        observedLeave,
        inTargetGuild: Boolean(channelId),
        inTargetChannel,
        channelId,
        channelSource: channelId ? "voice_state" : null,
        voiceState,
        memberVoice
    };
}

function isTargetVoiceConnectionFallbackValid(voiceInfo, session, connection, readyStatus = VoiceConnectionStatus.Ready) {
    if (voiceInfo?.inspectable) return false;
    if (connection?.state?.status !== readyStatus) return false;
    const joinedChannelId = connection?.joinConfig?.channelId || null;
    if (!joinedChannelId || !session?.voiceId) return true;
    return String(joinedChannelId) === String(session.voiceId);
}

async function waitForSelfVoiceExit(clientRef, session, timeoutMs = 1200) {
    const started = Date.now();
    async function poll() {
        const lastInfo = getSelfVoiceStateInfo(clientRef, session);
        if (!lastInfo.inTargetChannel || (Date.now() - started >= timeoutMs)) {
            return lastInfo;
        }
        await delay(150);
        return poll();
    }
    return poll();
}

async function waitForTargetVoice(clientRef, session, timeoutMs = 3000, connection = null, { inspectableTimeoutMs = null } = {}) {
    const started = Date.now();
    async function poll() {
        const info = getSelfVoiceStateInfo(clientRef, session);
        const budgetMs = (info.inspectable && !info.inTargetChannel && Number.isFinite(inspectableTimeoutMs))
            ? Math.max(timeoutMs, inspectableTimeoutMs)
            : timeoutMs;
        if (info.inTargetChannel || (Date.now() - started >= budgetMs)) {
            return info;
        }
        await delay(150);
        return poll();
    }
    const info = await poll();
    const joinedChannelId = connection?.joinConfig?.channelId || null;
    if (
        joinedChannelId
        && String(joinedChannelId) === String(session?.voiceId)
        && isTargetVoiceConnectionFallbackValid(info, session, connection, VoiceConnectionStatus.Ready)
    ) {
        return {
            ...info,
            inTargetGuild: true,
            inTargetChannel: true,
            channelId: joinedChannelId,
            channelSource: "connection_state"
        };
    }
    return info;
}

async function attemptSelfVoiceDisconnect(clientRef, session, sessionId, tokenHash, errors) {
    let info = getSelfVoiceStateInfo(clientRef, session);
    if (!info.inTargetChannel) return info;

    const started = Date.now();
    const budgetMs = 1500;
    const disconnectors = [
        { target: info.memberVoice, method: "disconnect", args: ["Voice session stopped"] },
        { target: info.voiceState, method: "disconnect", args: ["Voice session stopped"] },
        { target: info.memberVoice, method: "setChannel", args: [null, "Voice session stopped"] },
        { target: info.voiceState, method: "setChannel", args: [null, "Voice session stopped"] }
    ].filter(item => item.target && typeof item.target[item.method] === "function");

    for (const item of disconnectors) {
        info = getSelfVoiceStateInfo(clientRef, session);
        if (!info.inTargetChannel) return info;
        if (Date.now() - started >= budgetMs) break;

        try {
            await item.target[item.method](...item.args);
            const remainingMs = Math.max(150, budgetMs - (Date.now() - started));
            const after = await waitForSelfVoiceExit(clientRef, session, Math.min(remainingMs, 750));
            if (!after.inTargetChannel) return after;
        } catch (err) {
            errors.push(`selfVoiceDisconnect:${sanitizeLifecycleError(err.message)}`);
        }
    }

    info = getSelfVoiceStateInfo(clientRef, session);
    if (!info.inTargetChannel) return info;

    const otherActive = countOtherActiveSessionsForClient(tokenHash, sessionId, session);
    if (otherActive <= 0) {
        cleanupSessionClientIfUnused(tokenHash, clientRef, sessionId, session, "self-voice-fallback");
        const afterDestroy = await waitForSelfVoiceExit(clientRef, session, 500);
        if (!afterDestroy.inTargetChannel) {
            errors.length = 0;
            return { inspectable: true, inTargetGuild: false, inTargetChannel: false, channelId: null };
        }
        return afterDestroy;
    }

    errors.push(`selfVoiceStillConnected:activeSessions=${otherActive}`);
    return getSelfVoiceStateInfo(clientRef, session);
}

function verifyCleanupState(registryAfter, ownConnection, selfVoiceInfo, errors, clientRef) {
    const registryAlive = !!registryAfter && registryAfter.state?.status !== VoiceConnectionStatus.Destroyed;
    const ownConnectionAlive = !!ownConnection && ownConnection.state?.status !== VoiceConnectionStatus.Destroyed;
    const selfStillInTargetVoice = !!selfVoiceInfo.inTargetChannel;

    if (registryAlive) errors.push("voiceRegistry:still_active");
    if (ownConnectionAlive) errors.push("session.connection:still_active");
    if (selfStillInTargetVoice) {
        errors.push("selfVoiceStillConnected:target_channel");
    }

    const ok = errors.length === 0 && !registryAlive && !ownConnectionAlive && !selfStillInTargetVoice;

    return {
        ok,
        verified: ok && (selfVoiceInfo.inspectable || !clientRef?.isReady?.()),
        reason: ok ? "cleanup_verified" : "cleanup_not_confirmed",
        safeError: errors.join("; ") || null
    };
}

async function cleanupSessionVoiceConnection(sessionId, session, tokenHash) {
    const errors = [];
    const clientRef = session?.client || getSessionClientFromPool(sessionId, session, tokenHash);
    const group = getVoiceGroup(clientRef, session?.serverId, session);

    const ownConnection = session?.connection;

    try {
        if (ownConnection) destroyConnectionObject(ownConnection);
    } catch (err) {
        errors.push(`session.connection:${sanitizeLifecycleError(err.message)}`);
    }

    try {
        const registryConnection = group ? getVoiceConnection(session.serverId, group) : null;
        if (registryConnection) destroyConnectionObject(registryConnection);
    } catch (err) {
        errors.push(`voiceRegistry:${sanitizeLifecycleError(err.message)}`);
    }

    let selfVoiceInfo = { inspectable: false, inTargetGuild: false, inTargetChannel: false, channelId: null };
    if (clientRef) {
        selfVoiceInfo = await attemptSelfVoiceDisconnect(clientRef, session, sessionId, tokenHash, errors);
    }

    const registryAfter = group ? getVoiceConnection(session.serverId, group) : null;
    const ownConnectionAlive = !!ownConnection && ownConnection.state?.status !== VoiceConnectionStatus.Destroyed;
    if (session) session.connection = ownConnectionAlive ? ownConnection : null;

    const verification = verifyCleanupState(registryAfter, ownConnection, selfVoiceInfo, errors, clientRef);

    return {
        ...verification,
        shouldDeleteRecord: verification.ok,
        clientRef
    };
}

let voiceDependencyReported = false;
function logVoiceDependencyStatusOnce() {
    if (voiceDependencyReported) return;
    voiceDependencyReported = true;
    try {
        const report = String(generateDependencyReport?.() || "");
        const daveMatch = /@snazzah\/davey:\s*([^\r\n]+)/i.exec(report);
        const daveVersion = daveMatch ? daveMatch[1].trim() : "not-found";
        const daveReady = Boolean(daveMatch && !/not\s*found/i.test(daveVersion));
        const aesGcm = /aes-256-gcm:\s*yes/i.test(report);
        console.log(`[VOICE-ENGINE] 🔐 Voice dependency check (davey=${daveVersion}, daveReady=${daveReady}, aes-256-gcm=${aesGcm})`);
    } catch {}
}

function classifyStartFailure(message, events) {
    let type = events.LOGIN_FAILED;
    const isLoginTimeout = /LOGIN_TIMEOUT/i.test(message);
    if (message.includes("GUILD_NOT_FOUND")) type = events.GUILD_NOT_FOUND;
    else if (message.includes("CHANNEL_NOT_FOUND")) type = events.CHANNEL_NOT_FOUND;
    else if (/Missing Permissions|VOICE_PERMISSION|403/i.test(message)) type = events.VOICE_PERMISSION_DENIED;
    else if (/LOGIN_TIMEOUT|NETWORK_CONNECT_FAILED|VOICE_TARGET_NOT_CONFIRMED|VOICE_CONNECTION|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket disconnected|before secure TLS|network timeout|AbortError|aborted/i.test(message)) {
        type = events.VOICE_CONNECTION_FAILED;
    }

    let action = "ตรวจสอบว่าเซิร์ฟเวอร์ ช่องเสียง และสิทธิ์ของบัญชียังถูกต้อง";
    if (type === events.LOGIN_FAILED) {
        action = "รอสักครู่แล้วลองเริ่มใหม่ หากยังไม่สำเร็จให้ตรวจสอบบัญชีและ Token";
    } else if (isLoginTimeout) {
        action = "รอสักครู่แล้วลองเข้าสู่ระบบใหม่ หากยังไม่สำเร็จให้ตรวจสอบ Token และการเชื่อมต่อ Discord";
    }
    return { type, action };
}

function attachNetworking4017Listener(connection, onClose4017) {
    const attachedNetworking = new WeakSet();
    const bindNetworking = (networking) => {
        if (!networking || typeof networking.on !== "function" || attachedNetworking.has(networking)) return;
        attachedNetworking.add(networking);
        networking.on("close", (code) => {
            if (Number(code || 0) === 4017) {
                onClose4017();
            }
        });
    };
    bindNetworking(connection?.state?.networking);
    connection?.on?.("stateChange", (_oldState, newState) => {
        bindNetworking(newState?.networking);
    });
}

function cleanupStaleConnectionIfPresent(session, guildId, channelId, sessionId, deps = {}) {
    const existingConn = session.connection;
    if (!existingConn || existingConn.state?.status === VoiceConnectionStatus.Destroyed) {
        return false;
    }
    const sameGuild = String(existingConn.joinConfig?.guildId) === String(guildId);
    const sameChannel = String(existingConn.joinConfig?.channelId) === String(channelId);

    const inspectVoice = deps.getSelfVoiceStateInfo || getSelfVoiceStateInfo;
    const voiceInfo = inspectVoice(session?.client, session);
    const ghostSuspected = Boolean(voiceInfo?.inspectable && !voiceInfo.inTargetGuild);

    if (sameGuild && sameChannel && existingConn.state.status === VoiceConnectionStatus.Ready && !ghostSuspected) {
        console.log(`[WORKER] ♻️ Reusing own ready connection for ${sanitizeLogText(sessionId)}`);
        return true;
    }

    try {
        console.log(`[WORKER] 🧹 Destroying own stale ${existingConn.state?.status || "unknown"} connection for ${sanitizeLogText(sessionId)}`);
        existingConn.destroy();
    } catch {}
    session.connection = null;
    return false;
}

function isConnectOwnerCurrent(sessionId, session, deps = {}, defaultGetSession = null, defaultShuttingDown = false) {
    const shuttingDown = typeof deps.isShuttingDown === "function" ? deps.isShuttingDown() : Boolean(defaultShuttingDown);
    if (shuttingDown) return false;
    const getSession = deps.getSession || defaultGetSession;
    const latest = typeof getSession === "function" ? getSession(sessionId) : session;
    const expectedSession = deps._expectedSession || session;
    if (!latest || (expectedSession && latest !== expectedSession)) return false;
    if (deps._expectedEpoch !== undefined && deps._expectedEpoch !== null && Number(latest._recoveryEpoch || 0) !== deps._expectedEpoch) {
        return false;
    }
    if (deps._recoveryOwnerToken && latest._recoveryOwnerToken !== deps._recoveryOwnerToken) {
        return false;
    }
    return true;
}

module.exports = {
    getVoiceGroup,
    destroyConnectionObject,
    resolveSelfMember,
    resolveVoiceChannelId,
    getSelfVoiceStateInfo,
    isTargetVoiceConnectionFallbackValid,
    waitForSelfVoiceExit,
    waitForTargetVoice,
    attemptSelfVoiceDisconnect,
    verifyCleanupState,
    cleanupSessionVoiceConnection,
    logVoiceDependencyStatusOnce,
    classifyStartFailure,
    attachNetworking4017Listener,
    cleanupStaleConnectionIfPresent,
    isConnectOwnerCurrent
};
