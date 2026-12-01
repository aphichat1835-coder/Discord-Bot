"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { EventEmitter } = require("node:events");
const webhooks = require("../core/webhooks");
const { registerGatewayDiagnostics } = require("../core/gatewayDiagnostics");

test("systemAlertForwarding: shardReconnecting and shardResume route to ALERT and set RESOLVED only when closing an open alert", () => {
    const client = new EventEmitter();
    const dispatched = [];
    const origSend = webhooks.sendWebhookEvent;
    webhooks.sendWebhookEvent = async (event) => {
        dispatched.push(event);
        return true;
    };

    try {
        registerGatewayDiagnostics(client, { clientName: "test-bot", context: "unit-test" });

        // 1. Plain reconnect without prior alert -> ALERT target with state undefined
        client.emit("shardReconnecting", 0);
        client.emit("shardResume", 0, 2);
        assert.equal(dispatched.length, 2);
        assert.equal(dispatched[0].target, "ALERT");
        assert.equal(dispatched[1].target, "ALERT");
        assert.equal(dispatched[1].state, undefined);
        assert.equal(dispatched[1].code, "gateway.shard_resumed");

        // 2. Resume after shardDisconnect -> green RESOLVED card on ALERT
        client.emit("shardDisconnect", { code: 1006 }, 0);
        client.emit("shardResume", 0, 5);
        assert.equal(dispatched.length, 4);
        const alert = dispatched[3];
        assert.equal(alert.target, "ALERT");
        assert.equal(alert.severity, "SUCCESS");
        assert.equal(alert.state, "RESOLVED");
        assert.equal(alert.code, "gateway.shard_resumed");
        assert.match(alert.title, /กลับมาเชื่อมต่อแล้ว/);
    } finally {
        webhooks.sendWebhookEvent = origSend;
    }
});

test("systemAlertForwarding: command unhandled error forwards to ALERT_WEBHOOK_URL", async () => {
    const commands = require("../commands");
    const dispatched = [];
    const origSend = webhooks.sendWebhookEvent;
    webhooks.sendWebhookEvent = async (event) => {
        dispatched.push(event);
        return true;
    };

    const mockInteraction = {
        commandName: "broken-command",
        user: { id: "123456789012345678", tag: "tester#0001" },
        guild: { id: "987654321098765432", name: "Test Guild" },
        guildId: "987654321098765432",
        channelId: "111222333444555666",
        isChatInputCommand: () => {
            throw new Error("Simulated unexpected crash in command handler");
        },
        replied: false,
        deferred: false,
        reply: async () => {},
        followUp: async () => {},
        editReply: async () => {}
    };

    try {
        await commands.handleInteraction(mockInteraction, null, null);

        assert.equal(dispatched.length, 1);
        const alert = dispatched[0];
        assert.equal(alert.target, "ALERT");
        assert.equal(alert.severity, "ERROR");
        assert.equal(alert.category, "COMMAND");
        assert.equal(alert.code, "command.unhandled_error");
        assert.equal(alert.state, "OPEN");
        assert.ok(alert.description.includes("Simulated unexpected crash"));
        assert.equal(alert.context["คำสั่ง / ID"], "broken-command");
    } finally {
        webhooks.sendWebhookEvent = origSend;
    }
});

test("systemAlertForwarding: payload builder preserves RESOLVED state and green color for alert webhooks", () => {
    const payload = webhooks.buildWebhookEventPayload({
        target: "ALERT",
        severity: "SUCCESS",
        category: "GATEWAY",
        code: "gateway.shard_resumed",
        state: "RESOLVED",
        title: "Shard 0 กลับมาเชื่อมต่อแล้ว",
        description: "เชื่อมต่อ Gateway กลับมาปกติ",
        fields: [
            { name: "Shard", value: "0", inline: true }
        ]
    });

    assert.ok(payload.embeds && payload.embeds.length === 1);
    const embed = payload.embeds[0];
    assert.equal(embed.color, 0x57F287); // Colors.Green
    assert.match(embed.title, /GATEWAY/);
    assert.match(embed.author.name, /PHOMUEANGTAI • ระบบกลับมาปกติ/);
    assert.equal(embed.fields.some(f => f.name === "สถานะ"), false, "RESOLVED boilerplate field omitted unless explicitly supplied");
});

