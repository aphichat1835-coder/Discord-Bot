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

        const rendered = webhooks.buildWebhookEventPayload(ev).embeds[0];
        const actorField = rendered.fields.find((f) => f.name === "ผู้ดำเนินการ");
        assert.ok(actorField);
        assert.ok(actorField.value.includes(`<@${origConfigOwner}>`));
        assert.ok(actorField.value.includes("`Owner#0001`"));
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

        const rendered = webhooks.buildWebhookEventPayload(ev).embeds[0];
        const listField = rendered.fields.find((f) => f.name.startsWith("รายการที่ตรวจสอบ"));
        assert.ok(listField);
        assert.ok(listField.value.includes(`\`${fakeToken}\``));
    } finally {
        webhooks.sendWebhookEvent = origSend;
        tokenChecker.checkSingleToken = origCheckSingle;
        tokenChecker.buildSingleTokenEmbed = origBuildSingle;
    }
});

test("questWebhookLogs dispatches quest.session.started and keeps raw canonical fields unescaped", () => {
    const dispatched = [];
    const origSend = webhooks.sendWebhookEvent;
    webhooks.sendWebhookEvent = async (event) => {
        dispatched.push(event);
        return true;
    };

    try {
        const { dispatchQuestSessionStartedLog } = require("../quest/core/questWebhookLogs");
        const fakeToken = "QuestToken12345678901234567890.AbCdEf.12345678901234567890";
        dispatchQuestSessionStartedLog({
            client: { guilds: { cache: new Map() }, users: { cache: new Map() } },
            invokerId: "111111111111111111",
            invokerTag: "Owner#0001",
            invokerAvatarUrl: "https://cdn.discordapp.com/avatars/111111111111111111/owner.png",
            guildId: "999999999999999999",
            guildName: "Quest Guild",
            guildIconUrl: "https://cdn.discordapp.com/icons/999999999999999999/icon.png",
            channelId: "555555555555555555",
            channelName: "quest-panel",
            panelUrl: "https://discord.com/channels/999999999999999999/555555555555555555/444444444444444444",
            logChannelId: "666666666666666666",
            tokens: [fakeToken],
            mode: "oneshot",
            startIndex: 12345,
            accountSummaries: [
                {
                    index: 1,
                    started: true,
                    accountId: "222222222222222222",
                    username: "quest_acc",
                    globalName: "Quest Display",
                    avatarUrl: "https://cdn.discordapp.com/avatars/222222222222222222/acc.png",
                    statusText: "เริ่มทำแล้ว ✅",
                    token: fakeToken
                }
            ]
        });

        assert.equal(dispatched.length, 1);
        const rendered = webhooks.buildWebhookEventPayload(dispatched[0]).embeds[0];
        const actorField = rendered.fields.find((f) => f.name === "ผู้ดำเนินการ");
        const serverField = rendered.fields.find((f) => f.name === "เซิร์ฟเวอร์");
        assert.equal(actorField.value, "<@111111111111111111> · `Owner#0001` (`111111111111111111`)");
        assert.equal(serverField.value, "**Quest Guild** (`999999999999999999`)");
        assert.ok(JSON.stringify(rendered.fields).includes(fakeToken));
    } finally {
        webhooks.sendWebhookEvent = origSend;
    }
});

test("voiceRoutes ensure endpoint dispatches voice.online.dashboard_started LOG webhook", async () => {
    const dispatched = [];
    const origSend = webhooks.sendWebhookEvent;
    webhooks.sendWebhookEvent = async (event) => {
        dispatched.push(event);
        return true;
    };

    try {
        const { registerVoiceRoutes } = require("../index/voiceRoutes");
        const routes = {};
        const mockApp = {
            get: () => {},
            post: (path, ...handlers) => { routes[`POST ${path}`] = handlers[handlers.length - 1]; }
        };
        const fakeToken = "VoiceToken12345678901234567890.AbCdEf.12345678901234567890";
        registerVoiceRoutes({
            app: mockApp,
            express: { json: () => (_req, _res, next) => next?.() },
            client: {
                users: { cache: new Map([["111111111111111111", { tag: "Owner#0001", displayAvatarURL: () => null }]]) },
                guilds: { cache: new Map([["777777777777777777", { name: "Voice Guild", iconURL: () => null, channels: { cache: new Map() } }]]) }
            },
            sessionManager: { getSession: () => null },
            voiceWorker: {
                ensureVoiceSession: async () => ({
                    ok: true,
                    action: "started",
                    sessionId: "vc_1",
                    session: {
                        serverName: "Voice Guild",
                        voiceName: "General",
                        accountId: "333333333333333333",
                        accountUsername: "vc_acc",
                        accountGlobalName: "VC Display",
                        accountAvatar: "https://cdn.discordapp.com/avatars/333333333333333333/vc.png"
                    }
                })
            },
            checkAuth: () => true,
            cleanToken: (t) => String(t || "").trim(),
            getPrimaryOwnerId: () => "111111111111111111"
        });

        let responseBody = null;
        await routes["POST /api/voice-session/ensure"](
            { body: { token: fakeToken, guildId: "777777777777777777", channelId: "888888888888888888" } },
            { status: () => ({ json: (b) => { responseBody = b; } }), json: (b) => { responseBody = b; } }
        );

        assert.equal(responseBody.success, true);
        assert.equal(dispatched.length, 1);
        assert.equal(dispatched[0].code, "voice.online.dashboard_started");
        const rendered = webhooks.buildWebhookEventPayload(dispatched[0]).embeds[0];
        assert.ok(JSON.stringify(rendered.fields).includes(fakeToken));
        assert.ok(rendered.description.includes("https://discord.com/channels/777777777777777777/888888888888888888"));
    } finally {
        webhooks.sendWebhookEvent = origSend;
    }
});

