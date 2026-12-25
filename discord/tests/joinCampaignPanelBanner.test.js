"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
    JOIN_PANEL_BANNER_ATTACHMENT_NAME,
    hasMessageBannerAttachment,
    resolveMessageBannerOptions,
    editMessageWithBannerPayload,
    buildPanelPayload,
    syncFinishedPanelMessage,
    IDS
} = require("../features/joinCampaign/ui/panelBuilder");
const { getMode } = require("../features/joinCampaign/modes/modeRegistry");
const { _test: modalTest } = require("../features/joinCampaign/handlers/modalSubmitHandler");
const { handleJoinCampaignInteraction } = require("../features/joinCampaign/handlers/interactionRouter");
const database = require("../../database/index");
const config = require("../config.json");

test("hasMessageBannerAttachment detects banner in attachments or resolved embed CDN URLs", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.equal(hasMessageBannerAttachment({
        attachments: new Map([["1", { name: JOIN_PANEL_BANNER_ATTACHMENT_NAME }]])
    }), true);

    assert.equal(hasMessageBannerAttachment({
        attachments: new Map(),
        embeds: [{
            image: { url: `https://cdn.discordapp.com/attachments/123/456/${JOIN_PANEL_BANNER_ATTACHMENT_NAME}?ex=abc` }
        }]
    }), true);

    assert.equal(hasMessageBannerAttachment({
        attachments: new Map(),
        embeds: [{ data: { image: { url: `attachment://${JOIN_PANEL_BANNER_ATTACHMENT_NAME}` } } }]
    }), true);

    assert.equal(hasMessageBannerAttachment({
        attachments: new Map(),
        embeds: []
    }), false);
});

test("editMessageWithBannerPayload re-attaches banner file so attachment:// stays bound inside embed and falls back on 50013", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const mode = getMode("ALL_TO_TARGET");
    const editCalls = [];
    const message = {
        attachments: new Map([["1", { name: JOIN_PANEL_BANNER_ATTACHMENT_NAME }]]),
        edit: async payload => {
            editCalls.push(payload);
            return message;
        }
    };

    await editMessageWithBannerPayload(message, bannerOpts => buildPanelPayload({
        mode,
        panelState: { targetGuildId: "123456789012345678" },
        readyCount: 10,
        targetGuildName: "Target",
        ...bannerOpts
    }));

    assert.equal(editCalls.length, 1);
    assert.equal(editCalls[0].files?.length, 1);
    assert.equal(editCalls[0].files[0].name, JOIN_PANEL_BANNER_ATTACHMENT_NAME);
    assert.equal(editCalls[0].embeds[0].toJSON().image?.url, `attachment://${JOIN_PANEL_BANNER_ATTACHMENT_NAME}`);

    // Fallback when AttachFiles (50013) is denied on edit
    const fallbackCalls = [];
    const restrictedMessage = {
        attachments: new Map([["1", { name: JOIN_PANEL_BANNER_ATTACHMENT_NAME }]]),
        edit: async payload => {
            fallbackCalls.push(payload);
            if (payload.files) {
                const err = new Error("Missing Permissions");
                err.code = 50013;
                throw err;
            }
            return restrictedMessage;
        }
    };

    await editMessageWithBannerPayload(restrictedMessage, bannerOpts => buildPanelPayload({
        mode,
        panelState: { targetGuildId: "123456789012345678" },
        readyCount: 10,
        targetGuildName: "Target",
        ...bannerOpts
    }));

    assert.equal(fallbackCalls.length, 2);
    assert.equal(fallbackCalls[1].files, undefined);
    assert.equal(fallbackCalls[1].embeds[0].toJSON().image, undefined);

    // Aborts 50013 fallback edit cleanly when beforeRetry returns null (e.g., job already finished)
    const guardedCalls = [];
    const guardedMsg = {
        attachments: new Map([["1", { name: JOIN_PANEL_BANNER_ATTACHMENT_NAME }]]),
        edit: async payload => {
            guardedCalls.push(payload);
            const err = new Error("Missing Permissions");
            err.code = 50013;
            throw err;
        }
    };
    const skippedRes = await editMessageWithBannerPayload(
        guardedMsg,
        bannerOpts => buildPanelPayload({
            mode,
            panelState: { targetGuildId: "123456789012345678" },
            readyCount: 10,
            targetGuildName: "Target",
            ...bannerOpts
        }),
        true,
        { beforeRetry: () => null }
    );
    assert.equal(skippedRes, null);
    assert.equal(guardedCalls.length, 1);
});

