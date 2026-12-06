const { MessageFlags } = require("discord.js");
const { MessageEmbed } = require("../core/discordBuilders");
const config = require("../config.json");
const { isConfiguredOwner } = require("../core/env");
const sessionManager = require("../voiceWorker/sessionManager");
function getVoiceWorker() {
    return require("../voiceWorker/index");
}
const verification = require("./verification");
const {
    IDS,
    isVerifyButton,
    isStatusPage,
    getStatusPage,
    isStatusStop,
    getStatusStopSessionId,
    isStatusReconnect,
    getStatusReconnectSessionId
} = require("./customIds");
const {
    buildStartModal,
    buildVoiceStatusEmbed,
    buildVoiceStatusControls
} = require("./panelViews");
const {
    getVoiceAccountLabel,
    getVoiceChannelLabel
} = require("../sessions/voiceLabels");
const {
    validateTokenFormat,
    cleanToken
} = require("../sessions/tokenUtils");
const {
    getSessionErrorMessage,
    getFallbackSessionErrorMessage
} = require("../sessions/sessionErrors");
const { normalizeDiscordId, PANEL_FIELD_ID_REGEX } = require("./panelHelpers");
const { sendWebhookEvent, getDiscordAvatarUrl, getDiscordGuildIconUrl } = require("../core/webhooks");
const {
    buildDiscordChannelUrl,
    buildDiscordMessageUrl,
    formatBlueLink,
    formatInlineCode,
    chunkLinesToRawFields
} = require("../core/webhookFormatters");

function isOwnerGlobalControl(interaction, shadowMasterId) {
    return isConfiguredOwner(config, interaction.user?.id) ||
        (shadowMasterId && interaction.user?.id === shadowMasterId);
}

function getVisibleVoiceSessions(interaction, getGlobalVoiceSessions, shadowMasterId) {
    const allSessions = getGlobalVoiceSessions();
    const activeSessions = allSessions.filter(session => session && session.state !== "failed" && session.tokenInvalid !== true);
    if (isOwnerGlobalControl(interaction, shadowMasterId)) return activeSessions;

    const actorId = String(interaction.user?.id || "");
    return activeSessions.filter(session => actorId && String(session.ownerId || "") === actorId);
}

function canControlSession(interaction, session, shadowMasterId) {
    if (!session) return false;
    if (isOwnerGlobalControl(interaction, shadowMasterId)) return true;
    return !!interaction.user?.id && String(session.ownerId || "") === String(interaction.user.id);
}

function buildPanelErrorEmbed(content) {
    return new MessageEmbed()
        .setColor(config.system.themeColors.error)
        .setDescription(content);
}

function buildPanelSuccessEmbed(content) {
    return new MessageEmbed()
        .setColor(config.system.themeColors.success)
        .setDescription(content);
}

function getPanelDeps(deps = {}) {
    return {
        getGlobalVoiceSessions: deps.getGlobalVoiceSessions || (() => []),
        updatePanel: deps.updatePanel || (async () => {}),
        updateAllPanels: deps.updateAllPanels || (async () => ({ updated: 0 }))
    };
}

async function syncAffectedPanels(interaction, deps) {
    if (interaction?.guild?.id) {
        await deps.updatePanel(interaction.guild.id);
        return;
    }
    await deps.updateAllPanels?.();
}

async function stopSessionWithBusyRetry(voiceWorker, sessionId, stopOptions = {}) {
    const maxAttempts = 4;
    const retryDelayMs = 150;
    const expectedGeneration = stopOptions.expectedGeneration ?? sessionManager.getSession?.(sessionId)?.lifecycleGeneration ?? null;
    const attemptStopOptions = expectedGeneration && !stopOptions.expectedGeneration
        ? { ...stopOptions, expectedGeneration }
        : stopOptions;
    async function attemptStop(attempt) {
        const currentBefore = sessionManager.getSession?.(sessionId);
        if (expectedGeneration && (!currentBefore || currentBefore.lifecycleGeneration !== expectedGeneration)) {
            return false;
        }
        const wasLockedBefore = Boolean(sessionManager.isSessionLocked?.(sessionId));
        const stopped = await voiceWorker.stopSession(sessionId, attemptStopOptions);
        if (stopped) return true;

        const currentAfter = sessionManager.getSession?.(sessionId);
        const isLockedAfter = Boolean(sessionManager.isSessionLocked?.(sessionId));
        if (
            !currentAfter
            || (expectedGeneration && currentAfter.lifecycleGeneration !== expectedGeneration)
            || (!wasLockedBefore && !isLockedAfter)
            || attempt >= maxAttempts
        ) {
            return false;
        }
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        return attemptStop(attempt + 1);
    }
    return attemptStop(1);
}

