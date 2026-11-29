"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { ActivityType, ChannelType, GatewayIntentBits } = require("discord.js");
const {
    AttachmentBuilder,
    MessageActionRow,
    MessageButton,
    MessageEmbed,
    MessageSelectMenu,
    Modal,
    TextInputComponent
} = require("../core/discordBuilders");
const {
    Intents,
    getLegacyChannelType,
    resolveActivityType,
    resolveChannelType
} = require("../core/discordMappings");

test("Discord v14 split modules remove discordCompat.js cleanly", () => {
    // nosemgrep -- fixed literal directory for module split assertion.
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const coreFiles = fs.readdirSync(path.resolve(__dirname, "../core"));
    assert.equal(coreFiles.includes("discordCompat.js"), false);
    assert.equal(typeof AttachmentBuilder, "function");
    assert.equal(typeof MessageActionRow, "function");
    assert.equal(typeof MessageSelectMenu, "function");
    assert.equal(typeof Modal, "function");
    assert.equal(typeof TextInputComponent, "function");
    assert.equal(Intents.FLAGS.GUILDS, GatewayIntentBits.Guilds);
});

test("Discord v14 compatibility preserves existing component and embed payloads", () => {
    const button = new MessageButton()
        .setCustomId("compat_action")
        .setLabel("Compat")
        .setStyle("SUCCESS");
    const embed = new MessageEmbed().addField("สถานะ", "พร้อม", true);

    assert.equal(button.toJSON().style, 3);
    assert.equal(button.customId, "compat_action");
    assert.deepEqual(embed.toJSON().fields, [{ name: "สถานะ", value: "พร้อม", inline: true }]);
});

test("Discord v14 compatibility maps legacy channel and activity identifiers", () => {
    assert.equal(resolveChannelType("GUILD_TEXT"), ChannelType.GuildText);
    assert.equal(getLegacyChannelType(ChannelType.GuildVoice), "GUILD_VOICE");
    assert.equal(resolveActivityType("WATCHING"), ActivityType.Watching);
    assert.equal(resolveChannelType("GUILD_STORE"), null);
    assert.equal(resolveChannelType(12345), 12345);
});
