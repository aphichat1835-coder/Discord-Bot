/**
 * voiceSessionRegression.test.js
 *
 * Regression tests สำหรับ voice/session flow:
 * 1. Discord ID 17–22 หลักผ่าน validation ทั้ง worker และ panel helper
 * 2. Owner Mode กับ User Mode แยกสิทธิ์ถูกต้อง
 * 3. ผู้ใช้ทั่วไปเริ่ม session ข้าม guild ได้ แต่เห็น/คุมได้เฉพาะ session ของตัวเอง (แชร์ข้ามแผงได้)
 * 4. Owner/global control เห็นทุก session ได้
 * 5. ensureVoiceSession() ต้องไม่พึ่ง main bot guild fetch
 *
 * Design: self-contained — ไม่ import module ที่ต้องการ Discord/DB runtime
 * Pure functions ถูก inline ตรงจาก source (contract copy) และ
 * source-code tests ใช้ fs.readFileSync เพื่อ assert โครงสร้างโค้ดโดยตรง
 */
"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

// ─────────────────────────────────────────────────────────────────────────────
// REAL MODULE IMPORTS — ดึงจาก source จริง ไม่ inline
// ─────────────────────────────────────────────────────────────────────────────

// Source: discord/commands/panelHelpers.js (pure, no Discord/DB runtime deps)
const { normalizeDiscordId, PANEL_FIELD_ID_REGEX: PANEL_ID_REGEX } = require("../commands/panelHelpers");

// Source: discord/commands/panelInteractions.js :: _test exports
const panelInteractionsTest = require("../commands/panelInteractions")._test;
const isOwnerGlobalControl = panelInteractionsTest.isOwnerGlobalControl;
const getVisibleVoiceSessions = panelInteractionsTest.getVisibleVoiceSessions;
const canControlSession = panelInteractionsTest.canControlSession;
const ensureStartAllowed = panelInteractionsTest.ensureStartAllowed;

// ─────────────────────────────────────────────────────────────────────────────
// CONTRACT COPIES — เฉพาะฟังก์ชันที่ยังต้อง inline เพราะพึ่ง Discord/DB runtime
// (source-code contract tests ใน section 9 จะตรวจว่า source ไม่ drift)
// ─────────────────────────────────────────────────────────────────────────────

// Source: discord/voiceWorker/display.js :: normalizeVoiceTarget
function normalizeVoiceTarget(input = {}) {
    const guildId = String(input.guildId || input.serverId || "").trim();
    const channelId = String(input.channelId || input.voiceId || "").trim();
    if (!/^\d{17,22}$/.test(guildId)) throw new Error("INVALID_GUILD_ID");
    if (!/^\d{17,22}$/.test(channelId)) throw new Error("INVALID_VOICE_CHANNEL_ID");
    return { guildId, channelId };
}

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────
function makeInteraction({ userId = "user1", guildId = "guild-A", ownerId = null } = {}) {
    return { user: { id: userId }, guild: { id: guildId }, _ownerId: ownerId };
}

const SESSIONS = [
    { sessionId: "s1", serverId: "guild-A", ownerId: "admin-A" },
    { sessionId: "s2", serverId: "guild-B", ownerId: "admin-B" },
    { sessionId: "s3", serverId: "guild-A", ownerId: "other-A" },
    { sessionId: "legacy", serverId: "guild-A", ownerId: null }
];

// ════════════════════════════════════════════════════════════════════════════
//  1. WORKER: normalizeVoiceTarget (display.js) — รับ 17–22 หลัก
// ════════════════════════════════════════════════════════════════════════════
test("worker normalizeVoiceTarget: accepts 17-digit ID (minimum)", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const r = normalizeVoiceTarget({ guildId: "12345678901234567", channelId: "98765432109876543" });
    assert.equal(r.guildId, "12345678901234567");
    assert.equal(r.channelId, "98765432109876543");
});

test("worker normalizeVoiceTarget: accepts 19-digit ID (common snowflake)", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const r = normalizeVoiceTarget({ guildId: "1234567890123456789", channelId: "9876543210987654321" });
    assert.equal(r.guildId, "1234567890123456789");
});