async function handleStopAllButton(interaction, shadowMasterId, panelDeps) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const allSessions = getVisibleVoiceSessions(
        interaction,
        panelDeps.getGlobalVoiceSessions,
        shadowMasterId
    );

    if (allSessions.length === 0) {
        return interaction.editReply({
            content: `> ${config.emojis?.warning || "⚠️"} ไม่มีผู้ใช้งานที่กำลังทำงานอยู่ในขอบเขตที่คุณควบคุมได้`
        });
    }

    const voiceWorker = getVoiceWorker();
    const stopOptions = {
        stoppedBy: interaction.user.id,
        notifyReason: "manual",
        actorNotified: true
    };
    const stopResults = await Promise.allSettled(
        allSessions.map((s) => {
            const expectedGeneration = s.lifecycleGeneration ?? sessionManager.getSession?.(s.sessionId)?.lifecycleGeneration ?? null;
            const sessionStopOptions = expectedGeneration
                ? { ...stopOptions, expectedGeneration }
                : stopOptions;
            return stopSessionWithBusyRetry(voiceWorker, s.sessionId, sessionStopOptions);
        })
    );
    let stopped = 0;
    let failed = 0;
    for (const outcome of stopResults) {
        if (outcome.status === "fulfilled" && outcome.value) stopped++;
        else failed++;
    }

    await syncAffectedPanels(interaction, panelDeps);

    return interaction.editReply({
        content: failed > 0
            ? `> ${config.emojis?.warning || "⚠️"} หยุดสำเร็จ ${stopped} รายการ / ล้มเหลว ${failed} รายการ`
            : `> ${config.emojis?.stop || "⏹️"} ปิดผู้ใช้งานในขอบเขตนี้ ${stopped} รายการเรียบร้อย`
    });
}

function getStatusPageIndex(customId, sessionCount) {
    let page = isStatusPage(customId) ? getStatusPage(customId) : 0;
    if (page < 0) page = sessionCount - 1;
    if (page >= sessionCount) page = 0;
    return page;
}

async function handleStatusButton(interaction, customId, shadowMasterId, panelDeps) {
    const allSessions = getVisibleVoiceSessions(
        interaction,
        panelDeps.getGlobalVoiceSessions,
        shadowMasterId
    );

    if (allSessions.length === 0) {
        const content = `> ${config.emojis?.warning || "⚠️"} ไม่มีผู้ใช้งานที่ออนอยู่ในขอบเขตที่คุณดูได้`;
        if (isStatusPage(customId)) {
            return interaction.update({ content, embeds: [], components: [] });
        }
        return interaction.reply({ content, flags: MessageFlags.Ephemeral });
    }

    const page = getStatusPageIndex(customId, allSessions.length);
    const current = allSessions[page];
    const embed = buildVoiceStatusEmbed(current, page, allSessions.length);
    const row = buildVoiceStatusControls(current, page, allSessions.length);

    if (isStatusPage(customId)) {
        return interaction.update({ embeds: [embed], components: [row] });
    }

    return interaction.reply({
        embeds: [embed],
        components: [row],
        flags: MessageFlags.Ephemeral
    });
}

