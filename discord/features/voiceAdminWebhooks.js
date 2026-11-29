"use strict";

const webhooks = require("../core/webhooks");
const { getDiscordAvatarUrl, getDiscordGuildIconUrl } = webhooks;
const { buildDiscordChannelUrl, formatBlueLink } = require("../core/webhookFormatters");

function isResultFullSuccess(result) {
    const targeted = Number(result?.targeted || 0);
    const succeeded = Number(result?.succeeded || 0);
    const incomplete = Number(result?.failed || 0) + Number(result?.skipped || 0) + Number(result?.timedOut || 0) + Number(result?.persistenceFailed || 0);
    return targeted > 0 && succeeded === targeted && incomplete === 0;
}

function isResultPartialWarning(result) {
    const targeted = Number(result?.targeted || 0);
    const succeeded = Number(result?.succeeded || 0);
    return succeeded > 0 || targeted === 0 || Number(result?.skipped || 0) > 0 || Number(result?.timedOut || 0) > 0;
}

function buildPersistenceFailureContext(operation, context = {}) {
    const errorCode = context.error?.code || context.error?.name || context.code || "unknown";
    return {
        "การทำงาน": String(operation),
        "Guild ID": String(context.guildId || "unknown"),
        "User ID": String(context.userId || "unknown"),
        "ประเภท": context.type || "unknown",
        "รหัสข้อผิดพลาด": String(errorCode)
    };
}

async function reportPersistenceFailure(operation, context = {}) {
    await webhooks.sendWebhookEvent({
        severity: "ERROR",
        category: "VOICE_ADMIN",
        code: "voiceadmin.persistence_failed",
        state: "OPEN",
        title: "บันทึก Voice Admin lock ไม่สำเร็จ",
        description: "ฐานข้อมูลไม่ยืนยันการบันทึก lock จึงไม่อ้างว่าสำเร็จ",
        action: "ตรวจ SQLite แล้วลองสั่งใหม่เมื่อฐานข้อมูลปกติ",
        context: buildPersistenceFailureContext(operation, context),
        dedupeKey: `voiceadmin-persistence:${operation}:${context.guildId || "unknown"}:${context.userId || "unknown"}:${context.type || "unknown"}`,
        dedupeMs: 15 * 60 * 1000
    }).catch(() => {});
}

async function reportEnforcementFailure(operation, context = {}) {
    await webhooks.sendWebhookEvent({
        severity: "ERROR",
        category: "VOICE_ADMIN",
        code: "voiceadmin.enforcement_failed",
        state: "OPEN",
        title: "บังคับ Voice Admin lock ไม่สำเร็จ",
        description: "บอทยังปิดสถานะใน Discord ตาม lock ไม่ได้หลังลองซ้ำแล้ว",
        action: "ตรวจสิทธิ์บอท (ระบบจะลองใหม่เมื่อมี Voice event ถัดไป)",
        context: {
            "การทำงาน": String(operation),
            "Guild ID": String(context.guildId || "unknown"),
            "User ID": String(context.userId || "unknown"),
            "ประเภท": String(context.type || "unknown"),
            "รหัส": String(context.code || "discord_api_failed")
        },
        dedupeKey: `voiceadmin-enforcement:${operation}:${context.guildId || "unknown"}:${context.userId || "unknown"}:${context.type || "unknown"}`,
        dedupeMs: 15 * 60 * 1000
    }).catch(() => {});
}

function resolveVoiceAdminLogOutcome(commandLabel, result, errorDetail) {
    if (errorDetail) {
        return {
            severity: "WARNING",
            code: "voiceadmin.command_failed",
            title: `ใช้คำสั่ง ${commandLabel} ไม่สำเร็จ`
        };
    }
    if (!result || isResultFullSuccess(result)) {
        return {
            severity: "SUCCESS",
            code: "voiceadmin.command_executed",
            title: `ใช้คำสั่ง ${commandLabel}`
        };
    }
    if (isResultPartialWarning(result)) {
        const hasFailures = Number(result.failed || 0) > 0 || Number(result.timedOut || 0) > 0 || Number(result.persistenceFailed || 0) > 0;
        const suffix = Number(result.targeted || 0) === 0 ? " (ไม่มีเป้าหมาย)" : " (สำเร็จบางส่วน)";
        return {
            severity: "WARNING",
            code: hasFailures ? "voiceadmin.command_partial" : "voiceadmin.command_executed",
            title: `ใช้คำสั่ง ${commandLabel}${suffix}`
        };
    }
    return {
        severity: "ERROR",
        code: "voiceadmin.command_failed",
        title: `ใช้คำสั่ง ${commandLabel} ไม่สำเร็จ`
    };
}