test("worker normalizeVoiceTarget: accepts 22-digit ID (upper boundary)", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const r = normalizeVoiceTarget({ guildId: "1234567890123456789012", channelId: "9876543210987654321098" });
    assert.equal(r.guildId, "1234567890123456789012");
});

test("worker normalizeVoiceTarget: rejects 16-digit ID (too short)", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.throws(
        () => normalizeVoiceTarget({ guildId: "1234567890123456", channelId: "1234567890123456789" }),
        /INVALID_GUILD_ID/
    );
});

test("worker normalizeVoiceTarget: rejects 23-digit ID (too long)", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.throws(
        () => normalizeVoiceTarget({ guildId: "12345678901234567890123", channelId: "1234567890123456789" }),
        /INVALID_GUILD_ID/
    );
});

test("worker normalizeVoiceTarget: rejects non-numeric guildId", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.throws(
        () => normalizeVoiceTarget({ guildId: "abc12345678901234", channelId: "1234567890123456789" }),
        /INVALID_GUILD_ID/
    );
});

test("worker normalizeVoiceTarget: rejects invalid channelId", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.throws(
        () => normalizeVoiceTarget({ guildId: "1234567890123456789", channelId: "short" }),
        /INVALID_VOICE_CHANNEL_ID/
    );
});

test("worker normalizeVoiceTarget: accepts serverId/voiceId aliases", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const r = normalizeVoiceTarget({ serverId: "12345678901234567", voiceId: "98765432109876543" });
    assert.equal(r.guildId, "12345678901234567");
    assert.equal(r.channelId, "98765432109876543");
});

// ════════════════════════════════════════════════════════════════════════════
//  2. PANEL: normalizeDiscordId helper — รับ 17–22 หลัก
// ════════════════════════════════════════════════════════════════════════════
test("panel normalizeDiscordId: accepts 17-digit ID", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.equal(normalizeDiscordId("12345678901234567"), "12345678901234567");
});

test("panel normalizeDiscordId: accepts 22-digit ID", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.equal(normalizeDiscordId("1234567890123456789012"), "1234567890123456789012");
});

test("panel normalizeDiscordId: rejects 16-digit ID", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.equal(normalizeDiscordId("1234567890123456"), null);
});

test("panel normalizeDiscordId: rejects 23-digit ID", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.equal(normalizeDiscordId("12345678901234567890123"), null);
});

test("panel normalizeDiscordId: rejects letters", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.equal(normalizeDiscordId("abc1234567890123456"), null);
});

// ════════════════════════════════════════════════════════════════════════════
//  3. PANEL: validateStartFields regex สำหรับ serverId/voiceId
//     (ตรงกับ worker: 17-22)
// ════════════════════════════════════════════════════════════════════════════
test("panel validateStartFields regex: accepts 17-digit ID", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.ok(PANEL_ID_REGEX.test("12345678901234567"), "17-digit should pass panel validation");
});

test("panel validateStartFields regex: accepts 19-digit ID", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.ok(PANEL_ID_REGEX.test("1234567890123456789"), "19-digit should pass panel validation");
});

test("panel validateStartFields regex: rejects 16-digit ID", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.ok(!PANEL_ID_REGEX.test("1234567890123456"), "16-digit should fail panel validation");
});

test("panel validateStartFields regex: rejects non-numeric ID", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.ok(!PANEL_ID_REGEX.test("abc1234567890123"), "non-numeric should fail panel validation");
});

test("panel validateStartFields regex: accepts 20 and 22-digit IDs", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    assert.ok(PANEL_ID_REGEX.test("12345678901234567890"));
    assert.ok(PANEL_ID_REGEX.test("1234567890123456789012"));
});

// ════════════════════════════════════════════════════════════════════════════
//  4. OWNER MODE vs GUILD ADMIN MODE — isOwnerGlobalControl
// ════════════════════════════════════════════════════════════════════════════
test("isOwnerGlobalControl: shadowMaster has global control", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const interaction = makeInteraction({ userId: "shadow-1" });
    assert.equal(isOwnerGlobalControl(interaction, "shadow-1"), true);
});

test("isOwnerGlobalControl: regular guild admin does NOT have global control", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const interaction = makeInteraction({ userId: "guild-admin-1" });
    assert.equal(isOwnerGlobalControl(interaction, "shadow-999"), false);
});

