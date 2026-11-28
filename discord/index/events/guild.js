'use strict';

/**
 * Guild Lifecycle Event Handler
 * - guildCreate: webhook notice, invite generation, voiceAdmin registration.
 * - guildDelete: state cleanup across commands and features.
 */

const { canCreateInvite } = require('../../core/discordPermissions');
const { sendWebhookEvent, getDiscordGuildIconUrl } = require('../../core/webhooks');
const voiceAdmin = require('../../features/voiceAdmin');

async function resolveGuildInviteString(guild) {
    try {
        const channel = guild.channels.cache
            .filter(ch => canCreateInvite(ch, guild.members.me))
            .first();
        if (channel) {
            const inv = await channel.createInvite({ maxAge: 3600 });
            return inv.url;
        }
    } catch {}
    return "No Permission";
}

async function handleGuildCreateEvent(guild) {
    voiceAdmin.handleGuildCreate(guild.id);
    const inviteStr = await resolveGuildInviteString(guild);

    sendWebhookEvent({
        target: "LOG",
        severity: "INFO",
        category: "GUILD",
        code: "guild.joined",
        title: "เข้าเซิร์ฟเวอร์ใหม่แล้ว",
        description: `บอทเข้าร่วม **${guild.name}** (${guild.memberCount} สมาชิก)`,
        fields: [
            { name: "เซิร์ฟเวอร์", value: `${guild.name} (\`${guild.id}\`)`, inline: true },
            { name: "สมาชิก", value: `${guild.memberCount.toLocaleString()} คน`, inline: true },
            inviteStr ? { name: "ลิงก์เชิญ", value: inviteStr, inline: false } : null
        ].filter(Boolean),
        sourceIconUrl: getDiscordGuildIconUrl(guild)
    }).catch(() => {});
}

async function handleGuildDeleteEvent(guild, commands) {
    if (commands && typeof commands.cleanupGuild === 'function') {
        await commands.cleanupGuild(guild.id);
    }
}

module.exports = {
    handleGuildCreateEvent,
    handleGuildDeleteEvent,
    resolveGuildInviteString
};
