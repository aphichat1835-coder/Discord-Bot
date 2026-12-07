"use strict";

const { MessageFlags } = require("discord.js");
const emoji = require("../ui/emojis");
const { isOwner } = require("./commandHandler");
const { getMode } = require("../modes/modeRegistry");
const { buildBaseSetupModal, buildStartOptionsModal, CUSTOM_IDS } = require("../ui/modals");
const {
    IDS: PANEL_IDS,
    buildLauncherPanelPayload,
    buildPanelPayload,
    resolveMessageBannerOptions,
    editMessageWithBannerPayload
} = require("../ui/panelBuilder");
const { IDS: CONFIRM_IDS, buildConfirmActionRow } = require("../ui/confirmationBuilder");
const { handleModalSubmit } = require("./modalSubmitHandler");
const joinCampaignService = require("../services/joinCampaignService");
const database = require("../../../../database/index");

const stageConfirmEditQueues = new Map();

function _enqueueStageConfirmEdit(stageId, task) {
    if (!stageId) return task();
    const prev = stageConfirmEditQueues.get(stageId) || Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    const tracked = next.finally(() => {
        if (stageConfirmEditQueues.get(stageId) === tracked) {
            stageConfirmEditQueues.delete(stageId);
        }
    });
    stageConfirmEditQueues.set(stageId, tracked);
    return tracked;
}

function isJoinCampaignInteraction(interaction) {
    const id = interaction.customId || "";
    return id === PANEL_IDS.SELECT_MODE ||
        id === PANEL_IDS.BTN_SETUP ||
        id === PANEL_IDS.BTN_START ||
        id === PANEL_IDS.BTN_RUNNING ||
        id.startsWith(CONFIRM_IDS.BTN_CONFIRM_PREFIX) ||
        id.startsWith(CUSTOM_IDS.MODAL_SETUP_PREFIX) ||
        id === CUSTOM_IDS.MODAL_START;
}

function _inferModeIdFromMessage(message) {
    const rows = message?.components;
    if (!Array.isArray(rows)) return null;
    for (const row of rows) {
        const components = row?.components || row?.data?.components || [];
        for (const comp of components) {
            const customId = comp?.customId || comp?.data?.custom_id;
            if (customId !== PANEL_IDS.SELECT_MODE) continue;
            const options = comp?.options || comp?.data?.options || [];
            const selected = options.find(opt => opt?.default || opt?.data?.default);
            if (selected) {
                return selected.value || selected.data?.value || null;
            }
        }
    }
    return null;
}

async function _replyEphemeralNotice(interaction, content) {
    const payload = { content, flags: MessageFlags.Ephemeral };
    if (interaction.replied || interaction.deferred) {
        if (typeof interaction.followUp === "function") await interaction.followUp(payload);
    } else if (typeof interaction.reply === "function") {
        await interaction.reply(payload);
    }
}

function _isPanelPastLauncherPhase(panel) {
    if (!panel) return false;
    return Boolean(
        panel.targetGuildId ||
        panel.sourceGuildId ||
        panel.activeJobId ||
        panel.lastReadyCount !== null && panel.lastReadyCount !== undefined ||
        panel.lastStatusSummary
    );
}

function _canRestoreLauncherState(repository, interaction, existingPanel, messageId) {
    let latestPanel = existingPanel;
    if (typeof repository?.findPanelByChannelId === "function") {
        try {
            latestPanel = repository.findPanelByChannelId(interaction.channelId);
        } catch {
            return false;
        }
    }
    if (latestPanel?.messageId && messageId && latestPanel.messageId !== messageId) return false;
    if (_isPanelPastLauncherPhase(latestPanel)) return false;
    if ((latestPanel?.mode ?? null) !== (existingPanel?.mode ?? null)) return false;
    return true;
}

