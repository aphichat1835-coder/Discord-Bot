'use strict';

const config = require('../../config.json');
const dmService = require('../../dm');
const { buildDmEmbed, profileFromUser, safeText, markdownText, code } = dmService.design;
const { withTimeoutValue } = require('../../core/timers');
const {
    buildQuestErrorEmbed,
    buildOneShotCompletedEmbed,
    deliverQuestLogPayload
} = require('./runnerStatusHeader');

const FETCH_RECIPIENT_TIMEOUT_MS = 3000;

/**
 * Safely resolves the DM channel for a user using client and timeout guard.
 */
async function resolveUserDMChannel(client, userId, timeoutMs = FETCH_RECIPIENT_TIMEOUT_MS) {
    if (!client?.users || !userId) return null;
    try {
        const user = client.users.cache?.get?.(userId)
            || await withTimeoutValue(client.users.fetch(userId).catch(() => null), timeoutMs, null);
        if (!user) return null;

        const dm = user.dmChannel
            || await withTimeoutValue(user.createDM().catch(() => null), timeoutMs, null);
        return dm?.isTextBased?.() ? dm : null;
    } catch {
        return null;
    }
}

const PERMANENT_LIVE_MESSAGE_CODES = new Set([10008, 10003, 10013, 50007, 404]);

/**
 * Determines if a Discord API error is a permanent DM delivery failure (e.g. 50007, 10013).
 */
function isPermanentDmError(error) {
    return dmService.isPermanent(error);
}

/**
 * Determines if editing a live channel/DM message failed permanently (deleted message/channel or blocked DM).
 */
function isPermanentLiveMessageError(error) {
    const code = Number(error?.code || error?.rawError?.code || error?.status || 0);
    return PERMANENT_LIVE_MESSAGE_CODES.has(code) || isPermanentDmError(error);
}

/**
 * Determines tone for quest outcome.
 */
function questSummaryTone({ totalQuests = 0, completedQuests = 0, issues = [] } = {}) {
    if (issues.length > 0 && completedQuests === 0) return 'danger';
    if (issues.length > 0 || (totalQuests > 0 && completedQuests < totalQuests)) return 'warning';
    if (completedQuests > 0 && completedQuests === totalQuests) return 'success';
    return 'info';
}

/**
 * Builds a Phomueangtai-styled DM Embed for quest results.
 */
function _resolveQuestSummaryContent(tone, isDaily) {
    if (tone === 'success') {
        return {
            title: `${config.emojis?.check_alt || config.emojis?.success || '🎉'} ทำ Quest อัตโนมัติเสร็จสิ้นแล้ว`,
            summary: isDaily
                ? 'ระบบ Auto Daily ได้ดำเนินการตรวจสอบและทำ Quest ประจำรอบให้บัญชีของคุณเสร็จสิ้นทั้งหมดแล้ว'
                : 'ระบบ One-shot ได้เข้าไปทำ Quest ให้บัญชีของคุณสำเร็จเรียบร้อยครบถ้วนแล้ว'
        };
    }
    if (tone === 'warning') {
        return {
            title: `${config.emojis?.warning || '⚠️'} ผลการทำ Quest (สำเร็จบางส่วน)`,
            summary: 'ระบบได้ดำเนินการทำ Quest บางส่วนสำเร็จ แต่พบข้อผิดพลาดในบางรายการ กรุณาตรวจสอบรายละเอียด'
        };
    }
    if (tone === 'danger') {
        return {
            title: `${config.emojis?.red_card || config.emojis?.error || '❌'} ไม่สามารถทำ Quest ได้สำเร็จ`,
            summary: 'ระบบไม่สามารถดำเนินการทำ Quest ให้สำเร็จได้ กรุณาตรวจสอบ Token และสิทธิ์ของบัญชี'
        };
    }
    return {
        title: `${config.emojis?.alert || 'ℹ️'} ไม่พบ Quest ที่ต้องดำเนินการ`,
        summary: isDaily
            ? 'ระบบ Auto Daily ได้ตรวจสอบบัญชีแล้ว แต่ไม่พบ Quest ใหม่ที่สามารถทำได้ในรอบนี้'
            : 'ไม่พบ Quest ที่สามารถทำได้ในบัญชีนี้ในขณะนี้'
    };
}

