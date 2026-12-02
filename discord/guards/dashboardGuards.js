const crypto = require("node:crypto");
const webhooks = require("../core/webhooks");
const safeLogger = require("../core/safeLogger");
const dashboardAuth = require("../index/auth");
const { readFiniteInteger } = require("../core/numbers");

const DASHBOARD_READ_API_BYPASS = new Set([]);

const DASHBOARD_READ_API_PREFIX_BYPASS = [];
const SHADOW_PORTAL_PREFIX = "/api/v1/telemetry/snapshot";

function isShadowPortalRequest(req) {
    const fullPath = `${req?.baseUrl || ""}${req?.path || ""}`;
    return fullPath === SHADOW_PORTAL_PREFIX || fullPath.startsWith(`${SHADOW_PORTAL_PREFIX}/`);
}

const RATE_LIMIT_MAX_BUCKETS = readFiniteInteger(process.env.RATE_LIMIT_MAX_BUCKETS, { fallback: 5000, min: 100, max: 100000 });

function safeDiscordInlineCode(value, maxLength = 180) {
    return String(value || "unknown")
        .replace(/[\r\n\t]+/g, " ")
        .replaceAll("`", "ˋ")
        .replaceAll("\\", "\\\\")
        .slice(0, Math.max(1, Number(maxLength) || 180));
}

