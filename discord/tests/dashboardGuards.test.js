const assert = require("node:assert/strict");
const test = require("node:test");

const {
    shouldBypassDashboardReadApi,
    createRateLimiter,
    makeCheckAuth,
    logAuthRejected,
    getRateLimitStats,
    trimRateLimitBuckets,
    safeDiscordInlineCode,
    safeDiscordSummaryText,
    getRequestPath
} = require("../guards/dashboardGuards");
const dashboardAuth = require("../index/auth");
const webhooks = require("../core/webhooks");
const TEST_CLIENT_A = "test-client-a";
const TEST_CLIENT_B = "test-client-b";

function createRes() {
    return {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        }
    };
}


test("dashboard intrusion text cannot break Discord formatting", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const inline = safeDiscordInlineCode("/path`\n@everyone", 180);
    assert.equal(inline.includes("`"), false);
    assert.equal(inline.includes("\n"), false);
    const summary = safeDiscordSummaryText("**bold**\n> mention", 180);
    assert.match(summary, /\\\*\\\*bold/);
    assert.equal(summary.includes("\n"), false);
});

test("dashboard security logs keep the mounted API path and omit query data", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.equal(getRequestPath({ originalUrl: "/api/graphql?token=secret", baseUrl: "/api", path: "/graphql" }), "/api/graphql");
    assert.equal(getRequestPath({ baseUrl: "/api", path: "/gql" }), "/api/gql");
});

test("dashboard read APIs do not bypass owner auth", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.equal(shouldBypassDashboardReadApi({ method: "GET", baseUrl: "/api", path: "/status" }), false);
    assert.equal(shouldBypassDashboardReadApi({ method: "GET", baseUrl: "/api", path: "/session/vc_1" }), false);
    assert.equal(shouldBypassDashboardReadApi({ method: "POST", baseUrl: "/api", path: "/status" }), false);
});

test("rate limiter blocks after configured request count", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const counts = new Map();
    const limiter = createRateLimiter(counts, {
        limits: {
            rateLimitWindowMs: 60000,
            rateLimitRequests: 1
        }
    });

    const req = { ip: "127.0.0.1", path: "/write" };
    const first = createRes();
    const second = createRes();
    let nextCalled = 0;

    limiter(req, first, () => { nextCalled++; });
    limiter(req, second, () => { nextCalled++; });

    assert.equal(nextCalled, 1);
    assert.equal(second.statusCode, 429);
    assert.equal(second.body.error, "Too Many Requests");
});

test("rate limiter buckets expire stale entries and stay capped", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const counts = new Map();
    const staleAt = Date.now() - 120000;

    counts.set("stale-client", [staleAt]);
    trimRateLimitBuckets(counts, Date.now(), 60000);
    assert.equal(counts.has("stale-client"), false);

    const maxBuckets = getRateLimitStats(counts).maxBuckets;
    for (let i = 0; i < maxBuckets + 5; i++) {
        counts.set(`client-${i}`, [Date.now()]);
    }

    trimRateLimitBuckets(counts, Date.now(), 60000);
    assert.ok(counts.size <= maxBuckets);
    assert.equal(getRateLimitStats(counts).buckets, counts.size);
});

test("checkAuth accepts exact secret and rejects mismatches", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const oldPin = process.env.DASHBOARD_PIN;
    const oldSecret = process.env.API_SECRET;
    process.env.DASHBOARD_PIN = "1234";
    process.env.API_SECRET = "cookie-secret";

    const checkAuth = makeCheckAuth("secret");

    const goodRes = createRes();
    const badRes = createRes();
    const cookieRes = createRes();
    const token = dashboardAuth.makeToken();

    const secretRequest = { ip: TEST_CLIENT_A, path: "/api", headers: { authorization: "secret" } };
    const rejectedRequest = { ip: TEST_CLIENT_A, path: "/api", headers: { authorization: "wrong" } };
    const cookieRequest = {
        ip: TEST_CLIENT_A,
        path: "/api",
        headers: { cookie: `${dashboardAuth.COOKIE_NAME}=${encodeURIComponent(token)}` }
    };

    assert.equal(checkAuth(secretRequest, goodRes), true);
    assert.equal(secretRequest.authenticatedByServerSecret, true);
    assert.equal(checkAuth(rejectedRequest, badRes), false);
    assert.equal(rejectedRequest.authenticatedByServerSecret, false);
    assert.equal(checkAuth(cookieRequest, cookieRes), true);
    assert.equal(cookieRequest.authenticatedByServerSecret, false);
    assert.equal(badRes.statusCode, 401);

    if (oldPin === undefined) delete process.env.DASHBOARD_PIN;
    else process.env.DASHBOARD_PIN = oldPin;
    if (oldSecret === undefined) delete process.env.API_SECRET;
    else process.env.API_SECRET = oldSecret;
});

test("checkAuth fails closed when API_SECRET is not configured", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const oldPin = process.env.DASHBOARD_PIN;
    process.env.DASHBOARD_PIN = "1234";

    const checkAuth = makeCheckAuth("");
    const res = createRes();

    assert.equal(checkAuth({ ip: TEST_CLIENT_A, path: "/api", headers: {} }, res), false);
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.success, false);

    if (oldPin === undefined) delete process.env.DASHBOARD_PIN;
    else process.env.DASHBOARD_PIN = oldPin;
});

test("logAuthRejected routes to LOG with raw IP and deduplicates per source IP across scanned paths", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const originalSendWebhookEvent = webhooks.sendWebhookEvent;
    const originalWarn = console.warn;
    const dispatched = [];
    const warnings = [];

    webhooks.sendWebhookEvent = async event => {
        dispatched.push(event);
        return true;
    };
    console.warn = value => warnings.push(String(value));

    try {
        logAuthRejected({ ip: "203.0.113.42", method: "GET", originalUrl: "/api/.env" });
        logAuthRejected({ ip: "203.0.113.42", method: "GET", originalUrl: "/api/v1/secrets" });
        logAuthRejected({ ip: "198.51.100.7", method: "POST", originalUrl: "/api/credentials" });

        assert.equal(warnings.length, 3);
        assert.match(warnings[0], /dashboard_auth_rejected/);
        assert.equal(dispatched.length, 3);

        assert.equal(dispatched[0].target, "LOG");
        assert.equal(dispatched[0].severity, "WARNING");
        assert.equal(dispatched[0].category, "SECURITY");
        assert.equal(dispatched[0].code, "security.dashboard.auth_rejected");
        assert.equal(dispatched[0].context.IP, "203.0.113.42");
        assert.equal(dispatched[0].context["เส้นทาง"], "/api/.env");
        assert.equal(dispatched[0].context["เมธอด"], "GET");
        assert.equal(dispatched[0].dedupeMs, 15 * 60 * 1000);
        assert.equal(dispatched[0].dedupeKey, dispatched[1].dedupeKey);
        assert.notEqual(dispatched[0].dedupeKey, dispatched[2].dedupeKey);
    } finally {
        webhooks.sendWebhookEvent = originalSendWebhookEvent;
        console.warn = originalWarn;
    }
});