test("isOwnerGlobalControl: null shadowMasterId does not grant control", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const interaction = makeInteraction({ userId: "random-user" });
    // (null && ...) evaluates to null in JS — falsy but not strict false
    assert.ok(!isOwnerGlobalControl(interaction, null),
        "non-owner with null shadowMasterId must not have global control");
});

// ════════════════════════════════════════════════════════════════════════════
//  5. OWNER SEES ALL SESSIONS — getVisibleVoiceSessions
// ════════════════════════════════════════════════════════════════════════════
test("getVisibleVoiceSessions: owner (shadowMaster) sees ALL sessions", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const interaction = makeInteraction({ userId: "shadow-1", guildId: "guild-A" });
    const visible = getVisibleVoiceSessions(interaction, () => SESSIONS, "shadow-1");
    assert.equal(visible.length, 4);
});

test("getVisibleVoiceSessions: a guild admin sees only sessions they created", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const interaction = makeInteraction({ userId: "admin-A", guildId: "guild-A" });
    const visible = getVisibleVoiceSessions(interaction, () => SESSIONS, "shadow-999");
    assert.equal(visible.length, 1);
    assert.equal(visible[0].sessionId, "s1");
});

test("getVisibleVoiceSessions: another member sees only their own sessions", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const interaction = makeInteraction({ userId: "admin-B", guildId: "guild-B" });
    const visible = getVisibleVoiceSessions(interaction, () => SESSIONS, "shadow-999");
    assert.equal(visible.length, 1);
    assert.equal(visible[0].serverId, "guild-B");
});

test("getVisibleVoiceSessions: cross-panel user sees own sessions started in other guilds, never others", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const interactionFromAnotherGuildPanel = makeInteraction({ userId: "admin-B", guildId: "guild-A" });
    const visible = getVisibleVoiceSessions(interactionFromAnotherGuildPanel, () => SESSIONS, "shadow-999");
    assert.equal(visible.length, 1);
    assert.equal(visible[0].sessionId, "s2");
    assert.equal(visible[0].serverId, "guild-B");
});

test("getVisibleVoiceSessions: admin with no matching guild sees zero sessions", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const interaction = makeInteraction({ userId: "admin-C", guildId: "guild-C" });
    const visible = getVisibleVoiceSessions(interaction, () => SESSIONS, "shadow-999");
    assert.equal(visible.length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
//  6. canControlSession — owner vs guild admin
// ════════════════════════════════════════════════════════════════════════════
test("canControlSession: owner can control session in any guild", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const interaction = makeInteraction({ userId: "shadow-1", guildId: "guild-A" });
    assert.equal(canControlSession(interaction, { serverId: "guild-B" }, "shadow-1"), true);
});

test("canControlSession: a user can control their own session", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const interaction = makeInteraction({ userId: "admin-A", guildId: "guild-A" });
    assert.equal(canControlSession(interaction, { serverId: "guild-A", ownerId: "admin-A" }, "shadow-999"), true);
});

test("canControlSession: a user cannot control another user's session", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const interaction = makeInteraction({ userId: "admin-A", guildId: "guild-A" });
    assert.equal(canControlSession(interaction, { serverId: "guild-A", ownerId: "other-A" }, "shadow-999"), false);
});

test("legacy ownerless sessions are hidden from non-owners", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const interaction = makeInteraction({ userId: "admin-A", guildId: "guild-A" });
    assert.equal(canControlSession(interaction, { serverId: "guild-A", ownerId: null }, "shadow-999"), false);
    assert.equal(getVisibleVoiceSessions(interaction, () => [SESSIONS[3]], "shadow-999").length, 0);
});

test("canControlSession: returns false for null session", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const interaction = makeInteraction({ userId: "admin-A", guildId: "guild-A" });
    assert.equal(canControlSession(interaction, null, "shadow-999"), false);
});


// ════════════════════════════════════════════════════════════════════════════
//  7. ensureStartAllowed — any user can start session in any guild
// ════════════════════════════════════════════════════════════════════════════
test("ensureStartAllowed: owner can start session in any guild", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const interaction = makeInteraction({ userId: "shadow-1", guildId: "guild-A" });
    const result = await ensureStartAllowed(interaction, "guild-B", "shadow-1");
    assert.equal(result, null);
});