function _buildQuestSummaryFields({ username, accountId, isDaily, totalQuests, completedQuests, issues }) {
    const fields = [
        {
            name: '🎮 บัญชี Discord',
            value: `${markdownText(username)}\n${code(accountId)}`,
            inline: true
        },
        {
            name: '⚙️ โหมดการทำงาน',
            value: isDaily ? '🤖 Auto Daily (รายวัน)' : `${config.emojis?.boost || '🚀'} One-shot (รอบเดียว)`,
            inline: true
        },
        {
            name: '📊 สรุปจำนวน Quest',
            value: `ตรวจพบ: **${totalQuests}** เควสต์\nทำสำเร็จ: **${completedQuests}** เควสต์`,
            inline: true
        }
    ];

    if (issues.length > 0) {
        const issueLines = issues.slice(0, 5).map((iss) => `• ${markdownText(iss.name)}: ${markdownText(iss.reason)}`).join('\n');
        fields.push({
            name: `${config.emojis?.warning || '⚠️'} รายการที่พบปัญหา`,
            value: safeText(issueLines, 'มีข้อผิดพลาดบางรายการ', 1024)
        });
    }

    return fields;
}

function buildQuestSummaryEmbed({
    mode = 'oneshot',
    username = 'บัญชีไม่ทราบชื่อ',
    accountId = 'ไม่ทราบ',
    ownerId = null,
    totalQuests = 0,
    completedQuests = 0,
    completedQuestList = [],
    issues = [],
    jobKey = '',
    profile = null,
    avatarUrl = null,
    hasImageAttachment,
    imageUrl = null,
    timestamp = Date.now()
} = {}) {
    const resolvedAvatarUrl = avatarUrl || profile?.avatarUrl || profile?.avatar || null;
    if (totalQuests === 0) {
        return buildQuestErrorEmbed({
            errorType: 'NO_RUNNABLE_QUESTS',
            ownerId: ownerId || (accountId !== 'ไม่ทราบ' ? accountId : null),
            username,
            avatarUrl: resolvedAvatarUrl,
            hasImageAttachment,
            imageUrl,
            timestamp
        });
    }

    if (completedQuests === 0 && issues.length > 0) {
        return buildQuestErrorEmbed({
            errorType: 'EXECUTION_FAILED',
            ownerId: ownerId || (accountId !== 'ไม่ทราบ' ? accountId : null),
            username,
            avatarUrl: resolvedAvatarUrl,
            hasImageAttachment,
            imageUrl,
            timestamp
        });
    }

    return buildOneShotCompletedEmbed({
        ownerId: ownerId || (accountId !== 'ไม่ทราบ' ? accountId : null),
        username,
        totalQuests,
        completedQuests,
        completedQuestList,
        issues,
        avatarUrl: resolvedAvatarUrl,
        hasImageAttachment,
        imageUrl,
        timestamp
    });
}

/**
 * Builds an embed for fatal authentication failure.
 */
function buildQuestAuthFailureEmbed({
    username = 'บัญชีไม่ทราบชื่อ',
    accountId = 'ไม่ทราบ',
    ownerId = null,
    jobKey = '',
    profile = null,
    avatarUrl = null,
    hasImageAttachment,
    imageUrl = null,
    timestamp = Date.now()
} = {}) {
    return buildQuestErrorEmbed({
        errorType: 'FATAL_AUTH_FAILURE',
        ownerId: ownerId || (accountId !== 'ไม่ทราบ' ? accountId : null),
        username,
        avatarUrl: avatarUrl || profile?.avatarUrl || profile?.avatar || null,
        hasImageAttachment,
        imageUrl,
        timestamp
    });
}

/**
 * Builds an embed for runner stopped / aborted state.
 */
function buildQuestStoppedEmbed({
    username = 'บัญชีไม่ทราบชื่อ',
    accountId = 'ไม่ทราบ',
    ownerId = null,
    reason = 'ผู้ใช้สั่งหยุดการทำงานของ Quest แล้ว',
    jobKey = '',
    profile = null,
    avatarUrl = null,
    hasImageAttachment,
    imageUrl = null,
    timestamp = Date.now()
} = {}) {
    return buildQuestErrorEmbed({
        errorType: 'RUNNER_ABORTED',
        errorMessage: reason,
        ownerId: ownerId || (accountId !== 'ไม่ทราบ' ? accountId : null),
        username,
        avatarUrl: avatarUrl || profile?.avatarUrl || profile?.avatar || null,
        hasImageAttachment,
        imageUrl,
        timestamp
    });
}

