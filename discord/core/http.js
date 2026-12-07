"use strict";

const crypto = require("node:crypto");
const { getReleaseIdentity } = require("./releaseIdentity");
const { createCompressionMiddleware } = require("./httpCompression");
const READINESS_PATHS = new Set(["/health", "/ready"]);

function isHttpsRequest(req) {
    if (req?.secure) return true;
    const forwardedProto = String(req?.headers?.["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
    if (forwardedProto === "https") return true;
    return String(process.env.PUBLIC_BASE_URL || "").trim().toLowerCase().startsWith("https://");
}

function buildContentSecurityPolicy(nonce = null) {
    const scriptDirective = nonce
        ? `script-src 'self' 'nonce-${nonce}'; script-src-attr 'unsafe-inline'`
        : "script-src 'self' 'unsafe-inline'";
    return `default-src 'self'; img-src 'self' data: https://cdn.discordapp.com; style-src 'self' 'unsafe-inline'; ${scriptDirective}; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`;
}

const HTML_OR_SCRIPT_TAG_RE = /<(?:html|script)\b/i;

function injectHtmlScriptNonces(markup, nonce) {
    if (!nonce || typeof markup !== "string") return markup;
    return markup.replace(/<script(?![^>]*\bnonce=)([^>]*)>/gi, `<script nonce="${nonce}"$1>`);
}

function readResponseContentType(res) {
    if (typeof res.get === "function") return res.get("Content-Type");
    if (typeof res.getHeader === "function") return res.getHeader("Content-Type");
    return null;
}

function applySecurityHeaders(req, res, next) {
    const nonce = crypto.randomBytes(16).toString("base64");
    res.locals = res.locals || {};
    res.locals.cspNonce = nonce;

    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    res.setHeader("Content-Security-Policy", buildContentSecurityPolicy());

    if (String(process.env.NODE_ENV || "").toLowerCase() === "production" && isHttpsRequest(req)) {
        res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }

    if (typeof res.send === "function") {
        const originalSend = res.send.bind(res);
        res.send = function nonceInjectedSend(body) {
            const contentType = readResponseContentType(res);
            const isHtmlResponse = !contentType || /^text\/html\b/i.test(String(contentType).trim());
            if (isHtmlResponse && typeof body === "string" && HTML_OR_SCRIPT_TAG_RE.test(body)) {
                res.setHeader("Content-Security-Policy", buildContentSecurityPolicy(nonce));
                return originalSend(injectHtmlScriptNonces(body, nonce));
            }
            return originalSend(body);
        };
    }
    next();
}

function applySensitiveResponseHeaders(req, res, next) {
    const requestPath = String(req.path || req.originalUrl || "").split("?", 1)[0].toLowerCase();
    const sensitive = requestPath === "/api" ||
        requestPath.startsWith("/api/") ||
        requestPath === "/auth" ||
        requestPath.startsWith("/auth/");

    if (sensitive) {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Pragma", "no-cache");
        res.setHeader("Expires", "0");
    }
    next();
}

function buildStoppingReadinessPayload(options = {}) {
    return {
        status: "stopping",
        ready: false,
        botOnline: false,
        bot: false,
        dbConnected: false,
        db: false,
        voiceReady: false,
        verificationReady: false,
        commandsReady: false,
        release: options.release || getReleaseIdentity(options.env)
    };
}

function applyReadinessShutdownGuard(req, res, next) {
    if (global.__APP_SHUTTING_DOWN !== true) return next();
    const requestPath = String(req.path || req.originalUrl || "").split("?", 1)[0].toLowerCase();
    if (READINESS_PATHS.has(requestPath)) {
        return res.status(503).json(buildStoppingReadinessPayload());
    }
    const method = String(req.method || "GET").toUpperCase();
    const isMutatingApi = (requestPath === "/api" || requestPath.startsWith("/api/"))
        && !["GET", "HEAD", "OPTIONS"].includes(method);
    const isAuthRoute = requestPath === "/auth" || requestPath.startsWith("/auth/");
    if (isMutatingApi || isAuthRoute) {
        return res.status(503).json(buildStoppingReadinessPayload());
    }
    return next();
}

function createHttpApp(express, options = {}) {
    const app = express();
    const jsonLimit = options.jsonLimit || "64kb";
    const urlencodedLimit = options.urlencodedLimit || "64kb";

    if (Object.hasOwn(options, "trustProxy")) {
        app.set("trust proxy", options.trustProxy);
    }

    app.disable("x-powered-by");
    app.use(createCompressionMiddleware());
    app.use(applySecurityHeaders);
    app.use(applySensitiveResponseHeaders);
    app.use(applyReadinessShutdownGuard);
    app.use(express.json({ limit: jsonLimit }));
    app.use(express.urlencoded({
        extended: true,
        limit: urlencodedLimit,
        verify(req, _res, buffer) {
            req.urlEncodedBodyBytes = buffer.length;
        }
    }));

    return app;
}

module.exports = {
    applySecurityHeaders,
    applySensitiveResponseHeaders,
    applyReadinessShutdownGuard,
    buildStoppingReadinessPayload,
    buildContentSecurityPolicy,
    injectHtmlScriptNonces,
    createHttpApp
};
