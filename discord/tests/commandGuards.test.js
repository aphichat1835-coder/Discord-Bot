const assert = require("node:assert/strict");
const test = require("node:test");
const { MessageFlags, PermissionsBitField, PermissionFlagsBits } = require("discord.js");

const {
    hasPermission,
    requireMemberPermission,
    requireBotPermission,
    checkRoleHierarchy,
    safeReply,
    safeDefer,
    sanitizeUserMessage,
    isVoicePanelControl,
    isExpiredInteractionError,
    buildInteractionFailureWebhookEvent
} = require("../guards/commandGuards");
const { IDS, PREFIXES } = require("../commands/customIds");

function permissionTarget(allowed = []) {
    return { permissions: new PermissionsBitField(allowed) };
}

function createInteraction(overrides = {}) {
    const calls = [];

    return {
        calls,
        deferred: false,
        replied: false,
        user: { id: "user-1" },
        member: permissionTarget([PermissionFlagsBits.ViewChannel]),
        guild: {
            ownerId: "owner-1",
            members: {
                me: permissionTarget([PermissionFlagsBits.SendMessages])
            }
        },
        reply(payload) {
            calls.push(["reply", payload]);
            this.replied = true;
            return Promise.resolve(payload);
        },
        followUp(payload) {
            calls.push(["followUp", payload]);
            return Promise.resolve(payload);
        },
        editReply(payload) {
            calls.push(["editReply", payload]);
            return Promise.resolve(payload);
        },
        deferReply(payload) {
            calls.push(["deferReply", payload]);
            this.deferred = true;
            return Promise.resolve(payload);
        },
        ...overrides
    };
}

test("hasPermission supports all and any matching modes", () => {
    const target = permissionTarget([PermissionFlagsBits.SendMessages, PermissionFlagsBits.ViewChannel]);

    assert.equal(hasPermission(target, PermissionFlagsBits.SendMessages), true);
    assert.equal(hasPermission(target, "SEND_MESSAGES"), true);
    assert.equal(hasPermission(target, [PermissionFlagsBits.SendMessages, PermissionFlagsBits.ViewChannel]), true);
    assert.equal(hasPermission(target, [PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageMessages]), false);
    assert.equal(hasPermission(target, [PermissionFlagsBits.ManageMessages, PermissionFlagsBits.SendMessages], "any"), true);
    assert.equal(hasPermission(null, "SEND_MESSAGES"), false);
    assert.equal(hasPermission(target, "NOT_A_REAL_PERMISSION"), false);
});

test("safeReply chooses reply, followUp, or editReply from interaction state", async () => {
    const fresh = createInteraction();
    await safeReply(fresh, { content: "fresh" });
    assert.equal(fresh.calls[0][0], "reply");

    const replied = createInteraction({ replied: true });
    await safeReply(replied, { content: "again" });
    assert.equal(replied.calls[0][0], "followUp");

    const deferred = createInteraction({ deferred: true });
    await safeReply(deferred, { content: "deferred" });
    assert.equal(deferred.calls[0][0], "editReply");
});

test("safeDefer does not defer already handled interactions", async () => {
    const fresh = createInteraction();
    assert.equal(await safeDefer(fresh, { flags: MessageFlags.Ephemeral }), true);
    assert.deepEqual(fresh.calls[0], ["deferReply", { flags: MessageFlags.Ephemeral }]);

    const replied = createInteraction({ replied: true });
    assert.equal(await safeDefer(replied), false);
    assert.equal(replied.calls.length, 0);

    const failing = createInteraction({
        deferReply() {
            this.calls.push(["deferReply"]);
            return Promise.reject(new Error("interaction expired"));
        }
    });
    assert.equal(await safeDefer(failing), false);
    assert.deepEqual(failing.calls[0], ["deferReply"]);
});

test("member and bot permission guards reply on missing permissions", async () => {
    const memberInteraction = createInteraction({
        member: permissionTarget([PermissionFlagsBits.ViewChannel])
    });
    assert.equal(await requireMemberPermission(memberInteraction, "ADMINISTRATOR", "need admin"), false);
    assert.equal(memberInteraction.calls[0][0], "reply");
    assert.equal(memberInteraction.calls[0][1].content, "need admin");

    const botInteraction = createInteraction({
        guild: {
            ownerId: "owner-1",
            members: {
                me: {
                    permissionsIn() {
                        return permissionTarget([PermissionFlagsBits.ViewChannel]);
                    }
                }
            }
        }
    });
    assert.equal(await requireBotPermission(botInteraction, "SEND_MESSAGES", "need bot send", {}), false);
    assert.equal(botInteraction.calls[0][1].content, "need bot send");
});

