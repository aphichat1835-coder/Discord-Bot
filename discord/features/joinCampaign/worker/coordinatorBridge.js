"use strict";

function resolveBotToken(discord) {
    try {
        const tok = typeof discord?.getBotToken === "function" ? discord.getBotToken() : "";
        return String(tok || "").trim();
    } catch {
        return "";
    }
}

function acquireCoordinatorActivity(tokenCoordinator, botToken, metadata = {}) {
    if (!botToken || !tokenCoordinator) return;
    try {
        tokenCoordinator.setTokenType?.(botToken, "bot");
        tokenCoordinator.acquireActivity?.(botToken, "joinCampaign", metadata);
    } catch {
        // Best-effort coordinator activity registration
    }
}

function releaseCoordinatorActivity(tokenCoordinator, botToken) {
    if (!botToken || !tokenCoordinator) return;
    try {
        tokenCoordinator.releaseActivity?.(botToken, "joinCampaign");
    } catch {
        // Best-effort coordinator activity release
    }
}

function reportRateLimitToCoordinator(tokenCoordinator, botToken, backoffDelay, res = null) {
    if (!botToken || !tokenCoordinator?.applyTokenBackoff) return;
    try {
        const isGlobal = Boolean(res?.error?.global || res?.headers?.get?.("x-ratelimit-scope") === "global");
        tokenCoordinator.applyTokenBackoff(botToken, backoffDelay, {
            subsystem: "joinCampaign",
            reason: isGlobal ? "429_global_rate_limit" : "429_rate_limit",
            source: "rest_api"
        });
    } catch {
        // Best-effort rate-limit coordination with TokenCoordinator
    }
}

function getCoordinatorBackoffUntil(tokenCoordinator, botToken) {
    if (!botToken || !tokenCoordinator?.getTokenBackoffState) return 0;
    try {
        return Number(tokenCoordinator.getTokenBackoffState(botToken)?.backoffUntil || 0);
    } catch {
        return 0;
    }
}

function isCoordinatorBotQuarantined(tokenCoordinator, botToken) {
    if (!botToken || !tokenCoordinator?.isQuarantined) return false;
    try {
        return Boolean(tokenCoordinator.isQuarantined(botToken));
    } catch {
        return false;
    }
}

function quarantineBotToken(tokenCoordinator, botToken, reason = "Bot authentication failed (401/50014)") {
    if (!botToken || !tokenCoordinator?.quarantineToken) return;
    try {
        tokenCoordinator.setTokenType?.(botToken, "bot");
        tokenCoordinator.quarantineToken(botToken, reason);
    } catch {
        // Best-effort coordinator quarantine on invalid bot token
    }
}

async function awaitSharedBotBackoff({
    ctx,
    tokenCoordinator,
    botToken,
    sleepFn,
    isStoppingFn,
    abortSignal,
    maxSliceMs = 15000
}) {
    const waitStep = async () => {
        if (isCoordinatorBotQuarantined(tokenCoordinator, botToken)) {
            if (ctx) ctx.isBotQuarantined = true;
            return true;
        }
        const stopping = typeof isStoppingFn === "function" ? isStoppingFn() : Boolean(isStoppingFn);
        if (stopping || abortSignal?.aborted || ctx?.isBotQuarantined || ctx?.isGuildFull) {
            return true;
        }
        const effectiveBackoffUntil = Math.max(
            ctx?.backoffUntil || 0,
            getCoordinatorBackoffUntil(tokenCoordinator, botToken)
        );
        const remainingMs = effectiveBackoffUntil - Date.now();
        if (remainingMs <= 0) {
            return false;
        }
        await sleepFn(Math.min(remainingMs, maxSliceMs));
        return waitStep();
    };
    return waitStep();
}

function isBotAuthFailureResponse(res) {
    if (!res || res.ok) return false;
    const numericCode = Number(res?.error?.code ?? res?.code);
    if (numericCode === 50025) return false;
    return res?.status === 401 || numericCode === 50014;
}

function handleBotAuthFailure(ctx, tokenCoordinator, botToken, res) {
    const codeOrStatus = res?.error?.code ?? res?.code ?? res?.status;
    ctx.consecutiveSuccesses = 0;
    ctx.isBotQuarantined = true;
    ctx.finalStatus = "FAILED";
    ctx.statusReason = "โทเคนบอทไม่ถูกต้องหรือถูกเพิกถอน (401/50014) กรุณาตรวจสอบ BOT_TOKEN";
    quarantineBotToken(tokenCoordinator, botToken, `joinCampaign bot auth failed (${codeOrStatus})`);
}

module.exports = {
    resolveBotToken,
    acquireCoordinatorActivity,
    releaseCoordinatorActivity,
    reportRateLimitToCoordinator,
    getCoordinatorBackoffUntil,
    isCoordinatorBotQuarantined,
    quarantineBotToken,
    isBotAuthFailureResponse,
    handleBotAuthFailure,
    awaitSharedBotBackoff
};
