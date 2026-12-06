"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { EventEmitter } = require("node:events");

const { registerGatewayDiagnostics } = require("../core/gatewayDiagnostics");
const webhooks = require("../core/webhooks");

test("gateway diagnostics attach once and handle websocket lifecycle errors locally", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const client = new EventEmitter();
    const errors = [];
    const warnings = [];
    const logs = [];
    const dispatched = [];
    const originalError = console.error;
    const originalWarn = console.warn;
    const originalLog = console.log;
    const originalSendWebhookEvent = webhooks.sendWebhookEvent;

    console.error = value => errors.push(String(value));
    console.warn = value => warnings.push(String(value));
    console.log = value => logs.push(String(value));
    webhooks.sendWebhookEvent = async event => {
        dispatched.push(event);
        return true;
    };

    try {
        assert.equal(registerGatewayDiagnostics(client, {
            clientName: "test-client",
            context: "test-session"
        }), true);
        assert.equal(registerGatewayDiagnostics(client), false);

        assert.doesNotThrow(() => client.emit("error", new Error("Unexpected server response: 521")));
        client.emit("shardError", new Error("gateway failed"), 2);
        client.emit("shardDisconnect", { code: 1006, reason: "sensitive reason is omitted" }, 2);
        client.emit("shardReconnecting", 2);
        client.emit("shardResume", 2, 4);

        const gatewayErrors = errors.filter(e => e.includes("[GATEWAY]"));
        const gatewayWarnings = warnings.filter(w => w.includes("[GATEWAY]"));
        const gatewayLogs = logs.filter(l => l.includes("[GATEWAY]"));

        assert.equal(gatewayErrors.length, 2);
        assert.match(gatewayErrors[0], /client=test-client context=test-session event=error/);
        assert.match(gatewayErrors[0], /521/);
        assert.equal(gatewayWarnings.length, 2);
        assert.match(gatewayWarnings[0], /event=shardDisconnect shard=2 code=1006/);
        assert.equal(gatewayWarnings[0].includes("sensitive reason"), false);
        assert.equal(gatewayLogs.length, 1);
        assert.match(gatewayLogs[0], /event=shardResume shard=2 replayed=4/);

        // Verify webhooks dispatched for gateway events
        assert.equal(dispatched.length, 5);
        assert.equal(dispatched[0].target, "ALERT"); // error -> ALERT
        assert.equal(dispatched[0].code, "gateway.error");
        assert.equal(dispatched[1].target, "ALERT"); // shardError -> ALERT
        assert.equal(dispatched[1].code, "gateway.shard_error");
        assert.equal(dispatched[2].target, "ALERT"); // shardDisconnect -> ALERT (warning)
        assert.equal(dispatched[2].code, "gateway.shard_disconnected");
        assert.equal(dispatched[3].target, "LOG"); // shardReconnecting -> LOG (routine)
        assert.equal(dispatched[3].code, "gateway.shard_reconnecting");
        assert.equal(dispatched[4].target, "ALERT"); // shardResume after open alert -> ALERT (RESOLVED)
        assert.equal(dispatched[4].code, "gateway.shard_resumed");
        assert.equal(dispatched[4].state, "RESOLVED");
        assert.equal(dispatched[4].severity, "SUCCESS");

        // Second cycle: shardReconnecting -> shardResume without disconnect/error routes both to LOG
        client.emit("shardReconnecting", 3);
        client.emit("shardResume", 3, 0);
        assert.equal(dispatched.length, 7);
        assert.equal(dispatched[5].target, "LOG");
        assert.equal(dispatched[6].target, "LOG");
        assert.equal(dispatched[6].state, undefined);
        assert.equal(dispatched[6].code, "gateway.shard_resumed");

        // Consecutive disconnect -> resume cycles on same shard must get distinct resume dedupeKeys
        client.emit("shardDisconnect", { code: 1006 }, 2);
        client.emit("shardResume", 2, 1);
        assert.equal(dispatched.length, 9);
        assert.equal(dispatched[8].code, "gateway.shard_resumed");
        assert.equal(dispatched[8].state, "RESOLVED");
        assert.notEqual(dispatched[8].dedupeKey, dispatched[4].dedupeKey);

        // Failed ALERT resume delivery restores pending state so a later resume still targets ALERT
        webhooks.sendWebhookEvent = async (event) => {
            dispatched.push(event);
            return event.code === "gateway.shard_resumed" && dispatched.length === 11 ? false : true;
        };
        client.emit("shardDisconnect", { code: 1006 }, 4);
        client.emit("shardResume", 4, 0);
        await new Promise((r) => setImmediate(r));
        assert.equal(dispatched[10].target, "ALERT");
        client.emit("shardResume", 4, 0);
        await new Promise((r) => setImmediate(r));
        assert.equal(dispatched[11].target, "ALERT");
        assert.equal(dispatched[11].state, "RESOLVED");

        // Superseded incident A failing delivery after incident B was already consumed must NOT restore A
        let rejectIncidentA;
        let incidentAResolveIdx = 0;
        webhooks.sendWebhookEvent = (event) => {
            dispatched.push(event);
            if (event.code === "gateway.shard_resumed" && event.target === "ALERT") {
                incidentAResolveIdx++;
                if (incidentAResolveIdx === 1) {
                    return new Promise((_, reject) => { rejectIncidentA = reject; });
                }
                return Promise.resolve(true);
            }
            return Promise.resolve(true);
        };
        client.emit("shardDisconnect", { code: 1006 }, 5);
        client.emit("shardResume", 5, 0); // Incident A consumed, delivery pending
        client.emit("shardDisconnect", { code: 1006 }, 5);
        client.emit("shardResume", 5, 0); // Incident B created, consumed, and resolved
        rejectIncidentA(new Error("transient webhook failure for A"));
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setImmediate(r));

        // Next clean reconnect on shard 5 without disconnect must route to LOG (not stale A's ALERT)
        client.emit("shardReconnecting", 5);
        client.emit("shardResume", 5, 0);
        await new Promise((r) => setImmediate(r));
        const lastResume = dispatched[dispatched.length - 1];
        assert.equal(lastResume.code, "gateway.shard_resumed");
        assert.equal(lastResume.target, "LOG");
        assert.equal(lastResume.state, undefined);
    } finally {
        console.error = originalError;
        console.warn = originalWarn;
        console.log = originalLog;
        webhooks.sendWebhookEvent = originalSendWebhookEvent;
    }
});
