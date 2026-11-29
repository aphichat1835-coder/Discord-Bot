// NOTE: Do not remove finally blocks — they unlock race condition guards.
// NOTE: Do not simplify the permission check chain — each check serves a distinct purpose.

const { MessageFlags, PermissionFlagsBits } = require("discord.js");
const config = require("../config.json");
const sessionManager = require("../voiceWorker/sessionManager");
const {
    requireMemberPermission,
    requireBotPermission,
    safeDefer,
    markCommandAccepted
} = require("../guards/commandGuards");
const { handleModerationCommand } = require("./moderationWorkflow");

const { MessageEmbed } = require("../core/discordBuilders");
const { sendWebhookEvent, getDiscordGuildIconUrl } = require("../core/webhooks");

// Race Condition Guards
const activeClearChannels = new Set();
const BULK_DELETE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const BULK_DELETE_SAFETY_MS = 60 * 1000;
const PARALLEL_BATCH_SIZE = 5;
const BATCH_DELAY_MS = 250;
const CLEAR_MAX_DURATION_MS = 13 * 60 * 1000;

// ════════════════════════════════════════════════════════════════════════════
//  🛡️  MAIN HANDLER
// ════════════════════════════════════════════════════════════════════════════
async function handle(interaction, client) {
    const cmd = interaction.commandName;

    if (cmd === "clear")        return handleClear(interaction);
    if (["ban", "kick", "timeout"].includes(cmd)) return handleModerationCommand(interaction, client);
}

// ════════════════════════════════════════════════════════════════════════════
//  CLEAR
// ════════════════════════════════════════════════════════════════════════════
function isBulkDeletableMessage(message, now = Date.now()) {
    const createdAt = Number(message?.createdTimestamp || 0);
    return createdAt > 0 && now - createdAt < BULK_DELETE_MAX_AGE_MS - BULK_DELETE_SAFETY_MS;
}

function hasReachedClearDeadline(deadlineMs) {
    return Number.isFinite(deadlineMs) && Date.now() >= deadlineMs;
}

function isExpiredInteractionTokenError(err) {
    const code = Number(err?.code);
    if (code === 50027 || code === 10062) return true;
    return /Invalid Webhook Token|Unknown interaction/i.test(String(err?.message || ""));
}

async function safeClearEditReply(interaction, payload) {
    try {
        return await interaction.editReply(payload);
    } catch (err) {
        if (isExpiredInteractionTokenError(err)) {
            console.warn(`[CLEAR] ⚠️ Interaction webhook token expired before editReply could finish (code=${err?.code || "unknown"}).`);
            return null;
        }
        throw err;
    }
}

async function _deleteChunkAndCount(chunk) {
    const results = await Promise.allSettled(chunk.map(msg => msg.delete()));
    let deleted = 0;
    let failed = 0;
    for (const res of results) {
        if (res.status === "fulfilled") deleted++;
        else failed++;
    }
    return { deleted, failed };
}

async function deleteMessagesIndividually(messages, options = {}) {
    const batchSize = Math.max(1, Number(options.batchSize) || PARALLEL_BATCH_SIZE);
    const defaultDelay = process.env.NODE_ENV === "test" ? 0 : BATCH_DELAY_MS;
    const delayMs = typeof options.delayMs === "number" ? options.delayMs : defaultDelay;
    const deadlineMs = options.deadlineMs;

    let deleted = 0;
    let failed = 0;
    let timedOut = false;

    for (let i = 0; i < messages.length; i += batchSize) {
        if (hasReachedClearDeadline(deadlineMs)) {
            timedOut = true;
            break;
        }
        const chunkCounts = await _deleteChunkAndCount(messages.slice(i, i + batchSize));
        deleted += chunkCounts.deleted;
        failed += chunkCounts.failed;
        if (i + batchSize >= messages.length || delayMs <= 0) continue;
        if (hasReachedClearDeadline(deadlineMs)) {
            timedOut = true;
            break;
        }
        await new Promise(r => setTimeout(r, delayMs));
    }
    return { deleted, failed, timedOut };
}

