"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const { selectEncoding } = require("../core/httpCompression");
const { applySecurityHeaders, applySensitiveResponseHeaders, applyReadinessShutdownGuard } = require("../core/http");
const { RouteRateLimitTracker } = require("../core/httpPool");
const safeLogger = require("../core/safeLogger");
const { parseRetryAfterFromHeadersAndData } = require("../quest/utils/httpRetry");
const rateLimiter = require("../tokens/coordinator/rateLimiter");
const execution = require("../tokens/coordinator/execution");
const { SESSION_ERROR_KEYS, getSessionErrorMessage } = require("../sessions/sessionErrors");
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

test("telemetryEndpoints: SSE coalesces latest snapshot under backpressure and flushes on drain", (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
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

        // Trigger two scheduled broadcasts while backpressured; neither should write immediately
        t.mock.timers.tick(2500);
        t.mock.timers.tick(2500);
        assert.equal(writes.length, 1);

        // Drain flushes only one coalesced snapshot containing the latest seq (3)
        allowFlush = true;
        res.emit("drain");
        assert.equal(writes.length, 2);
        assert.match(writes[1], /"seq":3/);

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
        "\"\"C:\\Program Files\\nodejs\\npm.cmd\" \"audit\" \"--omit=dev\" \"--audit-level=high\"\""
    ]);
});

test("Codacy remediation contracts: http nonce injection, httpPool case-insensitive headers, sessionErrors Map, and q edge values", () => {
    assert.equal(selectEncoding("gzip;q=1.001, deflate;q=1.000"), "deflate");
    assert.equal(selectEncoding("gzip;q=0.500, deflate;q=0.5"), "gzip");

    const headers = new Map();
    const res = {
        locals: {},
        setHeader: (k, v) => headers.set(k.toLowerCase(), v),
        send: (b) => b
    };
    applySecurityHeaders({ secure: false, headers: {} }, res, () => {});
    const out = res.send("<html><body><script>1</script></body></html>");
    assert.ok(out.includes(`nonce="${res.locals.cspNonce}"`));

    const tracker = new RouteRateLimitTracker(10);
    tracker.recordHeaders("scope1", "route1", { "x-ratelimit-remaining": "0", "retry-after": "2" }, 1000);
    assert.ok(tracker.getDelayMs("scope1", "route1", 1000) >= 2000);

    const msg = getSessionErrorMessage(SESSION_ERROR_KEYS.LOGIN_TIMEOUT, { emojis: {}, limits: { maxSessions: 5 } });
    assert.match(msg, /เชื่อมต่อล่าช้า/);
    assert.equal(getSessionErrorMessage("__proto__", { emojis: {}, limits: { maxSessions: 5 } }), null);
});

test("http: case-insensitive shutdown guard and sensitive headers handle /AUTH and /API paths", () => {
    const prevShutdown = global.__APP_SHUTTING_DOWN;
    try {
        global.__APP_SHUTTING_DOWN = true;
        const makeMockRes = () => {
            const headers = new Map();
            let statusCode = 200;
            let body = null;
            return {
                headers,
                get statusCode() { return statusCode; },
                get body() { return body; },
                setHeader: (k, v) => headers.set(k.toLowerCase(), v),
                status: (code) => ({
                    json: (payload) => { statusCode = code; body = payload; return payload; }
                })
            };
        };

        const headerRes = makeMockRes();
        let nextCalled = false;
        applySensitiveResponseHeaders({ path: "/AUTH/pin" }, headerRes, () => { nextCalled = true; });
        assert.equal(nextCalled, true);
        assert.equal(headerRes.headers.get("cache-control"), "no-store");

        const authRes = makeMockRes();
        let authNext = false;
        applyReadinessShutdownGuard({ path: "/AUTH/pin", method: "POST" }, authRes, () => { authNext = true; });
        assert.equal(authNext, false);
        assert.equal(authRes.statusCode, 503);

        const apiPostRes = makeMockRes();
        let apiPostNext = false;
        applyReadinessShutdownGuard({ path: "/API/stop-session", method: "POST" }, apiPostRes, () => { apiPostNext = true; });
        assert.equal(apiPostNext, false);
        assert.equal(apiPostRes.statusCode, 503);

        const apiGetRes = makeMockRes();
        let apiGetNext = false;
        applyReadinessShutdownGuard({ path: "/API/logs", method: "GET" }, apiGetRes, () => { apiGetNext = true; });
        assert.equal(apiGetNext, true);
    } finally {
        global.__APP_SHUTTING_DOWN = prevShutdown;
    }
});