async function _restoreLauncherAfterSaveFailure(interaction, repository, existingPanel, messageId) {
    if (!_canRestoreLauncherState(repository, interaction, existingPanel, messageId)) return;

    const fallbackMode = getMode(existingPanel?.mode);
    const bannerOpts = resolveMessageBannerOptions(interaction.message);
    const restorePayload = buildLauncherPanelPayload({
        mode: fallbackMode,
        ...bannerOpts
    });
    if (typeof interaction.editReply === "function") {
        await interaction.editReply(restorePayload).catch(async (err) => {
            const isMissingPerm = Number(err?.code) === 50013 || /missing permissions/i.test(String(err?.message || ""));
            const usedAttachment = Boolean(
                bannerOpts.includeFiles || bannerOpts.retainedAttachments || bannerOpts.bannerImageUrl
            );
            if (!usedAttachment || !isMissingPerm) return;
            if (!_canRestoreLauncherState(repository, interaction, existingPanel, messageId)) return;
            await interaction.editReply(buildLauncherPanelPayload({
                mode: fallbackMode,
                includeFiles: false,
                allowAttachmentReference: false,
                bannerImageUrl: null,
                retainedAttachments: null
            })).catch(() => {});
        });
        return;
    }
    if (typeof interaction.message?.edit === "function") {
        await editMessageWithBannerPayload(interaction.message, opts => buildLauncherPanelPayload({
            mode: fallbackMode,
            ...opts
        })).catch(() => {});
    }
}

async function _updateModeSelectMessage(interaction, mode) {
    const initialBannerOpts = resolveMessageBannerOptions(interaction.message);
    const payload = buildLauncherPanelPayload({
        mode,
        ...initialBannerOpts
    });
    if (typeof interaction.update === "function") {
        try {
            await interaction.update(payload);
        } catch (err) {
            const isMissingPerm = Number(err?.code) === 50013 || /missing permissions/i.test(String(err?.message || ""));
            const usedAttachment = Boolean(
                initialBannerOpts.includeFiles || initialBannerOpts.retainedAttachments || initialBannerOpts.bannerImageUrl
            );
            if (!usedAttachment || !isMissingPerm) {
                throw err;
            }
            await interaction.update(buildLauncherPanelPayload({
                mode,
                includeFiles: false,
                allowAttachmentReference: false,
                bannerImageUrl: null,
                retainedAttachments: null
            }));
        }
        return;
    }
    if (typeof interaction.deferUpdate === "function") {
        await interaction.deferUpdate();
    }
}

async function _saveLauncherPanelSelection(interaction, repository, existingPanel, mode, messageId) {
    if (!messageId) return;
    try {
        repository.savePanel({
            messageId,
            channelId: interaction.channelId,
            guildId: existingPanel?.guildId || interaction.guildId || "",
            mode: mode.id,
            sourceGuildId: null,
            targetGuildId: null,
            lastReadyCount: null,
            lastStatusSummary: null
        });
    } catch (saveErr) {
        await _restoreLauncherAfterSaveFailure(interaction, repository, existingPanel, messageId);
        throw saveErr;
    }
}

async function _handleModeSelect(interaction, repository) {
    if (_hasBlockingActiveJob(repository)) {
        await _replyEphemeralNotice(
            interaction,
            `> ${emoji.loading} ตอนนี้มีงานดึงสมาชิกกำลังทำงานอยู่ กรุณารอให้งานเดิมเสร็จสิ้นก่อนนะครับ`
        );
        return;
    }

    const mode = getMode(interaction.values?.[0]);
    const existingPanel = repository.findPanelByChannelId(interaction.channelId);
    if (existingPanel?.messageId && interaction.message?.id && existingPanel.messageId !== interaction.message.id) {
        await _replyEphemeralNotice(
            interaction,
            `> ${emoji.alert} แผงควบคุมนี้ไม่ใช่แผงล่าสุดของห้องนี้แล้ว กรุณาใช้แผงล่าสุด หรือสั่ง \`/join-panel\` ใหม่นะครับ`
        );
        return;
    }
    if (_isPanelPastLauncherPhase(existingPanel)) {
        await _replyEphemeralNotice(
            interaction,
            `> ${emoji.alert} แผงควบคุมนี้ตั้งค่าเสร็จสิ้นแล้ว ไม่สามารถเปลี่ยนรูปแบบจากแผงเริ่มต้นเดิมได้ครับ หากต้องการเปลี่ยนรูปแบบกรุณาสั่ง \`/join-panel\` ใหม่นะครับ`
        );
        return;
    }

    const messageId = interaction.message?.id || existingPanel?.messageId;
    await _updateModeSelectMessage(interaction, mode);
    await _saveLauncherPanelSelection(interaction, repository, existingPanel, mode, messageId);
}