async function executeBatchDeletion(channel, messages, now, options = {}) {
    if (hasReachedClearDeadline(options?.deadlineMs)) {
        return {
            batchBulkDeleted: 0,
            individualResult: { deleted: 0, failed: 0, timedOut: true },
            recentCount: 0,
            timedOut: true
        };
    }

    const recent = messages.filter(message => isBulkDeletableMessage(message, now));
    const historical = messages.filter(message => !isBulkDeletableMessage(message, now));
    const bulkDeletedIds = new Set();
    let batchBulkDeleted = 0;

    if (recent.length >= 2) {
        try {
            const deleted = await channel.bulkDelete(recent, true);
            batchBulkDeleted = Number(deleted?.size || 0);
            for (const id of deleted?.keys?.() || []) bulkDeletedIds.add(String(id));
        } catch {
            // Fall through to parallel deletion
        }
    }

    const remainingRecent = recent.filter(message => !bulkDeletedIds.has(String(message.id)));
    const toDeleteIndividually = [...remainingRecent, ...historical];
    const individualResult = toDeleteIndividually.length > 0
        ? await deleteMessagesIndividually(toDeleteIndividually, options)
        : { deleted: 0, failed: 0, timedOut: false };

    return {
        batchBulkDeleted,
        individualResult,
        recentCount: recent.length,
        timedOut: Boolean(individualResult.timedOut)
    };
}

async function fetchMessageBatch(channel, remaining, lastMessageId) {
    const fetchLimit = Math.min(remaining, 100);
    const fetchOptions = { limit: fetchLimit };
    if (lastMessageId) {
        fetchOptions.before = lastMessageId;
    }

    const fetched = await channel.messages.fetch(fetchOptions);
    if (!fetched) return [];

    return Array.from(fetched.values ? fetched.values() : fetched);
}

function resolveNextDeletionCursor(messages, individualResult, batchBulkDeleted, recentCount) {
    if (individualResult.failed > 0 || batchBulkDeleted < recentCount) {
        return messages.at(-1)?.id || null;
    }
    return null;
}

function applyBatchDeletionStats(stats, batchResult) {
    const { batchBulkDeleted, individualResult, messagesLength } = batchResult;
    stats.totalFetched += messagesLength;
    stats.totalBulkDeleted += batchBulkDeleted;
    stats.totalIndividualDeleted += individualResult.deleted;
    stats.totalFailed += individualResult.failed;
}

function _resolveClearDeadlineMs(options) {
    if (typeof options.maxDurationMs === "number" && options.maxDurationMs > 0) {
        return Date.now() + options.maxDurationMs;
    }
    return options.deadlineMs;
}

function _processedClearCount(stats) {
    return stats.totalBulkDeleted + stats.totalIndividualDeleted + stats.totalFailed;
}

async function deleteChannelMessages(channel, amount, now = Date.now(), options = {}) {
    const stats = {
        totalBulkDeleted: 0,
        totalIndividualDeleted: 0,
        totalFetched: 0,
        totalFailed: 0
    };
    const deadlineMs = _resolveClearDeadlineMs(options);
    const batchOptions = Number.isFinite(deadlineMs) ? { ...options, deadlineMs } : options;
    let lastMessageId = null;
    let timedOut = false;

    while (_processedClearCount(stats) < amount) {
        if (hasReachedClearDeadline(deadlineMs)) {
            timedOut = true;
            break;
        }
        const messages = await fetchMessageBatch(channel, amount - _processedClearCount(stats), lastMessageId);
        if (messages.length === 0) break;
        if (hasReachedClearDeadline(deadlineMs)) {
            timedOut = true;
            break;
        }

        const { batchBulkDeleted, individualResult, recentCount, timedOut: batchTimedOut } =
            await executeBatchDeletion(channel, messages, now, batchOptions);
        applyBatchDeletionStats(stats, { batchBulkDeleted, individualResult, messagesLength: messages.length });

        if (batchTimedOut) {
            timedOut = true;
            break;
        }
        if (batchBulkDeleted === 0 && individualResult.deleted === 0) break;
        lastMessageId = resolveNextDeletionCursor(messages, individualResult, batchBulkDeleted, recentCount);
    }

    return {
        requested: amount,
        fetched: stats.totalFetched,
        bulkDeleted: stats.totalBulkDeleted,
        individualDeleted: stats.totalIndividualDeleted,
        deleted: stats.totalBulkDeleted + stats.totalIndividualDeleted,
        failed: stats.totalFailed,
        ...(timedOut ? { timedOut: true } : {})
    };
}

