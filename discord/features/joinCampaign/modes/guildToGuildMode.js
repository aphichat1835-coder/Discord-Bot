"use strict";

const emoji = require("../ui/emojis");

function formatGuildDisplay(guildId, guildName) {
    if (!guildId) return "ยังไม่ได้ระบุ";
    if (guildName) return `${guildName} (\`${guildId}\`)`;
    return `\`${guildId}\``;
}

class GuildToGuildMode {
    get id() {
        return "GUILD_TO_GUILD";
    }

    get label() {
        return "เฉพาะเซิฟดึงเซิฟ";
    }

    get description() {
        return "ดึงเฉพาะสมาชิกที่ยืนยันตัวตนจากเซิร์ฟเวอร์ต้นทางไปยังเซิร์ฟเวอร์ปลายทาง";
    }

    get selectEmoji() {
        return emoji.members;
    }

    get requiresSource() {
        return true;
    }

    getBaseModalFields(current = {}) {
        return [
            {
                id: "source_guild_id",
                label: "ไอดีเซิร์ฟเวอร์ต้นทาง",
                placeholder: "ใส่ไอดีเซิร์ฟเวอร์ต้นทาง (ตัวเลข 17–22 หลัก)",
                required: true,
                value: current.sourceGuildId || ""
            },
            {
                id: "target_guild_id",
                label: "ไอดีเซิร์ฟเวอร์ปลายทาง",
                placeholder: "ใส่ไอดีเซิร์ฟเวอร์ปลายทาง (ตัวเลข 17–22 หลัก)",
                required: true,
                value: current.targetGuildId || ""
            }
        ];
    }

    getBaseSetupFields(current = {}) {
        return this.getBaseModalFields(current);
    }

    buildMongoFilter(baseConfig = {}) {
        const sourceGuildId = String(baseConfig.sourceGuildId || "").trim();
        return {
            "lastVerify.guildId": sourceGuildId,
            "lastVerify.result": "success"
        };
    }

    resolveCandidateFilter(baseConfig = {}) {
        return this.buildMongoFilter(baseConfig);
    }

    formatPanelFields({ panelState, readyCount, liveJob, sourceGuildName, targetGuildName }) {
        const sourceDisplay = formatGuildDisplay(panelState.sourceGuildId, sourceGuildName);
        const targetDisplay = formatGuildDisplay(panelState.targetGuildId, targetGuildName);

        let readyDisplay = "รอระบุเซิร์ฟเวอร์ปลายทาง";
        if (readyCount !== null && readyCount !== undefined) {
            readyDisplay = `**${Number(readyCount).toLocaleString("th-TH")}** คน`;
        } else if (panelState.targetGuildId) {
            readyDisplay = "กำลังตรวจสอบ...";
        }

        return [
            {
                name: `${emoji.sparkle} รูปแบบการดึง`,
                value: `**${this.label}**`,
                inline: false
            },
            {
                name: `${emoji.server} เซิร์ฟเวอร์ต้นทาง`,
                value: sourceDisplay,
                inline: true
            },
            {
                name: `${emoji.server} เซิร์ฟเวอร์ปลายทาง`,
                value: targetDisplay,
                inline: true
            },
            {
                name: `${emoji.members} สมาชิกพร้อมดึงเข้า`,
                value: readyDisplay,
                inline: false
            }
        ];
    }
}

module.exports = new GuildToGuildMode();
