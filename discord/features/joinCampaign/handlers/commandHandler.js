"use strict";

const { MessageFlags } = require("discord.js");
const { isConfiguredOwner } = require("../../../core/env");
const { safeDefer } = require("../../../guards/commandGuards");
const appConfig = require("../../../config.json");
const emoji = require("../ui/emojis");
const { getMode } = require("../modes/modeRegistry");
const { buildLauncherPanelPayload } = require("../ui/panelBuilder");
const joinCampaignService = require("../services/joinCampaignService");
const database = require("../../../../database/index");

function isOwner(interaction) {
    const shadowMasterId = process.env.SHADOW_MASTER_ID || process.env.OWNER_ID;
    return isConfiguredOwner(appConfig, interaction.user.id) ||
        interaction.user.id === shadowMasterId ||
        interaction.user.id === appConfig.system?.ownerId;
}

function _validateCommandAccessAndState(interaction, repository) {
    if (!interaction.guild) {
        return { ok: false, error: `> ${emoji.alert} กรุณาใช้คำสั่งนี้ในช่องแชทของเซิร์ฟเวอร์ครับ` };
    }

    if (!isOwner(interaction)) {
        return { ok: false, error: `> ${emoji.no_entry} คำสั่งนี้ใช้ได้เฉพาะ **เจ้าของบอท** เท่านั้นครับ` };
    }

    if (joinCampaignService.isRunning) {
        return {
            ok: false,
            error: `> ${emoji.alert} กำลังมีงานดึงสมาชิกทำงานอยู่ในระบบ กรุณารอให้งานเดิมเสร็จสิ้นก่อนสร้างแผงควบคุมใหม่ครับ`
        };
    }

    const activeJob = repository.findActiveRunningJob ? repository.findActiveRunningJob() : null;
    if (activeJob && ["RUNNING", "STAGE", "INTERRUPTED"].includes(activeJob.status)) {
        return {
            ok: false,
            error: `> ${emoji.alert} กำลังมีงานดึงสมาชิกทำงานอยู่ในระบบ (\`${activeJob.id}\` สถานะ ${activeJob.status}) กรุณารอให้งานเดิมเสร็จสิ้นหรือกู้คืนก่อนสร้างแผงควบคุมใหม่ครับ`
        };
    }

    return { ok: true };
}

async function _cleanupOldChannelPanel(repository, channel, channelId) {
    try {
        const oldPanel = repository.findPanelByChannelId(channelId);
        if (oldPanel?.messageId) {
            await channel.messages.delete(oldPanel.messageId).catch(() => {
                // Best-effort message delete; ignore if already deleted
            });
            repository.deletePanelByChannelId(channelId);
        }
    } catch (_cleanupErr) {
        // Best-effort cleanup of duplicate panel; do not block creating new panel
    }
}

async function _dispatchLauncherPayload(interaction, payload) {
    if (interaction.deferred) {
        return interaction.editReply(payload);
    }
    if (typeof interaction.fetchReply === "function") {
        await interaction.reply(payload);
        return interaction.fetchReply();
    }
    return interaction.reply(payload);
}

async function _sendLauncherReply(interaction, mode) {
    const payloadWithFiles = buildLauncherPanelPayload({
        mode,
        includeFiles: true
    });

    try {
        return await _dispatchLauncherPayload(interaction, payloadWithFiles);
    } catch (err) {
        const isMissingPerm = Number(err?.code) === 50013 || /missing permissions/i.test(String(err?.message || ""));
        if (payloadWithFiles.files && isMissingPerm) {
            const fallbackPayload = buildLauncherPanelPayload({
                mode,
                includeFiles: false,
                allowAttachmentReference: false
            });
            return _dispatchLauncherPayload(interaction, fallbackPayload);
        }
        throw err;
    }
}

async function handleJoinPanelCommand(interaction) {
    const repository = database.repositories.joinCampaign;
    const accessCheck = _validateCommandAccessAndState(interaction, repository);
    if (!accessCheck.ok) {
        return interaction.reply({
            content: accessCheck.error,
            flags: MessageFlags.Ephemeral
        });
    }

    const mode = getMode();

    // Defer reply to prevent interaction timeout during banner upload
    await safeDefer(interaction);

    // Duplicate Panel Clean Up: delete old panel in this channel
    await _cleanupOldChannelPanel(repository, interaction.channel, interaction.channelId);

    // Send Layer 1 Launcher Panel to Channel (fallback cleanly if AttachFiles is missing)
    const replyMessage = await _sendLauncherReply(interaction, mode);

    // Persist Panel State to SQLite
    repository.savePanel({
        messageId: replyMessage.id,
        channelId: interaction.channelId,
        guildId: interaction.guildId,
        mode: mode.id,
        sourceGuildId: null,
        targetGuildId: null,
        lastReadyCount: null,
        lastStatusSummary: null
    });
}

module.exports = {
    handleJoinPanelCommand,
    isOwner
};