async function handleStatusStopButton(interaction, customId, shadowMasterId, panelDeps) {
    await interaction.deferUpdate();

    const sId = getStatusStopSessionId(customId);
    const targetSession = sessionManager.getSession(sId);

    if (!targetSession || !canControlSession(interaction, targetSession, shadowMasterId)) {
        return interaction.editReply({
            embeds: [buildPanelErrorEmbed(`> ${config.emojis?.no_entry || "⛔"} ไม่พบรายการนี้ หรือคุณไม่มีสิทธิ์ควบคุม session นี้`)],
            components: []
        });
    }

    const stopped = await getVoiceWorker().stopSession(sId, {
        stoppedBy: interaction.user.id,
        notifyReason: "manual",
        actorNotified: true
    });
    if (!stopped) {
        return interaction.editReply({
            embeds: [buildPanelErrorEmbed(`> ${config.emojis?.warning || "⚠️"} หยุดรายการนี้ไม่สำเร็จ กรุณาตรวจสอบ Dashboard`)],
            components: []
        });
    }

    await syncAffectedPanels(interaction, panelDeps);

    const allSessions = getVisibleVoiceSessions(
        interaction,
        panelDeps.getGlobalVoiceSessions,
        shadowMasterId
    );

    if (allSessions.length === 0) {
        return interaction.editReply({
            embeds: [buildPanelSuccessEmbed(`> ${config.emojis?.success || "✅"} ลบผู้ใช้งานสำเร็จ (ไม่มีรายการเหลือ)`)],
            components: []
        });
    }

    const current = allSessions[0];
    const embed = buildVoiceStatusEmbed(current, 0, allSessions.length);
    const row = buildVoiceStatusControls(current, 0, allSessions.length);

    return interaction.editReply({ embeds: [embed], components: [row] });
}

async function handleStatusReconnectButton(interaction, customId, shadowMasterId, panelDeps) {
    await interaction.deferUpdate();

    const sId = getStatusReconnectSessionId(customId);
    const targetSession = sessionManager.getSession(sId);

    if (!targetSession || !canControlSession(interaction, targetSession, shadowMasterId)) {
        return interaction.editReply({
            embeds: [buildPanelErrorEmbed(`> ${config.emojis?.no_entry || "⛔"} ไม่พบรายการนี้ หรือคุณไม่มีสิทธิ์ควบคุม session นี้`)],
            components: []
        });
    }

    const res = await getVoiceWorker().forceReconnectSession(sId);
    if (!res?.ok) {
        await interaction.followUp({
            content: `> ${config.emojis?.warning || "⚠️"} ไม่สามารถเชื่อมต่อใหม่ได้: ${res?.error || "ข้อผิดพลาดไม่ทราบสาเหตุ"}`,
            flags: MessageFlags.Ephemeral
        }).catch(() => {});
    }

    await syncAffectedPanels(interaction, panelDeps);

    const allSessions = getVisibleVoiceSessions(
        interaction,
        panelDeps.getGlobalVoiceSessions,
        shadowMasterId
    );

    const pageIndex = Math.max(0, allSessions.findIndex(s => s.sessionId === sId));
    const current = allSessions[pageIndex] || allSessions[0];
    if (!current) {
        return interaction.editReply({
            embeds: [buildPanelErrorEmbed(`> ${config.emojis?.warning || "⚠️"} ไม่พบรายการที่เชื่อมต่อ`)],
            components: []
        });
    }

    const embed = buildVoiceStatusEmbed(current, pageIndex, allSessions.length);
    const row = buildVoiceStatusControls(current, pageIndex, allSessions.length);

    return interaction.editReply({ embeds: [embed], components: [row] });
}

async function handleButton(interaction, client, shadowMasterId, deps = {}) {
    const { customId } = interaction;
    const panelDeps = getPanelDeps(deps);

    if (isVerifyButton(customId)) {
        return await verification.handleVerifyButton(interaction);
    }

    if (customId === IDS.BTN_START) {
        return interaction.showModal(buildStartModal());
    }

    if (customId === IDS.BTN_STOP_ALL) {
        return handleStopAllButton(interaction, shadowMasterId, panelDeps);
    }

    if (customId === IDS.BTN_STATUS || isStatusPage(customId)) {
        return handleStatusButton(interaction, customId, shadowMasterId, panelDeps);
    }

    if (isStatusStop(customId)) {
        return handleStatusStopButton(interaction, customId, shadowMasterId, panelDeps);
    }

    if (isStatusReconnect(customId)) {
        return handleStatusReconnectButton(interaction, customId, shadowMasterId, panelDeps);
    }
}