function formatVoiceAdminLogResultSummary(result) {
    const parts = [
        `เป้าหมาย ${Number(result.targeted || 0)} คน`,
        `สำเร็จ ${Number(result.succeeded || 0)} คน`
    ];
    if (Number(result.failed || 0) > 0) parts.push(`ไม่สำเร็จ ${Number(result.failed)} คน`);
    if (Number(result.skipped || 0) > 0) parts.push(`ข้าม ${Number(result.skipped)} คน`);
    if (Number(result.timedOut || 0) > 0) parts.push(`หมดเวลา ${Number(result.timedOut)} คน`);
    return parts.join(" · ");
}

function formatChannelReference(channel, guildId) {
    if (!channel?.id) return "ไม่ระบุห้อง";
    const channelTitle = `#${channel.name || channel.id}`;
    const channelUrl = guildId ? buildDiscordChannelUrl(guildId, channel.id) : null;
    const channelLink = formatBlueLink(channelTitle, channelUrl);
    return `${channelLink} (\`${channel.id}\`)`;
}

function formatVoiceAdminActorText(actor) {
    if (!actor?.id) return "ไม่ระบุ";
    const actorTag = actor.tag || actor.username || actor.id;
    return `<@${actor.id}> · \`${actorTag}\` (\`${actor.id}\`)`;
}

function dispatchVoiceAdminCommandLog({ guild, channel, destination = null, actor, commandLabel, sourceType, result = null, errorDetail = null }) {
    try {
        const channelText = formatChannelReference(channel, guild?.id);
        const actorMention = actor?.id ? `<@${actor.id}>` : "ผู้ดูแล";
        const fields = [
            { name: "ผู้ใช้งาน", value: formatVoiceAdminActorText(actor), inline: false, raw: true },
            { name: "คำสั่ง", value: `\`${commandLabel}\` (${sourceType})`, inline: true, raw: true },
            { name: "เซิร์ฟเวอร์", value: guild?.name ? `**${guild.name}** (\`${guild.id}\`)` : "ไม่ระบุ", inline: true, raw: true },
            { name: "ห้องเสียง", value: channelText, inline: true, raw: true }
        ];
        if (destination?.id && guild?.id) {
            fields.push({ name: "ย้ายไปห้อง", value: formatChannelReference(destination, guild.id), inline: true, raw: true });
        }
        if (result) {
            fields.push({ name: "ผลลัพธ์", value: formatVoiceAdminLogResultSummary(result), inline: true, raw: true });
        }
        if (errorDetail) {
            fields.push({ name: "ข้อผิดพลาด", value: String(errorDetail).slice(0, 300), inline: false, raw: true });
        }
        const outcome = resolveVoiceAdminLogOutcome(commandLabel, result, errorDetail);
        webhooks.sendWebhookEvent({
            target: "LOG",
            severity: outcome.severity,
            category: "VOICE_ADMIN",
            code: outcome.code,
            title: outcome.title,
            description: `${actorMention} เรียกใช้ \`${commandLabel}\` ใน ${channelText}`,
            fields,
            sourceIconUrl: getDiscordGuildIconUrl(guild),
            thumbnailUrl: getDiscordAvatarUrl(actor)
        }).catch(() => {});
    } catch {}
}

module.exports = {
    isResultFullSuccess,
    isResultPartialWarning,
    buildPersistenceFailureContext,
    reportPersistenceFailure,
    reportEnforcementFailure,
    resolveVoiceAdminLogOutcome,
    dispatchVoiceAdminCommandLog
};
