const { MessageFlags } = require("discord.js");
const { hasResolvedPermission } = require("../core/discordPermissions");
const config = require("../config.json");
const BLOCKED_MESSAGE_PATTERNS = [
    /discord\.gg\/\S+/gi,
    /https?:\/\/\S+\.(exe|bat|cmd|sh|ps1)/gi
];

function hasPermission(target, permissions, mode = "all") {
    const required = Array.isArray(permissions) ? permissions : [permissions];
    const permissionTarget = target?.permissions || target;
    if (!permissionTarget || required.length === 0) return false;

    const check = permission => hasResolvedPermission(permissionTarget, permission);
    return mode === "any" ? required.some(check) : required.every(check);
}

async function safeReply(interaction, payload) {
    if (interaction.deferred) return interaction.editReply(payload).catch(() => {});
    if (interaction.replied) return interaction.followUp(payload).catch(() => {});
    return interaction.reply(payload).catch(() => {});
}

async function safeDefer(interaction, options = {}) {
    if (interaction.deferred || interaction.replied) return false;
    try {
        await interaction.deferReply(options);
        return true;
    } catch {
        return false;
    }
}

function readCommandOption(interaction, name) {
    try {
        return interaction?.options?.getString?.(name) || "";
    } catch {
        return "";
    }
}

function getElevatedMentionRequirement(interaction) {
    const commandName = String(interaction?.commandName || "").toLowerCase();
    let content = "";
    if (commandName === "say") {
        content = readCommandOption(interaction, "message");
    } else if (commandName === "embed") {
        content = readCommandOption(interaction, "content");
    }

    if (!content) return null;
    if (/@(?:everyone|here)\b/i.test(content)) return "everyone";

    const roleIds = [...content.matchAll(/<@&(\d{17,22})>/g)].map(match => match[1]);
    for (const roleId of roleIds) {
        const role = interaction?.guild?.roles?.cache?.get?.(roleId);
        if (role?.mentionable !== true) return "role";
    }

    return null;
}

async function requireElevatedMentionPermission(interaction, permissionTarget, actor) {
    if (!getElevatedMentionRequirement(interaction)) return true;
    if (hasPermission(permissionTarget, "MentionEveryone")) return true;

    const content = actor === "bot"
        ? `> ${config.emojis?.error || "❌"} บอทไม่มีสิทธิ์ Mention @everyone, @here หรือยศที่ไม่ได้เปิดให้ Mention`
        : `> ${config.emojis?.no_entry || "⛔"} คุณไม่มีสิทธิ์ Mention @everyone, @here หรือยศที่ไม่ได้เปิดให้ Mention`;
    await safeReply(interaction, { content, flags: MessageFlags.Ephemeral });
    return false;
}

async function requireMemberPermission(interaction, permissions, content, options = {}) {
    if (!hasPermission(interaction.member, permissions, options.mode)) {
        await safeReply(interaction, { content, flags: MessageFlags.Ephemeral });
        return false;
    }
    return requireElevatedMentionPermission(interaction, interaction.member, "member");
}

async function requireBotPermission(interaction, permissions, content, channel = null, options = {}) {
    const botMember = interaction.guild?.members?.me;
    const permissionTarget = channel && botMember?.permissionsIn
        ? botMember.permissionsIn(channel)
        : botMember;

    if (!hasPermission(permissionTarget, permissions, options.mode)) {
        await safeReply(interaction, { content, flags: MessageFlags.Ephemeral });
        return false;
    }
    return requireElevatedMentionPermission(interaction, permissionTarget, "bot");
}

function checkRoleHierarchy({ interaction, target, client, config }) {
    if (!target) {
        return { ok: false, content: `> ${config?.emojis?.no_entry || "⛔"} ไม่พบเป้าหมาย!` };
    }

    if (target.id === interaction.user.id) {
        return { ok: false, content: `> ${config?.emojis?.warning || "⚠️"} คุณไม่สามารถทำโทษตัวเองได้!` };
    }

    if (target.id === client.user.id) {
        return { ok: false, content: `> ${config?.emojis?.warning || "⚠️"} คุณไม่สามารถทำโทษบอทระบบได้!` };
    }

    if (target.id === interaction.guild.ownerId) {
        return { ok: false, content: `> ${config?.emojis?.no_entry || "⛔"} ไม่สามารถทำโทษเจ้าของเซิร์ฟเวอร์ได้!` };
    }

    if (
        target.roles.highest.position >= interaction.member.roles.highest.position &&
        interaction.user.id !== interaction.guild.ownerId
    ) {
        return { ok: false, content: `> ${config?.emojis?.no_entry || "⛔"} คุณไม่สามารถทำโทษผู้ที่มียศสูงกว่าหรือเท่ากับคุณได้!` };
    }

    if (target.roles.highest.position >= interaction.guild.members.me.roles.highest.position) {
        return { ok: false, content: `> ${config?.emojis?.error || "❌"} ยศของบอทต่ำกว่าเป้าหมาย ไม่สามารถทำโทษได้!` };
    }

    return { ok: true };
}

