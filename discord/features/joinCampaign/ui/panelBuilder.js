"use strict";

const path = require("node:path");
const fs = require("node:fs");
const {
    EmbedBuilder,
    ActionRowBuilder,
    StringSelectMenuBuilder,
    ButtonBuilder,
    ButtonStyle,
    AttachmentBuilder
} = require("discord.js");
const config = require("../../../config.json");
const { getPrimaryOwnerId } = require("../../../core/env");
const emoji = require("./emojis");
const { listModes } = require("../modes/modeRegistry");

const IDS = Object.freeze({
    SELECT_MODE: "join_camp_mode_select",
    BTN_SETUP: "join_camp_btn_setup",
    BTN_START: "join_camp_btn_start",
    BTN_RUNNING: "join_camp_btn_running"
});

const JOIN_PANEL_BANNER_ATTACHMENT_NAME = "join-panel-banner.gif";

function _attachmentsContainBanner(attachments) {
    if (typeof attachments.some === "function") {
        return attachments.some(att => att?.name === JOIN_PANEL_BANNER_ATTACHMENT_NAME);
    }
    if (Array.isArray(attachments)) {
        return attachments.some(att => att?.name === JOIN_PANEL_BANNER_ATTACHMENT_NAME);
    }
    if (typeof attachments.values === "function") {
        for (const att of attachments.values()) {
            if (att?.name === JOIN_PANEL_BANNER_ATTACHMENT_NAME) return true;
        }
        return false;
    }
    return false;
}

function _isBannerImageUrl(imageUrl) {
    if (typeof imageUrl !== "string" || !imageUrl) return false;
    if (imageUrl === `attachment://${JOIN_PANEL_BANNER_ATTACHMENT_NAME}`) return true;
    try {
        const parsed = new URL(imageUrl);
        return parsed.pathname.endsWith(`/${JOIN_PANEL_BANNER_ATTACHMENT_NAME}`);
    } catch {
        return false;
    }
}

function hasMessageBannerAttachment(message, fallback = true) {
    if (!message) return Boolean(fallback);
    if (message.attachments != null && _attachmentsContainBanner(message.attachments)) {
        return true;
    }
    if (Array.isArray(message.embeds) && message.embeds.length > 0) {
        const imageUrl = message.embeds[0]?.image?.url || message.embeds[0]?.data?.image?.url || null;
        if (_isBannerImageUrl(imageUrl)) {
            return true;
        }
    }
    if (message.attachments != null || Array.isArray(message.embeds)) {
        return false;
    }
    return Boolean(fallback);
}

function _findExistingBannerAttachment(attachments) {
    if (!attachments) return null;
    if (typeof attachments.find === "function") {
        return attachments.find(att => att?.name === JOIN_PANEL_BANNER_ATTACHMENT_NAME) || null;
    }
    if (Array.isArray(attachments)) {
        return attachments.find(att => att?.name === JOIN_PANEL_BANNER_ATTACHMENT_NAME) || null;
    }
    if (typeof attachments.values === "function") {
        for (const att of attachments.values()) {
            if (att?.name === JOIN_PANEL_BANNER_ATTACHMENT_NAME) return att;
        }
    }
    return null;
}

function _getExistingBannerEmbedCdnUrl(message) {
    if (!Array.isArray(message?.embeds) || message.embeds.length === 0) return null;
    const imageUrl = message.embeds[0]?.image?.url || message.embeds[0]?.data?.image?.url || null;
    if (typeof imageUrl !== "string" || !imageUrl.startsWith("https://")) return null;
    return _isBannerImageUrl(imageUrl) ? imageUrl : null;
}

/**
 * Resolves banner attachment options for message edits/updates so Discord binds attachment:// inside the embed.
 * Reuses an already-uploaded Discord attachment or CDN URL whenever available instead of re-uploading the GIF.
 */
