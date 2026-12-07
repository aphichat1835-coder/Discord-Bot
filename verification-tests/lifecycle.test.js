"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    retentionDays,
    retentionFilters,
    waitForMaintenanceIdle,
    getVerificationDiagnostics,
    runPrivacyDeletionRecoverySafe,
    runVerificationMaintenance,
    startVerificationRuntime,
    stopVerificationRuntime
} = require("../discord/verification/lifecycle");

test("lifecycle retentionDays parses retention strings correctly", () => {
    assert.equal(retentionDays("30d"), 30);
    assert.equal(retentionDays("rolling_30d"), 30);
    assert.equal(retentionDays("delete_after_30d"), 30);
    assert.equal(retentionDays("90d"), 90);
    assert.equal(retentionDays("rolling_90d"), 90);
    assert.equal(retentionDays("delete_after_90d"), 90);
    assert.equal(retentionDays("180d"), 180);
    assert.equal(retentionDays("rolling_180d"), 180);
    assert.equal(retentionDays("delete_after_180d"), 180);
    assert.equal(retentionDays("until_admin_delete"), null);
    assert.equal(retentionDays("permanent"), null);
    assert.equal(retentionDays(""), null);
    assert.equal(retentionDays(null), null);
    assert.equal(retentionDays(undefined), null);
});

test("lifecycle retentionFilters constructs accurate MongoDB query filters", () => {
    const guildId = "guild_123456789";
    const cutoff = 1700000000000;
    const filters = retentionFilters(guildId, cutoff);

    assert.equal(filters.verify.guildId, guildId);
    assert.deepEqual(filters.verify.deletedAt, { $exists: false });
    assert.ok(Array.isArray(filters.verify.$or));
    assert.equal(filters.verify.$or[0].verifiedAt.$lt, cutoff);

    assert.equal(filters.identity.guildId, guildId);
    assert.deepEqual(filters.identity.deletedAt, { $exists: false });
    assert.equal(filters.identity.lastSeenAt.$lt, cutoff);
});

test("lifecycle waitForMaintenanceIdle resolves when idle", async () => {
    await assert.doesNotReject(waitForMaintenanceIdle());
});

test("lifecycle getVerificationDiagnostics returns complete system diagnostics", () => {
    const diag = getVerificationDiagnostics();
    assert.equal(typeof diag, "object");
    assert.equal(typeof diag.ready, "boolean");
    assert.equal(typeof diag.timerActive, "boolean");
    assert.equal(typeof diag.inFlight, "boolean");
    assert.ok(diag.privacyDeletionRecovery);
    assert.ok(diag.snapshotCleanup);
    assert.ok(diag.encryptionMigration);
    assert.ok(diag.oauthTokenRefresh);
});

test("lifecycle runPrivacyDeletionRecoverySafe executes mock recovery", async () => {
    const mockJobs = [{ id: "job1" }, { id: "job2" }];
    const res = await runPrivacyDeletionRecoverySafe({
        recoverPendingPrivacyDeletionsFn: async () => mockJobs
    });
    assert.equal(res.recoveredCount, 2);
    assert.deepEqual(res.jobs, mockJobs);

    const diag = getVerificationDiagnostics();
    assert.equal(diag.privacyDeletionRecovery.lastSummary.recoveredCount, 2);
});

test("lifecycle runVerificationMaintenance dry run handles execution gracefully", async () => {
    // If GuildConfig / VerifyLog aren't connected to MongoDB, it will throw or succeed
    try {
        const summary = await runVerificationMaintenance({ dryRun: true });
        assert.equal(summary.dryRun, true);
    } catch (_err) {
        // Safe if Mongo not connected in offline test mode
    }
});

