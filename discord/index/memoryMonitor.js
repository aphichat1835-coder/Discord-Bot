/*
================================================================================
🧠 Lightweight Memory Monitor
- Logs current memory pressure and keeps a small numeric trend buffer.
- Designed for Render OOM diagnosis without changing runtime architecture.
================================================================================
*/

const v8 = require("node:v8");
const webhooks = require("../core/webhooks");

let memoryTimer = null;
let lastHeapUsed = 0;
let criticalCount = 0;
let emergencyCleanupRunning = false;
let lastSnapshot = null;
const memoryTrend = [];

function requestGarbageCollection() {
    if (typeof global.gc === "function") {
        try {
            global.gc();
            return true;
        } catch {
            return false;
        }
    }
    return false;
}

function mb(bytes) {
    return Math.round((Number(bytes || 0) / 1024 / 1024) * 10) / 10;
}

function getCacheSize(cacheLike) {
    return Number(cacheLike?.cache?.size ?? cacheLike?.size ?? 0) || 0;
}

function getDiscordCacheStats(client) {
    const stats = {
        ready: !!client?.isReady?.(),
        guilds: getCacheSize(client?.guilds),
        channels: getCacheSize(client?.channels),
        users: getCacheSize(client?.users),
        guildMembers: 0,
        guildChannels: 0,
        voiceStates: 0,
        roles: 0,
        messages: 0
    };

    for (const guild of client?.guilds?.cache?.values?.() || []) {
        stats.guildMembers += getCacheSize(guild.members);
        stats.guildChannels += getCacheSize(guild.channels);
        stats.voiceStates += getCacheSize(guild.voiceStates);
        stats.roles += getCacheSize(guild.roles);
    }

    for (const channel of client?.channels?.cache?.values?.() || []) {
        stats.messages += getCacheSize(channel?.messages);
    }

    return stats;
}

function getActiveHandleStats() {
    const handles = typeof process._getActiveHandles === "function"
        ? process._getActiveHandles()
        : [];
    const counts = {};

    for (const handle of handles) {
        const name = handle?.constructor?.name || "Unknown";
        counts[name] = (counts[name] || 0) + 1;
    }

    return {
        total: handles.length,
        byType: counts
    };
}

function getV8HeapStats() {
    const stats = v8.getHeapStatistics();
    const spaces = v8.getHeapSpaceStatistics();

    return {
        heapSizeLimit: mb(stats.heap_size_limit),
        totalAvailableSize: mb(stats.total_available_size),
        mallocedMemory: mb(stats.malloced_memory),
        peakMallocedMemory: mb(stats.peak_malloced_memory),
        externalMemory: mb(stats.external_memory),
        spaces: Object.fromEntries(
            spaces.map(space => [
                space.space_name,
                {
                    used: mb(space.space_used_size),
                    size: mb(space.space_size),
                    available: mb(space.space_available_size),
                    physical: mb(space.physical_space_size)
                }
            ])
        )
    };
}

function getEmitterListenerStats(emitter, allowList = []) {
    if (!emitter || typeof emitter.eventNames !== "function" || typeof emitter.listenerCount !== "function") {
        return { total: 0, byEvent: {} };
    }

    const byEvent = {};
    let total = 0;
    const allowed = new Set(allowList);

    for (const event of emitter.eventNames()) {
        const name = String(event);
        const count = emitter.listenerCount(event);
        total += count;
        if (!allowed.size || allowed.has(name)) {
            byEvent[name] = count;
        }
    }

    return { total, byEvent };
}

function numberEnv(name, fallback, min = 0) {
    const value = Number(process.env[name]);
    if (!Number.isFinite(value)) return fallback;
    return Math.max(min, value);
}

function getMemoryMonitorConfig() {
    return {
        warnMb: numberEnv("MEMORY_WARN_MB", 750, 1),
        criticalMb: numberEnv("MEMORY_CRITICAL_MB", 900, 1),
        criticalRounds: Math.max(1, Math.floor(numberEnv("MEMORY_CRITICAL_ROUNDS", 3, 1))),
        trendMax: Math.max(2, Math.floor(numberEnv("MEMORY_TREND_MAX", 24, 2))),
        criticalMode: "cleanup_only"
    };
}

function toSafeNumber(value, fallback = 0) {
    return Number(value || fallback) || fallback;
}