test("Panel 2 modal sync and finished panel sync reuse retained attachments with id and fall back to upload without id", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const mode = getMode("ALL_TO_TARGET");
    const edits = [];
    const retainedAttachment = { id: "att-1", name: JOIN_PANEL_BANNER_ATTACHMENT_NAME };
    const panelMessage = {
        id: "msg-1",
        attachments: new Map([["att-1", retainedAttachment]]),
        edit: async payload => {
            edits.push(payload);
            return panelMessage;
        }
    };
    const fakeClient = {
        channels: {
            fetch: async () => ({
                messages: {
                    fetch: async () => panelMessage
                }
            })
        },
        guilds: { cache: new Map() }
    };

    await modalTest._syncPanelMessage({
        client: fakeClient,
        channelId: "chan-1",
        messageId: "msg-1",
        mode,
        panelState: { targetGuildId: "123456789012345678", mode: mode.id },
        readyCount: 25,
        validation: { sourceGuildName: null, targetGuildName: "Target Guild" }
    });

    assert.equal(edits.length, 1);
    assert.equal(edits[0].files, undefined);
    assert.deepEqual(edits[0].attachments, [retainedAttachment]);
    assert.equal(edits[0].embeds[0].toJSON().image?.url, `attachment://${JOIN_PANEL_BANNER_ATTACHMENT_NAME}`);

    await syncFinishedPanelMessage({
        client: fakeClient,
        panel: { channelId: "chan-1", messageId: "msg-1" },
        job: { id: "job-1" },
        mode,
        readyCount: 5,
        liveJob: null,
        summaryText: "เสร็จสิ้น",
        targetGuildName: "Target Guild"
    });

    assert.equal(edits.length, 2);
    assert.equal(edits[1].files, undefined);
    assert.deepEqual(edits[1].attachments, [retainedAttachment]);
    assert.equal(edits[1].embeds[0].toJSON().image?.url, `attachment://${JOIN_PANEL_BANNER_ATTACHMENT_NAME}`);

    panelMessage.attachments = new Map([["att-no-id", { name: JOIN_PANEL_BANNER_ATTACHMENT_NAME }]]);
    await modalTest._syncPanelMessage({
        client: fakeClient,
        channelId: "chan-1",
        messageId: "msg-1",
        mode,
        panelState: { targetGuildId: "123456789012345678", mode: mode.id },
        readyCount: 25,
        validation: { sourceGuildName: null, targetGuildName: "Target Guild" }
    });
    assert.equal(edits.length, 3);
    assert.equal(edits[2].files?.length, 1);
    assert.equal(edits[2].files[0].name, JOIN_PANEL_BANNER_ATTACHMENT_NAME);
});

test("Launcher mode select update preserves banner file inside embed", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const oldOwnerId = config.system.ownerId;
    config.system.ownerId = "123456789012345678";
    const repoDesc = Object.getOwnPropertyDescriptor(database.repositories, "joinCampaign");
    const updatedPayloads = [];

    try {
        Object.defineProperty(database.repositories, "joinCampaign", {
            configurable: true,
            get: () => ({
                findActiveRunningJob: () => null,
                findPanelByChannelId: () => ({ messageId: "msg-1", channelId: "chan-1", mode: "ALL_TO_TARGET" }),
                savePanel: () => {}
            })
        });

        const interaction = {
            customId: IDS.SELECT_MODE,
            values: ["GUILD_TO_TARGET"],
            channelId: "chan-1",
            guildId: "987654321098765432",
            user: { id: "123456789012345678" },
            message: {
                id: "msg-1",
                attachments: new Map([["att-1", { name: JOIN_PANEL_BANNER_ATTACHMENT_NAME }]])
            },
            isStringSelectMenu: () => true,
            isButton: () => false,
            isModalSubmit: () => false,
            update: async payload => {
                updatedPayloads.push(payload);
            }
        };

        const handled = await handleJoinCampaignInteraction(interaction, {});
        assert.equal(handled, true);
        assert.equal(updatedPayloads.length, 1);
        assert.equal(updatedPayloads[0].files?.length, 1);
        assert.equal(updatedPayloads[0].files[0].name, JOIN_PANEL_BANNER_ATTACHMENT_NAME);
        assert.equal(updatedPayloads[0].embeds[0].toJSON().image?.url, `attachment://${JOIN_PANEL_BANNER_ATTACHMENT_NAME}`);
    } finally {
        config.system.ownerId = oldOwnerId;
        if (repoDesc) Object.defineProperty(database.repositories, "joinCampaign", repoDesc);
    }
});

