"use strict";

const { canSendAlert, recordAlertSent } = require("../../maintenance/quota");
const webhooks = require("../../../../discord/core/webhooks");

function notifyBufferDropped(repoName, dropCount, maxCap, totalDropped) {
    const alertKey = `sqlite_buffer_dropped_${repoName}`;
    if (!canSendAlert(alertKey)) return;
    recordAlertSent(alertKey);

    try {
        const unixNow = Math.floor(Date.now() / 1000);
        webhooks.sendWebhookEvent({
            target: "ALERT",
            severity: "WARNING",
            category: "DATA",
            code: "sqlite.telemetry.buffer_dropped",
            title: `คิวพักข้อมูล Telemetry ล้น (${repoName})`,
            description: `Buffer เต็มความจุ (${maxCap} รายการ) จึงตัดรายการเก่าสุดออก ${dropCount} รายการเพื่อกัน RAM ล้น`,
            context: {
                "Repository": repoName,
                "ตัดออกรอบนี้": `${dropCount} รายการ`,
                "ความจุสูงสุด": `${maxCap} รายการ`,
                "ตัดออกสะสม": `${totalDropped} รายการ`
            },
            fields: [
                { name: "เวลา", value: `<t:${unixNow}:T> (<t:${unixNow}:R>)`, inline: true, raw: true }
            ]
        }).catch(() => {});
    } catch (_) {
        // Best-effort alert webhook dispatch for telemetry buffer drop
    }
}

function notifyP1Dropped(repoName, p1DropCount, totalDropped) {
    const alertKey = `sqlite_buffer_p1_dropped_${repoName}`;
    if (!canSendAlert(alertKey)) return;
    recordAlertSent(alertKey);

    try {
        const unixNow = Math.floor(Date.now() / 1000);
        webhooks.sendWebhookEvent({
            target: "ALERT",
            severity: "CRITICAL",
            category: "DATA",
            code: "sqlite.telemetry.p1_dropped",
            title: `ข้อมูลสำคัญ (P1) ในคิวสูญหาย (${repoName})`,
            description: `Buffer เต็มและพื้นที่เขียนถูกระงับ จึงจำเป็นต้องตัดข้อมูล P1 ออก ${p1DropCount} รายการ`,
            context: {
                "Repository": repoName,
                "P1 ที่หายไป": `${p1DropCount} รายการ`,
                "ตัดออกสะสม": `${totalDropped} รายการ`
            },
            fields: [
                { name: "เวลา", value: `<t:${unixNow}:T> (<t:${unixNow}:R>)`, inline: true, raw: true }
            ]
        }).catch(() => {});
    } catch (_) {
        // Best-effort alert webhook dispatch for telemetry buffer drop
    }
}

function formatAlertDetails(details) {
    if (details == null) return "";
    if (details instanceof Error) {
        return details.stack || details.message;
    }
    if (typeof details === "object") {
        try {
            return JSON.stringify(details);
        } catch (_) {
            return "[Circular/Unserializable]";
        }
    }
    return String(details);
}

function notifyP0SpoolFailed(repoName, reason, details = {}) {
    const alertKey = `sqlite_p0_spool_failed_${repoName}`;
    if (!canSendAlert(alertKey)) return;
    recordAlertSent(alertKey);

    const formattedDetails = formatAlertDetails(details);

    try {
        const unixNow = Math.floor(Date.now() / 1000);
        webhooks.sendWebhookEvent({
            target: "ALERT",
            severity: "CRITICAL",
            category: "DATABASE",
            code: "sqlite.telemetry.p0_journal_degraded",
            title: `P0 Emergency Journal บันทึกไม่สำเร็จ (${repoName})`,
            description: `ไม่สามารถเขียนเหตุการณ์ฉุกเฉินลงไฟล์สำรองได้ (${reason})`,
            context: {
                "Repository": repoName,
                "สาเหตุ": String(reason),
                "รายละเอียด": formattedDetails
            },
            fields: [
                { name: "เวลา", value: `<t:${unixNow}:T> (<t:${unixNow}:R>)`, inline: true, raw: true }
            ]
        }).catch(() => {});
    } catch (err) {
        // Silently ignore p0 spool alert dispatch errors
    }
}

module.exports = {
    notifyBufferDropped,
    notifyP1Dropped,
    notifyP0SpoolFailed
};
