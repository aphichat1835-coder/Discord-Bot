"use strict";

const { MessageFlags } = require("discord.js");
const emoji = require("../ui/emojis");
const { getMode } = require("../modes/modeRegistry");
const { buildPanelPayload, editMessageWithBannerPayload } = require("../ui/panelBuilder");
const { CUSTOM_IDS } = require("../ui/modals");
const { validateGuildTargets, getLiveTargetMemberIds } = require("../services/preflightService");
const { countEligibleCandidates } = require("../services/candidateQueryService");
const joinCampaignService = require("../services/joinCampaignService");
const database = require("../../../../database/index");

const channelSetupLocks = new Map();

async function withChannelSetupLock(channelId, fn) {
    const key = String(channelId || "default");
    const previous = channelSetupLocks.get(key) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const current = previous.catch(() => {}).then(() => gate);
    channelSetupLocks.set(key, current);
    await previous.catch(() => {});
    try {
        return await fn();
    } finally {
        release();
        if (channelSetupLocks.get(key) === current) {
            channelSetupLocks.delete(key);
        }
    }
}

function panelMatchesConfig(storedPanel, expectedPanel) {
    if (!storedPanel || !expectedPanel) return false;
    return storedPanel.messageId === expectedPanel.messageId
        && storedPanel.mode === expectedPanel.mode
        && (storedPanel.targetGuildId || null) === (expectedPanel.targetGuildId || null)
        && (storedPanel.sourceGuildId || null) === (expectedPanel.sourceGuildId || null);
}

async function _syncPanelMessage({ client, channelId, messageId, mode, panelState, readyCount, validation, repository = null }) {
    if (!messageId) return;
    try {
        const channel = await client.channels.fetch(channelId).catch(() => null);
        if (!channel) return;
        const message = await channel.messages.fetch(messageId).catch(() => null);
        if (!message) return;
        const buildSetupPayload = bannerOpts => buildPanelPayload({
            mode,
            panelState,
            readyCount,
            liveJob: null,
            sourceGuildName: validation.sourceGuildName,
            targetGuildName: validation.targetGuildName,
            ...bannerOpts
        });
        await editMessageWithBannerPayload(message, buildSetupPayload, true, {
            beforeRetry: repository ? () => {
                const latest = repository.findPanelByChannelId(channelId);
                return panelMatchesConfig(latest, panelState) ? buildSetupPayload : null;
            } : null
        }).catch(() => {});
    } catch (editErr) {
        console.warn("[JoinCampaign] Failed to update panel message on modal submit:", editErr.message);
    }
}

async function _handleSetupModalSubmit(interaction, client, repository) {
    const modeId = interaction.customId.slice(CUSTOM_IDS.MODAL_SETUP_PREFIX.length);
    const mode = getMode(modeId);

    const targetGuildId = interaction.fields.getTextInputValue(CUSTOM_IDS.FIELD_TARGET)?.trim();
    let sourceGuildId = null;

    if (mode.requiresSource) {
        try {
            sourceGuildId = interaction.fields.getTextInputValue(CUSTOM_IDS.FIELD_SOURCE)?.trim();
        } catch (_) {}
    }

    const baseConfig = { targetGuildId, sourceGuildId };

    // Defer ephemeral reply while verifying guilds and calculating candidates
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const validation = await validateGuildTargets({ client, mode, baseConfig });
    if (!validation.ok) {
        return interaction.editReply({
            content: `> ${emoji.error} **ไม่สามารถตั้งค่าได้:** ${validation.error}`
        });
    }

    // Live Target Membership Check (Fail-closed)
    let readyCount;
    try {
        const targetMemberIds = await getLiveTargetMemberIds(validation.targetGuild);
        readyCount = await countEligibleCandidates({
            mode,
            baseConfig,
            targetMemberIds
        });
    } catch (err) {
        return interaction.editReply({
            content: `> ${emoji.error} **ไม่สามารถตรวจสอบจำนวนสมาชิกที่พร้อมดึงได้:** ${err.message || "เกิดข้อผิดพลาดในการตรวจสอบฐานข้อมูล กรุณาลองใหม่อีกครั้งครับ"}`
        });
    }

    await withChannelSetupLock(interaction.channelId, async () => {
        // Prefer the channel's current active panel in SQLite so a stale originating modal cannot re-save a deleted message
        const existingPanel = repository.findPanelByChannelId(interaction.channelId);
        const messageId = existingPanel?.messageId || interaction.message?.id;

        const updatedPanelState = {
            messageId,
            channelId: interaction.channelId,
            guildId: interaction.guildId,
            mode: mode.id,
            sourceGuildId,
            targetGuildId,
            lastReadyCount: readyCount,
            lastStatusSummary: null
        };

        if (messageId) {
            repository.savePanel(updatedPanelState);
            await _syncPanelMessage({
                client,
                channelId: interaction.channelId,
                messageId,
                mode,
                panelState: updatedPanelState,
                readyCount,
                validation,
                repository
            });
        }
    });

    return interaction.editReply({
        content: `> ${emoji.success} บันทึกการตั้งค่าเรียบร้อยแล้ว: ปลายทาง **${validation.targetGuildName}** (มีสมาชิกพร้อมดึงเข้า: **${Number(readyCount).toLocaleString("th-TH")}** คน)`
    });
}

async function _handleStartModalSubmit(interaction, client, repository) {
    const amountRaw = interaction.fields.getTextInputValue(CUSTOM_IDS.FIELD_AMOUNT)?.trim();
    const webhookUrl = interaction.fields.getTextInputValue(CUSTOM_IDS.FIELD_WEBHOOK)?.trim();

    const panel = repository.findPanelByChannelId(interaction.channelId);
    if (!panel?.targetGuildId) {
        return interaction.reply({
            content: `> ${emoji.alert} กรุณาเลือกรูปแบบจากเมนูด้านล่างเพื่อกำหนดเซิร์ฟเวอร์ก่อนเริ่มนะครับ`,
            flags: MessageFlags.Ephemeral
        });
    }

    const mode = getMode(panel.mode);

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const stageResult = await joinCampaignService.stageCampaign({
        client,
        repository,
        mode,
        baseConfig: {
            targetGuildId: panel.targetGuildId,
            sourceGuildId: panel.sourceGuildId
        },
        requestedAmount: amountRaw || null,
        webhookUrl: webhookUrl || null,
        startedByUserId: interaction.user.id,
        guildId: panel.guildId || interaction.guildId || null,
        channelId: interaction.channelId
    });

    if (!stageResult.ok) {
        return interaction.editReply({
            content: `> ${emoji.error} **ไม่สามารถเตรียมงานได้:** ${stageResult.error}`
        });
    }

    return interaction.editReply(stageResult.payload);
}

async function handleModalSubmit(interaction, client) {
    const repository = database.repositories.joinCampaign;
    const { customId } = interaction;

    // 1. Phase 1 Base Setup Modal Submission
    if (customId.startsWith(CUSTOM_IDS.MODAL_SETUP_PREFIX)) {
        return _handleSetupModalSubmit(interaction, client, repository);
    }

    // 2. Phase 2 Start Execution Modal Submission
    if (customId === CUSTOM_IDS.MODAL_START) {
        return _handleStartModalSubmit(interaction, client, repository);
    }
}

module.exports = {
    handleModalSubmit,
    _test: {
        _syncPanelMessage
    }
};
