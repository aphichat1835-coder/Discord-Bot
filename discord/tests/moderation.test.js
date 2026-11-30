"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { MessageFlags, PermissionFlagsBits } = require("discord.js");

const moderation = require("../commands/moderation");

test("moderation helper isBulkDeletableMessage checks message age correctly", () => {
    const now = 1700000000000;
    const fourteenDaysMs = 14 * 24 * 60 * 60 * 1000;
    const safetyMs = 60 * 1000;

    // Recent message (1 hour ago)
    assert.equal(moderation._test.isBulkDeletableMessage({ createdTimestamp: now - 3600000 }, now), true);
    // Message right before limit
    assert.equal(moderation._test.isBulkDeletableMessage({ createdTimestamp: now - (fourteenDaysMs - safetyMs - 1000) }, now), true);
    // Message older than 14 days - safety
    assert.equal(moderation._test.isBulkDeletableMessage({ createdTimestamp: now - (fourteenDaysMs - safetyMs + 1000) }, now), false);
    // Message with invalid timestamp
    assert.equal(moderation._test.isBulkDeletableMessage({ createdTimestamp: 0 }, now), false);
    assert.equal(moderation._test.isBulkDeletableMessage(null, now), false);
});

test("moderation helper deleteMessagesIndividually deletes in batches", async () => {
    const deletedList = [];
    const messages = [
        { id: "1", delete: async () => { deletedList.push("1"); } },
        { id: "2", delete: async () => { throw new Error("delete failed"); } },
        { id: "3", delete: async () => { deletedList.push("3"); } }
    ];

    const result = await moderation._test.deleteMessagesIndividually(messages, { batchSize: 2, delayMs: 0 });
    assert.equal(result.deleted, 2);
    assert.equal(result.failed, 1);
    assert.deepEqual(deletedList, ["1", "3"]);
});

test("moderation helper deleteChannelMessages coordinates bulk and individual deletion", async () => {
    const now = 1700000000000;
    const messages = [
        { id: "m1", createdTimestamp: now - 10000, delete: async () => {} },
        { id: "m2", createdTimestamp: now - 20000, delete: async () => {} },
        { id: "m3", createdTimestamp: now - (15 * 86400 * 1000), delete: async () => {} }
    ];

    const channel = {
        messages: {
            fetch: async (opts) => {
                assert.ok(opts.limit <= 100);
                return messages;
            }
        },
        bulkDelete: async (msgs) => {
            return {
                size: msgs.length,
                keys: () => msgs.map(m => m.id)
            };
        }
    };

    const result = await moderation._test.deleteChannelMessages(channel, 3, now, { delayMs: 0 });
    assert.equal(result.requested, 3);
    assert.equal(result.fetched, 3);
    assert.equal(result.bulkDeleted, 2);
    assert.equal(result.individualDeleted, 1);
    assert.equal(result.deleted, 3);
    assert.equal(result.failed, 0);
});

test("moderation handleClear rejects invalid amount or missing permissions", async () => {
    let replyPayload = null;
    const interaction = {
        commandName: "clear",
        channel: { id: "ch_test" },
        member: {
            permissions: {
                has: (perm) => perm === PermissionFlagsBits.Administrator
            }
        },
        options: {
            getInteger: (name) => (name === "amount" ? 0 : null)
        },
        reply: async (payload) => { replyPayload = payload; return payload; },
        guild: {
            members: {
                me: {
                    permissionsIn: () => ({
                        has: () => true
                    })
                }
            }
        }
    };

    // Amount = 0 should reject
    await moderation.handle(interaction);
    assert.ok(replyPayload);
    assert.equal(replyPayload.flags, MessageFlags.Ephemeral);
    assert.match(replyPayload.embeds[0].data.description, /1-1,000/);

    // Missing admin permission should reject
    replyPayload = null;
    const noAdminInteraction = {
        ...interaction,
        member: {
            permissions: {
                has: () => false
            }
        }
    };
    await moderation.handle(noAdminInteraction);
    assert.ok(replyPayload);
    assert.match(replyPayload.content, /Administrator/);
});

