const { VoiceConnectionStatus } = require("@discordjs/voice");
const sessionManager = require("./sessionManager");
const { st, naturalTimers, naturalRunning } = require("./state");
const { delay, randomJitter } = require("./config");
const { isSessionRunnable } = require("./session");
const { sanitizeLogText } = require("../core/safeLogger");

// ════════════════════════════════════════════════════════════════════════════
//  🎭  REGION 12: NATURALNESS ENGINE
//  ทำให้บอทดูเป็นธรรมชาติ — เปิดไมค์+หูฟังชั่วคราวทุกๆ X ชั่วโมง
//  หมายเหตุ: ไม่มี scheduled leave/rejoin ออกจากห้องเอง
//  ใช้เฉพาะ conn.rejoin เพื่อเปลี่ยน mute/deaf state เท่านั้น
// ════════════════════════════════════════════════════════════════════════════
const ONE_DAY_MS = 24 * 60 * 60 * 1000; // 86400000 ms — เขียนแบบนี้แทนตัวเลขดิบ เพื่อเลี่ยง Codacy no-loss-of-precision false positive

async function doNaturalBlink(sessionId) {
    if (st.isShuttingDown) return;
    if (naturalRunning.has(sessionId)) return;

    const session = sessionManager.getSession(sessionId);
    if (!session?.connection) return;

    const conn = session.connection;
    if (conn.state.status !== VoiceConnectionStatus.Ready) return;

    naturalRunning.add(sessionId);

    try {
        console.log(`[NATURAL] 🎭 Blink start — ${sanitizeLogText(sessionId)}`);

        conn.rejoin({
            channelId: session.voiceId,
            selfMute: false,
            selfDeaf: false
        });

        await delay(st.naturalSettings.durationMs);

        const stillAlive = sessionManager.getSession(sessionId);
        if (!stillAlive || !conn || conn.state.status === VoiceConnectionStatus.Destroyed) {
            console.log(`[NATURAL] ⚠️ Session gone during blink — ${sanitizeLogText(sessionId)}`);
            return;
        }

        conn.rejoin({
            channelId: session.voiceId,
            selfMute: true,
            selfDeaf: true
        });

        console.log(`[NATURAL] ✅ Blink done — ${sanitizeLogText(sessionId)}`);
    } catch (e) {
        console.warn(`[NATURAL] ⚠️ Blink error for ${sanitizeLogText(sessionId)}: ${e.message}`);
        try {
            conn.rejoin({
                channelId: session.voiceId,
                selfMute: true,
                selfDeaf: true
            });
        } catch {}
    } finally {
        naturalRunning.delete(sessionId);
    }
}

function stopNaturalTimer(sessionId) {
    const id = naturalTimers.get(sessionId);
    naturalRunning.delete(sessionId);

    if (id) {
        clearInterval(id);
        naturalTimers.delete(sessionId);
        console.log(`[NATURAL] ⏹️ Timer stopped — ${sanitizeLogText(sessionId)}`);
    }
}

function startNaturalTimer(sessionId) {
    if (!st.naturalSettings.enabled) return;

    const session = sessionManager.getSession(sessionId);
    if (!session || !isSessionRunnable(session)) {
        stopNaturalTimer(sessionId);
        return;
    }

    stopNaturalTimer(sessionId);

    const jitter = randomJitter(5 * 60 * 1000);
    const interval = Math.max(60000, st.naturalSettings.intervalMs + jitter);

    const id = setInterval(() => doNaturalBlink(sessionId), interval);
    id.unref?.();
    naturalTimers.set(sessionId, id);

    console.log(`[NATURAL] ▶️ Timer started for ${sanitizeLogText(sessionId)} (every ${Math.round(interval / 60000)} min, duration ${st.naturalSettings.durationMs / 1000}s)`);
}

function stopAllNaturalTimers() {
    for (const id of naturalTimers.values()) {
        clearInterval(id);
    }

    naturalTimers.clear();
    naturalRunning.clear();
    console.log("[NATURAL] ⏹️ All timers stopped.");
}

function applyNaturalSettings(newSettings) {
    // Validate and clamp settings before they reach setInterval/delay
    const validated = { ...st.naturalSettings, ...newSettings };

    if (validated.intervalMs !== undefined) {
        const raw = Number(validated.intervalMs);
        validated.intervalMs = Number.isFinite(raw) && raw > 0
            ? Math.max(60000, Math.min(ONE_DAY_MS, raw))
            : 3600000;
    }

    if (validated.durationMs !== undefined) {
        const raw = Number(validated.durationMs);
        validated.durationMs = Number.isFinite(raw) && raw > 0
            ? Math.max(5000, Math.min(120000, raw))
            : 30000;
    }

    st.naturalSettings = validated;

    if (!st.naturalSettings.enabled) {
        stopAllNaturalTimers();
        console.log("[NATURAL] ⏸️ Disabled by settings.");
        return;
    }

    for (const [sessionId, session] of sessionManager.getAllSessions()) {
        if (isSessionRunnable(session) && session.client?.isReady?.()) {
            startNaturalTimer(sessionId);
        }
    }

    console.log(`[NATURAL] 🟢 Enabled — interval ${st.naturalSettings.intervalMs / 60000} min, duration ${st.naturalSettings.durationMs / 1000}s`);
}

function getNaturalSettings() {
    return {
        ...st.naturalSettings,
        activeTimers: naturalTimers.size
    };
}

module.exports = {
    doNaturalBlink,
    startNaturalTimer,
    stopNaturalTimer,
    stopAllNaturalTimers,
    applyNaturalSettings,
    getNaturalSettings,
};
