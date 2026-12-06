'use strict';

const {
    ContainerBuilder,
    SectionBuilder,
    TextDisplayBuilder,
    SeparatorBuilder,
    SeparatorSpacingSize,
    MediaGalleryBuilder,
    MediaGalleryItemBuilder,
    ThumbnailBuilder,
    LabelBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    MessageFlags
} = require('discord.js');

function resolveAccentColor(color) {
    if (typeof color === 'number' && Number.isFinite(color)) return color;
    if (typeof color === 'string') {
        const hex = color.trim().replace(/^#/, '');
        if (/^[0-9a-f]{6}$/i.test(hex)) {
            return Number.parseInt(hex, 16);
        }
    }
    return Number.parseInt("CC66FF", 16);
}

function buildTextDisplay(content) {
    return new TextDisplayBuilder().setContent(String(content ?? '').slice(0, 4000));
}

function buildSeparator({ divider = true, large = false } = {}) {
    return new SeparatorBuilder()
        .setDivider(Boolean(divider))
        .setSpacing(large ? SeparatorSpacingSize.Large : SeparatorSpacingSize.Small);
}

function buildContainerCard({
    accentColor = null,
    spoiler = false,
    sections = [],
    textBlocks = [],
    actionRows = [],
    galleryUrls = [],
    separateBlocks = true
} = {}) {
    const container = new ContainerBuilder();
    if (accentColor !== null && accentColor !== undefined) {
        container.setAccentColor(resolveAccentColor(accentColor));
    }
    if (spoiler) {
        container.setSpoiler(true);
    }

    for (const section of sections) {
        if (section) container.addSectionComponents(section);
    }

    textBlocks.forEach((block, idx) => {
        if (!block) return;
        if (idx > 0 && separateBlocks) {
            container.addSeparatorComponents(buildSeparator());
        }
        container.addTextDisplayComponents(
            typeof block === 'string' ? buildTextDisplay(block) : block
        );
    });

    if (galleryUrls.length > 0) {
        const items = galleryUrls.slice(0, 10).map((url) => new MediaGalleryItemBuilder().setURL(url));
        container.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(items));
    }

    for (const row of actionRows) {
        if (row) container.addActionRowComponents(row);
    }

    return container;
}

function buildThumbnailSection({ lines = [], thumbnailUrl = null } = {}) {
    const section = new SectionBuilder();
    for (const line of lines.slice(0, 3)) {
        section.addTextDisplayComponents(buildTextDisplay(line));
    }
    if (thumbnailUrl) {
        section.setThumbnailAccessory(new ThumbnailBuilder().setURL(thumbnailUrl));
    }
    return section;
}

function buildComponentsV2Payload({
    containers = [],
    ephemeral = false,
    suppressNotifications = false,
    files = undefined
} = {}) {
    let flags = MessageFlags.IsComponentsV2;
    if (ephemeral) flags |= MessageFlags.Ephemeral;
    if (suppressNotifications) flags |= MessageFlags.SuppressNotifications;
    const payload = {
        components: containers.filter(Boolean),
        flags
    };
    if (Array.isArray(files) && files.length > 0) {
        payload.files = files;
    }
    return payload;
}

function buildLabelModal({ customId, title, fields = [] } = {}) {
    const modal = new ModalBuilder()
        .setCustomId(customId)
        .setTitle(String(title || '').slice(0, 45));

    const labels = fields.slice(0, 5).map((field) => {
        const input = new TextInputBuilder()
            .setCustomId(field.customId)
            .setStyle(field.paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short)
            .setRequired(field.required !== false);
        if (field.placeholder) input.setPlaceholder(field.placeholder);
        if (field.value) input.setValue(String(field.value));
        if (field.minLength !== undefined) input.setMinLength(field.minLength);
        if (field.maxLength !== undefined) input.setMaxLength(field.maxLength);

        const label = new LabelBuilder()
            .setLabel(field.label)
            .setTextInputComponent(input);
        if (field.description) label.setDescription(field.description);
        return label;
    });

    modal.addLabelComponents(labels);
    return modal;
}

module.exports = {
    resolveAccentColor,
    buildTextDisplay,
    buildSeparator,
    buildContainerCard,
    buildThumbnailSection,
    buildComponentsV2Payload,
    buildLabelModal
};