function resolveMessageBannerOptions(message, fallback = true) {
    const hasBanner = hasMessageBannerAttachment(message, fallback) && Boolean(getJoinPanelBannerPath());
    if (!hasBanner) {
        return {
            includeFiles: false,
            allowAttachmentReference: false
        };
    }

    const existingAttachment = _findExistingBannerAttachment(message?.attachments);
    if (existingAttachment?.id) {
        return {
            includeFiles: false,
            allowAttachmentReference: true,
            retainedAttachments: [existingAttachment]
        };
    }

    const existingCdnUrl = (typeof existingAttachment?.url === "string" && existingAttachment.url.startsWith("https://"))
        ? existingAttachment.url
        : _getExistingBannerEmbedCdnUrl(message);
    if (existingCdnUrl) {
        return {
            includeFiles: false,
            allowAttachmentReference: false,
            bannerImageUrl: existingCdnUrl
        };
    }

    return {
        includeFiles: true,
        allowAttachmentReference: true
    };
}

/**
 * Edits an existing panel message with banner attachment re-bound to the embed, falling back on 50013.
 */
async function editMessageWithBannerPayload(message, buildPayload, fallback = true, { beforeRetry = null } = {}) {
    const initialOptions = resolveMessageBannerOptions(message, fallback);
    try {
        return await message.edit(buildPayload(initialOptions));
    } catch (err) {
        const isMissingPerm = Number(err?.code) === 50013 || /missing permissions/i.test(String(err?.message || ""));
        const usedAttachmentOptions = Boolean(
            initialOptions.includeFiles || initialOptions.retainedAttachments || initialOptions.bannerImageUrl
        );
        if (usedAttachmentOptions && isMissingPerm) {
            const retryBuilder = typeof beforeRetry === "function"
                ? await beforeRetry()
                : buildPayload;
            if (!retryBuilder) {
                return null;
            }
            const nextBuilder = typeof retryBuilder === "function" ? retryBuilder : buildPayload;
            return message.edit(nextBuilder({
                includeFiles: false,
                allowAttachmentReference: false,
                bannerImageUrl: null,
                retainedAttachments: null
            }));
        }
        throw err;
    }
}

function getJoinPanelBannerPath() {
    try {
        const resolved = path.resolve(__dirname, "../../../assets/join-panel-banner.gif");
        if (fs.existsSync(resolved)) {
            return resolved;
        }
        return require.resolve("../../../assets/join-panel-banner.gif");
    } catch {
        return null;
    }
}

function _applyPanelImage(embed, hasAttachment, bannerImageUrl = null) {
    if (bannerImageUrl) {
        embed.setImage(bannerImageUrl);
    } else if (hasAttachment) {
        embed.setImage(`attachment://${JOIN_PANEL_BANNER_ATTACHMENT_NAME}`);
    } else if (config.system?.joinCampaignBannerUrl) {
        embed.setImage(config.system.joinCampaignBannerUrl);
    } else if (config.system?.bannerUrl) {
        embed.setImage(config.system.bannerUrl);
    }
}

function _buildStatusField({ isRunning, liveJob, panelState }) {
    if (isRunning && liveJob) {
        const joined = liveJob.joinedCount ?? liveJob.joined_count ?? 0;
        const targetQuota = liveJob.requestedAmount ?? liveJob.requested_amount ?? (liveJob.selectedAmount ?? liveJob.selected_amount ?? 0);
        return {
            name: `${emoji.loading} สถานะงานปัจจุบัน`,
            value: `กำลังดึงสมาชิกเข้าเซิร์ฟเวอร์: **${Number(joined).toLocaleString("th-TH")}** / **${Number(targetQuota).toLocaleString("th-TH")}** คน`,
            inline: false
        };
    }
    if (panelState.lastStatusSummary) {
        const summaryText = String(panelState.lastStatusSummary);
        let statusEmoji = emoji.success;
        if (summaryText.startsWith("เกิดข้อผิดพลาด")) {
            statusEmoji = emoji.error;
        } else if (summaryText.startsWith("หยุดทำงาน") || summaryText.startsWith("หยุดชั่วคราว")) {
            statusEmoji = emoji.alert;
        }
        return {
            name: `${statusEmoji} สถานะล่าสุด`,
            value: summaryText,
            inline: false
        };
    }
    return {
        name: `${emoji.online} สถานะความพร้อม`,
        value: panelState.targetGuildId ? "พร้อมเริ่มดึงสมาชิกแล้ว" : "กรุณากดปุ่ม **เริ่มดึงสมาชิก** ด้านล่างเพื่อตั้งค่าเซิร์ฟเวอร์",
        inline: false
    };
}

