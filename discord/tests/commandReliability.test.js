const assert = require("node:assert/strict");
const test = require("node:test");
const { MessageFlags } = require("discord.js");

const { registerCommandsWithRetry } = require("../commands/registration");
const { markCommandAccepted } = require("../guards/commandGuards");
const information = require("../commands/information");
const commands = require("../commands");
const sessionManager = require("../voiceWorker/sessionManager");

test("command registration retries without blocking after a transient failure", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    let calls = 0;
    const waited = [];
    const result = await registerCommandsWithRetry({
        application: { commands: { set: async () => { if (++calls < 2) throw new Error("temporary"); } } },
        payload: [{ name: "ping" }],
        delaysMs: [0, 5, 10],
        wait: async ms => waited.push(ms)
    });
    assert.equal(result.ok, true);
    assert.equal(result.attempts, 2);
    assert.deepEqual(waited, [5]);
});

test("command registration returns a degraded result after bounded retries", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const result = await registerCommandsWithRetry({
        application: { commands: { set: async () => { throw new Error("down"); } } },
        payload: [], delaysMs: [0, 0], wait: async () => {}
    });
    assert.equal(result.ok, false);
    assert.equal(result.attempts, 2);
});

test("command registration replaces Discord global commands with the current 19-command registry", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    let registeredPayload = null;
    const result = await registerCommandsWithRetry({
        application: { commands: { set: async payload => { registeredPayload = payload; } } },
        payload: commands.slashCommandsData,
        delaysMs: [0]
    });

    assert.equal(result.ok, true);
    assert.equal(registeredPayload.length, 19);
    assert.equal(registeredPayload.some(command => command.name === "help"), false);
});

test("accepted command marker is explicit and leaves rejected interactions untouched", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    let acceptedAt = 0;
    const accepted = { isCommand: () => true, __onCommandAccepted: () => { acceptedAt++; } };
    const rejected = { isCommand: () => false };
    markCommandAccepted(accepted);
    markCommandAccepted(rejected);
    assert.equal(accepted.__commandAccepted, true);
    assert.equal(acceptedAt, 1);
    assert.equal(rejected.__commandAccepted, undefined);
});

test("serverinfo shares one in-flight member fetch per guild", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    information._test.serverInfoCounts.clear();
    information._test.serverInfoInFlight.clear();
    let fetches = 0;
    const members = {
        filter(fn) {
            const values = [{ user: { bot: false } }, { user: { bot: true } }].filter(fn);
            return { size: values.length };
        }
    };
    const guild = { id: "guild", members: { cache: members, fetch: async () => { fetches++; return members; } } };
    const [first, second] = await Promise.all([
        information._test.getServerMemberCounts(guild),
        information._test.getServerMemberCounts(guild)
    ]);
    assert.equal(fetches, 1);
    assert.deepEqual(first, second);
});

test("voice panel update reports persistence failure", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const originalSave = sessionManager.savePanelState;
    const panel = {
        id: "panel",
        guild: { id: "guild" },
        channel: { id: "channel" },
        edit: async () => ({})
    };
    commands.getPanelMessages().set("guild", panel);
    sessionManager.savePanelState = async () => false;
    try {
        assert.equal(await commands.updatePanel("guild"), false);
    } finally {
        commands.getPanelMessages().delete("guild");
        sessionManager.savePanelState = originalSave;
    }
});

test("voice panel rejects non-owner even with ADMINISTRATOR permission", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    let reply = null;
    const interaction = {
        guild: { id: "guild" },
        user: { id: "not-owner-user-999" },
        member: { permissions: { has: () => true } },
        reply: async payload => { reply = payload; return payload; }
    };
    await commands._test.handleVoiceOnlineCommand(interaction);
    assert.equal(reply.flags, MessageFlags.Ephemeral);
    assert.match(reply.content, /เจ้าของบอท/);
});

test("voice panel rejects a second create while the guild operation is active", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const ownerId = process.env.OWNER_ID || require("../config.json").system.ownerId;
    commands._test.activePanelCreates.add("guild");
    let reply = null;
    const interaction = {
        guild: { id: "guild" },
        user: { id: ownerId },
        member: { permissions: { has: () => true } },
        reply: async payload => { reply = payload; return payload; }
    };
    try {
        await commands._test.handleVoiceOnlineCommand(interaction);
        assert.equal(reply.flags, MessageFlags.Ephemeral);
        assert.match(reply.content, /กำลังสร้างแผงควบคุม/);
    } finally {
        commands._test.activePanelCreates.delete("guild");
    }
});