test("checkRoleHierarchy rejects protected targets and allows lower targets", () => {
    const config = { emojis: { no_entry: "NO", warning: "WARN", error: "ERR" } };
    const interaction = {
        user: { id: "moderator-1" },
        member: { roles: { highest: { position: 10 } } },
        guild: {
            ownerId: "owner-1",
            members: {
                me: { roles: { highest: { position: 20 } } }
            }
        }
    };
    const client = { user: { id: "bot-1" } };

    assert.equal(checkRoleHierarchy({ interaction, target: { id: "moderator-1" }, client, config }).ok, false);
    assert.equal(checkRoleHierarchy({ interaction, target: { id: "owner-1" }, client, config }).ok, false);
    assert.equal(checkRoleHierarchy({
        interaction,
        target: { id: "target-1", roles: { highest: { position: 5 } } },
        client,
        config
    }).ok, true);
});

test("sanitizeUserMessage preserves administrator-authored content exactly", () => {
    const message = "  @everyone join discord.gg/test run https://x.test/file.exe  ";
    const clean = sanitizeUserMessage(message, { maxLength: 2000 });

    assert.equal(clean, message);
    assert.equal(sanitizeUserMessage("   ", { maxLength: 2000 }), "");
    assert.equal(sanitizeUserMessage("abcdef", { maxLength: 3 }), "abc");
});

test("sanitizeUserMessage can still filter risky links when explicitly requested", () => {
    const clean = sanitizeUserMessage(
        "@everyone join discord.gg/test run https://x.test/file.exe",
        { filterRiskyLinks: true }
    );

    assert.match(clean, /@everyone/);
    assert.equal(clean.includes("discord.gg/test"), false);
    assert.equal(clean.includes("file.exe"), false);
});

test("voice panel control matcher uses shared custom IDs and prefixes", () => {
    assert.equal(isVoicePanelControl(IDS.BTN_START, IDS, PREFIXES), true);
    assert.equal(isVoicePanelControl(`${PREFIXES.STATUS_STOP}vc_1`, IDS, PREFIXES), true);
    assert.equal(isVoicePanelControl(`${PREFIXES.STATUS_PAGE}2`, IDS, PREFIXES), true);
    assert.equal(isVoicePanelControl("rolebtn_1", IDS, PREFIXES), false);
    assert.equal(isVoicePanelControl(null, IDS, PREFIXES), false);
});

test("isExpiredInteractionError detects 10062 and Unknown interaction errors only", () => {
    assert.equal(isExpiredInteractionError({ code: 10062, message: "Unknown interaction" }), true);
    assert.equal(isExpiredInteractionError({ rawError: { code: 10062 } }), true);
    assert.equal(isExpiredInteractionError(new Error("Unknown interaction")), true);
    assert.equal(isExpiredInteractionError({ code: 50013, message: "Missing Permissions" }), false);
    assert.equal(isExpiredInteractionError(null), false);
});

test("buildInteractionFailureWebhookEvent routes 10062 expirations to LOG and other errors to ALERT", () => {
    const interaction = {
        user: { tag: "tester#0001", id: "123456789012345678" },
        guild: { name: "Test Guild" }
    };

    const expiredResult = buildInteractionFailureWebhookEvent({
        err: { code: 10062, message: "Unknown interaction" },
        interaction,
        targetLabel: "ping",
        errorCode: "command.unhandled_error",
        title: "คำสั่ง /ping ทำงานไม่สำเร็จ",
        expiredCode: "command.interaction_expired",
        expiredTitle: "คำสั่ง /ping หมดเวลาตอบรับ (10062)",
        dedupePrefix: "command"
    });
    assert.equal(expiredResult.expired, true);
    assert.equal(expiredResult.payload.target, "LOG");
    assert.equal(expiredResult.payload.severity, "WARNING");
    assert.equal(expiredResult.payload.code, "command.interaction_expired");
    assert.equal(expiredResult.payload.state, undefined);
    assert.equal(expiredResult.payload.context["รหัส"], "10062");

    const errorResult = buildInteractionFailureWebhookEvent({
        err: Object.assign(new Error("boom"), { code: 50013 }),
        interaction,
        targetLabel: "ban",
        errorCode: "command.unhandled_error",
        title: "คำสั่ง /ban ทำงานไม่สำเร็จ",
        expiredCode: "command.interaction_expired",
        expiredTitle: "คำสั่ง /ban หมดเวลาตอบรับ (10062)",
        dedupePrefix: "command"
    });
    assert.equal(errorResult.expired, false);
    assert.equal(errorResult.payload.target, "ALERT");
    assert.equal(errorResult.payload.severity, "ERROR");
    assert.equal(errorResult.payload.state, "OPEN");
    assert.equal(errorResult.payload.code, "command.unhandled_error");
});