function safeDiscordSummaryText(value, maxLength = 180) {
    return String(value || "unknown")
        .replace(/[\r\n\t]+/g, " ")
        .replace(/([\\`*_{}[\]()#+\-.!|>~])/g, String.raw`\$1`)
        .slice(0, Math.max(1, Number(maxLength) || 180));
}

function getRequestPath(req) {
    const originalUrl = String(req?.originalUrl || "").split("?", 1)[0];
    if (originalUrl) return originalUrl.slice(0, 180);
    return `${req?.baseUrl || ""}${req?.path || ""}`.slice(0, 180) || "unknown";
}

function shouldBypassDashboardReadApi(req) {
    if (isShadowPortalRequest(req)) return true;
    if (req.method !== "GET") return false;

    const fullPath = `${req.baseUrl || ""}${req.path || ""}`;
    return DASHBOARD_READ_API_BYPASS.has(fullPath) ||
        DASHBOARD_READ_API_PREFIX_BYPASS.some(prefix => fullPath.startsWith(prefix));
}

/**
 * Builds an HMAC dedupe key scoped by source IP and security topic.
 */
function buildSecurityDedupeKey(rawIp, topic) {
    const secret = dashboardAuth.getApiSecret() || "dashboard-intrusion";
    return crypto.createHmac("sha256", secret)
        .update(`${rawIp}|${topic}`)
        .digest("hex");
}

/**
 * Dispatches a deduplicated SECURITY event to WEBHOOK_LOG_URL with raw IP preserved per OI-04.
 */
function dispatchDashboardSecurityWebhook({
    ip,
    path,
    code,
    title,
    description,
    dedupePrefix,
    dedupeTopic,
    summaryPrefix,
    extraContext = {}
}) {
    const rawPath = String(path || "unknown").slice(0, 180);
    const rawIp = String(ip || "unknown").slice(0, 120);
    const safePath = safeDiscordInlineCode(rawPath, 180);
    const safeIp = safeDiscordInlineCode(rawIp, 120);
    const dedupeKey = buildSecurityDedupeKey(rawIp, dedupeTopic);

    webhooks.sendWebhookEvent({
        target: "LOG",
        severity: "WARNING",
        category: "SECURITY",
        code,
        title,
        description,
        context: {
            "เส้นทาง": safePath,
            "IP": safeIp,
            ...extraContext
        },
        dedupeKey: `${dedupePrefix}:${dedupeKey}`,
        dedupeMs: 15 * 60 * 1000,
        summaryLabel: `${summaryPrefix} จาก ${safeDiscordSummaryText(rawIp, 80)}`
    }).catch(() => {});
}

function logIntrusion(ip, path, reason = "blocked request") {
    safeLogger.warn("dashboard_request_blocked", { path, ip, reason });
    dispatchDashboardSecurityWebhook({
        ip,
        path,
        code: "security.dashboard.rate_limited",
        title: "Dashboard ปฏิเสธคำขอที่ถี่เกินกำหนด",
        description: "Rate Limiter ปฏิเสธคำขอเพื่อป้องกันการใช้งานถี่ผิดปกติ",
        dedupePrefix: "dashboard-blocked",
        dedupeTopic: reason,
        summaryPrefix: "Dashboard ปฏิเสธคำขอ",
        extraContext: {
            "สาเหตุ": safeDiscordSummaryText(reason, 80)
        }
    });
}

function logAuthRejected(req) {
    const reqPath = getRequestPath(req);
    safeLogger.warn("dashboard_auth_rejected", { path: reqPath, ip: req?.ip });
    dispatchDashboardSecurityWebhook({
        ip: req?.ip,
        path: reqPath,
        code: "security.dashboard.auth_rejected",
        title: "Dashboard ปฏิเสธคำขอที่ไม่มีสิทธิ์",
        description: "คำขอไม่ผ่านการตรวจสอบสิทธิ์ Dashboard (401 Unauthorized)",
        dedupePrefix: "dashboard-auth-rejected",
        dedupeTopic: "auth_rejected",
        summaryPrefix: "Dashboard ปฏิเสธคำขอที่ไม่มีสิทธิ์",
        extraContext: {
            "เมธอด": safeDiscordInlineCode(String(req?.method || "UNKNOWN").toUpperCase(), 16)
        }
    });
}

function createRateLimiter(requestCounts, config, sessionManager = null) {
    return function rateLimitMiddleware(req, res, next) {
        const ip = req.ip;
        const now = Date.now();
        const windowMs = config.limits.rateLimitWindowMs || 60000;
        const dynamicMaxReq = Number(sessionManager?.getCachedSetting?.("rateLimitRequests", config.limits.rateLimitRequests));
        const maxReq = Number.isFinite(dynamicMaxReq) && dynamicMaxReq > 0
            ? dynamicMaxReq
            : config.limits.rateLimitRequests || 5;
        const history = (requestCounts.get(ip) || []).filter(t => now - t < windowMs);

        // Expired buckets are also pruned by discord/index/system.js; this keeps
        // the write path from retaining an empty stale bucket before reusing it.
        if (!history.length) requestCounts.delete(ip);

        history.push(now);
        requestCounts.set(ip, history);
        if (requestCounts.size > RATE_LIMIT_MAX_BUCKETS) {
            trimRateLimitBuckets(requestCounts, now, windowMs);
        }

        if (typeof res?.setHeader === "function") {
            res.setHeader("RateLimit-Limit", String(maxReq));
            res.setHeader("RateLimit-Remaining", String(Math.max(0, maxReq - history.length)));
        }

        if (history.length > maxReq) {
            logIntrusion(ip, getRequestPath(req), "rate limit exceeded");
            return res.status(429).json({ error: "Too Many Requests" });
        }

        next();
    };
}

function trimRateLimitBuckets(requestCounts, now = Date.now(), windowMs = 60000) {
    for (const [key, timestamps] of requestCounts.entries()) {
        const active = Array.isArray(timestamps)
            ? timestamps.filter(t => now - Number(t || 0) < windowMs)
            : [];

        if (active.length) requestCounts.set(key, active);
        else requestCounts.delete(key);
    }

    while (requestCounts.size > RATE_LIMIT_MAX_BUCKETS) {
        const oldestKey = requestCounts.keys().next().value;
        if (!oldestKey) break;
        requestCounts.delete(oldestKey);
    }
}

function readAuthorizationSecret(req) {
    const bearer = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
    if (bearer) return bearer;
    return String(req.headers["x-internal-secret"] || "").trim();
}

function verifyConstantTimeSecret(authHeader, configuredSecret) {
    if (!configuredSecret) return false;
    const authBuf = Buffer.from(authHeader, "utf8");
    const secBuf = Buffer.from(configuredSecret, "utf8");
    if (authBuf.length !== secBuf.length) return false;
    return crypto.timingSafeEqual(authBuf, secBuf);
}

function hasAuthenticatedSessionOrSecret(req, API_SECRET) {
    if (!dashboardAuth.PIN()) {
        return !(dashboardAuth.isProduction?.());
    }
    const configuredSecret = typeof API_SECRET === "string" ? API_SECRET : "";
    if (!configuredSecret) return false;
    const cookies = dashboardAuth.parseCookies(req);
    if (dashboardAuth.verifyToken(cookies[dashboardAuth.COOKIE_NAME])) {
        return true;
    }
    return verifyConstantTimeSecret(readAuthorizationSecret(req), configuredSecret);
}

function makeCheckAuth(API_SECRET) {
    const configuredSecret = typeof API_SECRET === "string" ? API_SECRET : "";

    return function checkAuth(req, res) {
        req.authenticatedByServerSecret = false;
        if (!dashboardAuth.PIN()) {
            if (dashboardAuth.isProduction?.()) {
                res.status(503).json({ success: false, error: "DASHBOARD_PIN is required in production" });
                return false;
            }
            return true;
        }

        if (!configuredSecret) {
            safeLogger.error("dashboard_api_secret_missing", { path: req.path });
            res.status(500).json({ success: false, error: "Server auth is not configured" });
            return false;
        }

        const cookies = dashboardAuth.parseCookies(req);
        const sessionCookie = cookies[dashboardAuth.COOKIE_NAME];
        if (dashboardAuth.verifyToken(sessionCookie)) {
            if (typeof res?.setHeader === "function" && dashboardAuth.shouldRefreshToken?.(sessionCookie)) {
                res.setHeader("Set-Cookie", dashboardAuth.setSessionCookieHeaders(dashboardAuth.makeToken()));
            }
            return true;
        }

        const authHeader = readAuthorizationSecret(req);
        if (!verifyConstantTimeSecret(authHeader, configuredSecret)) {
            logAuthRejected(req);
            res.status(401).json({ success: false, error: "Unauthorized" });
            return false;
        }

        req.authenticatedByServerSecret = true;
        return true;
    };
}

function getRateLimitStats(requestCounts) {
    return {
        buckets: requestCounts?.size || 0,
        maxBuckets: RATE_LIMIT_MAX_BUCKETS
    };
}

module.exports = {
    DASHBOARD_READ_API_BYPASS,
    DASHBOARD_READ_API_PREFIX_BYPASS,
    isShadowPortalRequest,
    shouldBypassDashboardReadApi,
    createRateLimiter,
    readAuthorizationSecret,
    makeCheckAuth,
    hasAuthenticatedSessionOrSecret,
    logIntrusion,
    logAuthRejected,
    safeDiscordInlineCode,
    safeDiscordSummaryText,
    getRequestPath,
    trimRateLimitBuckets,
    getRateLimitStats
};
