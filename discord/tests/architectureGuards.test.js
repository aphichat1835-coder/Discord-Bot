"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { checkCommandDatabaseBoundary } = require("../../scripts/checkArchitectureGuards");

test("checkCommandDatabaseBoundary rejects direct SQLite drivers and .prepare calls under any identifier", () => {
    const findings = [];
    checkCommandDatabaseBoundary("discord/features/example.js", "const Database = require('better-sqlite3');", findings);
    checkCommandDatabaseBoundary("discord/commands/example.js", "const conn = getDatabase();\nconn.prepare('SELECT 1').get();", findings);
    checkCommandDatabaseBoundary("discord/guards/example.js", "const repo = require('../../database/sqlite/repositories/core/VoiceAdminRepository');", findings);

    assert.equal(findings.some(f => f.includes("better-sqlite3")), true);
    assert.equal(findings.some(f => f.includes("raw SQL")), true);
    assert.equal(findings.some(f => f.includes("discord/guards/example.js")), false);
});