test("safeLogger: formatStructured preserves ts, level, and event when caller passes colliding keys", () => {
    const prevFormat = process.env.LOG_FORMAT;
    process.env.LOG_FORMAT = "json";
    try {
        const line = safeLogger.formatStructured("warn", "REAL_EVENT", {
            ts: "spoofed",
            level: "DEBUG",
            event: "SPOOFED_EVENT",
            detail: "kept"
        });
        const parsed = JSON.parse(line);
        assert.equal(parsed.event, "REAL_EVENT");
        assert.equal(parsed.level, "WARN");
        assert.notEqual(parsed.ts, "spoofed");
        assert.equal(parsed.detail, "kept");
    } finally {
        if (prevFormat === undefined) delete process.env.LOG_FORMAT;
        else process.env.LOG_FORMAT = prevFormat;
    }
});

test("rateLimiter & execution: preserves >60s 429 admission backoff and records second 429 cooldown", async () => {
    assert.equal(parseRetryAfterFromHeadersAndData({ "retry-after": "65" }, null), 60000);
    assert.equal(parseRetryAfterFromHeadersAndData({ "retry-after": "65" }, null, { maxDelayMs: 600000 }), 65000);
    assert.equal(rateLimiter._parse429WaitMs({ headers: { "retry-after": "99999" } }), 60000);
    assert.equal(rateLimiter._parse429WaitMs({ headers: { "retry-after": "65" } }, { maxWaitMs: 600000 }), 65100);

    const appliedBackoffs = [];
    const emitted = [];
    const fakeCoordinator = {
        hashToken: () => "tok-hash",
        isQuarantined: () => false,
        _is429Error: (err) => Number(err?.status) === 429,
        _parse429WaitMs: (err, opts) => rateLimiter._parse429WaitMs(err, opts),
        _acquireRateLimitSlot: async () => {},
        _recordTokenOutcome: () => {},
        quarantineToken: () => {},
        applyTokenBackoff: (_hash, ms) => appliedBackoffs.push(ms),
        emit: (ev, payload) => emitted.push({ ev, payload })
    };

    // Long >60s cooldown rejects immediately without sleeping or retrying early
    let callsLong = 0;
    await assert.rejects(
        () => execution.executeWithToken(fakeCoordinator, "tok-1", "tokenChecker", async () => {
            callsLong++;
            throw Object.assign(new Error("429"), { status: 429, retryAfterMs: 65000 });
        }),
        /429/
    );
    assert.equal(callsLong, 1);
    assert.equal(appliedBackoffs[0], 65100);

    // Retry that hits a second 429 updates coordinator backoff with the second cooldown
    appliedBackoffs.length = 0;
    emitted.length = 0;
    let callsSecond = 0;
    await assert.rejects(
        () => execution.executeWithToken(fakeCoordinator, "tok-2", "tokenChecker", async () => {
            callsSecond++;
            throw Object.assign(new Error("429"), {
                status: 429,
                retryAfterMs: callsSecond === 1 ? 300 : 10000
            });
        }),
        /429/
    );
    assert.equal(callsSecond, 2);
    assert.deepEqual(appliedBackoffs, [400, 10100]);
    assert.equal(emitted.length, 1);
});

test("telemetryEndpoints: SSE 24.86d capped expiry timer rechecks remaining validity instead of closing early", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    t.mock.timers.setTime(1_700_000_000_000);
    const prevPin = process.env.DASHBOARD_PIN;
    const prevSecret = process.env.API_SECRET;
    const prevMaxAge = process.env.DASHBOARD_SESSION_MAX_AGE_MS;
    process.env.DASHBOARD_PIN = "test-pin-1234";
    process.env.API_SECRET = "test-secret-1234567890";
    process.env.DASHBOARD_SESSION_MAX_AGE_MS = String(30 * 24 * 60 * 60 * 1000);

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
        const handler = routes.get("/api/events");
        const req = new EventEmitter();
        req.headers = { cookie: `${auth.COOKIE_NAME}=${encodeURIComponent(token)}` };
        const res = new EventEmitter();
        res.writableEnded = false;
        res.destroyed = false;
        res.setHeader = () => {};
        res.flushHeaders = () => {};
        res.write = () => true;
        res.end = () => { res.writableEnded = true; };

        handler(req, res);
        // Advance past the 2147483647ms (~24.86d) setTimeout cap; 30d session must stay open
        t.mock.timers.tick(2147483647);
        assert.equal(res.writableEnded, false);

        // Advance past the remaining ~5.14d; stream should now close cleanly
        t.mock.timers.tick(6 * 24 * 60 * 60 * 1000);
        assert.equal(res.writableEnded, true);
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