test("systemAlertForwarding: initLogCapture formats console errors cleanly and mutes noisy lines", () => {
    const system = require("../index/system");
    const dispatched = [];
    const origSendAlert = webhooks.sendAlertWebhook;
    webhooks.sendAlertWebhook = async (payload) => {
        dispatched.push(payload);
        return true;
    };

    const origConsoleError = console.error;
    const origConsoleWarn = console.warn;
    const origConsoleLog = console.log;

    try {
        system.initLogCapture(100);

        console.error("[DATABASE] ❌ Failed to load approved guilds: Connection timeout");
        console.warn("[WORKER] ⚠️ VoiceConnection socket error for vc_12345: ETIMEDOUT");
        console.error("[FUTURE_MODULE] ❌ Sync failed: upstream 504");
        // Noisy lines that must be muted from ALERT forwarding
        console.warn("[GATEWAY] client=main-bot context=primary-runtime event=shardReconnecting shard=0");
        console.error("[DATABASE] ❌ Failed to get setting idleTimeoutHrs: connection <monitor> to 159.143.85.24:27017 timed out");

        assert.equal(dispatched.length, 3);

        // Error payload verification
        const errPayload = dispatched[0];
        assert.ok(errPayload.embeds && errPayload.embeds.length === 1);
        const errEmbed = errPayload.embeds[0];
        assert.equal(errEmbed.color, 0xED4245); // Red
        assert.match(errEmbed.title, /DATABASE · ข้อผิดพลาด \(Database\)/);
        assert.ok(errEmbed.description.includes("Failed to load approved guilds"));
        assert.equal(errEmbed.description.includes("[DATABASE]"), false, "Raw bracket prefix stripped");
        assert.equal(errEmbed.fields.some(f => f.name === "สิ่งที่ควรทำ" || f.name === "ผลกระทบ"), false, "AI boilerplate omitted");

        // Warning payload verification
        const warnPayload = dispatched[1];
        assert.ok(warnPayload.embeds && warnPayload.embeds.length === 1);
        const warnEmbed = warnPayload.embeds[0];
        assert.equal(warnEmbed.color, 0xFEE75C); // Yellow
        assert.match(warnEmbed.title, /VOICE · คำเตือน \(Voice Worker\)/);
        assert.ok(warnEmbed.description.includes("VoiceConnection socket error"));

        // Future unknown subsystem tag verification
        const futureEmbed = dispatched[2].embeds[0];
        assert.match(futureEmbed.title, /RUNTIME · ข้อผิดพลาด \(Future Module\)/);
        assert.equal(futureEmbed.description.includes("[FUTURE_MODULE]"), false);
        assert.ok(futureEmbed.description.includes("upstream 504"));
    } finally {
        console.error = origConsoleError;
        console.warn = origConsoleWarn;
        console.log = origConsoleLog;
        webhooks.sendAlertWebhook = origSendAlert;
    }
});