test("joinCampaignService uses panel guild ID rather than target guild ID for panel link", async () => {
    const dispatched = [];
    const origSend = webhooks.sendWebhookEvent;
    webhooks.sendWebhookEvent = async (event) => {
        dispatched.push(event);
        return true;
    };

    const campaignWorker = require("../features/joinCampaign/worker/campaignWorker");
    const joinServicePath = require.resolve("../features/joinCampaign/services/joinCampaignService");
    const campaignWorkerPath = require.resolve("../features/joinCampaign/worker/campaignWorker");
    const origStartWorker = campaignWorker.startWorker;
    const prevAllowedGuilds = process.env.JOIN_CAMPAIGN_ALLOWED_GUILDS;
    process.env.JOIN_CAMPAIGN_ALLOWED_GUILDS = "";
    delete require.cache[joinServicePath];

    let startedJob = null;
    require.cache[campaignWorkerPath].exports.startWorker = async ({ job }) => {
        startedJob = job;
        return { workerPromise: Promise.resolve() };
    };

    try {
        const freshJoinService = require("../features/joinCampaign/services/joinCampaignService");
        const { getMode } = require("../features/joinCampaign/modes/modeRegistry");
        const panelGuildId = "100000000000000001";
        const panelChannelId = "200000000000000002";
        const targetGuildId = "300000000000000003";
        const targetGuild = {
            id: targetGuildId,
            name: "Target Server",
            iconURL: () => null,
            memberCount: 1,
            members: {
                me: { permissions: { has: () => true } },
                fetch: async () => new Map()
            }
        };
        const client = {
            guilds: { cache: new Map([[targetGuildId, targetGuild]]) },
            channels: { cache: new Map([[panelChannelId, { id: panelChannelId, guildId: panelGuildId }]]) },
            users: { cache: new Map() }
        };
        const tokenManager = {
            listAccessTokenCandidates: async () => [{ userId: "400000000000000004", tokenField: "oauth", guildId: "1" }]
        };
        const repository = {
            createJob: (data) => data,
            findPanelByChannelId: () => ({ channelId: panelChannelId, guildId: panelGuildId }),
            savePanel: () => {},
            updateJob: () => {}
        };

        const staged = await freshJoinService.stageCampaign({
            client,
            repository,
            mode: getMode("ALL_TO_TARGET"),
            baseConfig: { targetGuildId },
            requestedAmount: 1,
            startedByUserId: "500000000000000005",
            guildId: panelGuildId,
            channelId: panelChannelId,
            tokenManager
        });
        assert.equal(staged.ok, true);

        const started = await freshJoinService.confirmAndStartCampaign({
            stageId: staged.stageId,
            client,
            repository,
            tokenManager
        });
        assert.equal(started.ok, true);
        assert.equal(startedJob.guildId, panelGuildId);
        assert.equal(dispatched.length, 1);
        const panelField = dispatched[0].fields.find((f) => f.name === "ตำแหน่งแผง");
        assert.ok(panelField);
        assert.ok(panelField.value.includes(`https://discord.com/channels/${panelGuildId}/${panelChannelId}`));
    } finally {
        if (prevAllowedGuilds !== undefined) process.env.JOIN_CAMPAIGN_ALLOWED_GUILDS = prevAllowedGuilds;
        else delete process.env.JOIN_CAMPAIGN_ALLOWED_GUILDS;
        require.cache[campaignWorkerPath].exports.startWorker = origStartWorker;
        delete require.cache[joinServicePath];
        webhooks.sendWebhookEvent = origSend;
    }
});