function sanitizeUserMessage(msg, options = {}) {
    if (!msg || typeof msg !== "string") return "";

    const maxLength = Math.max(1, Number(options.maxLength) || 1000);
    const bounded = msg.slice(0, maxLength);
    if (!bounded.trim()) return "";

    // Admin-authored /say and /embed content must remain unchanged. Risky-link
    // filtering is still available for any future untrusted-input caller that
    // explicitly opts in.
    if (options.filterRiskyLinks !== true) return bounded;

    const blockedReplacement = options.blockedReplacement || "[ลิงก์ถูกบล็อก]";
    let clean = bounded;
    for (const pattern of BLOCKED_MESSAGE_PATTERNS) {
        clean = clean.replace(pattern, blockedReplacement);
    }
    return clean.trim();
}

function markCommandAccepted(interaction) {
    if (interaction?.isCommand?.()) {
        interaction.__commandAccepted = true;
        interaction.__onCommandAccepted?.();
    }
    return true;
}

function isVoicePanelControl(customId, ids, prefixes) {
    if (typeof customId !== "string") return false;
    return [
        ids.BTN_START,
        ids.BTN_STATUS,
        ids.BTN_STOP_ALL
    ].includes(customId) ||
        customId.startsWith(prefixes.STATUS_STOP) ||
        customId.startsWith(prefixes.STATUS_RECONNECT) ||
        customId.startsWith(prefixes.STATUS_PAGE);
}

/**
 * Returns true when Discord rejected an interaction because its 3-second ack token expired (10062).
 */
function isExpiredInteractionError(err) {
    if (!err) return false;
    const code = Number(err?.code ?? err?.rawError?.code);
    if (code === 10062) return true;
    return /Unknown interaction/i.test(String(err?.message || ""));
}

/**
 * Builds the webhook event payload for interaction failures, routing 10062 expirations to LOG.
 */
function buildInteractionFailureWebhookEvent({
    err,
    interaction,
    targetLabel,
    targetFieldName = "คำสั่ง / ID",
    errorCode,
    title,
    expiredCode,
    expiredTitle,
    dedupePrefix,
    action,
    extraContext = {}
}) {
    const expired = isExpiredInteractionError(err);
    const context = {
        [targetFieldName]: targetLabel,
        "ผู้ใช้งาน": interaction?.user?.tag || interaction?.user?.id || "unknown",
        "เซิร์ฟเวอร์": interaction?.guild?.name || interaction?.guildId || "DM",
        "รหัส": String(err?.code ?? err?.rawError?.code ?? (err?.name || "command_error")),
        ...extraContext
    };

    if (expired) {
        return {
            expired: true,
            payload: {
                target: "LOG",
                severity: "WARNING",
                category: "COMMAND",
                code: expiredCode,
                title: expiredTitle,
                description: "Discord Interaction หมดอายุเกิน 3 วินาทีก่อนระบบตอบรับ (มักเกิดระหว่าง Gateway กำลังเชื่อมต่อใหม่หรือโหลดสูง)",
                context,
                dedupeKey: `${dedupePrefix}-expired:${targetLabel}`,
                dedupeMs: 5 * 60 * 1000
            }
        };
    }

    return {
        expired: false,
        payload: {
            target: "ALERT",
            severity: "ERROR",
            category: "COMMAND",
            code: errorCode,
            state: "OPEN",
            title,
            description: `\`\`\`\n${err?.message || "unknown"}\n\`\`\``,
            ...(action ? { action } : {}),
            context,
            dedupeKey: `${dedupePrefix}-err:${targetLabel}:${err?.message || ""}`,
            dedupeMs: 2 * 60 * 1000
        }
    };
}

module.exports = {
    BLOCKED_MESSAGE_PATTERNS,
    hasPermission,
    requireMemberPermission,
    requireBotPermission,
    requireElevatedMentionPermission,
    getElevatedMentionRequirement,
    checkRoleHierarchy,
    safeReply,
    safeDefer,
    markCommandAccepted,
    sanitizeUserMessage,
    isVoicePanelControl,
    isExpiredInteractionError,
    buildInteractionFailureWebhookEvent
};