test("ensureStartAllowed: regular member can start session in another guild", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const interaction = makeInteraction({ userId: "member-1", guildId: "guild-A" });
    const result = await ensureStartAllowed(interaction, "guild-B", "shadow-999");
    assert.equal(result, null);
});

test("ensureStartAllowed: regular member in same guild can start session", async () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const interaction = makeInteraction({ userId: "member-1", guildId: "guild-A" });
    const result = await ensureStartAllowed(interaction, "guild-A", "shadow-999");
    assert.equal(result, null);
});

// ════════════════════════════════════════════════════════════════════════════
//  8. REGRESSION: ensureVoiceSession ต้องไม่พึ่ง mainClient.guilds
// ════════════════════════════════════════════════════════════════════════════
function readLifecycleSrc() {
    return fs.readFileSync(path.join(__dirname, "../voiceWorker/lifecycle.js"), "utf8"); // nosemgrep
}

function extractFunctionBody(src, fnName) {
    const start = src.indexOf(`async function ${fnName}`);
    if (start === -1) return null;
    const afterStart = src.indexOf("\nasync function", start + 10);
    return afterStart === -1 ? src.slice(start) : src.slice(start, afterStart);
}

test("regression: ensureVoiceSession does not reference mainClient.guilds", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const src = readLifecycleSrc();
    const body = extractFunctionBody(src, "ensureVoiceSession");
    assert.ok(body, "ensureVoiceSession must exist in lifecycle.js");
    assert.equal(
        body.includes("mainClient.guilds"),
        false,
        "ensureVoiceSession must NOT call mainClient.guilds — violates separation from main bot"
    );
    assert.equal(
        body.includes("mainClient?.guilds"),
        false,
        "ensureVoiceSession must NOT call mainClient?.guilds — violates separation from main bot"
    );
});

test("regression: Voice session startup does not bind a token to the requester account", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const src = readLifecycleSrc();
    assert.doesNotMatch(src, /TOKEN_OWNER_MISMATCH/);
    assert.equal(src.includes("token_in_use_by_another_user"), false);
    assert.match(src, /replaceExistingVoiceSession/);
    assert.match(src, /superseded_by_newer_request/);
});

test("panel has no decoded-token owner gate before session creation", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const src = fs.readFileSync(path.join(__dirname, "../commands/panelInteractions.js"), "utf8"); // nosemgrep
    assert.doesNotMatch(src, /verifyTokenOwner|decodeTokenOwnerIdSafe|TOKEN_OWNER_MISMATCH/);
});

test("regression: ensureVoiceSession does not call resolveVoiceTarget", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const src = readLifecycleSrc();
    const body = extractFunctionBody(src, "ensureVoiceSession");
    assert.ok(body, "ensureVoiceSession must exist in lifecycle.js");
    assert.ok(
        !body.includes("resolveVoiceTarget"),
        "ensureVoiceSession must NOT call resolveVoiceTarget (which fetches via mainClient)"
    );
});

test("regression: connectToVoice resolves guild via self-client param, not mainClient", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const src = readLifecycleSrc();
    const body = extractFunctionBody(src, "connectToVoice");
    assert.ok(body, "connectToVoice must exist in lifecycle.js");
    assert.ok(
        body.includes("client.guilds"),
        "connectToVoice must resolve guild via self-client parameter"
    );
    assert.equal(
        body.includes("mainClient.guilds"),
        false,
        "connectToVoice must NOT use mainClient.guilds"
    );
    assert.equal(
        body.includes("st.mainClient.guilds"),
        false,
        "connectToVoice must NOT use st.mainClient.guilds"
    );
});

test("regression: healthCheck uses st.isShuttingDown (not bare variable)", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const src = readLifecycleSrc();
    const body = extractFunctionBody(src, "healthCheck");
    assert.ok(body, "healthCheck must exist in lifecycle.js");
    assert.ok(
        body.includes("st.isShuttingDown"),
        "healthCheck must use st.isShuttingDown for shared mutable state"
    );
});

test("regression: pauseAll sets st.isShuttingDown (not bare variable)", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const src = readLifecycleSrc();
    const body = extractFunctionBody(src, "pauseAll");
    assert.ok(body, "pauseAll must exist in lifecycle.js");
    assert.ok(
        body.includes("st.isShuttingDown = true"),
        "pauseAll must set st.isShuttingDown = true to propagate to all modules"
    );
});