test("moderation handleClear executes clear and edits reply with result embed", async () => {
    let editReplyPayload = null;
    const messages = [
        { id: "m1", createdTimestamp: Date.now() - 1000, delete: async () => {} },
        { id: "m2", createdTimestamp: Date.now() - 2000, delete: async () => {} }
    ];

    const interaction = {
        commandName: "clear",
        channel: {
            id: "ch_clear_ok",
            messages: {
                fetch: async () => messages
            },
            bulkDelete: async (msgs) => ({
                size: msgs.length,
                keys: () => msgs.map(m => m.id)
            })
        },
        member: {
            permissions: {
                has: () => true
            }
        },
        options: {
            getInteger: (name) => (name === "amount" ? 2 : null)
        },
        guild: {
            id: "guild_clear",
            name: "Guild Clear",
            iconURL: () => null,
            members: {
                me: {
                    permissionsIn: () => ({
                        has: () => true
                    })
                }
            }
        },
        user: { id: "user_mod", tag: "Mod#0001" },
        reply: async () => {},
        deferReply: async () => {},
        editReply: async (payload) => { editReplyPayload = payload; return payload; }
    };

    await moderation.handle(interaction);
    assert.ok(editReplyPayload);
    assert.ok(editReplyPayload.embeds);
    assert.match(editReplyPayload.embeds[0].data.title, /เรียบร้อย/);
    assert.equal(moderation.getRuntimeDiagnostics().activeClearChannels, 0);
});

test("moderation handleClear handles errors and formats code 50013", async () => {
    let editReplyPayload = null;
    const err = new Error("Missing Access");
    err.code = 50013;

    const interaction = {
        commandName: "clear",
        channel: {
            id: "ch_clear_err",
            messages: {
                fetch: async () => { throw err; }
            }
        },
        member: {
            permissions: {
                has: () => true
            }
        },
        options: {
            getInteger: (name) => (name === "amount" ? 5 : null)
        },
        guild: {
            id: "guild_err",
            name: "Guild Err",
            iconURL: () => null,
            members: {
                me: {
                    permissionsIn: () => ({
                        has: () => true
                    })
                }
            }
        },
        user: { id: "user_mod", tag: "Mod#0001" },
        reply: async () => {},
        deferReply: async () => {},
        editReply: async (payload) => { editReplyPayload = payload; return payload; }
    };

    await moderation.handle(interaction);
    assert.ok(editReplyPayload);
    assert.match(editReplyPayload.embeds[0].data.description, /ไม่มีสิทธิ์ลบข้อความ/);
    assert.equal(moderation.getRuntimeDiagnostics().activeClearChannels, 0);
});

test("moderation handleClear ignores expired interaction token (50027) on final editReply", async () => {
    const expiredErr = new Error("Invalid Webhook Token");
    expiredErr.code = 50027;
    const messages = [
        { id: "m1", createdTimestamp: Date.now() - 1000, delete: async () => {} },
        { id: "m2", createdTimestamp: Date.now() - 2000, delete: async () => {} }
    ];

    let editAttempts = 0;
    const interaction = {
        commandName: "clear",
        channel: {
            id: "ch_clear_50027",
            messages: {
                fetch: async () => messages
            },
            bulkDelete: async (msgs) => ({
                size: msgs.length,
                keys: () => msgs.map(m => m.id)
            })
        },
        member: {
            permissions: {
                has: () => true
            }
        },
        options: {
            getInteger: (name) => (name === "amount" ? 2 : null)
        },
        guild: {
            id: "guild_clear_50027",
            name: "Guild Clear 50027",
            iconURL: () => null,
            members: {
                me: {
                    permissionsIn: () => ({
                        has: () => true
                    })
                }
            }
        },
        user: { id: "user_mod", tag: "Mod#0001" },
        reply: async () => {},
        deferReply: async () => {},
        editReply: async () => {
            editAttempts++;
            if (editAttempts >= 2) {
                throw expiredErr;
            }
            return {};
        }
    };

    const res = await moderation.handle(interaction);
    assert.equal(res, null);
    assert.equal(moderation.getRuntimeDiagnostics().activeClearChannels, 0);
});

test("moderation deleteChannelMessages stops cleanly when deadlineMs has passed", async () => {
    const now = Date.now();
    const result = await moderation._test.deleteChannelMessages(
        {
            messages: {
                fetch: async () => {
                    throw new Error("fetch must not run after deadline");
                }
            }
        },
        10,
        now,
        { deadlineMs: now - 1 }
    );

    assert.equal(result.deleted, 0);
    assert.equal(result.timedOut, true);
});

