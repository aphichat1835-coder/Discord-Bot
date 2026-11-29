'use strict';

const webhooks = require('../../core/webhooks');
const { getDiscordAvatarUrl, getDiscordGuildIconUrl } = webhooks;
const {
    buildDiscordChannelUrl,
    formatBlueLink,
    formatInlineCode,
    chunkLinesToRawFields,
    formatAccountDisplayName
} = require('../../core/webhookFormatters');

function formatQuestAccountLine(acc) {
    if (acc.accountId) {
        return `${acc.index}. **${formatAccountDisplayName(acc)}** (\`${acc.accountId}\`) · ${acc.statusText}\nToken: ${formatInlineCode(acc.token)}`;
    }
    return `${acc.index}. บัญชีลำดับที่ ${acc.index} · ${acc.statusText}\nToken: ${formatInlineCode(acc.token)}`;
}

function resolveQuestPanelLink({ guildId, channelId, channelName, panelUrl }) {
    const resolvedPanelUrl = panelUrl || (channelId ? buildDiscordChannelUrl(guildId, channelId) : null);
    if (!resolvedPanelUrl) return 'Direct / ไม่ระบุห้อง';
    return formatBlueLink(channelName ? `เปิดแผง (#${channelName})` : 'เปิดแผง Quest', resolvedPanelUrl);
}

function dispatchQuestSessionStartedLog({
    client,
    invokerId,
    invokerTag,
    invokerAvatarUrl = null,
    guildId = null,
    guildName = null,
    guildIconUrl = null,
    channelId = null,
    channelName = null,
    panelUrl = null,
    logChannelId = null,
    tokens = [],
    mode = 'oneshot',
    startIndex = Date.now(),
    accountSummaries = []
}) {
    const resolvedGuild = guildId ? client?.guilds?.cache?.get?.(guildId) : null;
    const resolvedGuildName = guildName || resolvedGuild?.name || (guildId ? `Guild ${guildId}` : 'Direct');
    const panelLink = resolveQuestPanelLink({ guildId, channelId, channelName, panelUrl });
    const logUrl = logChannelId ? buildDiscordChannelUrl(guildId, logChannelId) : null;
    const accountLines = accountSummaries.map(formatQuestAccountLine);
    const startedCount = accountSummaries.filter((a) => a.started).length;
    const singleValidAccount = accountSummaries.find((a) => a.accountId) || null;
    const validAccountCount = accountSummaries.filter((a) => a.accountId).length;
    const resolvedInvokerAvatar = invokerAvatarUrl || getDiscordAvatarUrl(client?.users?.cache?.get?.(invokerId));

    webhooks.sendWebhookEvent({
        target: 'LOG',
        severity: startedCount > 0 ? 'INFO' : 'WARNING',
        category: 'QUEST',
        code: 'quest.session.started',
        title: 'เริ่มทำ Quest อัตโนมัติ',
        description: `<@${invokerId}> สั่งเริ่ม Discord Quest (${startedCount}/${tokens.length} บัญชี · ${mode === 'scheduled' ? 'Auto Daily' : 'One-Shot'})`,
        fields: [
            { name: 'ผู้ดำเนินการ', value: `<@${invokerId}> · \`${invokerTag}\` (\`${invokerId}\`)`, inline: false, raw: true },
            { name: 'เซิร์ฟเวอร์', value: guildId ? `**${resolvedGuildName}** (\`${guildId}\`)` : 'Direct', inline: true, raw: true },
            { name: 'ตำแหน่งแผง', value: panelLink, inline: true, raw: true },
            ...(logUrl ? [{ name: 'ห้องส่งสถานะ', value: formatBlueLink(`#${logChannelId}`, logUrl), inline: true, raw: true }] : []),
            ...chunkLinesToRawFields(`บัญชีที่ใช้งาน (${accountSummaries.length} บัญชี)`, accountLines)
        ],
        sourceIconUrl: guildIconUrl || getDiscordGuildIconUrl(resolvedGuild),
        thumbnailUrl: (validAccountCount === 1 ? singleValidAccount?.avatarUrl : null) || resolvedInvokerAvatar,
        dedupeKey: `quest-started:${invokerId}:${startIndex}`
    }).catch(() => {});
}

module.exports = {
    dispatchQuestSessionStartedLog
};
