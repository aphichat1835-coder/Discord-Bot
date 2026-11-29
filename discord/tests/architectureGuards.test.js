"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
    checkCommandDatabaseBoundary,
    checkProductionBoundaries,
    checkRemovedCompatModule,
    checkSplitCompatFiles,
    countLines,
    main,
    pathExists,
    resolveRepositoryPath
} = require("../../scripts/checkArchitectureGuards");

test("checkCommandDatabaseBoundary rejects direct SQLite drivers and .prepare calls under any identifier", () => {
    const findings = [];
    checkCommandDatabaseBoundary("discord/features/example.js", "const Database = require('better-sqlite3');", findings);
    checkCommandDatabaseBoundary("discord/commands/example.js", "const conn = getDatabase();\nconn.prepare('SELECT 1').get();", findings);
    checkCommandDatabaseBoundary("discord/commands/direct.js", "require('../../database/sqlite/database');", findings);
    checkCommandDatabaseBoundary("discord/guards/example.js", "const repo = require('../../database/sqlite/repositories/core/VoiceAdminRepository');", findings);
    checkCommandDatabaseBoundary("discord/index/other.js", "db.prepare('SELECT 1');", findings);

    assert.equal(findings.some(f => f.includes("better-sqlite3")), true);
    assert.equal(findings.some(f => f.includes("raw SQL")), true);
    assert.equal(findings.some(f => f.includes("sqlite/connection")), true);
    assert.equal(findings.some(f => f.includes("discord/guards/example.js")), false);
    assert.equal(findings.some(f => f.includes("discord/index/other.js")), false);
});

test("architecture guard helpers validate repository paths, line counts, and current repository boundaries", () => {
    assert.equal(countLines(""), 0);
    assert.equal(countLines("one\ntwo"), 2);
    assert.equal(pathExists("package.json"), true);
    assert.equal(pathExists("nonexistent-architecture-probe.js"), false);
    assert.throws(() => resolveRepositoryPath("../outside-repo.js"), /escaped repository root/);

    const findings = [];
    checkRemovedCompatModule(findings);
    checkSplitCompatFiles(findings);
    checkProductionBoundaries(findings);
    assert.deepEqual(findings, []);

    const logs = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(" "));
    try {
        main();
    } finally {
        console.log = origLog;
    }
    assert.equal(logs.some(line => line.includes("[ARCHITECTURE]")), true);
});