function _buildLauncherEmbed({ primaryOwnerId, hasAttachment, bannerImageUrl = null }) {
    const embed = new EmbedBuilder()
        .setTitle(`${emoji.universe || emoji.sparkle} : Phomueangtai จัดการดึงสมาชิกเข้าเซิร์ฟเวอร์`)
        .setDescription(
            `ระบบจัดการดึงสมาชิกเข้าเซิร์ฟเวอร์ ${emoji.dreamworld}\n\n` +
            `นำสมาชิกที่ยืนยันตัวตนเข้าสู่เซิร์ฟเวอร์อย่างปลอดภัย ${emoji.dreamworld}\n\n` +
            `เลือกรูปแบบและตั้งค่าควบคุมผ่านปุ่มข้างล่าง ${emoji.dreamworld}\n\n` +
            `*Developed by <@${primaryOwnerId}>*`
        )
        .setColor(config.system?.themeColors?.success || '#CC66FF');

    _applyPanelImage(embed, hasAttachment, bannerImageUrl);
    return embed;
}

function _buildLauncherActionRow() {
    const btnSetup = new ButtonBuilder()
        .setCustomId(IDS.BTN_SETUP)
        .setLabel("เริ่มตั้งค่าการดึงคน")
        .setStyle(ButtonStyle.Primary)
        .setDisabled(false);
    return new ActionRowBuilder().addComponents(btnSetup);
}

function buildLauncherPanelPayload({
    mode,
    includeFiles = false,
    allowAttachmentReference = true,
    bannerImageUrl = null,
    retainedAttachments = null
} = {}) {
    const primaryOwnerId = getPrimaryOwnerId(process.env, config) || config.system?.ownerId || "661415152146710558";
    const bannerPath = getJoinPanelBannerPath();
    const hasAttachment = Boolean(bannerPath) && Boolean(includeFiles || allowAttachmentReference);

    const embed = _buildLauncherEmbed({ primaryOwnerId, hasAttachment, bannerImageUrl });
    const selectRow = _buildModeSelectRow(mode, false);
    const actionRow = _buildLauncherActionRow();

    const payload = {
        embeds: [embed],
        components: [selectRow, actionRow]
    };

    if (includeFiles && hasAttachment) {
        payload.files = [new AttachmentBuilder(bannerPath, { name: JOIN_PANEL_BANNER_ATTACHMENT_NAME })];
    } else if (Array.isArray(retainedAttachments) && retainedAttachments.length > 0) {
        payload.attachments = retainedAttachments;
    }

    return payload;
}

function _buildPanelEmbed({ mode, panelState, readyCount, liveJob, sourceGuildName, targetGuildName, isRunning, hasAttachment, bannerImageUrl = null }) {
    const embed = new EmbedBuilder()
        .setTitle(`${emoji.checkPanel || emoji.shield || emoji.sparkle} ข้อมูลและควบคุมการดึงสมาชิก`)
        .setColor(isRunning ? (config.system?.themeColors?.warning || '#D2691E') : (config.system?.themeColors?.success || '#CC66FF'));

    _applyPanelImage(embed, hasAttachment, bannerImageUrl);

    const modeFields = mode.formatPanelFields({
        panelState,
        readyCount,
        liveJob,
        sourceGuildName,
        targetGuildName
    });
    embed.addFields(modeFields);
    embed.addFields(_buildStatusField({ isRunning, liveJob, panelState }));

    return embed;
}