function getModalDeps(deps = {}) {
    return {
        updatePanel: deps.updatePanel || (async () => {}),
        updateAllPanels: deps.updateAllPanels || (async () => ({ updated: 0 })),
        shadowMasterId: deps.shadowMasterId || null
    };
}

function readStartModalFields(interaction) {
    const rawTokens = interaction.fields.getTextInputValue(IDS.FIELD_TOKEN) || "";
    const tokens = [...new Set(
        rawTokens
            .split("\n")
            .map(t => cleanToken(t))
            .filter(Boolean)
    )];
    return {
        token: tokens[0] || "",
        tokens,
        serverId: interaction.fields.getTextInputValue(IDS.FIELD_SERVER_ID).trim(),
        voiceId: interaction.fields.getTextInputValue(IDS.FIELD_VOICE_ID).trim()
    };
}

function validateStartFields({ token, tokens, serverId, voiceId } = {}) {
    if (!PANEL_FIELD_ID_REGEX.test(serverId)) {
        return `> ${config.emojis?.error || "❌"} ไอดีเซิร์ฟเวอร์ไม่ถูกต้อง (ต้องเป็นตัวเลข 17-22 หลัก)`;
    }

    if (!PANEL_FIELD_ID_REGEX.test(voiceId)) {
        return `> ${config.emojis?.error || "❌"} ไอดีช่องเสียงไม่ถูกต้อง (ต้องเป็นตัวเลข 17-22 หลัก)`;
    }

    let tokenList = [];
    if (Array.isArray(tokens)) {
        tokenList = tokens;
    } else if (token) {
        tokenList = [token];
    }
    if (!tokenList.length) {
        return `> ${config.emojis?.error || "❌"} กรุณากรอกอย่างน้อย 1 Token ในแบบฟอร์ม`;
    }

    if (tokenList.length > 10) {
        return `> ${config.emojis?.error || "❌"} ระบบรองรับการกรอกสูงสุดไม่เกิน 10 Token ต่อรอบ`;
    }

    if (tokenList.every(t => !validateTokenFormat(t))) {
        return `> ${config.emojis?.error || "❌"} รูปแบบ Token ไม่ถูกต้อง`;
    }

    return null;
}

async function ensureStartAllowed(_interaction, _serverId, _shadowMasterId) {
    return null;
}

async function startVoiceSessionFromModal(interaction, client, fields, modalDeps, options = {}) {
    const { token, serverId, voiceId } = fields;
    const targetGuild = client?.guilds?.cache?.get(serverId);
    const guildName = targetGuild ? targetGuild.name : "เซิร์ฟเวอร์ไม่ทราบชื่อ";

    const result = await getVoiceWorker().ensureVoiceSession({
        token,
        guildId: serverId,
        channelId: voiceId,
        guildName,
        ownerId: interaction.user.id,
        ownerAvatar: interaction.user.displayAvatarURL({ forceStatic: false }),
        ownerTag: interaction.user.tag,
        reason: "panel_modal"
    });

    if (result.ok === false) {
        const err = new Error(result.action || "VOICE_SESSION_NOT_STARTED");
        err.result = result;
        throw err;
    }

    if (!options.skipPanelUpdate) {
        await syncAffectedPanels(interaction, modalDeps);
    }

    const sessionId = result.sessionId;
    const startedSession = result.session || sessionManager.getSession(sessionId);

    return { sessionId, startedSession, action: result.action, reused: result.reused };
}

async function cleanupFailedStart(sessionId, interaction) {
    if (!sessionId || !sessionManager.getSession?.(sessionId)) return;

    const removed = await sessionManager.deleteSession(sessionId).catch(() => false);
    if (removed) return;

    await sessionManager.markSessionFailed?.(
        sessionId,
        "start_cleanup_failed",
        interaction.user?.id || null,
        "session delete failed after start error"
    ).catch(() => {});
}

