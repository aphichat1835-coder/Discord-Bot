"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const system = require("../index/system");
const commands = require("../commands");
const { dispatchCommandInteraction } = require("../index/events/interactions");
const webhooks = require("../core/webhooks");

test("system log capture mutes dashboard auth/rate-limit warnings and expired interaction lines", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.equal(system.isMutedLogLine('[WARN] dashboard_auth_rejected {"path":"/api/.env","ip":"[REDACTED_IP]"}'), true);
    assert.equal(system.isMutedLogLine('[WARN] dashboard_request_blocked {"path":"/api","ip":"[REDACTED_IP]"}'), true);
    assert.equal(system.isMutedLogLine('[SLASH] ⏱️ Interaction expired in /ping: Unknown interaction'), true);
    assert.equal(system.isMutedLogLine('[EVENT] ⏱️ Interaction expired: Unknown interaction'), true);
    assert.equal(system.isMutedLogLine('[RUNTIME] ⚠️ Unrelated runtime warning'), false);
});

test("commands.handleInteraction routes 10062 Unknown interaction to LOG and skips safeReply", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const originalSendWebhookEvent = webhooks.sendWebhookEvent;
    const originalWarn = console.warn;
    const originalError = console.error;
    const dispatched = [];
    const warnings = [];
    const errors = [];
    let replyCalls = 0;

    webhooks.sendWebhookEvent = async event => {
        dispatched.push(event);
        return true;
    };
    console.warn = value => warnings.push(String(value));
    console.error = value => errors.push(String(value));

    try {
        const interaction = {
            commandName: "ping",
            user: { tag: "sixsetsex", id: "123456789012345678" },
            guild: { name: "phomueangtai" },
            guildId: "987654321098765432",
            deferred: false,
            replied: false,
            isChatInputCommand: () => true,
            reply: async () => {
                replyCalls++;
                const err = new Error("Unknown interaction");
                err.code = 10062;
                throw err;
            },
            followUp: async () => {
                replyCalls++;
            },
            editReply: async () => {
                replyCalls++;
            }
        };

        await commands.handleInteraction(interaction, {}, "owner-1");

        assert.equal(replyCalls, 1);
        assert.equal(interaction.__commandFailed, true);
        assert.equal(interaction.__commandError, "Unknown interaction");
        assert.equal(errors.length, 0);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /\[SLASH\] ⏱️ Interaction expired in \/ping/);
        assert.equal(dispatched.length, 1);
        assert.equal(dispatched[0].target, "LOG");
        assert.equal(dispatched[0].severity, "WARNING");
        assert.equal(dispatched[0].code, "command.interaction_expired");
        assert.equal(dispatched[0].context["รหัส"], "10062");
    } finally {
        webhooks.sendWebhookEvent = originalSendWebhookEvent;
        console.warn = originalWarn;
        console.error = originalError;
    }
});

test("dispatchCommandInteraction routes 10062 errors to LOG without sending fallback reply", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const originalSendWebhookEvent = webhooks.sendWebhookEvent;
    const originalWarn = console.warn;
    const originalError = console.error;
    const dispatched = [];
    const warnings = [];
    const errors = [];
    let fallbackReplyCalls = 0;

    webhooks.sendWebhookEvent = async event => {
        dispatched.push(event);
        return true;
    };
    console.warn = value => warnings.push(String(value));
    console.error = value => errors.push(String(value));

    try {
        const interaction = {
            commandName: "ping",
            user: { tag: "tester", id: "123456789012345678" },
            guild: { name: "Test" },
            guildId: "987654321098765432",
            deferred: false,
            replied: false,
            isChatInputCommand: () => false,
            reply: async () => {
                fallbackReplyCalls++;
            },
            followUp: async () => {
                fallbackReplyCalls++;
            }
        };
        const mockCommands = {
            handleInteraction: async () => {
                const err = new Error("Unknown interaction");
                err.code = 10062;
                throw err;
            }
        };

        await dispatchCommandInteraction({
            interaction,
            commands: mockCommands,
            client: {},
            SHADOW_MASTER_ID: "owner-1",
            commandKey: "k1",
            commandCooldownContext: null,
            commandInFlight: new Set(["k1"])
        });

        assert.equal(fallbackReplyCalls, 0);
        assert.equal(errors.length, 0);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /\[EVENT\] ⏱️ Interaction expired/);
        assert.equal(dispatched.length, 1);
        assert.equal(dispatched[0].target, "LOG");
        assert.equal(dispatched[0].code, "interaction.expired");
    } finally {
        webhooks.sendWebhookEvent = originalSendWebhookEvent;
        console.warn = originalWarn;
        console.error = originalError;
    }
});