function _buildModeSelectRow(mode, isRunning) {
    const selectOptions = listModes().map(m => ({
        label: m.label,
        description: m.description.slice(0, 100),
        value: m.id,
        emoji: m.selectEmoji,
        default: m.id === mode.id
    }));

    const selectMenu = new StringSelectMenuBuilder()
        .setCustomId(IDS.SELECT_MODE)
        .setPlaceholder("เลือกรูปแบบการดึงสมาชิก...")
        .setDisabled(isRunning)
        .addOptions(selectOptions);

    return new ActionRowBuilder().addComponents(selectMenu);
}

function _buildActionRow(isRunning) {
    const actionRow = new ActionRowBuilder();
    if (isRunning) {
        const btnRunning = new ButtonBuilder()
            .setCustomId(IDS.BTN_RUNNING)
            .setLabel("กำลังดึงสมาชิก...")
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(true);
        return actionRow.addComponents(btnRunning);
    }
    const btnStart = new ButtonBuilder()
        .setCustomId(IDS.BTN_START)
        .setLabel("เริ่มดึงสมาชิก")
        .setStyle(ButtonStyle.Success)
        .setDisabled(false);
    return actionRow.addComponents(btnStart);
}

function buildPanelPayload({
    mode,
    panelState = {},
    readyCount = null,
    liveJob = null,
    sourceGuildName = null,
    targetGuildName = null,
    includeFiles = false,
    allowAttachmentReference = true,
    bannerImageUrl = null,
    retainedAttachments = null
}) {
    const isRunning = Boolean(liveJob?.status === "RUNNING");
    const bannerPath = getJoinPanelBannerPath();
    const hasAttachment = Boolean(bannerPath) && Boolean(includeFiles || allowAttachmentReference);

    const embed = _buildPanelEmbed({
        mode,
        panelState,
        readyCount,
        liveJob,
        sourceGuildName,
        targetGuildName,
        isRunning,
        hasAttachment,
        bannerImageUrl
    });
    const actionRow = _buildActionRow(isRunning);

    const payload = {
        embeds: [embed],
        components: [actionRow]
    };

    if (includeFiles && hasAttachment) {
        payload.files = [new AttachmentBuilder(bannerPath, { name: JOIN_PANEL_BANNER_ATTACHMENT_NAME })];
    } else if (Array.isArray(retainedAttachments) && retainedAttachments.length > 0) {
        payload.attachments = retainedAttachments;
    }

    return payload;
}

function findPanelForJob(repository, job) {
    if (job.startedByChannelId && repository.findPanelByChannelId) {
        const panel = repository.findPanelByChannelId(job.startedByChannelId);
        if (panel) return panel;
    }
    return repository.findPanelByActiveJobId ? repository.findPanelByActiveJobId(job.id) : null;
}

async function syncFinishedPanelMessage({ client, panel, job, mode, readyCount, liveJob, summaryText, targetGuildName }) {
    const channel = await client.channels.fetch(panel.channelId).catch(() => null);
    if (!channel) return;
    const message = await channel.messages.fetch(panel.messageId).catch(() => null);
    if (!message) return;

    const cachedSource = panel.sourceGuildId ? client.guilds?.cache?.get?.(panel.sourceGuildId)?.name : null;
    await editMessageWithBannerPayload(message, bannerOpts => buildPanelPayload({
        mode,
        panelState: {
            ...panel,
            activeJobId: liveJob ? job.id : null,
            lastReadyCount: readyCount,
            lastStatusSummary: summaryText
        },
        readyCount,
        liveJob,
        sourceGuildName: job.sourceGuildName || cachedSource || null,
        targetGuildName,
        ...bannerOpts
    })).catch(() => {});
}

module.exports = {
    IDS,
    JOIN_PANEL_BANNER_ATTACHMENT_NAME,
    getJoinPanelBannerPath,
    hasMessageBannerAttachment,
    resolveMessageBannerOptions,
    editMessageWithBannerPayload,
    buildLauncherPanelPayload,
    buildPanelPayload,
    findPanelForJob,
    syncFinishedPanelMessage
};
