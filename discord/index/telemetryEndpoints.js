"use strict";

const auth = require("./auth");
const MAX_SSE_CLIENTS = 20;

const ESCAPED_PROM_QUOTE = String.raw`\"`;

function formatPromLabelPairs(labelObj) {
    if (!labelObj) return "";
    const pairs = Object.entries(labelObj)
        .map(([k, v]) => `${k}="${String(v).replaceAll('"', ESCAPED_PROM_QUOTE)}"`)
        .join(",");
    return `{${pairs}}`;
}

function formatPrometheusMetric(name, help, type, value, labels = null) {
    const lines = [
        `# HELP ${name} ${help}`,
        `# TYPE ${name} ${type}`
    ];
    if (Array.isArray(value)) {
        for (const item of value) {
            lines.push(`${name}${formatPromLabelPairs(item.labels)} ${Number(item.value) || 0}`);
        }
    } else {
        lines.push(`${name}${formatPromLabelPairs(labels)} ${Number(value) || 0}`);
    }
    return lines.join("\n");
}

function isClientAuthorizationExpired(entry, now = Date.now()) {
    return Number.isFinite(entry.expiresAt) && now >= entry.expiresAt;
}

function extractCookieFromSetHeader(setCookieHeader, cookieName) {
    let list = [];
    if (Array.isArray(setCookieHeader)) {
        list = setCookieHeader;
    } else if (setCookieHeader) {
        list = [setCookieHeader];
    }
    const prefix = `${cookieName}=`;
    for (const item of list) {
        const firstPart = String(item || "").split(";")[0].trim();
        if (firstPart.startsWith(prefix)) {
            return firstPart.slice(prefix.length);
        }
    }
    return null;
}

function resolveStreamExpiryMs(req, res) {
    if (req.authenticatedByServerSecret) return Infinity;
    const refreshedCookie = extractCookieFromSetHeader(res?.getHeader?.("Set-Cookie"), auth.COOKIE_NAME);
    if (refreshedCookie) {
        const refreshedExpiry = auth.getTokenExpiryMs(refreshedCookie);
        if (refreshedExpiry > 0) return refreshedExpiry;
    }
    const cookies = auth.parseCookies(req);
    const sessionCookie = cookies[auth.COOKIE_NAME];
    if (!sessionCookie) return Infinity;
    const expiry = auth.getTokenExpiryMs(sessionCookie);
    return expiry > 0 ? expiry : Date.now();
}

function countActiveVoiceSessions(sessionManager, sessions) {
    if (!sessions) return 0;
    if (typeof sessionManager.isSessionRunnable === "function") {
        let activeCount = 0;
        for (const s of sessions.values()) {
            if (sessionManager.isSessionRunnable(s)) activeCount += 1;
        }
        return activeCount;
    }
    return sessions.size ?? 0;
}

function buildPrometheusMetricsText({ sessionManager, client, dmService, tokenCoordinator }) {
    const mem = process.memoryUsage();
    const sessions = sessionManager.getAllSessions?.();
    const hubHealth = tokenCoordinator?.getStatusSummary?.() || tokenCoordinator?.getHealthStatus?.() || {};
    const dmDiag = dmService?.getDiagnostics?.() || {};

    const blocks = [
        formatPrometheusMetric("process_resident_memory_bytes", "Resident set size bytes", "gauge", mem.rss),
        formatPrometheusMetric("process_heap_used_bytes", "V8 heap used bytes", "gauge", mem.heapUsed),
        formatPrometheusMetric("nodejs_uptime_seconds", "Process uptime in seconds", "gauge", Math.floor(process.uptime())),
        formatPrometheusMetric("discord_guilds_total", "Connected Discord guilds", "gauge", client?.guilds?.cache?.size ?? 0),
        formatPrometheusMetric("voice_sessions_active", "Active managed voice sessions", "gauge", countActiveVoiceSessions(sessionManager, sessions)),
        formatPrometheusMetric("bot_requests_total", "Total runtime handled operations", "counter", sessionManager.systemMetrics?.requests || 0),
        formatPrometheusMetric("bot_errors_total", "Total runtime error events", "counter", sessionManager.systemMetrics?.errors || 0),
        formatPrometheusMetric("bot_reconnects_total", "Total voice session reconnects", "counter", sessionManager.systemMetrics?.reconnects || 0),
        formatPrometheusMetric("token_hub_active_tokens", "Tracked tokens in Token Hub", "gauge", hubHealth.activeTokens || 0),
        formatPrometheusMetric("token_hub_quarantined_tokens", "Quarantined tokens in Token Hub", "gauge", hubHealth.quarantinedCount || 0),
        formatPrometheusMetric("dm_outbox_volatile_size", "Queued DM notifications in volatile fallback", "gauge", dmDiag.volatileOutbox ?? dmDiag.volatileOutboxSize ?? 0)
    ];

    return `${blocks.join("\n\n")}\n`;
}