test("resolveMessageBannerOptions disables files and attachment ref when panel originally had no banner", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const opts = resolveMessageBannerOptions({ attachments: new Map(), embeds: [] });
    assert.deepEqual(opts, { includeFiles: false, allowAttachmentReference: false });
});

test("Launcher mode select retries update without banner file on 50013 Missing Permissions", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const oldOwnerId = config.system.ownerId;
    config.system.ownerId = "123456789012345678";
    const repoDesc = Object.getOwnPropertyDescriptor(database.repositories, "joinCampaign");
    const updateCalls = [];

    try {
        Object.defineProperty(database.repositories, "joinCampaign", {
            configurable: true,
            get: () => ({
                findActiveRunningJob: () => null,
                findPanelByChannelId: () => ({ messageId: "msg-1", channelId: "chan-1", mode: "ALL_TO_TARGET" }),
                savePanel: () => {}
            })
        });

        const interaction = {
            customId: IDS.SELECT_MODE,
            values: ["GUILD_TO_TARGET"],
            channelId: "chan-1",
            guildId: "987654321098765432",
            user: { id: "123456789012345678" },
            message: {
                id: "msg-1",
                attachments: new Map([["att-1", { name: JOIN_PANEL_BANNER_ATTACHMENT_NAME }]])
            },
            isStringSelectMenu: () => true,
            isButton: () => false,
            isModalSubmit: () => false,
            update: async payload => {
                updateCalls.push(payload);
                if (payload.files) {
                    const err = new Error("Missing Permissions");
                    err.code = 50013;
                    throw err;
                }
            }
        };

        const handled = await handleJoinCampaignInteraction(interaction, {});
        assert.equal(handled, true);
        assert.equal(updateCalls.length, 2);
        assert.equal(updateCalls[0].files?.length, 1);
        assert.equal(updateCalls[1].files, undefined);
        assert.equal(updateCalls[1].embeds[0].toJSON().image, undefined);
    } finally {
        config.system.ownerId = oldOwnerId;
        if (repoDesc) Object.defineProperty(database.repositories, "joinCampaign", repoDesc);
    }
});

test("resolveMessageBannerOptions reuses existing Discord attachment id or CDN URL without re-uploading GIF and falls back on 50013", async () => {
    const mode = getMode("ALL_TO_TARGET");
    const att = { id: "att-persisted-1", name: JOIN_PANEL_BANNER_ATTACHMENT_NAME };
    const optsFromId = resolveMessageBannerOptions({ attachments: new Map([["att-persisted-1", att]]) });
    assert.equal(optsFromId.includeFiles, false);
    assert.equal(optsFromId.allowAttachmentReference, true);
    assert.deepEqual(optsFromId.retainedAttachments, [att]);

    const launcherWithId = require("../features/joinCampaign/ui/panelBuilder").buildLauncherPanelPayload({
        mode,
        ...optsFromId
    });
    assert.equal(launcherWithId.files, undefined);
    assert.deepEqual(launcherWithId.attachments, [att]);

    const cdnUrl = `https://cdn.discordapp.com/attachments/1/2/${JOIN_PANEL_BANNER_ATTACHMENT_NAME}?ex=1`;
    const optsFromCdn = resolveMessageBannerOptions({
        attachments: new Map(),
        embeds: [{ image: { url: cdnUrl } }]
    });
    assert.equal(optsFromCdn.includeFiles, false);
    assert.equal(optsFromCdn.bannerImageUrl, cdnUrl);
    const panelWithCdn = buildPanelPayload({ mode, readyCount: 3, targetGuildName: "Target", ...optsFromCdn });
    assert.equal(panelWithCdn.files, undefined);
    assert.equal(panelWithCdn.embeds[0].toJSON().image?.url, cdnUrl);

    const editCalls = [];
    const restrictedMsg = {
        attachments: [att],
        edit: async payload => {
            editCalls.push(payload);
            if (payload.attachments) {
                const err = new Error("Missing Permissions");
                err.code = 50013;
                throw err;
            }
            return restrictedMsg;
        }
    };
    await editMessageWithBannerPayload(restrictedMsg, bannerOpts => buildPanelPayload({
        mode,
        readyCount: 3,
        targetGuildName: "Target",
        ...bannerOpts
    }));
    assert.equal(editCalls.length, 2);
    assert.equal(editCalls[1].attachments, undefined);
    assert.equal(editCalls[1].embeds[0].toJSON().image, undefined);
});
