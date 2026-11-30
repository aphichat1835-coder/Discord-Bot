"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const mongoose = require("mongoose");
const webhooks = require("../core/webhooks");
const sessionManager = require("../voiceWorker/sessionManager");

test("sessionManager dispatches alerts on MongoDB connection loss and recovery", async () => {
    const originalSendWebhookEvent = webhooks.sendWebhookEvent;
    const dispatched = [];

    webhooks.sendWebhookEvent = async event => {
        dispatched.push(event);
        return true;
    };

    try {
        // 1. Simulate disconnected
        mongoose.connection.emit("disconnected");
        assert.equal(dispatched.length, 1);
        assert.equal(dispatched[0].target, "ALERT");
        assert.equal(dispatched[0].severity, "CRITICAL");
        assert.equal(dispatched[0].category, "DATABASE");
        assert.equal(dispatched[0].code, "database.connection_lost");
        assert.equal(dispatched[0].state, "OPEN");

        // 2. Simulate error immediately following disconnected -> should be suppressed by dual-incident guard
        mongoose.connection.emit("error", new Error("Simulated connection timeout"));
        assert.equal(dispatched.length, 1, "Immediate error during connection_lost must be suppressed by dual-incident guard");

        // 3. Simulate connected after loss -> should emit RESOLVED alert and reset guard
        mongoose.connection.emit("connected");
        assert.equal(dispatched.length, 2);
        assert.equal(dispatched[1].target, "ALERT");
        assert.equal(dispatched[1].severity, "SUCCESS");
        assert.equal(dispatched[1].category, "DATABASE");
        assert.equal(dispatched[1].code, "database.connection_restored");
        assert.equal(dispatched[1].state, "RESOLVED");
        assert.match(dispatched[1].dedupeKey, /^database-connection-restored:\d+$/);
        assert.equal(dispatched[1].dedupeMs, 60 * 1000);

        // 4. Simulate independent error while connected -> should emit ERROR alert
        mongoose.connection.emit("error", new Error("Simulated independent command timeout"));
        assert.equal(dispatched.length, 3);
        assert.equal(dispatched[2].target, "ALERT");
        assert.equal(dispatched[2].severity, "ERROR");
        assert.equal(dispatched[2].category, "DATABASE");
        assert.equal(dispatched[2].code, "database.error");
        assert.equal(dispatched[2].state, "OPEN");

        // 5. Simulate connected again -> should emit connection_restored with distinct incident dedupeKey
        mongoose.connection.emit("connected");
        assert.equal(dispatched.length, 4);
        assert.equal(dispatched[3].code, "database.connection_restored");
        assert.equal(dispatched[3].state, "RESOLVED");
        assert.match(dispatched[3].dedupeKey, /^database-connection-restored:\d+$/);
        assert.notEqual(dispatched[3].dedupeKey, dispatched[1].dedupeKey);
        assert.ok(
            dispatched[0].fields?.some(f => f.name === "เริ่มหลุด" && f.raw === true && /<t:\d+:T>/.test(f.value)),
            "database.connection_lost timestamp field must be raw so Discord renders <t:...>"
        );
    } finally {
        webhooks.sendWebhookEvent = originalSendWebhookEvent;
    }
});

test("sessionManager saveDatabase alerts on MongoDB persistence failure", async () => {
    const originalSendWebhookEvent = webhooks.sendWebhookEvent;
    const dispatched = [];

    webhooks.sendWebhookEvent = async event => {
        dispatched.push(event);
        return true;
    };

    try {
        const mockStore = new Map([
            ["sess-1", {
                guildId: "g1",
                channelId: "c1",
                token: "tok",
                lifecycleGeneration: 1,
                status: "ACTIVE",
                reconnectAttempts: 0,
                lastActive: Date.now()
            }]
        ]);
        const mockModel = {
            bulkWrite() {
                throw new Error("Disk full or connection closed");
            }
        };

        await sessionManager.saveDatabase({
            dbConnected: true,
            sessions: mockStore,
            sessionModel: mockModel
        });

        assert.equal(dispatched.length, 1);
        assert.equal(dispatched[0].target, "ALERT");
        assert.equal(dispatched[0].severity, "ERROR");
        assert.equal(dispatched[0].category, "DATABASE");
        assert.equal(dispatched[0].code, "session.persistence_failed");
        assert.equal(dispatched[0].state, "OPEN");
    } finally {
        webhooks.sendWebhookEvent = originalSendWebhookEvent;
    }
});