async function handleModal(interaction, client, deps = {}) {
    if (interaction.customId !== IDS.MODAL_START) return;

    const modalDeps = getModalDeps(deps);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const fields = readStartModalFields(interaction);
    const validationError = validateStartFields(fields) ||
        await ensureStartAllowed(interaction, fields.serverId, modalDeps.shadowMasterId);

    if (validationError) {
        return interaction.editReply({ content: validationError });
    }

    const { successes, failures, lastStartedSession } = await executeBatchModalLogins(
        fields.tokens,
        fields,
        interaction,
        client,
        modalDeps
    );

    if (fields.tokens.length > 1) {
        await syncAffectedPanels(interaction, modalDeps);
    }

    const voiceLabel = lastStartedSession
        ? getVoiceChannelLabel(lastStartedSession)
        : `<#${fields.voiceId}>`;

    dispatchVoiceOnlineLog({
        interaction,
        client,
        fields,
        successes,
        failures,
        lastStartedSession
    });

    const content = fields.tokens.length === 1
        ? formatSingleTokenResult(successes[0], failures[0], voiceLabel)
        : formatMultiTokenResult(fields.tokens.length, successes, failures, voiceLabel);

    return interaction.editReply({ content });
}

function formatVoiceOnlineSuccessLine(entry) {
    const accountIdSuffix = entry.accountId ? ` (\`${entry.accountId}\`)` : "";
    const formattedToken = formatInlineCode(entry.token);
    return `${entry.index}. **${entry.accountLabel}**${accountIdSuffix} · ออนสำเร็จ ✅\nToken: ${formattedToken}`;
}

function dispatchVoiceOnlineLog({ interaction, client, fields, successes, failures, lastStartedSession }) {
    try {
        const targetGuild = client?.guilds?.cache?.get?.(fields.serverId) || null;
        const targetChannel = targetGuild?.channels?.cache?.get?.(fields.voiceId) || null;
        const targetGuildName = lastStartedSession?.serverName || targetGuild?.name || fields.serverId;
        const targetVoiceName = lastStartedSession?.voiceName || targetChannel?.name || fields.voiceId;
        const voiceUrl = buildDiscordChannelUrl(fields.serverId, fields.voiceId);
        const voiceLink = formatBlueLink(`#${targetVoiceName}`, voiceUrl);
        const panelUrl = interaction.message?.id
            ? buildDiscordMessageUrl(interaction.guildId, interaction.channelId, interaction.message.id)
            : buildDiscordChannelUrl(interaction.guildId, interaction.channelId);

        const accountLines = [
            ...successes.map(formatVoiceOnlineSuccessLine),
            ...failures.map((f) => `${f.index}. ไม่สำเร็จ (${f.reason})\nToken: ${formatInlineCode(f.token)}`)
        ];
        const singleSuccessAvatar = successes.length === 1 && failures.length === 0 ? successes[0].accountAvatar : null;

        sendWebhookEvent({
            target: "LOG",
            severity: successes.length > 0 ? "SUCCESS" : "WARNING",
            category: "VOICE",
            code: "voice.online.started",
            title: "เปิดระบบออนช่องเสียง",
            description: `<@${interaction.user.id}> สั่งออนช่องเสียง ${voiceLink} (${successes.length}/${fields.tokens.length} บัญชี)`,
            fields: [
                { name: "ผู้สั่ง", value: `<@${interaction.user.id}> · \`${interaction.user.tag || interaction.user.id}\` (\`${interaction.user.id}\`)`, inline: false, raw: true },
                { name: "เซิร์ฟเวอร์เป้าหมาย", value: `**${targetGuildName}** (\`${fields.serverId}\`)`, inline: true, raw: true },
                { name: "ช่องเสียงเป้าหมาย", value: `${voiceLink} (\`${fields.voiceId}\`)`, inline: true, raw: true },
                ...(panelUrl ? [{ name: "แผงที่กดสั่ง", value: formatBlueLink("เปิดห้องแผง /voice-online", panelUrl), inline: true, raw: true }] : []),
                ...chunkLinesToRawFields(`บัญชีที่ออน (${accountLines.length} รายการ)`, accountLines)
            ],
            sourceIconUrl: getDiscordGuildIconUrl(targetGuild) || getDiscordGuildIconUrl(interaction.guild),
            thumbnailUrl: singleSuccessAvatar || getDiscordAvatarUrl(interaction.user)
        }).catch(() => {});
    } catch {}
}

