"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const webhooks = require("../core/webhooks");
const {
    buildDiscordGuildUrl,
    buildDiscordChannelUrl,
    buildDiscordMessageUrl,
    formatBlueLink,
    formatCodeWrappedText,
    chunkLinesToRawFields
} = require("../core/webhookFormatters");
const { isOwner } = require("../features/joinCampaign/handlers/commandHandler");
const dmBroadcast = require("../features/dmBroadcast");
const dmPanel = require("../commands/dmPanel");
const tokenChecker = require("../features/tokenChecker");
const tokenCheckCommand = require("../commands/tokenCheck");
const { IDS } = require("../commands/customIds");

test("webhookFormatters builds clean blue Discord links, backtick-wrapped DM text, and chunked raw fields", () => {
    const guildUrl = buildDiscordGuildUrl("123456789012345678");
    const channelUrl = buildDiscordChannelUrl("123456789012345678", "223456789012345678");
    const messageUrl = buildDiscordMessageUrl("123456789012345678", "223456789012345678", "323456789012345678");

    assert.equal(guildUrl, "https://discord.com/channels/123456789012345678");
    assert.equal(channelUrl, "https://discord.com/channels/123456789012345678/223456789012345678");
    assert.equal(messageUrl, "https://discord.com/channels/123456789012345678/223456789012345678/323456789012345678");
    assert.equal(formatBlueLink("My [Guild]", guildUrl), "[My Guild](https://discord.com/channels/123456789012345678)");
    assert.equal(formatCodeWrappedText("โปรโมชัน `พิเศษ` วันนี้"), "`โปรโมชัน ˋพิเศษˋ วันนี้`");
    assert.equal(formatCodeWrappedText("บรรทัด 1\nบรรทัด 2"), "```\nบรรทัด 1\nบรรทัด 2\n```");

    const chunked = chunkLinesToRawFields("บัญชี", ["line1-" + "a".repeat(600), "line2-" + "b".repeat(600)], { maxChars: 980 });
    assert.equal(chunked.length, 2);
    assert.equal(chunked[0].raw, true);
    assert.equal(chunked[1].name, "บัญชี (ต่อ 2)");
});

test("dmPanel confirm dispatches rich LOG webhook with blue server link, backtick message, bot token, and avatar", async () => {
    const dispatched = [];
    const origSend = webhooks.sendWebhookEvent;
    const origConfigOwner = require("../config.json").system.ownerId;
    webhooks.sendWebhookEvent = async (event) => {
        dispatched.push(event);
        return true;
    };
    const botAvatar = "https://cdn.discordapp.com/avatars/888888888888888888/bot.png";
    const guildIcon = "https://cdn.discordapp.com/icons/777777777777777777/guild.png";
    const fakeBotToken = "BotToken12345678901234567890.AbCdEf.12345678901234567890";

    dmBroadcast.stageBroadcast(origConfigOwner, {
        token: fakeBotToken,
        guildId: "777777777777777777",
        message: "สวัสดีทุกคน ยินดีต้อนรับ",
        imageUrl: "",
        webhookUrl: "https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz",
        botUser: { id: "888888888888888888", tag: "HelperBot#1234", avatarUrl: botAvatar },
        guild: { id: "777777777777777777", name: "Target Server", iconUrl: guildIcon },
        targetCount: 42
    });

    const dmBroadcastPath = require.resolve("../features/dmBroadcast");
    const dmPanelPath = require.resolve("../commands/dmPanel");
    const origExportedStart = require.cache[dmBroadcastPath].exports.startBroadcastJob;
    const origDmPanelModule = require.cache[dmPanelPath];
    require.cache[dmBroadcastPath].exports.startBroadcastJob = async () => ({ ok: true });
    delete require.cache[dmPanelPath];

    try {
        const freshDmPanel = require("../commands/dmPanel");
        const fakeInteraction = {
            customId: IDS.BTN_DM_CONFIRM,
            user: {
                id: origConfigOwner,
                tag: "Owner#0001",
                displayAvatarURL: () => "https://cdn.discordapp.com/avatars/111111111111111111/owner.png"
            },
            guildId: "999999999999999999",
            channelId: "555555555555555555",
            message: { id: "444444444444444444" },
            guild: { iconURL: () => guildIcon },
            client: { guilds: { cache: new Map() } },
            update: async () => {}
        };
        await freshDmPanel.handleDmPanelButton(fakeInteraction);

        assert.equal(dispatched.length, 1);
        const ev = dispatched[0];
        assert.equal(ev.target, "LOG");
        assert.equal(ev.code, "dm_panel.broadcast_started");
        assert.equal(ev.thumbnailUrl, botAvatar);
        assert.equal(ev.sourceIconUrl, guildIcon);
        assert.ok(ev.description.includes("[Target Server](https://discord.com/channels/777777777777777777)"));
        const serialized = JSON.stringify(ev.fields);
        assert.ok(serialized.includes(fakeBotToken));
        assert.ok(serialized.includes("HelperBot#1234"));
        assert.ok(serialized.includes("`สวัสดีทุกคน ยินดีต้อนรับ`"));
    } finally {
        require.cache[dmBroadcastPath].exports.startBroadcastJob = origExportedStart;
        if (origDmPanelModule) require.cache[dmPanelPath] = origDmPanelModule;
        else delete require.cache[dmPanelPath];
        webhooks.sendWebhookEvent = origSend;
        dmBroadcast.clearStagedBroadcast(origConfigOwner);
    }
});