function compactTrendSample(snapshot) {
    return {
        at: snapshot.at,
        heapUsed: snapshot.heapUsed,
        heapTotal: snapshot.heapTotal,
        rss: snapshot.rss,
        external: snapshot.external,
        diff: snapshot.diff,
        sessions: snapshot.sessions,
        clientPool: snapshot.clientPool,
        selfClientMessages: toSafeNumber(snapshot.workerDiagnostics?.selfClientCaches?.messages),
        selfClientUsers: toSafeNumber(snapshot.workerDiagnostics?.selfClientCaches?.users),
        selfClientListeners: toSafeNumber(snapshot.workerDiagnostics?.selfClientListeners?.total),
        discordMessages: toSafeNumber(snapshot.discordCaches?.messages),
        discordUsers: toSafeNumber(snapshot.discordCaches?.users),
        discordListeners: toSafeNumber(snapshot.discordListeners?.total),
        activeHandles: toSafeNumber(snapshot.activeHandles?.total),
        naturalTimers: snapshot.natural?.activeTimers ?? 0,
        autoDeafTimers: snapshot.autoDeaf?.activeTimers ?? 0,
        v8Available: toSafeNumber(snapshot.v8?.totalAvailableSize),
        v8Malloced: toSafeNumber(snapshot.v8?.mallocedMemory)
    };
}

function recordMemoryTrend(snapshot) {
    memoryTrend.push(compactTrendSample(snapshot));

    while (memoryTrend.length > snapshot.config.trendMax) {
        memoryTrend.shift();
    }
}

function buildMemorySnapshot({ voiceWorker, sessionManager, client }) {
    const mem = process.memoryUsage();
    const heapUsed = mb(mem.heapUsed);
    const heapTotal = mb(mem.heapTotal);
    const rss = mb(mem.rss);
    const external = mb(mem.external);
    const diff = lastHeapUsed ? Math.round((heapUsed - lastHeapUsed) * 10) / 10 : 0;
    const natural = voiceWorker?.getNaturalSettings?.();
    const autoDeaf = voiceWorker?.getAutoDeafSettings?.();
    const workerDiagnostics = voiceWorker?.getWorkerDiagnostics?.();
    const sessionDiagnostics = sessionManager?.getSessionDiagnostics?.();

    lastHeapUsed = heapUsed;

    return {
        heapUsed,
        heapTotal,
        rss,
        external,
        diff,
        sessions: sessionManager?.getAllSessions?.()?.size ?? 0,
        clientPool: voiceWorker?.getClientPoolSize?.() ?? 0,
        natural,
        autoDeaf,
        workerDiagnostics,
        sessionDiagnostics,
        discordCaches: getDiscordCacheStats(client),
        discordListeners: getEmitterListenerStats(client, [
            "ready",
            "messageCreate",
            "interactionCreate",
            "guildCreate",
            "guildDelete",
            "voiceStateUpdate",
            "guildMemberAdd",
            "guildMemberRemove"
        ]),
        activeHandles: getActiveHandleStats(),
        v8: getV8HeapStats(),
        criticalCount,
        config: getMemoryMonitorConfig(),
        at: Date.now()
    };
}

function logMemorySnapshot(snapshot) {
    console.log(
        `[MEMORY] heap=${snapshot.heapUsed}/${snapshot.heapTotal}MB rss=${snapshot.rss}MB ` +
        `external=${snapshot.external}MB diff=${snapshot.diff}MB ` +
        `sessions=${snapshot.sessions} clientPool=${snapshot.clientPool} ` +
        `naturalTimers=${snapshot.natural?.activeTimers ?? "-"} ` +
        `autoDeafTimers=${snapshot.autoDeaf?.activeTimers ?? "-"} ` +
        `worker=${snapshot.workerDiagnostics ? JSON.stringify(snapshot.workerDiagnostics) : "-"} ` +
        `discord=${JSON.stringify(snapshot.discordCaches)} ` +
        `session=${snapshot.sessionDiagnostics ? JSON.stringify(snapshot.sessionDiagnostics) : "-"} ` +
        `listeners=${JSON.stringify(snapshot.discordListeners)} ` +
        `handles=${JSON.stringify(snapshot.activeHandles)} ` +
        `v8=${JSON.stringify({
            heapSizeLimit: snapshot.v8.heapSizeLimit,
            totalAvailableSize: snapshot.v8.totalAvailableSize,
            mallocedMemory: snapshot.v8.mallocedMemory,
            externalMemory: snapshot.v8.externalMemory
        })}`
    );
}

function updateCriticalCount(heapUsed, monitorConfig) {
    if (heapUsed > monitorConfig.criticalMb) {
        criticalCount += 1;
        console.error(`[MEMORY] 🚨 Heap critical: ${heapUsed}MB (${criticalCount}/${monitorConfig.criticalRounds})`);
        return;
    }

    criticalCount = 0;
}