async function _handleSetupButton(interaction, repository) {
    if (_hasBlockingActiveJob(repository)) {
        await interaction.reply({
            content: `> ${emoji.loading} ตอนนี้มีงานดึงสมาชิกกำลังทำงานอยู่ กรุณารอให้งานเดิมเสร็จสิ้นก่อนนะครับ`,
            flags: MessageFlags.Ephemeral
        });
        return;
    }

    const panel = repository.findPanelByChannelId(interaction.channelId) || {};
    const displayedModeId = _inferModeIdFromMessage(interaction.message);
    if (displayedModeId && panel.mode && displayedModeId !== panel.mode) {
        await _replyEphemeralNotice(
            interaction,
            `> ${emoji.alert} รูปแบบที่แสดงบนแผงไม่ตรงกับข้อมูลที่บันทึกไว้ กรุณาเลือกรูปแบบใหม่อีกครั้งหรือสั่ง \`/join-panel\` ใหม่นะครับ`
        );
        return;
    }
    const inferredModeId = panel.mode || displayedModeId;
    const mode = getMode(inferredModeId);
    const modal = buildBaseSetupModal({ mode, currentState: panel });
    await interaction.showModal(modal);
}

function _hasBlockingActiveJob(repository) {
    if (joinCampaignService.isRunning) return true;
    const activeJob = repository?.findActiveRunningJob?.();
    return Boolean(activeJob && ["RUNNING", "STAGE", "INTERRUPTED"].includes(activeJob.status));
}

async function _handleStartButton(interaction, repository) {
    if (_hasBlockingActiveJob(repository)) {
        await interaction.reply({
            content: `> ${emoji.loading} ตอนนี้มีงานดึงสมาชิกกำลังทำงานอยู่ กรุณารอให้งานเดิมเสร็จสิ้นก่อนนะครับ`,
            flags: MessageFlags.Ephemeral
        });
        return;
    }

    const panel = repository.findPanelByChannelId(interaction.channelId) || {};
    const mode = getMode(panel.mode);

    if (!panel.targetGuildId) {
        const modal = buildBaseSetupModal({ mode, currentState: panel });
        await interaction.showModal(modal);
        return;
    }

    const startModal = buildStartOptionsModal();
    await interaction.showModal(startModal);
}

function _isStoredJobStillRunning(repository, jobId) {
    if (!jobId) return false;
    if (typeof repository?.findJobById === "function") {
        const storedJob = repository.findJobById(jobId);
        return storedJob?.status === "RUNNING";
    }
    return true;
}

function _resolveActiveRunningPanel(repository, channelId, jobId, expectedMessageId = null) {
    const panel = repository.findPanelByChannelId(channelId);
    if (!panel?.messageId) return null;
    if (expectedMessageId && panel.messageId !== expectedMessageId) return null;
    const targetJobId = jobId || panel.activeJobId;
    if (panel.activeJobId && targetJobId && panel.activeJobId !== targetJobId) return null;
    return _isStoredJobStillRunning(repository, targetJobId) ? { panel, targetJobId } : null;
}

function _buildRunningPanelEditPayload(client, panel, requestedAmount, bannerOpts) {
    const mode = getMode(panel.mode);
    const targetGuild = client.guilds.cache.get(panel.targetGuildId);
    const sourceGuild = panel.sourceGuildId ? client.guilds.cache.get(panel.sourceGuildId) : null;
    const targetQuota = requestedAmount || panel.requestedAmount || panel.lastReadyCount;
    return buildPanelPayload({
        mode,
        panelState: panel,
        readyCount: panel.lastReadyCount,
        liveJob: {
            status: "RUNNING",
            joinedCount: 0,
            requestedAmount: targetQuota
        },
        sourceGuildName: sourceGuild?.name || null,
        targetGuildName: targetGuild?.name || panel.targetGuildId,
        ...bannerOpts
    });
}

async function _updateMainPanelRunningState(client, repository, channelId, requestedAmount, jobId = null) {
    try {
        const initial = _resolveActiveRunningPanel(repository, channelId, jobId);
        if (!initial) return;

        const channel = await client.channels.fetch(initial.panel.channelId).catch(() => null);
        const message = channel ? await channel.messages.fetch(initial.panel.messageId).catch(() => null) : null;
        if (!message) return;

        const latest = _resolveActiveRunningPanel(repository, channelId, initial.targetJobId, initial.panel.messageId);
        if (!latest) return;

        await editMessageWithBannerPayload(
            message,
            bannerOpts => _buildRunningPanelEditPayload(client, latest.panel, requestedAmount, bannerOpts),
            true,
            {
                beforeRetry: () => {
                    const current = _resolveActiveRunningPanel(repository, channelId, initial.targetJobId, initial.panel.messageId);
                    return current
                        ? (bannerOpts => _buildRunningPanelEditPayload(client, current.panel, requestedAmount, bannerOpts))
                        : null;
                }
            }
        ).catch(() => {});
    } catch (_) {
        // Non-critical background message edit failure; panel refreshes on next worker update
    }
}