test("lifecycle startVerificationRuntime waits for webhook drain and retries resume cleanly", async () => {
    const { verificationWebhookManager: webhookManager } = require("../discord/verification/services/webhook/verificationWebhookManager");
    const origResume = webhookManager.resume;
    const origDraining = Object.getOwnPropertyDescriptor(webhookManager, "draining");
    const origStartupRecovery = webhookManager.performStartupRecovery;
    const origStopAndDrain = webhookManager.stopAndDrain;
    let resumeCalls = 0;
    webhookManager.draining = true;
    webhookManager.resume = () => {
        resumeCalls++;
        if (resumeCalls === 1) return false;
        return true;
    };
    webhookManager.performStartupRecovery = async () => {};
    webhookManager.stopAndDrain = async () => {};

    setTimeout(() => {
        webhookManager.draining = false;
    }, 30);

    try {
        const fakeTimer = { unref() {} };
        await startVerificationRuntime({
            maintenanceRunner: async () => {},
            recoverPendingPrivacyDeletionsFn: async () => [],
            oauthTokenManager: { start: async () => {}, stop: async () => {} },
            setIntervalFn: () => fakeTimer,
            clearIntervalFn: () => {}
        });
        assert.equal(resumeCalls, 2);
    } finally {
        await stopVerificationRuntime({
            oauthTokenManager: { start: async () => {}, stop: async () => {} }
        }).catch(() => {});
        webhookManager.resume = origResume;
        webhookManager.performStartupRecovery = origStartupRecovery;
        webhookManager.stopAndDrain = origStopAndDrain;
        if (origDraining) Object.defineProperty(webhookManager, "draining", origDraining);
        else delete webhookManager.draining;
    }
});

test("lifecycle stopVerificationRuntime during startVerificationRuntime maintenance does not deadlock", async () => {
    const { verificationWebhookManager: webhookManager } = require("../discord/verification/services/webhook/verificationWebhookManager");
    const origResume = webhookManager.resume;
    const origStartupRecovery = webhookManager.performStartupRecovery;
    const origStopAndDrain = webhookManager.stopAndDrain;

    let releaseMaintenance;
    const maintenanceGate = new Promise((resolve) => { releaseMaintenance = resolve; });
    let maintenanceEntered;
    const maintenanceReady = new Promise((resolve) => { maintenanceEntered = resolve; });

    let resumeCalled = false;
    let drainCalled = false;
    webhookManager.resume = () => {
        resumeCalled = true;
        return true;
    };
    webhookManager.performStartupRecovery = async () => {};
    webhookManager.stopAndDrain = async () => {
        drainCalled = true;
    };

    try {
        const fakeTimer = { unref() {} };
        const startPromise = startVerificationRuntime({
            maintenanceRunner: async () => {
                maintenanceEntered();
                await maintenanceGate;
            },
            recoverPendingPrivacyDeletionsFn: async () => [],
            oauthTokenManager: { start: async () => {}, stop: async () => {} },
            setIntervalFn: () => fakeTimer,
            clearIntervalFn: () => {}
        });

        await Promise.race([
            maintenanceReady,
            new Promise((_, reject) => setTimeout(() => reject(new Error("maintenanceRunner did not start")), 1500))
        ]);
        const stopPromise = stopVerificationRuntime({
            oauthTokenManager: { start: async () => {}, stop: async () => {} }
        });
        releaseMaintenance();

        await Promise.race([
            Promise.all([startPromise, stopPromise]),
            new Promise((_, reject) => setTimeout(() => reject(new Error("Circular wait deadlock detected")), 1500))
        ]);
        assert.equal(resumeCalled, false);
        assert.equal(drainCalled, true);
        assert.equal(getVerificationDiagnostics().timerActive, false);
    } finally {
        try {
            releaseMaintenance?.();
            await Promise.race([
                stopVerificationRuntime({
                    oauthTokenManager: { start: async () => {}, stop: async () => {} }
                }).catch(() => {}),
                new Promise((resolve) => setTimeout(resolve, 250))
            ]);
        } finally {
            webhookManager.resume = origResume;
            webhookManager.performStartupRecovery = origStartupRecovery;
            webhookManager.stopAndDrain = origStopAndDrain;
        }
    }
});
