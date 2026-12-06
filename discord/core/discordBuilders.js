"use strict";

const {
    ActionRowBuilder,
    AttachmentBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    ModalBuilder,
    StringSelectMenuBuilder,
    TextInputBuilder,
    TextInputStyle
} = require("discord.js");
const componentsV2 = require("./componentsV2");

const LEGACY_BUTTON_STYLES = Object.freeze({
    PRIMARY: ButtonStyle.Primary,
    SECONDARY: ButtonStyle.Secondary,
    SUCCESS: ButtonStyle.Success,
    DANGER: ButtonStyle.Danger,
    LINK: ButtonStyle.Link,
    PREMIUM: ButtonStyle.Premium
});

const LEGACY_TEXT_INPUT_STYLES = Object.freeze({
    SHORT: TextInputStyle.Short,
    PARAGRAPH: TextInputStyle.Paragraph
});

class MessageEmbed extends EmbedBuilder {
    addField(name, value, inline = false) {
        return this.addFields({ name, value, inline });
    }
}

class MessageButton extends ButtonBuilder {
    get customId() {
        return this.data.custom_id;
    }

    setStyle(style) {
        return super.setStyle(LEGACY_BUTTON_STYLES[style] ?? style);
    }
}

class TextInputComponent extends TextInputBuilder {
    setStyle(style) {
        return super.setStyle(LEGACY_TEXT_INPUT_STYLES[style] ?? style);
    }
}

module.exports = {
    AttachmentBuilder,
    MessageActionRow: ActionRowBuilder,
    MessageButton,
    MessageEmbed,
    MessageSelectMenu: StringSelectMenuBuilder,
    Modal: ModalBuilder,
    TextInputComponent,
    ...componentsV2
};