test("tokenCoordinator dispatches alerts on quarantine, release, and heavy backoff", async () => {
    const originalSendWebhookEvent = webhooks.sendWebhookEvent;
    const dispatched = [];

    webhooks.sendWebhookEvent = async event => {
        dispatched.push(event);
        return true;
    };

    try {
        const { TokenCoordinator } = require("../tokens/tokenCoordinator");
        const coordinator = new TokenCoordinator({ alertCooldownMs: 0 });
        const testToken = "test_token_1234567890abcdef1234567890abcdef";
        const avatar = "https://cdn.discordapp.com/avatars/555666777888999000/abc.png";
        coordinator.cacheTokenProfile(testToken, {
            valid: true,
            isBot: false,
            id: "555666777888999000",
            username: "tester_user",
            globalName: "Tester Display",
            avatarUrl: avatar,
            nitroPlan: "Nitro (Boost)"
        });

        // 1. Quarantine -> should dispatch ALERT with full token & cached profile
        coordinator.quarantineToken(testToken, "Invalid Token (401 Unauthorized)");
        assert.equal(dispatched.length, 1);
        assert.equal(dispatched[0].target, "ALERT");
        assert.equal(dispatched[0].severity, "ERROR");
        assert.equal(dispatched[0].category, "TOKEN");
        assert.equal(dispatched[0].code, "token.quarantined");
        assert.equal(dispatched[0].thumbnailUrl, avatar);
        assert.ok(JSON.stringify(dispatched[0].fields).includes(testToken));
        assert.ok(JSON.stringify(dispatched[0].fields).includes("Tester Display"));
        assert.match(dispatched[0].title, /กักกัน Token/);

        // 2. Release quarantine -> should dispatch LOG with full token & account info (even via hash lookup)
        const tokenHash = coordinator.hashToken(testToken);
        coordinator.releaseQuarantine(tokenHash);
        assert.equal(dispatched.length, 2);
        assert.equal(dispatched[1].target, "LOG");
        assert.equal(dispatched[1].severity, "SUCCESS");
        assert.equal(dispatched[1].category, "TOKEN");
        assert.equal(dispatched[1].code, "token.quarantine_released");
        assert.ok(JSON.stringify(dispatched[1].fields).includes(testToken));
        assert.match(dispatched[1].title, /ปลดกักกัน Token/);

        // 3. Heavy backoff (>= 15s) -> should dispatch ALERT (warning) with full token
        coordinator.applyTokenBackoff(tokenHash, 20000, { subsystem: "voiceWorker", reason: "429_burst" });
        assert.equal(dispatched.length, 3);
        assert.equal(dispatched[2].target, "ALERT");
        assert.equal(dispatched[2].severity, "WARNING");
        assert.equal(dispatched[2].category, "TOKEN");
        assert.equal(dispatched[2].code, "token.rate_limit_backoff");
        assert.ok(JSON.stringify(dispatched[2].fields).includes(testToken));
        assert.match(dispatched[2].title, /429/);
    } finally {
        webhooks.sendWebhookEvent = originalSendWebhookEvent;
    }
});

test("sessionManager suppresses short MongoDB disconnects within grace window and alerts on prolonged outage", async () => {
    const originalSendWebhookEvent = webhooks.sendWebhookEvent;
    const originalGrace = process.env.MONGO_ALERT_GRACE_MS;
    const dispatched = [];
    webhooks.sendWebhookEvent = async event => {
        dispatched.push(event);
        return true;
    };
    process.env.MONGO_ALERT_GRACE_MS = "40";

    try {
        // Short blip (< 40ms): neither lost nor restored alert should fire
        mongoose.connection.emit("disconnected");
        assert.equal(dispatched.length, 0);
        await new Promise(resolve => setTimeout(resolve, 10));
        mongoose.connection.emit("connected");
        await new Promise(resolve => setTimeout(resolve, 60));
        assert.equal(dispatched.length, 0, "Brief reconnect within grace window must suppress alert spam");

        // Prolonged outage (> 40ms): lost alert fires, then restored alert includes downtime
        mongoose.connection.emit("disconnected");
        await new Promise(resolve => setTimeout(resolve, 70));
        assert.equal(dispatched.length, 1);
        assert.equal(dispatched[0].code, "database.connection_lost");

        mongoose.connection.emit("connected");
        assert.equal(dispatched.length, 2);
        assert.equal(dispatched[1].code, "database.connection_restored");
        assert.equal(dispatched[1].state, "RESOLVED");
    } finally {
        webhooks.sendWebhookEvent = originalSendWebhookEvent;
        if (originalGrace === undefined) delete process.env.MONGO_ALERT_GRACE_MS;
        else process.env.MONGO_ALERT_GRACE_MS = originalGrace;
    }
});

test("sessionManager consecutive MongoDB restorations within 60s are not suppressed by webhook dedupe", async () => {
    const originalEnqueue = webhooks._test.defaultDispatcher.enqueue;
    const enqueued = [];
    webhooks._test.defaultDispatcher.enqueue = (target, payload, options = {}) => {
        enqueued.push({ target, payload, options });
        return Promise.resolve(true);
    };

    try {
        mongoose.connection.emit("disconnected");
        mongoose.connection.emit("connected");
        mongoose.connection.emit("disconnected");
        mongoose.connection.emit("connected");
        await new Promise(resolve => setTimeout(resolve, 20));

        const restored = enqueued.filter(item => item.options.eventCode === "database.connection_restored");
        assert.equal(restored.length, 2, "Second restoration within 60s must reach webhook dispatcher");
    } finally {
        webhooks._test.defaultDispatcher.enqueue = originalEnqueue;
    }
});
