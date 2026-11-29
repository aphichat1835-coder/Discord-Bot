const assert = require("node:assert/strict");
const test = require("node:test");
const { EventEmitter } = require("node:events");

function freshMemoryMonitor(env = {}) {
    const path = require.resolve("../index/memoryMonitor");
    delete require.cache[path];
    const oldEnv = {};

    for (const [key, value] of Object.entries(env)) {
        oldEnv[key] = process.env[key];
        process.env[key] = value;
    }

    const monitor = require("../index/memoryMonitor");

    return {
        monitor,
        restore() {
            monitor.stopMemoryMonitor();
            delete require.cache[path];
            for (const [key, value] of Object.entries(oldEnv)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        }
    };
}

function withMutedConsole(fn) {
    const oldLog = console.log;
    console.log = () => {};
    try {
        return fn();
    } finally {
        console.log = oldLog;
    }
}

function makeFakeClient() {
    const client = new EventEmitter();
    client.isReady = () => true;
    client.guilds = { cache: new Map() };
    client.channels = { cache: new Map() };
    client.users = { cache: new Map([["u1", {}]]) };
    client.on("messageCreate", () => {});
    return client;
}

test("memory monitor trend stays bounded and compact", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const { monitor, restore } = freshMemoryMonitor({ MEMORY_TREND_MAX: "2" });

    try {
        const voiceWorker = {
            getNaturalSettings: () => ({ activeTimers: 1 }),
            getAutoDeafSettings: () => ({ activeTimers: 2 }),
            getWorkerDiagnostics: () => ({
                selfClientCaches: { messages: 3, users: 4 },
                selfClientListeners: { total: 5 },
                loginQueue: 0,
                recoveryQueue: 0
            }),
            getClientPoolSize: () => 6
        };
        const sessionManager = {
            getAllSessions: () => new Map([["s1", {}]]),
            getSessionDiagnostics: () => ({ total: 1 })
        };
        const client = makeFakeClient();

        withMutedConsole(() => {
            monitor.captureMemorySnapshot("one", { voiceWorker, sessionManager, client });
            monitor.captureMemorySnapshot("two", { voiceWorker, sessionManager, client });
            monitor.captureMemorySnapshot("three", { voiceWorker, sessionManager, client });
        });

        const state = monitor.getMemoryMonitorState();

        assert.equal(state.trend.length, 2);
        assert.equal(state.lastSnapshot.config.trendMax, 2);
        assert.equal(state.trend[1].sessions, 1);
        assert.equal(state.trend[1].clientPool, 6);
        assert.equal(state.trend[1].selfClientMessages, 3);
        assert.equal(state.trend[1].selfClientListeners, 5);
        assert.equal(state.trend[1].discordUsers, 1);
        assert.equal(state.trend[1].discordListeners, 1);
        assert.equal(state.trend[1].naturalTimers, 1);
        assert.equal(state.trend[1].autoDeafTimers, 2);
        assert.equal(Object.hasOwn(state.trend[1], "auditQueues"), false);
        assert.equal(Object.hasOwn(state.trend[1], "workerDiagnostics"), false);
        assert.equal(Object.hasOwn(state.trend[1], "selfClientCacheDetails"), false);
    } finally {
        restore();
    }
});

test("memory monitor defaults are tuned for 1GB+ hosting with cleanup_only mode", () => {
    const { monitor, restore } = freshMemoryMonitor({});

    try {
        const config = monitor.getMemoryMonitorConfig();
        assert.equal(config.criticalMode, "cleanup_only");
        assert.equal(config.warnMb, 750);
        assert.equal(config.criticalMb, 900);
        assert.equal(config.criticalRounds, 3);
        assert.equal(config.trendMax, 24);
    } finally {
        restore();
    }
});

test("requestGarbageCollection safely executes or no-ops without error", () => {
    const { monitor, restore } = freshMemoryMonitor({});

    try {
        const result = monitor.requestGarbageCollection();
        assert.equal(typeof result, "boolean");
    } finally {
        restore();
    }
});

test("runEmergencyCleanup runs cleanup before sending webhook and reports cleanup failure", async () => {
    const { monitor, restore } = freshMemoryMonitor({});
    const webhooks = require("../core/webhooks");
    const originalSendWebhookEvent = webhooks.sendWebhookEvent;
    const events = [];

    webhooks.sendWebhookEvent = async event => {
        events.push(event);
        return true;
    };

    try {
        const order = [];
        await monitor._test.runEmergencyCleanup({
            monitorConfig: { criticalMb: 900 },
            voiceWorker: {
                cleanupVolatileState: () => order.push("cleanup"),
                setShuttingDown: () => {}
            },
            sessionManager: {
                saveDatabase: async () => order.push("save")
            }
        });
        assert.deepEqual(order, ["cleanup", "save"]);
        assert.equal(events.length, 1);
        assert.equal(events[0].severity, "WARNING");
        assert.equal(events[0].dedupeKey, "memory-emergency-cleanup");
        assert.match(events[0].title, /ล้างแคชลดหน่วยความจำฉุกเฉินแล้ว/);

        // When cleanup throws, alert must report error instead of claiming success
        const oldError = console.error;
        console.error = () => {};
        try {
            await monitor._test.runEmergencyCleanup({
                monitorConfig: { criticalMb: 900 },
                voiceWorker: {
                    cleanupVolatileState: () => { throw new Error("cleanup exploded"); },
                    setShuttingDown: () => {}
                },
                sessionManager: { saveDatabase: async () => {} }
            });
        } finally {
            console.error = oldError;
        }
        assert.equal(events.length, 2);
        assert.equal(events[1].severity, "ERROR");
        assert.equal(events[1].dedupeKey, "memory-emergency-cleanup-failed");
        assert.match(events[1].title, /ไม่สำเร็จ/);
    } finally {
        webhooks.sendWebhookEvent = originalSendWebhookEvent;
        restore();
    }
});

test("runEmergencyCleanup failure alert is not suppressed after a recent success alert", async () => {
    const { monitor, restore } = freshMemoryMonitor({});
    const webhooks = require("../core/webhooks");
    const originalEnqueue = webhooks._test.defaultDispatcher.enqueue;
    const enqueued = [];
    webhooks._test.defaultDispatcher.enqueue = (target, payload, options = {}) => {
        enqueued.push({ target, payload, options });
        return Promise.resolve(true);
    };

    const oldError = console.error;
    console.error = () => {};
    try {
        await monitor._test.runEmergencyCleanup({
            monitorConfig: { criticalMb: 900 },
            voiceWorker: { cleanupVolatileState: () => {}, setShuttingDown: () => {} },
            sessionManager: { saveDatabase: async () => {} }
        });
        await monitor._test.runEmergencyCleanup({
            monitorConfig: { criticalMb: 900 },
            voiceWorker: {
                cleanupVolatileState: () => { throw new Error("cleanup failed later"); },
                setShuttingDown: () => {}
            },
            sessionManager: { saveDatabase: async () => {} }
        });

        assert.equal(enqueued.length, 2);
        assert.match(enqueued[0].payload.embeds[0].title, /ล้างแคชลดหน่วยความจำฉุกเฉินแล้ว/);
        assert.match(enqueued[1].payload.embeds[0].title, /ไม่สำเร็จ/);
    } finally {
        console.error = oldError;
        webhooks._test.defaultDispatcher.enqueue = originalEnqueue;
        await webhooks.flushWebhookQueue?.();
        restore();
    }
});