test("moderation deleteChannelMessages rechecks deadline after fetchMessageBatch before bulkDelete", async () => {
    let bulkDeleteCalled = false;
    const now = Date.now();
    const deadlineMs = now + 15;

    const result = await moderation._test.deleteChannelMessages(
        {
            messages: {
                fetch: async () => {
                    await new Promise(resolve => setTimeout(resolve, 35));
                    return [
                        { id: "m1", createdTimestamp: now - 1000, delete: async () => {} },
                        { id: "m2", createdTimestamp: now - 2000, delete: async () => {} }
                    ];
                }
            },
            bulkDelete: async () => {
                bulkDeleteCalled = true;
                return new Map();
            }
        },
        10,
        now,
        { deadlineMs }
    );

    assert.equal(bulkDeleteCalled, false, "bulkDelete must not execute once fetch completes after deadline");
    assert.equal(result.deleted, 0);
    assert.equal(result.timedOut, true);
});

test("moderation buildClearResultEmbed includes timeout field even when deleted is 0", () => {
    const embed = moderation._test.buildClearResultEmbed(
        { channel: { id: "ch_zero_timeout" } },
        { requested: 50, fetched: 10, deleted: 0, failed: 10, timedOut: true }
    );
    const fields = embed.toJSON().fields || [];
    assert.ok(fields.some(f => f.name.includes("หยุดตามกรอบเวลา")));

    const noFetchTimeoutEmbed = moderation._test.buildClearResultEmbed(
        { channel: { id: "ch_zero_nofetch" } },
        { requested: 50, fetched: 0, deleted: 0, failed: 0, timedOut: true }
    );
    assert.match(noFetchTimeoutEmbed.toJSON().description, /ก่อนเริ่มลบข้อความ/);

    const partialTimeoutEmbed = moderation._test.buildClearResultEmbed(
        { channel: { id: "ch_partial_timeout" } },
        { requested: 50, fetched: 3, deleted: 2, failed: 1, timedOut: true }
    );
    assert.equal(partialTimeoutEmbed.toJSON().fields.length, 2);
});

test("moderation deleteMessagesIndividually stops on deadline across chunks and records failures", async () => {
    const origNow = Date.now;
    let fakeNow = Date.UTC(2026, 0, 1);
    const deletedIds = [];
    Date.now = () => fakeNow;

    try {
        const res = await moderation._test.deleteMessagesIndividually(
            [
                { id: "m1", delete: async () => { deletedIds.push("m1"); } },
                {
                    id: "m2",
                    delete: async () => {
                        deletedIds.push("m2");
                        fakeNow += 15;
                        throw new Error("fail delete");
                    }
                },
                { id: "m3", delete: async () => { deletedIds.push("m3"); } }
            ],
            { batchSize: 2, delayMs: 25, deadlineMs: fakeNow + 10 }
        );
        assert.equal(res.deleted, 1);
        assert.equal(res.failed, 1);
        assert.equal(res.timedOut, true);
        assert.deepEqual(deletedIds, ["m1", "m2"]);
    } finally {
        Date.now = origNow;
    }
});

test("moderation handleClear reports failed count in success webhook when partial deletion occurs", async () => {
    const webhooks = require("../core/webhooks");
    const origEnqueue = webhooks._test.defaultDispatcher.enqueue;
    const dispatched = [];
    webhooks._test.defaultDispatcher.enqueue = (target, payload, options = {}) => {
        dispatched.push({ target, payload, options });
        return Promise.resolve(true);
    };

    let editPayload = null;
    try {
        await moderation.handle({
            commandName: "clear",
            channel: {
                id: "ch_partial_hook",
                messages: {
                    fetch: async () => [
                        { id: "m1", createdTimestamp: Date.now() - 20 * 24 * 60 * 60 * 1000, delete: async () => {} },
                        { id: "m2", createdTimestamp: Date.now() - 20 * 24 * 60 * 60 * 1000, delete: async () => { throw new Error("50013"); } }
                    ]
                }
            },
            member: { permissions: { has: () => true } },
            options: { getInteger: (n) => (n === "amount" ? 2 : null) },
            guild: {
                id: "guild_partial",
                name: "Partial Guild",
                iconURL: () => null,
                members: { me: { permissionsIn: () => ({ has: () => true }) } }
            },
            user: { id: "u_mod", tag: "Mod#0001" },
            reply: async () => {},
            deferReply: async () => {},
            editReply: async (p) => { editPayload = p; return p; }
        });
        assert.ok(editPayload);
        assert.equal(dispatched.length, 1);
        assert.equal(dispatched[0].options.eventCode, "moderation.clear");
        assert.match(dispatched[0].payload.embeds[0].description, /ลบไม่ได้ 1/);
    } finally {
        webhooks._test.defaultDispatcher.enqueue = origEnqueue;
    }
});