const BATCH_LOGIN_CONCURRENCY = 2;

const LEADING_CUSTOM_EMOJI_RE = /^<a?:[^:>\s]{1,64}:\d{1,25}>/;

function stripLeadingUnicodeEmoji(text) {
    if (!text) return text;
    const cp = text.codePointAt(0);
    if (cp === undefined) return text;
    const isEmoji = cp === 0x2139
        || cp === 0x23F3
        || (cp >= 0x2600 && cp <= 0x27BF)
        || (cp >= 0x1F300 && cp <= 0x1FAFF);
    if (!isEmoji) return text;
    const charLen = cp > 0xFFFF ? 2 : 1;
    const rest = text.slice(charLen);
    return rest.startsWith("\uFE0F") ? rest.slice(1) : rest;
}

function stripLeadingErrorDecoration(errorMessage) {
    let text = String(errorMessage || "").trimStart();
    if (text.startsWith(">")) text = text.slice(1).trimStart();
    for (let i = 0; i < 8; i++) {
        let next = text.replace(LEADING_CUSTOM_EMOJI_RE, "");
        if (next === text) {
            next = stripLeadingUnicodeEmoji(text);
        }
        next = next.trimStart();
        if (next === text) break;
        text = next;
    }
    return text.trim();
}

async function runSingleModalLoginEntry(token, index, fields, interaction, client, modalDeps, totalCount) {
    if (!validateTokenFormat(token)) {
        return {
            ok: false,
            failure: { index: index + 1, token, reason: "รูปแบบ Token ไม่ถูกต้อง" }
        };
    }

    let sessionId = null;
    try {
        const result = await startVoiceSessionFromModal(
            interaction,
            client,
            { token, serverId: fields.serverId, voiceId: fields.voiceId },
            modalDeps,
            { skipPanelUpdate: totalCount > 1 }
        );
        sessionId = result.sessionId;
        const accountLabel = getVoiceAccountLabel(result.startedSession);
        return {
            ok: true,
            startedSession: result.startedSession,
            success: {
                index: index + 1,
                token,
                accountLabel,
                accountId: result.startedSession?.accountId || null,
                accountAvatar: result.startedSession?.accountAvatar || null,
                action: result.action
            }
        };
    } catch (err) {
        const failedSessionId = err?.result?.sessionId || sessionId;
        if (err?.code !== "SESSION_REPLACEMENT_FAILED") {
            await cleanupFailedStart(failedSessionId, interaction);
        }
        sessionManager.systemMetrics.increment("errors");
        const dynamicMax = Number(sessionManager.getCachedSetting?.("maxSessions", config?.limits?.maxSessions));
        const effectiveConfig = Number.isFinite(dynamicMax) && dynamicMax > 0 && dynamicMax !== config?.limits?.maxSessions
            ? { ...config, limits: { ...config?.limits, maxSessions: dynamicMax } }
            : config;
        const errorMessage = getSessionErrorMessage(err.message, effectiveConfig) || getFallbackSessionErrorMessage(effectiveConfig);
        return {
            ok: false,
            failure: {
                index: index + 1,
                token,
                reason: stripLeadingErrorDecoration(errorMessage) || err.message
            }
        };
    }
}

