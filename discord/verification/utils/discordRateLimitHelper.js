"use strict";

const MAX_DISCORD_RETRY_DELAY_MS = 5 * 60 * 1000;

function sleep(ms, signal) {
    if (signal?.aborted) {
        const err = new Error("This operation was aborted");
        err.name = "AbortError";
        return Promise.reject(err);
    }
    // Retry backoff is awaited control flow; an unref'd timer can let Node exit
    // while the returned promise is still pending.
    return new Promise((resolve, reject) => {
        let timer;
        let onAbort;
        if (signal) {
            onAbort = () => {
                clearTimeout(timer);
                const err = new Error("This operation was aborted");
                err.name = "AbortError";
                reject(err);
            };
            signal.addEventListener("abort", onAbort, { once: true });
        }
        timer = setTimeout(() => {
            if (signal && onAbort) signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
    });
}

function parseRetryAfterMs(res, body = null, { maxDelayMs = MAX_DISCORD_RETRY_DELAY_MS } = {}) {
    const isRateLimited = Number(res?.status) === 429;
    const candidates = [res?.headers?.get?.("retry-after")];
    if (isRateLimited || res?.status == null) {
        candidates.push(body?.retry_after, res?.headers?.get?.("x-ratelimit-reset-after"));
    }
    for (const value of candidates) {
        const seconds = Number(value);
        if (Number.isFinite(seconds) && seconds > 0) {
            const rawMs = Math.round(seconds * 1000);
            return Number.isFinite(maxDelayMs) ? Math.min(rawMs, maxDelayMs) : rawMs;
        }
    }
    return null;
}

function shouldRetryResponse(status, attempt, attempts) {
    return (status === 429 || status >= 500) && attempt < attempts;
}

function calculateRetryDelay(res, attempt, body = null) {
    const retryAfter = parseRetryAfterMs(res, body);
    return retryAfter ?? Math.min(250 * attempt, 1500);
}

function _extractBotTokenFromHeaders(headers) {
    if (!headers || typeof headers !== "object") return "";
    const auth = headers.Authorization || headers.authorization || "";
    const text = String(auth).trim();
    if (!/^Bot\s+/i.test(text)) return "";
    return text.replace(/^Bot\s+/i, "").trim();
}

function _getTokenCoordinatorSafe() {
    try {
        return require("../../tokens/tokenCoordinator");
    } catch {
        return null;
    }
}

function _createQuarantinedBotError() {
    const err = new Error("Bot token is quarantined");
    err.code = "bot_token_quarantined";
    err.status = 401;
    err.retryable = false;
    return err;
}

async function awaitCoordinatorBotBackoff(headers, signal) {
    const botToken = _extractBotTokenFromHeaders(headers);
    if (!botToken) return;
    const coordinator = _getTokenCoordinatorSafe();
    const waitStep = async () => {
        if (signal?.aborted) {
            await sleep(0, signal);
            return;
        }
        if (coordinator?.isQuarantined?.(botToken)) {
            throw _createQuarantinedBotError();
        }
        const remainingMs = Number(coordinator?.getTokenBackoffState?.(botToken)?.remainingMs || 0);
        if (remainingMs <= 0) return;
        await sleep(Math.min(remainingMs, 15000), signal);
        return waitStep();
    };
    return waitStep();
}

function _reportBotRateLimitBackoff(headers, res, waitMs, subsystem = "discordAPI", body = null) {
    const botToken = _extractBotTokenFromHeaders(headers);
    if (!botToken || !Number.isFinite(waitMs) || waitMs <= 0) return;
    const coordinator = _getTokenCoordinatorSafe();
    if (!coordinator?.applyTokenBackoff) return;
    try {
        coordinator.setTokenType?.(botToken, "bot");
        const scope = res?.headers?.get?.("x-ratelimit-scope");
        const reason = (scope === "global" || body?.global === true) ? "429_global_rate_limit" : "429_rate_limit";
        coordinator.applyTokenBackoff(botToken, waitMs, { subsystem, reason, source: "rest_api" });
    } catch {
        // Best-effort rate-limit coordination with TokenCoordinator
    }
}

async function _readRateLimitBodySafe(res) {
    if (res?.status !== 429) return null;
    if (typeof res?.json === "function") {
        try {
            return await res.json();
        } catch {
            // Fall through to text/null if body is not valid JSON
        }
    }
    if (typeof res?.text === "function") {
        try {
            const raw = await res.text();
            return raw ? JSON.parse(raw) : null;
        } catch {
            return null;
        }
    }
    return null;
}

async function resolveHttpRetryDelay(res, attempt, attempts, headers, subsystem) {
    const shouldRetry = shouldRetryResponse(res.status, attempt, attempts);
    if (res.status !== 429 && !shouldRetry) return null;
    const rateLimitBody = await _readRateLimitBodySafe(res);
    const localDelayMs = calculateRetryDelay(res, attempt, rateLimitBody);
    const fullServerDelayMs = res.status === 429
        ? parseRetryAfterMs(res, rateLimitBody, { maxDelayMs: Infinity })
        : null;
    const coordinatorDelayMs = fullServerDelayMs ?? localDelayMs;
    if (res.status === 429) {
        _reportBotRateLimitBackoff(headers, res, coordinatorDelayMs, subsystem || "discordAPI", rateLimitBody);
    }
    if (!shouldRetry) return null;
    if (fullServerDelayMs !== null && fullServerDelayMs > MAX_DISCORD_RETRY_DELAY_MS) {
        return null;
    }
    return localDelayMs;
}

module.exports = {
    MAX_DISCORD_RETRY_DELAY_MS,
    sleep,
    parseRetryAfterMs,
    shouldRetryResponse,
    calculateRetryDelay,
    awaitCoordinatorBotBackoff,
    resolveHttpRetryDelay
};