test("panel rollback keeps tracking the replacement when Discord cleanup fails", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const previous = { id: "previous" };
    const replacement = {
        id: "replacement",
        edit: async () => { throw new Error("edit failed"); },
        delete: async () => { throw new Error("delete failed"); }
    };
    commands.getPanelMessages().set("guild", replacement);
    try {
        assert.equal(await commands._test.discardNewPanel("guild", replacement, previous), false);
        assert.equal(commands.getPanelMessages().get("guild"), replacement);
    } finally {
        commands.getPanelMessages().delete("guild");
    }
});

test("panel rollback restores the previous panel only after cleanup succeeds", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const previous = { id: "previous" };
    const replacement = {
        id: "replacement",
        edit: async () => ({}),
        delete: async () => ({})
    };
    commands.getPanelMessages().set("guild", replacement);
    try {
        assert.equal(await commands._test.discardNewPanel("guild", replacement, previous), true);
        assert.equal(commands.getPanelMessages().get("guild"), previous);
    } finally {
        commands.getPanelMessages().delete("guild");
    }
});

test("command router delegates registered command groups without changing handlers", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.equal(commands._test.delegatedCommandHandler("ping"), information.handle);
    assert.equal(typeof commands._test.delegatedCommandHandler("ban"), "function");
    assert.equal(typeof commands._test.delegatedCommandHandler("say"), "function");
    assert.equal(typeof commands._test.handleSlashCommand, "function");
    assert.equal(commands._test.delegatedCommandHandler("backup"), null);
    assert.equal(commands._test.delegatedCommandHandler("restore"), null);
    assert.equal(commands._test.delegatedCommandHandler("voice-online"), null);
    assert.equal(commands._test.delegatedCommandHandler("unknown"), null);
});

test("handleSlashCommand routes voice-admin strictly and ignores legacy voiceadmin", async () => {
    const voiceAdmin = require("../features/voiceAdmin");
    const original = voiceAdmin.handleVoiceAdminCommand;
    const handled = [];
    voiceAdmin.handleVoiceAdminCommand = async interaction => {
        handled.push(interaction.commandName);
        return "voice_admin_handled";
    };
    try {
        const res1 = await commands._test.handleSlashCommand({ commandName: "voice-admin" });
        const res2 = await commands._test.handleSlashCommand({ commandName: "voiceadmin" });
        assert.equal(res1, "voice_admin_handled");
        assert.equal(res2, null);
        assert.deepEqual(handled, ["voice-admin"]);
    } finally {
        voiceAdmin.handleVoiceAdminCommand = original;
    }
});

test("latest setting prefix rejects values that could alter a Mongo query", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    await assert.rejects(
        sessionManager.getLatestSettingByPrefix({ $ne: "" }),
        /INVALID_SETTING_PREFIX/
    );
    await assert.rejects(
        sessionManager.getLatestSettingByPrefix("verify_config_123_.*"),
        /INVALID_SETTING_PREFIX/
    );
});

test("serverinfo skips full member fetch for large guilds with incomplete cache", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    information._test.serverInfoCounts.clear();
    information._test.serverInfoInFlight.clear();
    let fetches = 0;
    const members = {
        size: 2,
        filter(fn) {
            const values = [{ user: { bot: false } }, { user: { bot: true } }].filter(fn);
            return { size: values.length };
        }
    };
    const guild = {
        id: "large-guild",
        memberCount: information._test.SERVERINFO_FULL_FETCH_MAX_MEMBERS + 1,
        members: { cache: members, fetch: async () => { fetches++; return members; } }
    };
    const result = await information._test.getServerMemberCounts(guild);
    assert.equal(fetches, 0);
    assert.equal(result.human, null);
    assert.equal(result.bots, null);
    assert.match(result.source, /ไม่โหลดรายชื่อทั้งหมด/);
});


test("serverinfo bounds member fetch time and falls back to cache on timeout", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    information._test.serverInfoCounts.clear();
    information._test.serverInfoInFlight.clear();
    const cachedMembers = {
        size: 2,
        filter(fn) {
            const values = [{ user: { bot: false } }, { user: { bot: true } }].filter(fn);
            return { size: values.length };
        }
    };
    let optionsSeen = null;
    const guild = {
        id: "bounded-guild",
        memberCount: 100,
        members: {
            cache: cachedMembers,
            async fetch(options) { optionsSeen = options; throw new Error("timeout"); }
        }
    };
    const result = await information._test.getServerMemberCounts(guild);
    assert.equal(optionsSeen.time, information._test.SERVERINFO_FETCH_TIMEOUT_MS);
    assert.equal(result.human, 1);
    assert.equal(result.bots, 1);
    assert.match(result.source, /ข้อมูลที่บอทเก็บไว้/);
});