// ════════════════════════════════════════════════════════════════════════════
//  9. SOURCE CONTRACT: worker and panel both accept 17-22
// ════════════════════════════════════════════════════════════════════════════
test("source contract: worker normalizeVoiceTarget regex is 17,22", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const src = fs.readFileSync(path.join(__dirname, "../voiceWorker/display.js"), "utf8"); // nosemgrep
    assert.ok(
        src.includes("/^\\d{17,22}$/.test(guildId)"),
        "display.js normalizeVoiceTarget must use 17-22 regex for guildId"
    );
    assert.ok(
        src.includes("/^\\d{17,22}$/.test(channelId)"),
        "display.js normalizeVoiceTarget must use 17-22 regex for channelId"
    );
});

test("source contract: panel validateStartFields uses the shared 17-22 regex", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const panelSrc = fs.readFileSync(path.join(__dirname, "../commands/panelInteractions.js"), "utf8"); // nosemgrep
    const helperSrc = fs.readFileSync(path.join(__dirname, "../commands/panelHelpers.js"), "utf8"); // nosemgrep
    // ตรวจว่า validateStartFields ใช้ PANEL_FIELD_ID_REGEX (ไม่ inline regex เอง)
    const validateBlock = panelSrc.slice(
        panelSrc.indexOf("function validateStartFields"),
        panelSrc.indexOf("\n}", panelSrc.indexOf("function validateStartFields")) + 2
    );
    assert.ok(
        validateBlock.includes("PANEL_FIELD_ID_REGEX"),
        "validateStartFields must delegate to PANEL_FIELD_ID_REGEX from panelHelpers"
    );
    // ตรวจว่า panel helper ใช้ source เดียวกับ normalizeDiscordId
    assert.ok(
        helperSrc.includes("const PANEL_FIELD_ID_REGEX = DISCORD_ID_REGEX"),
        "panel field validation must share the 17-22 Discord ID regex"
    );
});

test("source contract: panel normalizeDiscordId uses 17-22 regex (consistent with worker)", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const src = fs.readFileSync(path.join(__dirname, "../commands/panelHelpers.js"), "utf8"); // nosemgrep
    assert.ok(
        src.includes("/^\\d{17,22}$/.test(id)") || src.includes("\\d{17,22}"),
        "normalizeDiscordId in panelHelpers must use 17-22 regex matching worker"
    );
});

// ════════════════════════════════════════════════════════════════════════════
// ════════════════════════════════════════════════════════════════════════════

// Fix #1: executePassiveReconnect ใช้ entersState() ไม่ใช่ connection.once()
test("stability fix #1: executePassiveReconnect uses entersState not connection.once", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const src = fs.readFileSync(path.join(__dirname, "../voiceWorker/lifecycle.js"), "utf8"); // nosemgrep
    const fnStart = src.indexOf("async function executePassiveReconnect");
    const fnEnd = src.indexOf("\n}\n", fnStart) + 3;
    const body = src.slice(fnStart, fnEnd);
    assert.ok(body, "executePassiveReconnect must exist in lifecycle.js");
    assert.ok(
        body.includes("entersState(connection"),
        "executePassiveReconnect must use entersState() to avoid race condition"
    );
    assert.ok(
        !body.includes("connection.once(VoiceConnectionStatus.Ready"),
        "executePassiveReconnect must NOT use connection.once() which has a race condition"
    );
});

// Fix #4: cleanupStaleConnectionIfPresent เคลียร์ session.connection = null หลัง destroy
test("stability fix #4: cleanupStaleConnectionIfPresent nulls session.connection after destroy", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const cleanupSrc = fs.readFileSync(path.join(__dirname, "../voiceWorker/lifecycleCleanup.js"), "utf8").replace(/\r\n/g, "\n"); // nosemgrep
    const lifecycleSrc = fs.readFileSync(path.join(__dirname, "../voiceWorker/lifecycle.js"), "utf8").replace(/\r\n/g, "\n"); // nosemgrep
    const fnStart = cleanupSrc.indexOf("function cleanupStaleConnectionIfPresent");
    const fnEnd = cleanupSrc.indexOf("\n}\n", fnStart) + 3;
    const body = cleanupSrc.slice(fnStart, fnEnd);
    assert.ok(body, "cleanupStaleConnectionIfPresent must exist in lifecycleCleanup.js");
    assert.ok(
        lifecycleSrc.includes("cleanupStaleConnectionIfPresent"),
        "lifecycle.js must import and use cleanupStaleConnectionIfPresent"
    );
    assert.ok(
        body.includes("session.connection = null"),
        "cleanupStaleConnectionIfPresent must clear session.connection to prevent stale listener leak"
    );
});