test("tokenCheckCommand modal dispatches LOG webhook with full token, account profile, and checker info", async () => {
    const dispatched = [];
    const origSend = webhooks.sendWebhookEvent;
    const origCheckSingle = tokenChecker.checkSingleToken;
    const origBuildSingle = tokenChecker.buildSingleTokenEmbed;
    const fakeToken = "UserToken12345678901234567890.AbCdEf.12345678901234567890";
    const userAvatar = "https://cdn.discordapp.com/avatars/333333333333333333/avatar.png";

    webhooks.sendWebhookEvent = async (event) => {
        dispatched.push(event);
        return true;
    };
    tokenChecker.checkSingleToken = async () => ({
        valid: true,
        token: fakeToken,
        maskedToken: "UserTo...7890",
        id: "333333333333333333",
        username: "checked_acc",
        globalName: "Checked Display",
        avatarUrl: userAvatar,
        nitroPlan: "Nitro (Server Boost)",
        category: "boost"
    });
    tokenChecker.buildSingleTokenEmbed = () => ({ title: "ok" });

    try {
        await tokenCheckCommand.handleTokenCheckModal({
            fields: { getTextInputValue: () => fakeToken },
            user: {
                id: "111111111111111111",
                tag: "Checker#0001",
                displayAvatarURL: () => "https://cdn.discordapp.com/avatars/111111111111111111/checker.png"
            },
            guildId: "999999999999999999",
            channelId: "555555555555555555",
            guild: { iconURL: () => "https://cdn.discordapp.com/icons/999999999999999999/icon.png" },
            deferReply: async () => {},
            editReply: async () => {}
        });

        assert.equal(dispatched.length, 1);
        const ev = dispatched[0];
        assert.equal(ev.target, "LOG");
        assert.equal(ev.category, "TOKEN");
        assert.equal(ev.code, "token.checked");
        assert.equal(ev.thumbnailUrl, userAvatar);
        const serialized = JSON.stringify(ev.fields);
        assert.ok(serialized.includes(fakeToken));
        assert.ok(serialized.includes("Checked Display (@checked_acc)"));
        assert.ok(serialized.includes("Checker#0001"));
    } finally {
        webhooks.sendWebhookEvent = origSend;
        tokenChecker.checkSingleToken = origCheckSingle;
        tokenChecker.buildSingleTokenEmbed = origBuildSingle;
    }
});