async function _respondConfirmInteraction(interaction, payload) {
    if ((interaction.deferred || interaction.replied) && typeof interaction.editReply === "function") {
        await interaction.editReply(payload);
        return;
    }
    await interaction.update(payload);
}

async function _handleConfirmButton(interaction, client, repository) {
    if (typeof interaction.deferUpdate === "function") {
        await interaction.deferUpdate();
    }

    const stageId = interaction.customId.slice(CONFIRM_IDS.BTN_CONFIRM_PREFIX.length);
    const result = await joinCampaignService.confirmAndStartCampaign({
        stageId,
        client,
        repository
    });

    if (!result.ok) {
        if (result.retryable) {
            const preservedComponents = interaction.message?.components?.length
                ? interaction.message.components
                : [buildConfirmActionRow(stageId)];
            await _enqueueStageConfirmEdit(stageId, async () => {
                if (joinCampaignService.isStageStarted?.(stageId)) {
                    return;
                }
                await _respondConfirmInteraction(interaction, {
                    content: `> ${emoji.error} **ไม่สามารถเริ่มงานได้:** ${result.error}\n> *(สามารถกดปุ่มยืนยันด้านล่างเพื่อลองใหม่อีกครั้งได้ครับ)*`,
                    embeds: interaction.message?.embeds ?? [],
                    components: preservedComponents
                });
            });
            return;
        }
        await _enqueueStageConfirmEdit(stageId, async () => {
            if (joinCampaignService.isStageStarted?.(stageId)) {
                return;
            }
            await _respondConfirmInteraction(interaction, {
                content: `> ${emoji.error} **ไม่สามารถเริ่มงานได้:** ${result.error}`,
                embeds: [],
                components: []
            });
        });
        return;
    }

    await _enqueueStageConfirmEdit(stageId, () => _respondConfirmInteraction(interaction, {
        content: `> ${emoji.boost} ${result.message}`,
        embeds: [],
        components: []
    }));

    await _updateMainPanelRunningState(client, repository, interaction.channelId, result.requestedAmount, result.jobId);
}

async function _replyOwnerOnly(interaction) {
    const reply = {
        content: `> ${emoji.no_entry} ปุ่มควบคุมนี้ใช้ได้เฉพาะ **เจ้าของบอท** เท่านั้นครับ`,
        flags: MessageFlags.Ephemeral
    };
    if (interaction.replied || interaction.deferred) await interaction.followUp(reply);
    else await interaction.reply(reply);
}

async function _dispatchButtonInteraction(interaction, client, repository) {
    switch (interaction.customId) {
        case PANEL_IDS.BTN_SETUP:
            await _handleSetupButton(interaction, repository);
            return true;
        case PANEL_IDS.BTN_START:
            await _handleStartButton(interaction, repository);
            return true;
        case PANEL_IDS.BTN_RUNNING:
            await interaction.reply({
                content: `> ${emoji.loading} ตอนนี้มีงานดึงสมาชิกกำลังทำงานอยู่ กรุณารอให้งานเดิมเสร็จสิ้นก่อนนะครับ`,
                flags: MessageFlags.Ephemeral
            });
            return true;
        default:
            if (interaction.customId.startsWith(CONFIRM_IDS.BTN_CONFIRM_PREFIX)) {
                await _handleConfirmButton(interaction, client, repository);
                return true;
            }
            return false;
    }
}

async function handleJoinCampaignInteraction(interaction, client) {
    if (!isJoinCampaignInteraction(interaction)) return false;

    if (!isOwner(interaction)) {
        await _replyOwnerOnly(interaction);
        return true;
    }

    const repository = database.repositories.joinCampaign;
    if (interaction.isStringSelectMenu() && interaction.customId === PANEL_IDS.SELECT_MODE) {
        await _handleModeSelect(interaction, repository);
        return true;
    }
    if (interaction.isButton()) {
        return _dispatchButtonInteraction(interaction, client, repository);
    }
    if (interaction.isModalSubmit()) {
        await handleModalSubmit(interaction, client);
        return true;
    }
    return false;
}

module.exports = {
    isJoinCampaignInteraction,
    handleJoinCampaignInteraction
};