// Fix #5: executePassiveReconnect guard session expiry ก่อน markReady
test("stability fix #5: executePassiveReconnect guards session existence before markReady", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const src = fs.readFileSync(path.join(__dirname, "../voiceWorker/lifecycle.js"), "utf8"); // nosemgrep
    const fnStart = src.indexOf("async function executePassiveReconnect");
    const fnEnd = src.indexOf("\n}\n", fnStart) + 3;
    const body = src.slice(fnStart, fnEnd);
    assert.ok(body, "executePassiveReconnect must exist in lifecycle.js");
    // Must have a guard: getSession check before markReady
    const markReadyPos = body.indexOf("markReady(sessionId");
    const guardPos = body.indexOf("sessionManager.getSession(sessionId)");
    assert.ok(
        guardPos > -1 && guardPos < markReadyPos,
        "executePassiveReconnect must verify session existence before calling markReady"
    );
});

// Fix #3: RECOVERY_COOLDOWN_MS >= 120000 ms
test("stability fix #3: RECOVERY_COOLDOWN_MS is at least 120000 ms", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const src = fs.readFileSync(path.join(__dirname, "../voiceWorker/config.js"), "utf8"); // nosemgrep
    const match = src.match(/const RECOVERY_COOLDOWN_MS\s*=\s*(\d+)/);
    assert.ok(match, "RECOVERY_COOLDOWN_MS must be defined in config.js");
    const cooldownMs = parseInt(match[1], 10);
    assert.ok(
        cooldownMs >= 120000,
        `RECOVERY_COOLDOWN_MS must be >= 120000 ms (got ${cooldownMs}) to prevent Discord rate limit`
    );
});

// Fix #2: Health check interval must be > RECOVERY_COOLDOWN_MS to prevent double-queue
test("stability fix #2: health check interval (system.js) is greater than RECOVERY_COOLDOWN_MS", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const systemSrc = fs.readFileSync(path.join(__dirname, "../index/system.js"), "utf8"); // nosemgrep
    const configSrc = fs.readFileSync(path.join(__dirname, "../voiceWorker/config.js"), "utf8"); // nosemgrep

    // Extract health timer interval
    const healthMatch = systemSrc.match(/voiceWorker\.healthCheck[\s\S]*?\},\s*(\d+)\s*\)/);
    assert.ok(healthMatch, "health check setInterval must be found in system.js");
    const healthIntervalMs = parseInt(healthMatch[1], 10);

    // Extract RECOVERY_COOLDOWN_MS
    const cooldownMatch = configSrc.match(/const RECOVERY_COOLDOWN_MS\s*=\s*(\d+)/);
    assert.ok(cooldownMatch, "RECOVERY_COOLDOWN_MS must be defined in config.js");
    const cooldownMs = parseInt(cooldownMatch[1], 10);

    assert.ok(
        healthIntervalMs > cooldownMs,
        `Health check interval (${healthIntervalMs}ms) must be > RECOVERY_COOLDOWN_MS (${cooldownMs}ms) to prevent recovery queue overlap`
    );
});

// Fix #7: maxReconnectAttempts >= 10
test("stability fix #7: maxReconnectAttempts is at least 10 in config.json", () => { // NOSONAR -- node:test assertions are not recognized by Sonar S2699.
    const config = JSON.parse(fs.readFileSync(path.join(__dirname, "../config.json"), "utf8")); // nosemgrep
    const attempts = config?.voice_worker?.maxReconnectAttempts;
    assert.ok(
        typeof attempts === "number" && attempts >= 10,
        `maxReconnectAttempts must be >= 10 (got ${attempts}) to tolerate transient Discord disconnects`
    );
});