function registerRealtimeAndMetricsRoutes({
    app,
    checkAuth,
    sessionManager,
    voiceWorker,
    webLogs,
    MAX_LOGS,
    client,
    config,
    botReadyAt,
    serializeVoiceSession,
    getSessionToken,
    buildRuntimeStatusPayload,
    dmService = null,
    tokenCoordinator = null
}) {
    const sseClients = new Map();
    let sseBroadcastTimer = null;
    let sseKeepaliveTimer = null;

    function stopSseTimersIfIdle() {
        if (sseClients.size > 0) return;
        if (sseBroadcastTimer) {
            clearInterval(sseBroadcastTimer);
            sseBroadcastTimer = null;
        }
        if (sseKeepaliveTimer) {
            clearInterval(sseKeepaliveTimer);
            sseKeepaliveTimer = null;
        }
    }

    function removeSseClient(res, { endStream = false } = {}) {
        const entry = sseClients.get(res);
        if (!entry) return;
        sseClients.delete(res);
        entry.pendingSnapshot = null;
        if (entry.expiryTimer) {
            clearTimeout(entry.expiryTimer);
            entry.expiryTimer = null;
        }
        if (endStream && !res.writableEnded) {
            try { res.end(); } catch {}
        }
        stopSseTimersIfIdle();
    }

    function attachDrainListener(entry) {
        if (entry.drainListening || typeof entry.res.once !== "function") return;
        entry.drainListening = true;
        entry.res.once("drain", () => {
            entry.drainListening = false;
            entry.backpressured = false;
            if (!sseClients.has(entry.res) || entry.res.writableEnded || entry.res.destroyed) {
                removeSseClient(entry.res);
                return;
            }
            if (isClientAuthorizationExpired(entry)) {
                removeSseClient(entry.res, { endStream: true });
                return;
            }
            const nextPayload = entry.pendingSnapshot;
            entry.pendingSnapshot = null;
            if (nextPayload) {
                writeSseChunk(entry, nextPayload, { isSnapshot: true });
            }
        });
    }

    function writeSseChunk(entry, chunk, { isSnapshot = false } = {}) {
        const { res } = entry;
        if (res.writableEnded || res.destroyed) {
            removeSseClient(res);
            return;
        }
        if (isClientAuthorizationExpired(entry)) {
            removeSseClient(res, { endStream: true });
            return;
        }
        if (entry.backpressured) {
            if (isSnapshot) {
                // Retain only the latest pending snapshot while stream drains
                entry.pendingSnapshot = chunk;
            }
            return;
        }
        try {
            const flushed = res.write(chunk);
            if (flushed === false) {
                entry.backpressured = true;
                attachDrainListener(entry);
            }
        } catch {
            removeSseClient(res);
        }
    }

    function broadcastSnapshot() {
        if (sseClients.size === 0) return;
        let payload;
        try {
            const status = buildRuntimeStatusPayload({
                sessionManager,
                voiceWorker,
                webLogs,
                client,
                config,
                botReadyAt,
                serializeVoiceSession,
                getSessionToken
            });
            const voiceLogs = voiceWorker.getVoiceLogs?.() || [];
            payload = `event: snapshot\ndata: ${JSON.stringify({ status, logs: webLogs.slice(-MAX_LOGS).reverse(), voiceLogs })}\n\n`;
        } catch {
            return;
        }

        for (const entry of Array.from(sseClients.values())) {
            writeSseChunk(entry, payload, { isSnapshot: true });
        }
        stopSseTimersIfIdle();
    }

    function ensureSseTimers() {
        if (!sseBroadcastTimer) {
            sseBroadcastTimer = setInterval(broadcastSnapshot, 2500);
            sseBroadcastTimer.unref?.();
        }
        if (!sseKeepaliveTimer) {
            sseKeepaliveTimer = setInterval(() => {
                for (const entry of Array.from(sseClients.values())) {
                    writeSseChunk(entry, ": keepalive\n\n", { isSnapshot: false });
                }
                stopSseTimersIfIdle();
            }, 15000);
            sseKeepaliveTimer.unref?.();
        }
    }

    app.get("/api/logs/voice", (req, res) => {
        if (!checkAuth(req, res)) return;
        const voiceLogs = voiceWorker.getVoiceLogs?.() || [];
        res.json({ success: true, logs: voiceLogs });
    });

    app.get("/api/events", (req, res) => {
        if (!checkAuth(req, res)) return;
        if (global.__APP_SHUTTING_DOWN === true) {
            return res.status(503).json({ success: false, error: "Server is shutting down" });
        }
        if (sseClients.size >= MAX_SSE_CLIENTS) {
            return res.status(429).json({ success: false, error: "Too many active event streams" });
        }

        const expiresAt = resolveStreamExpiryMs(req, res);
        if (Number.isFinite(expiresAt) && Date.now() >= expiresAt) {
            return res.status(401).json({ success: false, error: "Unauthorized" });
        }

        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-store, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders?.();

        const entry = {
            res,
            expiresAt,
            backpressured: false,
            drainListening: false,
            pendingSnapshot: null,
            expiryTimer: null
        };
        function scheduleExpiryCheck() {
            const remainingMs = entry.expiresAt - Date.now();
            if (remainingMs <= 0) {
                removeSseClient(res, { endStream: true });
                return;
            }
            const ttlMs = Math.max(1, Math.min(2147483647, remainingMs));
            entry.expiryTimer = setTimeout(scheduleExpiryCheck, ttlMs);
            entry.expiryTimer.unref?.();
        }
        if (Number.isFinite(expiresAt)) {
            scheduleExpiryCheck();
        }

        sseClients.set(res, entry);
        ensureSseTimers();
        broadcastSnapshot();

        req.on("close", () => {
            removeSseClient(res);
        });
    });

    app.get("/metrics", (req, res) => {
        if (!checkAuth(req, res)) return;
        res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.send(buildPrometheusMetricsText({ sessionManager, client, dmService, tokenCoordinator }));
    });

    return {
        closeAllStreams() {
            for (const res of Array.from(sseClients.keys())) {
                removeSseClient(res, { endStream: true });
            }
            stopSseTimersIfIdle();
        }
    };
}

module.exports = {
    registerRealtimeAndMetricsRoutes,
    buildPrometheusMetricsText
};
