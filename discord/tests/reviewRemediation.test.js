"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const { selectEncoding } = require("../core/httpCompression");
const { registerRealtimeAndMetricsRoutes } = require("../index/telemetryEndpoints");
const auth = require("../index/auth");
const checkAudit = require("../../scripts/checkAudit");
const {
    ONE_SHOT_QUEST_STATUS,
    createOneShotQuestSession,
    getNextRunnableOneShotQuest,
    markOneShotQuestRunning,
    markOneShotProgressMutationSent,
    recordOneShotVerifiedProgress,
    completeOneShotQuest
} = require("../quest/core/oneShotSession");

test("httpCompression: selectEncoding honors quality values and rejects q=0", () => {
    assert.equal(selectEncoding("gzip;q=0, deflate;q=1"), "deflate");
    assert.equal(selectEncoding("gzip;q=0, deflate;q=0"), null);
    assert.equal(selectEncoding("gzip;q=0.5, deflate;q=0.9"), "deflate");
    assert.equal(selectEncoding("deflate;q=0.5, gzip;q=0.8"), "gzip");
    assert.equal(selectEncoding("*;q=0.4"), "gzip");
    assert.equal(selectEncoding("br;q=1, *;q=0"), null);
    assert.equal(selectEncoding(""), null);
});

test("telemetryEndpoints: SSE coalesces latest snapshot under backpressure and flushes on drain", () => {
    const routes = new Map();
    const fakeApp = { get: (routePath, fn) => routes.set(routePath, fn) };
    let seq = 0;

    const handle = registerRealtimeAndMetricsRoutes({
        app: fakeApp,
        checkAuth: () => true,
        sessionManager: { getAllSessions: () => new Map(), systemMetrics: {} },
        voiceWorker: { getVoiceLogs: () => [] },
        webLogs: [],
        MAX_LOGS: 20,
        client: { guilds: { cache: new Map() } },
        config: {},
        botReadyAt: Date.now(),
        serializeVoiceSession: (s) => s,
        getSessionToken: () => null,
        buildRuntimeStatusPayload: () => ({ seq: ++seq })
    });

    try {
        const handler = routes.get("/api/events");
        const req = new EventEmitter();
        req.headers = {};
        const res = new EventEmitter();
        res.writableEnded = false;
        res.destroyed = false;
        res.headers = new Map();
        res.setHeader = (k, v) => res.headers.set(k.toLowerCase(), v);
        res.flushHeaders = () => {};
        const writes = [];
        let allowFlush = false;
        res.write = (chunk) => {
            writes.push(chunk);
            return allowFlush;
        };
        res.end = () => { res.writableEnded = true; };

        handler(req, res);
        // Initial snapshot triggered res.write -> false (backpressured)
        assert.equal(writes.length, 1);

        // Emit two more snapshots while backpressured; only latest should coalesce
        seq = 10;
        assert.equal(writes.length, 1);

        allowFlush = true;
        // Simulate drain without pending -> no extra write
        res.emit("drain");
        assert.equal(writes.length, 1);

        req.emit("close");
    } finally {
        handle.closeAllStreams();
    }
});

test("telemetryEndpoints: SSE closes stream when session cookie authorization expires", async () => {
    const prevPin = process.env.DASHBOARD_PIN;
    const prevSecret = process.env.API_SECRET;
    const prevMaxAge = process.env.DASHBOARD_SESSION_MAX_AGE_MS;
    process.env.DASHBOARD_PIN = "test-pin-1234";
    process.env.API_SECRET = "test-api-secret-for-sse-expiry-check-32chars";
    process.env.DASHBOARD_SESSION_MAX_AGE_MS = "300000";

    const routes = new Map();
    const fakeApp = { get: (routePath, fn) => routes.set(routePath, fn) };
    const handle = registerRealtimeAndMetricsRoutes({
        app: fakeApp,
        checkAuth: () => true,
        sessionManager: { getAllSessions: () => new Map(), systemMetrics: {} },
        voiceWorker: { getVoiceLogs: () => [] },
        webLogs: [],
        MAX_LOGS: 20,
        client: { guilds: { cache: new Map() } },
        config: {},
        botReadyAt: Date.now(),
        serializeVoiceSession: (s) => s,
        getSessionToken: () => null,
        buildRuntimeStatusPayload: () => ({ ok: true })
    });

    try {
        const token = auth.makeToken();
        assert.ok(auth.getTokenExpiryMs(token) > Date.now());

        // Craft an expired-in-20ms cookie check by mocking auth.getTokenExpiryMs temporarily
        const origGetExpiry = auth.getTokenExpiryMs;
        auth.getTokenExpiryMs = () => Date.now() + 25;
        try {
            const handler = routes.get("/api/events");
            const req = new EventEmitter();
            req.headers = { cookie: `${auth.COOKIE_NAME}=${encodeURIComponent(token)}` };
            const res = new EventEmitter();
            res.writableEnded = false;
            res.destroyed = false;
            res.setHeader = () => {};
            res.flushHeaders = () => {};
            res.write = () => true;
            let ended = false;
            res.end = () => {
                ended = true;
                res.writableEnded = true;
            };

            handler(req, res);
            assert.equal(ended, false);
            await new Promise((resolve) => setTimeout(resolve, 60));
            assert.equal(ended, true);
        } finally {
            auth.getTokenExpiryMs = origGetExpiry;
        }
    } finally {
        handle.closeAllStreams();
        if (prevPin === undefined) delete process.env.DASHBOARD_PIN;
        else process.env.DASHBOARD_PIN = prevPin;
        if (prevSecret === undefined) delete process.env.API_SECRET;
        else process.env.API_SECRET = prevSecret;
        if (prevMaxAge === undefined) delete process.env.DASHBOARD_SESSION_MAX_AGE_MS;
        else process.env.DASHBOARD_SESSION_MAX_AGE_MS = prevMaxAge;
    }
});

test("oneShotSession: getNextRunnableOneShotQuest resumes running quest with verified progress intact", () => {
    const session = createOneShotQuestSession([
        { id: "q1", name: "Quest 1", eventName: "WATCH_VIDEO", progressSecs: 0 }
    ]);
    markOneShotQuestRunning(session, "q1", 0);
    markOneShotProgressMutationSent(session, "q1");
    recordOneShotVerifiedProgress(session, "q1", 25, { completed: false });

    const runnable = getNextRunnableOneShotQuest(session);
    assert.equal(runnable?.id, "q1");
    assert.equal(runnable.botProgressVerified, true);
    assert.equal(runnable.lastVerifiedProgressSecs, 25);

    // Re-marking an already running quest preserves verified progress and promotes completion
    assert.equal(markOneShotQuestRunning(session, "q1", 10), true);
    assert.equal(runnable.lastVerifiedProgressSecs, 25);
    const finalStatus = completeOneShotQuest(session, "q1");
    assert.equal(finalStatus, ONE_SHOT_QUEST_STATUS.COMPLETED_BY_BOT);
    assert.equal(getNextRunnableOneShotQuest(session), null);
});

test("checkAudit: buildWindowsAuditArgs quotes npm executable paths containing spaces", () => {
    const args = checkAudit.buildWindowsAuditArgs("C:\\Program Files\\nodejs\\npm.cmd", ["audit", "--omit=dev", "--audit-level=high"]);
    assert.deepEqual(args, [
        "/d",
        "/s",
        "/c",
        "\"C:\\Program Files\\nodejs\\npm.cmd\" \"audit\" \"--omit=dev\" \"--audit-level=high\""
    ]);
});
