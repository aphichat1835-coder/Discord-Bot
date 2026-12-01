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

module.exports = {
    resolveBotToken,
    acquireCoordinatorActivity,
    releaseCoordinatorActivity,
    reportRateLimitToCoordinator,
    getCoordinatorBackoffUntil,
    isCoordinatorBotQuarantined
};