async function runEmergencyCleanup({ monitorConfig, voiceWorker, sessionManager }) {
    emergencyCleanupRunning = true;
    console.error("[MEMORY] 🚨 Critical memory sustained. Running cleanup-only recovery.");

    const currentHeap = lastHeapUsed || monitorConfig.criticalMb;
    let cleanupError = null;

    try {
        voiceWorker?.cleanupVolatileState?.(Date.now(), { cleanupSelfClientCaches: true, forceLeanCleanup: true });
        requestGarbageCollection();
        await sessionManager?.saveDatabase?.();
    } catch (e) {
        cleanupError = e;
        console.error(`[MEMORY] Emergency cleanup failed: ${e.message}`);
    } finally {
        emergencyCleanupRunning = false;
        criticalCount = 0;
        voiceWorker?.setShuttingDown?.(false);
    }

    await webhooks.sendWebhookEvent({
        target: "ALERT",
        severity: cleanupError ? "ERROR" : "WARNING",
        category: "RUNTIME",
        code: "runtime.memory.emergency_cleanup",
        title: cleanupError
            ? "ล้างแคชลดหน่วยความจำฉุกเฉินไม่สำเร็จ"
            : "ล้างแคชลดหน่วยความจำฉุกเฉินแล้ว",
        description: cleanupError
            ? `Heap แตะระดับสูง (${currentHeap}MB / เพดาน ${monitorConfig.criticalMb}MB) แต่ขั้นตอนเคลียร์แคชล้มเหลว`
            : `Heap แตะระดับสูง (${currentHeap}MB / เพดาน ${monitorConfig.criticalMb}MB) ระบบเคลียร์แคชเรียบร้อยแล้ว`,
        context: {
            "Heap ปัจจุบัน": `${currentHeap} MB`,
            "เพดาน": `${monitorConfig.criticalMb} MB`,
            ...(cleanupError ? { "สาเหตุ": cleanupError.message || "unknown" } : {})
        },
        dedupeKey: cleanupError ? "memory-emergency-cleanup-failed" : "memory-emergency-cleanup",
        dedupeMs: 15 * 60 * 1000
    }).catch(() => {});
}

function startMemoryMonitor({
    intervalMs = 60000,
    voiceWorker,
    sessionManager,
    client,
    system
} = {}) {
    stopMemoryMonitor();

    criticalCount = 0;
    emergencyCleanupRunning = false;
    lastHeapUsed = 0;

    memoryTimer = setInterval(async () => {
        try {
            if (system?.isShuttingDown?.()) return;
            lastSnapshot = buildMemorySnapshot({ voiceWorker, sessionManager, client });
            recordMemoryTrend(lastSnapshot);
            logMemorySnapshot(lastSnapshot);

            if (lastSnapshot.heapUsed > lastSnapshot.config.warnMb) {
                console.warn(`[MEMORY] ⚠️ Heap high: ${lastSnapshot.heapUsed}MB`);
                voiceWorker?.cleanupVolatileState?.(Date.now(), { cleanupSelfClientCaches: true });
                requestGarbageCollection();
            }

            updateCriticalCount(lastSnapshot.heapUsed, lastSnapshot.config);

            if (criticalCount >= lastSnapshot.config.criticalRounds && !emergencyCleanupRunning) {
                await runEmergencyCleanup({
                    monitorConfig: lastSnapshot.config,
                    voiceWorker,
                    sessionManager,
                    system
                });
            }
        } catch (e) {
            console.error(`[MEMORY] Monitor failed: ${e.message}`);
        }
    }, intervalMs);

    memoryTimer.unref?.();
}

function captureMemorySnapshot(label, { voiceWorker, sessionManager, client } = {}) {
    lastSnapshot = buildMemorySnapshot({ voiceWorker, sessionManager, client });
    recordMemoryTrend(lastSnapshot);
    const labelText = label ? ` ${label}` : "";
    console.log(`[MEMORY] Snapshot${labelText}`);
    logMemorySnapshot(lastSnapshot);
    return lastSnapshot;
}

function stopMemoryMonitor() {
    if (!memoryTimer) return;

    clearInterval(memoryTimer);
    memoryTimer = null;
    criticalCount = 0;
    lastHeapUsed = 0;
}

function getMemoryMonitorState() {
    return {
        running: !!memoryTimer,
        criticalCount,
        emergencyCleanupRunning,
        lastSnapshot,
        trend: memoryTrend.slice()
    };
}

module.exports = {
    startMemoryMonitor,
    captureMemorySnapshot,
    stopMemoryMonitor,
    getMemoryMonitorConfig,
    getMemoryMonitorState,
    requestGarbageCollection,
    _test: {
        runEmergencyCleanup
    }
};
