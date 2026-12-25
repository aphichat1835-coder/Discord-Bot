"use strict";

const { sanitizeLogText } = require("./safeLogger");
const webhooks = require("./webhooks");

const attachedClients = new WeakSet();
const OPEN_ALERT_SHARDS_MAX = 500;

function formatElapsedDuration(ms) {
    const totalSec = Math.max(1, Math.round(ms / 1000));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    if (mins > 0 && secs > 0) return `${mins} นาที ${secs} วินาที`;
    if (mins > 0) return `${mins} นาที`;
    return `${secs} วินาที`;
}

function safeLabel(value, fallback) {
    const raw = value !== undefined && value !== null && value !== "" ? value : fallback;
    const clean = sanitizeLogText(String(raw !== undefined && raw !== null ? raw : "unknown")).trim();
    return clean.slice(0, 120) || "unknown";
}

function registerGatewayDiagnostics(client, options = {}) {
    if (!client?.on || attachedClients.has(client)) return false;
    attachedClients.add(client);
    const clientName = safeLabel(options.clientName, "discord");
    const context = safeLabel(options.context, "runtime");
    const prefix = `[GATEWAY] client=${clientName} context=${context}`;
    const openShardAlerts = new Map();
    const pendingResolutions = new Map();
    const latestShardIncidents = new Map();
    let shardIncidentSeq = 0;

    function markShardAlertOpen(sId) {
        const key = `${clientName}:${sId}`;
        pendingResolutions.delete(key);
        if (!openShardAlerts.has(key)) {
            if (openShardAlerts.size >= OPEN_ALERT_SHARDS_MAX) {
                const oldest = openShardAlerts.keys().next().value;
                if (oldest !== undefined) openShardAlerts.delete(oldest);
            }
            const incidentId = ++shardIncidentSeq;
            if (latestShardIncidents.has(key)) {
                latestShardIncidents.delete(key);
            } else if (latestShardIncidents.size >= OPEN_ALERT_SHARDS_MAX) {
                const oldest = latestShardIncidents.keys().next().value;
                if (oldest !== undefined) latestShardIncidents.delete(oldest);
            }
            latestShardIncidents.set(key, incidentId);
            openShardAlerts.set(key, { openedAt: Date.now(), incidentId });
        }
    }

    function consumeShardAlertOpen(sId) {
        const key = `${clientName}:${sId}`;
        const entry = openShardAlerts.get(key) || pendingResolutions.get(key) || null;
        openShardAlerts.delete(key);
        pendingResolutions.delete(key);
        return entry;
    }

    function restorePendingResolution(sId, entry) {
        if (!entry) return;
        const key = `${clientName}:${sId}`;
        if (latestShardIncidents.get(key) !== entry.incidentId) return;
        if (!openShardAlerts.has(key) && !pendingResolutions.has(key)) {
            if (pendingResolutions.size >= OPEN_ALERT_SHARDS_MAX) {
                const oldest = pendingResolutions.keys().next().value;
                if (oldest !== undefined) pendingResolutions.delete(oldest);
            }
            pendingResolutions.set(key, entry);
        }
    }

    client.on("error", error => {
        const msg = safeLabel(error?.message, error);
        console.error(`${prefix} event=error message=${msg}`);
        markShardAlertOpen("0");
        webhooks.sendWebhookEvent({
            target: "ALERT",
            severity: "ERROR",
            category: "GATEWAY",
            code: "gateway.error",
            state: "OPEN",
            title: "การเชื่อมต่อ Gateway ขัดข้อง",
            description: `\`\`\`\n${msg}\n\`\`\``,
            fields: [
                { name: "Client", value: clientName, inline: true },
                { name: "รหัส", value: String(error?.code || error?.name || "gateway_error"), inline: true }
            ],
            dedupeKey: `gateway-error:${clientName}`,
            dedupeMs: 5 * 60 * 1000
        }).catch(() => {});
    });

    client.on("shardError", (error, shardId) => {
        const sId = safeLabel(shardId, "unknown");
        const msg = safeLabel(error?.message, error);
        console.error(`${prefix} event=shardError shard=${sId} message=${msg}`);
        markShardAlertOpen(sId);
        webhooks.sendWebhookEvent({
            target: "ALERT",
            severity: "ERROR",
            category: "GATEWAY",
            code: "gateway.shard_error",
            state: "OPEN",
            title: `Shard ${sId} เกิดข้อผิดพลาด`,
            description: `\`\`\`\n${msg}\n\`\`\``,
            fields: [
                { name: "Client", value: clientName, inline: true },
                { name: "Shard", value: sId, inline: true },
                { name: "รหัส", value: String(error?.code || error?.name || "shard_error"), inline: true }
            ],
            dedupeKey: `gateway-shard-error:${clientName}:${sId}`,
            dedupeMs: 5 * 60 * 1000
        }).catch(() => {});
    });

    client.on("shardDisconnect", (closeEvent, shardId) => {
        const sId = safeLabel(shardId, "unknown");
        const code = safeLabel(closeEvent?.code, "unknown");
        console.warn(`${prefix} event=shardDisconnect shard=${sId} code=${code}`);
        markShardAlertOpen(sId);
        webhooks.sendWebhookEvent({
            target: "ALERT",
            severity: "WARNING",
            category: "GATEWAY",
            code: "gateway.shard_disconnected",
            state: "OPEN",
            title: `Shard ${sId} หลุดจาก Gateway`,
            description: `บอทตัดการเชื่อมต่อชั่วคราว และกำลังรอเชื่อมต่อกลับอัตโนมัติ`,
            fields: [
                { name: "Client", value: clientName, inline: true },
                { name: "Shard", value: sId, inline: true },
                { name: "Close Code", value: code, inline: true }
            ],
            dedupeKey: `gateway-shard-disconnect:${clientName}:${sId}`,
            dedupeMs: 3 * 60 * 1000
        }).catch(() => {});
    });

    client.on("shardReconnecting", shardId => {
        const sId = safeLabel(shardId, "unknown");
        console.warn(`${prefix} event=shardReconnecting shard=${sId}`);
        webhooks.sendWebhookEvent({
            target: "LOG",
            severity: "INFO",
            category: "GATEWAY",
            code: "gateway.shard_reconnecting",
            title: `Shard ${sId} กำลังเชื่อมต่อใหม่`,
            description: `Gateway กำลังรีเชื่อมต่อ Shard ${sId} (${clientName})`,
            fields: [
                { name: "Client", value: clientName, inline: true },
                { name: "Shard", value: sId, inline: true }
            ],
            dedupeKey: `gateway-shard-reconnect:${clientName}:${sId}`,
            dedupeMs: 2 * 60 * 1000
        }).catch(() => {});
    });

    client.on("shardResume", (shardId, replayedEvents) => {
        const sId = safeLabel(shardId, "unknown");
        const replayed = Number.isFinite(Number(replayedEvents)) ? Number(replayedEvents) : 0;
        const alertEntry = consumeShardAlertOpen(sId);
        const hadOpenAlert = alertEntry !== null;
        console.log(`${prefix} event=shardResume shard=${sId} replayed=${replayed}`);
        const downtimeText = hadOpenAlert ? ` (ใช้เวลา ${formatElapsedDuration(Date.now() - alertEntry.openedAt)})` : "";
        Promise.resolve(webhooks.sendWebhookEvent({
            target: hadOpenAlert ? "ALERT" : "LOG",
            severity: "SUCCESS",
            category: "GATEWAY",
            code: "gateway.shard_resumed",
            state: hadOpenAlert ? "RESOLVED" : undefined,
            title: `Shard ${sId} กลับมาเชื่อมต่อแล้ว`,
            description: `เชื่อมต่อ Gateway กลับมาปกติ${downtimeText}`,
            fields: [
                { name: "Client", value: clientName, inline: true },
                { name: "Shard", value: sId, inline: true },
                { name: "Event ย้อนหลัง", value: `${replayed} รายการ`, inline: true }
            ],
            dedupeKey: hadOpenAlert
                ? `gateway-shard-resume:${clientName}:${sId}:${alertEntry.incidentId}`
                : `gateway-shard-resume:${clientName}:${sId}`,
            dedupeMs: 2 * 60 * 1000
        }))
            .then((delivered) => {
                if (hadOpenAlert && delivered === false) {
                    restorePendingResolution(sId, alertEntry);
                }
            })
            .catch(() => {
                if (hadOpenAlert) {
                    restorePendingResolution(sId, alertEntry);
                }
            });
    });

    return true;
}

module.exports = { registerGatewayDiagnostics };
