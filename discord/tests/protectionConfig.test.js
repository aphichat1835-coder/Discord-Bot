"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const sessionManager = require("../voiceWorker/sessionManager");
const protection = require("../features/protection");

test("protection config clamps numeric values, validates actions, and normalizes domains", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const normalized = protection.normalizeProtectionConfig({
        actionMode: "unknown",
        antiRaid: {
            enabled: "yes",
            spamThreshold: -10,
            spamWindowMs: "Infinity",
            timeoutMinutes: 999999,
            blockNewAccounts: true,
            newAccountDays: 0
        },
        antiSpam: {
            enabled: true,
            maxMessages: "3",
            windowMs: 100,
            action: "delete_everything"
        },
        linkFilter: {
            enabled: true,
            allowedDomains: [" Example.COM. ", "example.com", "https://bad.example/path", "localhost"]
        }
    });

    assert.equal(normalized.actionMode, "audit_only");
    assert.equal(normalized.antiRaid.enabled, true);
    assert.equal(normalized.antiRaid.spamThreshold, 2);
    assert.equal(normalized.antiRaid.spamWindowMs, 60000);
    assert.equal(normalized.antiRaid.timeoutMinutes, 40320);
    assert.equal(normalized.antiRaid.newAccountDays, 1);
    assert.equal(normalized.antiSpam.maxMessages, 3);
    assert.equal(normalized.antiSpam.windowMs, 500);
    assert.equal(normalized.antiSpam.action, "timeout");
    assert.deepEqual(normalized.linkFilter.allowedDomains, ["example.com"]);
});

test("domain normalization bounds input before parsing and canonicalizes Unicode", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.equal(protection.normalizeDomain("...Example.COM..."), "example.com");
    assert.equal(protection.normalizeDomain("münich.com"), "xn--mnich-kva.com");
    assert.equal(protection.normalizeDomain("example..com"), null);
    assert.equal(protection.normalizeDomain("https://example.com/path"), null);
    assert.equal(protection.normalizeDomain(`${".".repeat(300)}example.com`), null);
});

test("protection config ignores prototype-pollution keys", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const payload = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"antiSpam":{"enabled":true}}');
    const normalized = protection.normalizeProtectionConfig(payload);
    assert.equal(normalized.antiSpam.enabled, true);
    assert.equal({}.polluted, undefined);
});

test("protection config reports database persistence failures instead of returning success", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const originalGetSetting = sessionManager.getSetting;
    const originalSetSetting = sessionManager.setSetting;
    sessionManager.getSetting = async () => null;
    sessionManager.setSetting = async () => false;
    try {
        await assert.rejects(
            protection.setProtectionConfig("111111111111111111", { antiSpam: { enabled: true } }),
            error => error?.code === "PROTECTION_PERSISTENCE_FAILED"
        );
    } finally {
        sessionManager.getSetting = originalGetSetting;
        sessionManager.setSetting = originalSetSetting;
    }
});

test("protection config returns the exact normalized value that was persisted", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const originalGetSetting = sessionManager.getSetting;
    const originalSetSetting = sessionManager.setSetting;
    let persisted = null;
    sessionManager.getSetting = async () => null;
    sessionManager.setSetting = async (_key, value) => {
        persisted = value;
        return true;
    };
    try {
        const result = await protection.setProtectionConfig("111111111111111111", {
            actionMode: "enforce",
            antiSpam: { enabled: true, action: "ban", maxMessages: 9 },
            linkFilter: { allowedDomains: ["shop.example.com"] }
        });
        assert.deepEqual(result, persisted);
        assert.equal(result.actionMode, "enforce");
        assert.equal(result.antiSpam.action, "ban");
        assert.equal(result.antiSpam.maxMessages, 9);
        assert.deepEqual(result.linkFilter.allowedDomains, ["shop.example.com"]);
        assert.equal(result.linkFilter.blockAllLinks, false);
    } finally {
        sessionManager.getSetting = originalGetSetting;
        sessionManager.setSetting = originalSetSetting;
    }
});