function buildClearLoadingEmbed(interaction, amt) {
    return new MessageEmbed()
        .setColor(config.system?.themeColors?.info || "#5865F2")
        .setDescription(`> ${config.emojis?.loading || "⏳"} กำลังลบ ${amt.toLocaleString()} ข้อความ...`);
}

function appendClearTimeoutField(embed, result) {
    if (result.timedOut) {
        embed.addFields([
            { name: `${config.emojis?.loading || "⏳"} หยุดตามกรอบเวลา`, value: "ถึงขีดจำกัดเวลาคำสั่ง (13 นาที) เพื่อป้องกัน token หมดอายุ สามารถสั่ง `/clear` ต่อได้", inline: false }
        ]);
    }
    return embed;
}

function buildClearResultEmbed(interaction, result) {
    if (result.deleted === 0) {
        let description;
        if (result.fetched === 0) {
            description = result.timedOut
                ? "> ถึงขีดจำกัดเวลาคำสั่ง (13 นาที) ก่อนเริ่มลบข้อความ"
                : "> ไม่พบข้อความให้ลบในช่องนี้";
        } else {
            description = `> ไม่สามารถลบข้อความในช่องนี้ได้ (${result.failed.toLocaleString()} ข้อความ)`;
        }
        const emptyEmbed = new MessageEmbed()
            .setColor(config.system?.themeColors?.warning || "#FEE75C")
            .setTitle(`${config.emojis?.warning || "⚠️"} ลบข้อความไม่สำเร็จ`)
            .setDescription(description);
        return appendClearTimeoutField(emptyEmbed, result);
    }

    const embed = new MessageEmbed()
        .setColor(config.system?.themeColors?.success || "#57F287")
        .setTitle(`${config.emojis?.success || "✅"} ลบข้อความเรียบร้อย`)
        .setDescription(`> ลบข้อความใน <#${interaction.channel.id}> ไป **${result.deleted.toLocaleString()}** ข้อความ`);

    if (result.failed > 0) {
        embed.addFields([
            { name: `${config.emojis?.warning || "⚠️"} ลบไม่ได้`, value: `\`${result.failed.toLocaleString()}\` ข้อความ`, inline: true }
        ]);
    }

    return appendClearTimeoutField(embed, result);
}

function buildClearErrorEmbed(e) {
    let errorMsg = "กรุณาลองใหม่อีกครั้ง";
    if (e.code === 50013) {
        errorMsg = "บอทไม่มีสิทธิ์ลบข้อความในช่องนี้";
    } else if (e.code === 10003 || e.code === 50001) {
        errorMsg = "บอทไม่สามารถเข้าถึงช่องหรือประวัติข้อความได้";
    }
    return new MessageEmbed()
        .setColor(config.system?.themeColors?.error || "#ED4245")
        .setTitle(`${config.emojis?.error || "❌"} ลบข้อความไม่สำเร็จ`)
        .setDescription(`> ${errorMsg}`);
}

async function _validateClearRequest(interaction) {
    if (!await requireMemberPermission(interaction, PermissionFlagsBits.Administrator, `> ${config.emojis?.no_entry || "⛔"} คำสั่งนี้จำเป็นต้องใช้สิทธิ์ผู้ดูแลระบบ (Administrator) เท่านั้น`)) return null;
    if (!await requireBotPermission(interaction, [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.ManageMessages], `> ${config.emojis?.error || "❌"} บอทไม่มีสิทธิ์ดูประวัติหรือลบข้อความในช่องนี้`, interaction.channel)) return null;

    const amt = interaction.options.getInteger("amount");
    if (amt < 1 || amt > 1000) {
        const warnEmbed = new MessageEmbed()
            .setColor(config.system?.themeColors?.warning || "#FEE75C")
            .setDescription(`> ${config.emojis?.warning || "⚠️"} กรุณาระบุจำนวน 1-1,000 เท่านั้น`);
        await interaction.reply({ embeds: [warnEmbed], flags: MessageFlags.Ephemeral });
        return null;
    }

    if (activeClearChannels.has(interaction.channel.id)) {
        const busyEmbed = new MessageEmbed()
            .setColor(config.system?.themeColors?.warning || "#FEE75C")
            .setDescription(`> ${config.emojis?.warning || "⚠️"} ห้องนี้กำลังลบข้อความอยู่ กรุณารอให้รอบเดิมเสร็จก่อน`);
        await interaction.reply({
            embeds: [busyEmbed],
            flags: MessageFlags.Ephemeral
        });
        return null;
    }

    return amt;
}

