"use strict";

const DEFAULT_MAX_FIELD_CHARS = 980;

function sanitizeLinkLabel(label, fallback = "เปิดลิงก์") {
    const clean = String(label || "")
        .replace(/[\r\n\t]+/g, " ")
        .replace(/[[\]()]/g, "")
        .replaceAll("`", "ˋ")
        .trim();
    return clean || fallback;
}

function buildDiscordGuildUrl(guildId) {
    const id = String(guildId || "").trim();
    if (!/^\d{17,22}$/.test(id)) return null;
    return `https://discord.com/channels/${id}`;
}

function buildDiscordChannelUrl(guildId, channelId) {
    const cId = String(channelId || "").trim();
    if (!/^\d{17,22}$/.test(cId)) return null;
    const gId = String(guildId || "").trim();
    if (/^\d{17,22}$/.test(gId)) {
        return `https://discord.com/channels/${gId}/${cId}`;
    }
    return `https://discord.com/channels/@me/${cId}`;
}

function buildDiscordMessageUrl(guildId, channelId, messageId) {
    const mId = String(messageId || "").trim();
    const channelUrl = buildDiscordChannelUrl(guildId, channelId);
    if (!channelUrl || !/^\d{17,22}$/.test(mId)) return channelUrl;
    return `${channelUrl}/${mId}`;
}

function formatBlueLink(label, url, fallbackText = null) {
    const cleanLabel = sanitizeLinkLabel(label, fallbackText || "คลิกเพื่อเปิด");
    const rawUrl = String(url || "").trim();
    if (!rawUrl) return fallbackText || cleanLabel;
    try {
        const parsed = new URL(rawUrl);
        if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
            return fallbackText || cleanLabel;
        }
        return `[${cleanLabel}](${parsed.toString()})`;
    } catch {
        return fallbackText || cleanLabel;
    }
}

function formatCodeWrappedText(value, maxLength = 900) {
    const text = String(value ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
    if (!text) return "`-`";
    const clipped = text.length > maxLength ? `${text.slice(0, Math.max(1, maxLength - 1))}…` : text;
    if (!clipped.includes("\n") && clipped.length <= 240) {
        return `\`${clipped.replaceAll("`", "ˋ")}\``;
    }
    const safeBlock = clipped.replaceAll("```", "ˋˋˋ");
    return `\`\`\`\n${safeBlock}\n\`\`\``;
}

function formatInlineCode(value, fallback = "-") {
    const text = String(value ?? "").replace(/[\r\n\t]+/g, " ").trim();
    if (!text) return fallback;
    return `\`${text.replaceAll("`", "ˋ")}\``;
}

function chunkLinesToRawFields(title, lines = [], options = {}) {
    const maxChars = Math.max(100, Math.min(1000, Number(options.maxChars) || DEFAULT_MAX_FIELD_CHARS));
    const emptyText = options.emptyText || "ไม่มี";
    const inline = options.inline === true;
    const baseTitle = String(title || "รายละเอียด").trim().slice(0, 240);

    if (!Array.isArray(lines) || !lines.length) {
        return [{ name: baseTitle, value: emptyText, inline, raw: true }];
    }

    const normalized = [];
    for (const rawLine of lines) {
        const line = String(rawLine ?? "").trim();
        if (!line) continue;
        if (line.length <= maxChars) {
            normalized.push(line);
        } else {
            for (let offset = 0; offset < line.length; offset += maxChars) {
                normalized.push(line.slice(offset, offset + maxChars));
            }
        }
    }

    if (!normalized.length) {
        return [{ name: baseTitle, value: emptyText, inline, raw: true }];
    }

    const fields = [];
    let current = [];
    let currentLen = 0;

    for (const line of normalized) {
        const added = (current.length ? 1 : 0) + line.length;
        if (current.length && currentLen + added > maxChars) {
            const suffix = fields.length ? ` (ต่อ ${fields.length + 1})` : "";
            fields.push({
                name: `${baseTitle}${suffix}`.slice(0, 250),
                value: current.join("\n"),
                inline: false,
                raw: true
            });
            current = [line];
            currentLen = line.length;
        } else {
            current.push(line);
            currentLen += added;
        }
    }

    if (current.length) {
        const suffix = fields.length ? ` (ต่อ ${fields.length + 1})` : "";
        fields.push({
            name: `${baseTitle}${suffix}`.slice(0, 250),
            value: current.join("\n"),
            inline: fields.length === 0 ? inline : false,
            raw: true
        });
    }

    return fields;
}

function formatAccountDisplayName({ username, globalName, id } = {}) {
    if (globalName && username && globalName !== username) {
        return `${globalName} (@${username})`;
    }
    return username || globalName || (id ? `User ${id}` : "ไม่ทราบชื่อบัญชี");
}

module.exports = {
    buildDiscordGuildUrl,
    buildDiscordChannelUrl,
    buildDiscordMessageUrl,
    formatBlueLink,
    formatCodeWrappedText,
    formatInlineCode,
    chunkLinesToRawFields,
    formatAccountDisplayName
};