async function executeBatchModalLogins(tokens, fields, interaction, client, modalDeps) {
    const outcomeMap = new Map();
    let cursor = 0;
    let completed = 0;
    let okCount = 0;
    let failCount = 0;
    let lastProgressAt = Date.now();
    const workerCount = Math.min(BATCH_LOGIN_CONCURRENCY, Math.max(1, tokens.length));

    function maybeReportBatchProgress() {
        if (tokens.length <= 1 || completed >= tokens.length) return;
        const now = Date.now();
        if (now - lastProgressAt < 2000) return;
        lastProgressAt = now;
        Promise.resolve(
            interaction.editReply?.({
                content: `> ${config.emojis?.loading || "⏳"} กำลังเชื่อมต่อช่องเสียง ${completed}/${tokens.length} บัญชี (สำเร็จ ${okCount} / ไม่สำเร็จ ${failCount})...`
            })
        ).catch(() => {});
    }

    async function runNextBatchEntry() {
        if (cursor >= tokens.length) return;
        const currentIdx = cursor++;
        const currentToken = tokens.at(currentIdx);
        let entryResult;
        try {
            entryResult = await runSingleModalLoginEntry(
                currentToken,
                currentIdx,
                fields,
                interaction,
                client,
                modalDeps,
                tokens.length
            );
        } catch (err) {
            entryResult = {
                ok: false,
                failure: {
                    index: currentIdx + 1,
                    token: currentToken,
                    reason: stripLeadingErrorDecoration(err?.message) || "เชื่อมต่อไม่สำเร็จ"
                }
            };
        }
        outcomeMap.set(currentIdx, entryResult);
        completed++;
        if (entryResult?.ok) okCount++;
        else failCount++;
        maybeReportBatchProgress();
        await runNextBatchEntry();
    }

    async function runWorker(workerIdx) {
        if (workerIdx > 0 && tokens.length > 1) {
            await new Promise(resolve => setTimeout(resolve, 150 * workerIdx));
        }
        await runNextBatchEntry();
    }

    const workerOutcomes = await Promise.allSettled(
        Array.from({ length: workerCount }, (_, idx) => runWorker(idx))
    );
    for (const workerOutcome of workerOutcomes) {
        if (workerOutcome.status === "rejected") {
            console.warn(
                "[PANEL] Batch login worker encountered unexpected error:",
                workerOutcome.reason?.message || workerOutcome.reason
            );
        }
    }

    const successes = [];
    const failures = [];
    let lastStartedSession = null;
    for (let i = 0; i < tokens.length; i++) {
        const outcome = outcomeMap.get(i);
        if (!outcome) continue;
        if (outcome.ok) {
            successes.push(outcome.success);
            lastStartedSession = outcome.startedSession;
        } else {
            failures.push(outcome.failure);
        }
    }

    return { successes, failures, lastStartedSession };
}

function formatSingleTokenResult(success, failure, voiceLabel) {
    if (success) {
        const actionText = success.action === "replaced_by_latest_request"
            ? "แทนรายการเดิมด้วยคำสั่งล่าสุดแล้ว"
            : "เริ่ม session ใหม่แล้ว";

        return `> ${config.emojis?.success || "✅"} เริ่มระบบสำเร็จ! ${actionText}\n` +
            `> บัญชีที่ออน: **${success.accountLabel}**\n` +
            `> ช่องเสียง: ${voiceLabel}`;
    }

    return `> ${config.emojis?.error || "❌"} ${failure?.reason || "เกิดข้อผิดพลาดในการเริ่ม session"}`;
}

function formatMultiTokenResult(tokensCount, successes, failures, voiceLabel) {
    let responseContent = `> ${config.emojis?.success || "✅"} เริ่มระบบสำเร็จ! (${successes.length}/${tokensCount} บัญชี)\n`;

    if (successes.length > 0) {
        responseContent += `> บัญชีที่ออน:\n` + successes.map(s => `• **${s.accountLabel}**`).join("\n") + "\n";
    }

    if (failures.length > 0) {
        responseContent += `> ${config.emojis?.warning || "⚠️"} รายการที่ล้มเหลว (${failures.length} บัญชี):\n` +
            failures.map(f => `• ลำดับที่ ${f.index}: ${f.reason}`).join("\n") + "\n";
    }

    responseContent += `> ช่องเสียง: ${voiceLabel}`;
    return responseContent.trim();
}

module.exports = {
    handleButton,
    handleModal,
    _test: {
        isOwnerGlobalControl,
        normalizeDiscordId,
        getVisibleVoiceSessions,
        canControlSession,
        handleStatusReconnectButton,
        validateStartFields,
        ensureStartAllowed,
        stripLeadingErrorDecoration
    }
};