test("systemAlertForwarding: initLogCapture mutes normalized duplicate-alert lines and handles BOOT/DB_SCHEDULER tags", () => {
    const system = require("../index/system");
    const dispatched = [];
    const origSendAlert = webhooks.sendAlertWebhook;
    webhooks.sendAlertWebhook = async (payload) => {
        dispatched.push(payload);
        return true;
    };

    const origConsoleError = console.error;
    const origConsoleWarn = console.warn;
    const origConsoleLog = console.log;

    try {
        system.initLogCapture(100);

        // Must be muted even after normalizeRuntimeLine transforms "[SLASH] ❌ Error in" -> "[BOT] [❌ FAIL] [SLASH] Error in"
        console.error("[SLASH] ❌ Error in /clear: Invalid Webhook Token");
        console.error("[ROLE_BTN] ❌ Missing Permissions");
        console.error("[DB_SCHEDULER] ❌ Automated backup exception: disk full");
        console.error("[OAUTH_MANAGER] background sweep error: timeout");
        console.error("[WORKER] 💀 Max reconnect attempts (5) reached for sess_1. Aborting.");
        console.error("[BOOT] [❌ FAIL] [COMMANDS] Slash command registration could not start");
        console.error("[VerificationWebhook] Error recovering active job job_1:", new Error("boom"));
        console.error("[VerificationWebhook] performStartupRecovery failed:", new Error("boom"));
        console.error("[VerificationWebhook] Delivery failed for id=deliv_1:", "500");
        console.error("[VerificationWebhookManager] Worker error for guild=123:", new Error("boom"));
        console.warn("[JoinCampaign] ⚠️ งาน job_1 ถูกกู้คืนเกินขีดจำกัด (5 ครั้ง)");
        console.error("[JoinCampaign] ❌ ไม่สามารถกู้คืนงานเดิมได้:", "timeout");

        assert.equal(dispatched.length, 0, "Duplicate/per-session error lines must be muted after normalization");

        // Must not steal [BOOT] as subsystem label, and [DB_SCHEDULER] / [VerificationWebhook] must resolve clean labels
        console.error("[BOOT] [❌ FAIL] [ROUTES] Owner verification routes failed");
        console.error("[DB_SCHEDULER] ❌ WAL Checkpoint failed: SQLITE_BUSY");
        console.error("[VerificationWebhook] Unexpected queue corruption detected");

        assert.equal(dispatched.length, 3);

        const bootEmbed = dispatched[0].embeds[0];
        assert.match(bootEmbed.title, /RUNTIME · ข้อผิดพลาด \(Routes\)/);
        assert.equal(bootEmbed.title.includes("(Boot)"), false);

        const dbEmbed = dispatched[1].embeds[0];
        assert.match(dbEmbed.title, /DATABASE · ข้อผิดพลาด \(DB Scheduler\)/);
        const dbTimeField = dbEmbed.fields.find(f => f.name === "เวลา");
        assert.ok(dbTimeField);
        assert.match(dbTimeField.value, /^<t:\d+:T> \(<t:\d+:R>\)$/);
        assert.equal(dbTimeField.value.includes("\\>"), false, "Console alert timestamp must not be markdown-escaped");

        const verifyWebhookEmbed = dispatched[2].embeds[0];
        assert.match(verifyWebhookEmbed.title, /VERIFICATION · ข้อผิดพลาด \(Verification Webhook\)/);
    } finally {
        console.error = origConsoleError;
        console.warn = origConsoleWarn;
        console.log = origConsoleLog;
        webhooks.sendAlertWebhook = origSendAlert;
    }
});

test("systemAlertForwarding: mutes MongoDB TLS/network setting errors and dedupes 3-minute recurring errors", () => {
    const system = require("../index/system");
    const dispatched = [];
    const origSendAlert = webhooks.sendAlertWebhook;
    webhooks.sendAlertWebhook = async (payload) => {
        dispatched.push(payload);
        return true;
    };

    const origConsoleError = console.error;
    const origConsoleWarn = console.warn;
    const origConsoleLog = console.log;
    const origDateNow = Date.now;
    let fakeNow = Date.UTC(2023, 10, 14, 22, 13, 20);

    try {
        Date.now = () => fakeNow;
        system.initLogCapture(100);

        // MongoDB TLS & transient network setting errors must be muted completely
        console.error("[DATABASE] ❌ Failed to get setting idleTimeoutHrs: Client network socket disconnected before secure TLS connection was established");
        console.error("[DATABASE] ❌ Failed to get setting maintenanceMode: MongoServerSelectionError: connection refused");
        console.error("[DATABASE] ❌ Failed to set setting idleTimeoutHrs: read ECONNREFUSED 127.0.0.1:27017");
        assert.equal(dispatched.length, 0, "Transient MongoDB TLS/network setting errors must be muted");

        // Recurring non-muted error every 3 minutes must be deduped within the 5-minute window
        console.error("[DATABASE] ❌ Unexpected schema corruption in session index");
        fakeNow += 3 * 60 * 1000;
        console.error("[DATABASE] ❌ Unexpected schema corruption in session index");
        assert.equal(dispatched.length, 1, "Repeated error at +3m must be deduped within 5m window");

        // After >5 minutes window expires, it may alert again
        fakeNow += 5 * 60 * 1000 + 1;
        console.error("[DATABASE] ❌ Unexpected schema corruption in session index");
        assert.equal(dispatched.length, 2, "Repeated error after 5m window should alert again");
    } finally {
        Date.now = origDateNow;
        console.error = origConsoleError;
        console.warn = origConsoleWarn;
        console.log = origConsoleLog;
        webhooks.sendAlertWebhook = origSendAlert;
    }
});