async function tryEditExistingSummaryMessage(targetMessage, makeEmbed, ownerId) {
    if (!targetMessage || typeof targetMessage.edit !== 'function') return null;
    try {
        await deliverQuestLogPayload((payload) => targetMessage.edit(payload), makeEmbed, { existingMessage: targetMessage });
        return { status: 'delivered', target: 'message_edit' };
    } catch (editErr) {
        console.warn(`[Quest DM] Failed to edit existing message into summary: ${editErr.message}`);
        if (!ownerId) {
            return { status: 'failed', reason: editErr.message };
        }
        return null;
    }
}

async function trySendSummaryToChannel(client, channelId, makeEmbed) {
    if (!channelId || !client) return false;
    try {
        const targetCh = client.channels?.cache?.get?.(channelId)
            || await client.channels?.fetch?.(channelId).catch(() => null);
        if (targetCh?.isTextBased?.()) {
            await deliverQuestLogPayload((payload) => targetCh.send(payload), makeEmbed);
            return true;
        }
    } catch (chErr) {
        console.warn(`[Quest DM] Failed to send summary to channel ${channelId}: ${chErr.message}; falling back to DM`);
    }
    return false;
}

/**
 * Sends a quest summary DM via the central dmService outbox,
 * or edits the existing live message in-place if provided.
 */
async function sendQuestSummaryDM({
    ownerId,
    accountId,
    username,
    avatarUrl = null,
    mode = 'oneshot',
    totalQuests = 0,
    completedQuests = 0,
    completedQuestList = [],
    issues = [],
    jobKey = '',
    targetMessage = null,
    channelId = null,
    client = null
}) {
    if (!ownerId && !targetMessage) return { status: 'skipped', reason: 'owner_missing' };

    try {
        const timestamp = Date.now();
        const makeSummaryEmbed = ({ hasImageAttachment, imageUrl } = {}) => buildQuestSummaryEmbed({
            mode,
            username,
            accountId,
            ownerId,
            avatarUrl,
            totalQuests,
            completedQuests,
            completedQuestList,
            issues,
            jobKey,
            hasImageAttachment,
            imageUrl,
            timestamp
        });

        const editResult = await tryEditExistingSummaryMessage(targetMessage, makeSummaryEmbed, ownerId);
        if (editResult) return editResult;

        if (await trySendSummaryToChannel(client, channelId, makeSummaryEmbed)) {
            return { status: 'delivered', target: 'channel' };
        }

        const embed = makeSummaryEmbed({ hasImageAttachment: false });

        const tone = questSummaryTone({ totalQuests, completedQuests, issues });
        const priority = tone === 'danger' ? 'high' : 'normal';
        const eventKey = `quest:summary:${ownerId}:${accountId || 'acc'}:${Date.now()}`;

        return await dmService.send({
            eventKey,
            recipientId: ownerId,
            category: 'quest',
            priority,
            payload: { embeds: [embed] }
        });
    } catch (err) {
        console.warn(`[Quest DM] Failed to send summary DM: ${err.message}`);
        return { status: 'failed', reason: err.message };
    }
}

/**
 * Sends an auth failure DM via the central dmService outbox.
 */
async function sendQuestAuthFailureDM({
    ownerId,
    accountId,
    username,
    avatarUrl = null,
    jobKey = ''
}) {
    if (!ownerId) return { status: 'skipped', reason: 'owner_missing' };

    try {
        const profile = await dmService.resolveProfile(ownerId, {
            id: ownerId,
            username,
            displayName: username
        });

        const embed = buildQuestAuthFailureEmbed({
            username,
            accountId,
            ownerId,
            jobKey,
            profile,
            avatarUrl,
            hasImageAttachment: false,
            timestamp: Date.now()
        });

        const eventKey = `quest:auth_failed:${ownerId}:${accountId || 'unknown'}:${Date.now()}`;

        return await dmService.send({
            eventKey,
            recipientId: ownerId,
            category: 'quest',
            priority: 'high',
            payload: { embeds: [embed] }
        });
    } catch (err) {
        console.warn(`[Quest DM] Failed to send auth failure DM: ${err.message}`);
        return { status: 'failed', reason: err.message };
    }
}

module.exports = {
    resolveUserDMChannel,
    isPermanentDmError,
    isPermanentLiveMessageError,
    questSummaryTone,
    buildQuestSummaryEmbed,
    buildQuestAuthFailureEmbed,
    buildQuestStoppedEmbed,
    sendQuestSummaryDM,
    sendQuestAuthFailureDM
};
