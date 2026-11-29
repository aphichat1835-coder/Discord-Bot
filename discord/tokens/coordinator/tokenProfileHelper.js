"use strict";

const { buildUserHeaders } = require("../../quest/core/clientProfile");
const { formatCodeWrappedText, formatAccountDisplayName } = require("../../core/webhookFormatters");

const RAW_TOKENS_MAX = 5000;
const DISCORD_USERS_ME_URL = "https://discord.com/api/v9/users/@me";

function isTokenHashString(value) {
    return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value.trim());
}

function isLikelyDiscordToken(value) {
    if (typeof value !== "string") return false;
    const trimmed = value.trim().replace(/^Bot\s+/i, "");
    const parts = trimmed.split(".");
    return parts.length === 3 && parts[0].length >= 16 && parts[1].length >= 4 && parts[2].length >= 20;
}

function rememberRawToken(coordinator, tokenOrHash) {
    if (!coordinator || typeof tokenOrHash !== "string") return null;
    const trimmed = tokenOrHash.trim();
    if (!trimmed || isTokenHashString(trimmed)) return null;
    const hash = coordinator.hashToken?.(trimmed);
    if (!hash) return null;
    if (!coordinator.rawTokens) coordinator.rawTokens = new Map();
    if (!coordinator.rawTokens.has(hash) && coordinator.rawTokens.size >= RAW_TOKENS_MAX) {
        const oldest = coordinator.rawTokens.keys().next().value;
        if (oldest) coordinator.rawTokens.delete(oldest);
    }
    coordinator.rawTokens.set(hash, trimmed);
    return trimmed;
}

function resolveRawTokenDisplay(coordinator, tokenOrHash) {
    if (typeof tokenOrHash !== "string") return "";
    const trimmed = tokenOrHash.trim();
    if (!trimmed) return "";
    if (!isTokenHashString(trimmed)) return trimmed;
    const stored = coordinator?.rawTokens?.get(trimmed.toLowerCase());
    return stored || trimmed.toLowerCase();
}

function resolveDiscordUserAvatarUrl(user) {
    if (!user?.id) return null;
    if (user.avatar) {
        const isGif = typeof user.avatar === "string" && user.avatar.startsWith("a_");
        return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.${isGif ? "gif" : "png"}?size=256`;
    }
    try {
        const idx = (BigInt(user.id) >> 22n) % 6n;
        return `https://cdn.discordapp.com/embed/avatars/${idx}.png`;
    } catch {
        return "https://cdn.discordapp.com/embed/avatars/0.png";
    }
}

async function _fetchMeJsonWithHeaders(headers) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    timer.unref?.();
    try {
        const res = await fetch(DISCORD_USERS_ME_URL, {
            method: "GET",
            headers,
            signal: controller.signal
        });
        if (!res?.ok) {
            return { ok: false, status: Number(res?.status || 0), user: null };
        }
        const user = await res.json().catch(() => null);
        return { ok: true, status: Number(res.status || 200), user };
    } catch {
        return { ok: false, status: 0, user: null };
    } finally {
        clearTimeout(timer);
    }
}

function _resolveNitroPlanLabel(isBot, premiumType) {
    if (isBot) return "Bot Account";
    if (premiumType === 1) return "Nitro Classic";
    if (premiumType === 2) return "Nitro (Boost)";
    if (premiumType === 3) return "Nitro Basic";
    return "ไม่มี Nitro";
}

async function fetchTokenProfileLive(rawToken) {
    if (!isLikelyDiscordToken(rawToken) || typeof globalThis.fetch !== "function") {
        return null;
    }
    const clean = rawToken.trim().replace(/^Bot\s+/i, "");
    try {
        let result = await _fetchMeJsonWithHeaders(buildUserHeaders(clean, "/users/@me"));
        let detectedBot = false;
        if (!result.ok && result.status === 401) {
            const botResult = await _fetchMeJsonWithHeaders({
                Authorization: `Bot ${clean}`,
                "User-Agent": "DiscordBot (https://github.com/discordjs/discord.js, 14.16.3)",
                Accept: "application/json"
            });
            if (botResult.ok) {
                result = botResult;
                detectedBot = true;
            }
        }
        if (!result.ok || !result.user?.id) return null;

        const user = result.user;
        const isBot = Boolean(user.bot || detectedBot);
        const premiumType = Number(user.premium_type || 0);

        return {
            valid: true,
            isBot,
            tokenType: isBot ? "bot" : "user",
            token: clean,
            id: String(user.id),
            username: String(user.username || "Unknown"),
            globalName: user.global_name ? String(user.global_name) : null,
            avatarUrl: resolveDiscordUserAvatarUrl(user),
            premiumType,
            nitroPlan: _resolveNitroPlanLabel(isBot, premiumType),
            mfaEnabled: Boolean(user.mfa_enabled),
            category: isBot ? "bot" : (premiumType === 2 ? "boost" : premiumType > 0 ? "nitro" : "normal")
        };
    } catch {
        return null;
    }
}

function buildTokenAccountFields(rawToken, profile = null, extraFields = []) {
    const fields = [];
    if (profile) {
        const displayName = formatAccountDisplayName(profile);
        const typeLabel = profile.isBot ? "Bot Token" : "User Token";
        const nitroText = !profile.isBot && profile.nitroPlan ? ` · ${profile.nitroPlan}` : "";
        fields.push(
            { name: "บัญชี", value: `**${displayName}**${profile.isBot ? " `[BOT]`" : ""}`, inline: true, raw: true },
            { name: "User ID", value: `\`${profile.id || "-"}\``, inline: true, raw: true },
            { name: "ประเภท", value: `${typeLabel}${nitroText}`, inline: true, raw: true }
        );
    }
    fields.push({
        name: isTokenHashString(rawToken) ? "Token Hash (ไม่พบ Token ดิบในแคช)" : "Token",
        value: formatCodeWrappedText(rawToken, 350),
        inline: false,
        raw: true
    });
    for (const field of extraFields) {
        if (field?.name && field?.value != null && field?.value !== "") {
            fields.push(field);
        }
    }
    return fields;
}

module.exports = {
    isTokenHashString,
    isLikelyDiscordToken,
    rememberRawToken,
    resolveRawTokenDisplay,
    resolveDiscordUserAvatarUrl,
    fetchTokenProfileLive,
    buildTokenAccountFields
};