test("protection config preserves linkFilter.blockAllLinks and checkLinkFilter enforces it", () => {
    const normalized = protection.normalizeProtectionConfig({
        linkFilter: { enabled: true, blockInvites: false, blockAllLinks: true, allowedDomains: [] }
    });
    assert.equal(normalized.linkFilter.blockAllLinks, true);

    const blocked = protection.checkLinkFilter(
        { content: "https://example.org/test", channel: { id: "c1" }, author: { id: "u1", tag: "u1" } },
        normalized
    );
    assert.equal(blocked?.shouldDelete, true);
    assert.equal(blocked?.trigger, "Link Filter Blocked Domain");

    const disabledBlock = protection.normalizeProtectionConfig({
        linkFilter: { enabled: true, blockInvites: false, allowedDomains: [] }
    });
    assert.equal(disabledBlock.linkFilter.blockAllLinks, false);
    assert.equal(
        protection.checkLinkFilter(
            { content: "https://example.org/test", channel: { id: "c1" }, author: { id: "u1", tag: "u1" } },
            disabledBlock
        ),
        null
    );

    const blockedAngleBracket = protection.checkLinkFilter(
        { content: "check <https://example.com>", channel: { id: "c1" }, author: { id: "u1", tag: "u1" } },
        normalized
    );
    assert.equal(blockedAngleBracket?.shouldDelete, true);
    assert.deepEqual(blockedAngleBracket?.blocked, ["https://example.com"]);

    const blockedBareDomain = protection.checkLinkFilter(
        { content: "visit example.com or <sub.example.org/path>", channel: { id: "c1" }, author: { id: "u1", tag: "u1" } },
        normalized
    );
    assert.equal(blockedBareDomain?.shouldDelete, true);
    assert.deepEqual(blockedBareDomain?.blocked, ["example.com", "sub.example.org/path"]);

    const allowlistConfig = protection.normalizeProtectionConfig({
        linkFilter: { enabled: true, blockInvites: false, blockAllLinks: true, allowedDomains: ["allowed.com"] }
    });
    assert.equal(
        protection.checkLinkFilter(
            { content: "<https://allowed.com/ok> and allowed.com and version v1.2.3 <:ok_1:123456>", channel: { id: "c1" }, author: { id: "u1", tag: "u1" } },
            allowlistConfig
        ),
        null
    );

    const wrappedUrlAndDomain = protection.checkLinkFilter(
        { content: "see (https://evil.com))) and ((sub.evil.org...!", channel: { id: "c1" }, author: { id: "u1", tag: "u1" } },
        normalized
    );
    assert.equal(wrappedUrlAndDomain?.shouldDelete, true);
    assert.deepEqual(wrappedUrlAndDomain?.blocked, ["https://evil.com)))", "sub.evil.org"]);

    assert.equal(
        protection.checkLinkFilter(
            { content: "edit config.json or report.pdf and README.md", channel: { id: "c1" }, author: { id: "u1", tag: "u1" } },
            normalized
        ),
        null
    );

    const blockedPathOrPortWithFilenameTld = protection.checkLinkFilter(
        { content: "visit evil.zip/login and bad.zip:8080/auth", channel: { id: "c1" }, author: { id: "u1", tag: "u1" } },
        normalized
    );
    assert.equal(blockedPathOrPortWithFilenameTld?.shouldDelete, true);
    assert.deepEqual(blockedPathOrPortWithFilenameTld?.blocked, ["evil.zip/login", "bad.zip:8080/auth"]);

    assert.equal(
        protection.checkLinkFilter(
            { content: "visit evil.zip/login", channel: { id: "c1" }, author: { id: "u1", tag: "u1" } },
            allowlistConfig
        )?.shouldDelete,
        true
    );
});