function _sendClearSuccessWebhook(interaction, result) {
    if (result.deleted <= 0) return;
    const failedSuffix = result.failed > 0 ? ` (ลบไม่ได้ ${result.failed})` : "";
    sendWebhookEvent({
        target: "LOG",
        severity: "SUCCESS",
        category: "MODERATION",
        code: "moderation.clear",
        title: "ล้างข้อความในช่องแล้ว",
        description: `ลบข้อความใน <#${interaction.channel.id}> ไปแล้ว **${result.deleted.toLocaleString()}** ข้อความ${failedSuffix}`,
        fields: [
            { name: "ผู้ดำเนินการ", value: `${interaction.user.tag} (\`${interaction.user.id}\`)`, inline: true },
            { name: "เซิร์ฟเวอร์", value: `${interaction.guild.name} (\`${interaction.guild.id}\`)`, inline: true },
            { name: "ห้อง", value: `<#${interaction.channel.id}>`, inline: true }
        ],
        sourceIconUrl: getDiscordGuildIconUrl(interaction.guild)
    }).catch(() => {});
}

function _sendClearFailureWebhook(interaction, e) {
    sendWebhookEvent({
        target: "ALERT",
        severity: "ERROR",
        category: "MODERATION",
        code: "moderation.clear_failed",
        state: "OPEN",
        title: "ลบข้อความด้วย /clear ไม่สำเร็จ",
        description: `\`\`\`\n${e.message || e}\n\`\`\``,
        fields: [
            { name: "เซิร์ฟเวอร์", value: `${interaction.guild?.name || "N/A"} (\`${interaction.guild?.id || "N/A"}\`)`, inline: true },
            { name: "ห้อง", value: `<#${interaction.channel.id}>`, inline: true },
            { name: "รหัส", value: String(e.code || e.name || "unknown"), inline: true }
        ],
        action: "ตรวจสิทธิ์ Manage Messages และ Read Message History",
        sourceIconUrl: getDiscordGuildIconUrl(interaction.guild)
    }).catch(() => {});
}

async function handleClear(interaction) {
    const amt = await _validateClearRequest(interaction);
    if (!amt) return;

    activeClearChannels.add(interaction.channel.id);
    markCommandAccepted(interaction);
    try {
        if (!await safeDefer(interaction, { flags: MessageFlags.Ephemeral })) return null;
        await safeClearEditReply(interaction, { embeds: [buildClearLoadingEmbed(interaction, amt)] }).catch(() => {});
        const result = await deleteChannelMessages(interaction.channel, amt, Date.now(), {
            maxDurationMs: CLEAR_MAX_DURATION_MS
        });
        _sendClearSuccessWebhook(interaction, result);
        return await safeClearEditReply(interaction, { embeds: [buildClearResultEmbed(interaction, result)] });
    } catch (e) {
        _sendClearFailureWebhook(interaction, e);
        return await safeClearEditReply(interaction, { embeds: [buildClearErrorEmbed(e)] });
    } finally {
        activeClearChannels.delete(interaction.channel.id);
    }
}

function getRuntimeDiagnostics() {
    return {
        activeClearChannels: activeClearChannels.size
    };
}

module.exports = {
    handle,
    getRuntimeDiagnostics,
    _test: {
        isBulkDeletableMessage,
        deleteMessagesIndividually,
        deleteChannelMessages,
        buildClearResultEmbed
    }
};
