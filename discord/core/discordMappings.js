"use strict";

const {
    ActivityType,
    ChannelType,
    GatewayIntentBits
} = require("discord.js");

const LEGACY_ACTIVITY_TYPES = Object.freeze({
    PLAYING: ActivityType.Playing,
    STREAMING: ActivityType.Streaming,
    LISTENING: ActivityType.Listening,
    WATCHING: ActivityType.Watching,
    CUSTOM: ActivityType.Custom,
    COMPETING: ActivityType.Competing
});

const LEGACY_CHANNEL_TYPES = Object.freeze({
    GUILD_TEXT: ChannelType.GuildText,
    DM: ChannelType.DM,
    GUILD_VOICE: ChannelType.GuildVoice,
    GROUP_DM: ChannelType.GroupDM,
    GUILD_CATEGORY: ChannelType.GuildCategory,
    GUILD_NEWS: ChannelType.GuildAnnouncement,
    GUILD_NEWS_THREAD: ChannelType.AnnouncementThread,
    GUILD_PUBLIC_THREAD: ChannelType.PublicThread,
    GUILD_PRIVATE_THREAD: ChannelType.PrivateThread,
    GUILD_STAGE_VOICE: ChannelType.GuildStageVoice,
    GUILD_DIRECTORY: ChannelType.GuildDirectory,
    GUILD_FORUM: ChannelType.GuildForum,
    GUILD_MEDIA: ChannelType.GuildMedia
});

const UNSUPPORTED_LEGACY_CHANNEL_TYPES = new Set(["GUILD_STORE"]);

const CHANNEL_TYPE_NAMES = new Map(
    Object.entries(LEGACY_CHANNEL_TYPES)
        .filter(([, value]) => Number.isInteger(value))
        .map(([name, value]) => [value, name])
);

function resolveChannelType(type) {
    if (UNSUPPORTED_LEGACY_CHANNEL_TYPES.has(type)) return null;
    return LEGACY_CHANNEL_TYPES[type] ?? type;
}

function getLegacyChannelType(type) {
    if (typeof type === "string") return type;
    return CHANNEL_TYPE_NAMES.get(type) || "UNKNOWN";
}

function resolveActivityType(type) {
    return LEGACY_ACTIVITY_TYPES[type] ?? type;
}

const Intents = Object.freeze({
    FLAGS: Object.freeze({
        GUILDS: GatewayIntentBits.Guilds,
        GUILD_MEMBERS: GatewayIntentBits.GuildMembers,
        GUILD_MODERATION: GatewayIntentBits.GuildModeration,
        GUILD_MESSAGES: GatewayIntentBits.GuildMessages,
        GUILD_VOICE_STATES: GatewayIntentBits.GuildVoiceStates,
        MESSAGE_CONTENT: GatewayIntentBits.MessageContent
    })
});

module.exports = {
    Intents,
    getLegacyChannelType,
    resolveActivityType,
    resolveChannelType
};
