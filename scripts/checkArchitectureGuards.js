#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const REPOSITORY_ROOT = path.resolve(__dirname, "..");
const MAX_NEW_PRODUCTION_FILE_LINES = 1000;
const MAX_COMPAT_SPLIT_FILE_LINES = 150;

// Existing large modules get bounded maintenance headroom while blocking unchecked monolith growth.
const LEGACY_LARGE_FILE_CEILINGS = Object.freeze({
    "discord/verification/public/js/guild-dashboard.js": 3250,
    "discord/index/views.js": 2600,
    "discord/voiceWorker/sessionManager.js": 2200,
    "discord/verification/routes/guild.js": 2100,
    "discord/verification/services/webhook/verificationWebhookManager.js": 2050,
    "discord/verification/utils/ipUtils.js": 1850,
    "discord/features/voiceAdmin.js": 1800,
    "discord/verification/utils/discordAPI.js": 1650,
    "discord/voiceWorker/lifecycle.js": 1500,
    "discord/quest/core/runnerManager.js": 1450,
    "discord/index/viewStyles.js": 1450,
    "discord/core/webhooks.js": 1400,
    "discord/verification/services/verificationOrchestrator.js": 1400,
    "database/services/databaseService.js": 1360,
    "discord/verification/services/privacyDeletion.js": 1350,
    "discord/commands/information.js": 1280,
    "discord/features/joinCampaign/worker/campaignWorker.js": 1220,
    "discord/commands/verification.js": 1180,
    "discord/verification/services/oauthSnapshotStore.js": 1100,
    "discord/commands/roleSweep.js": 1080
});

function resolveRepositoryPath(relativePath) {
    const resolved = path.resolve(REPOSITORY_ROOT, String(relativePath || ""));
    const relative = path.relative(REPOSITORY_ROOT, resolved);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error(`architecture-guard path escaped repository root: ${relativePath}`);
    }
    return resolved;
}

function pathExists(relativePath) {
    const resolved = resolveRepositoryPath(relativePath);
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    return fs.existsSync(resolved); // nosemgrep -- resolveRepositoryPath enforces REPOSITORY_ROOT containment.
}

function readText(relativePath) {
    const resolved = resolveRepositoryPath(relativePath);
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    return fs.readFileSync(resolved, "utf8"); // nosemgrep -- resolveRepositoryPath constrains reads strictly beneath REPOSITORY_ROOT.
}

function walkJavaScriptFiles(rootDirectory, { includeTests = false } = {}) {
    const resolvedDir = resolveRepositoryPath(rootDirectory);
    if (!pathExists(rootDirectory)) return [];
    const normalizedRoot = rootDirectory.replaceAll("\\", "/");
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const entries = fs.readdirSync(resolvedDir, { withFileTypes: true }); // nosemgrep -- resolvedDir is verified inside REPOSITORY_ROOT.
    return entries.flatMap(entry => {
        const relative = `${normalizedRoot}/${entry.name}`;
        if (relative === "discord/systemProvider" || relative.includes("/node_modules") || relative.includes("/coverage")) {
            return [];
        }
        if (entry.isDirectory()) return walkJavaScriptFiles(relative, { includeTests });
        if (!entry.isFile() || !entry.name.endsWith(".js")) return [];
        if (!includeTests && relative.startsWith("discord/tests/")) return [];
        return [relative];
    });
}

function countLines(source) {
    if (!source) return 0;
    return source.split(/\r?\n/).length;
}

function checkRemovedCompatModule(findings) {
    if (pathExists("discord/core/discordCompat.js")) {
        findings.push("discord/core/discordCompat.js must stay removed; use discordBuilders.js and discordMappings.js");
    }

    const roots = ["discord", "database", "verification-tests", "test/database"];
    const allFiles = roots.flatMap(root => walkJavaScriptFiles(root, { includeTests: true }));
    if (pathExists("discord/systemProvider.js")) {
        allFiles.push("discord/systemProvider.js");
    }

    for (const file of new Set(allFiles)) {
        const source = readText(file);
        const isTestFile = file.startsWith("discord/tests/") ||
            file.startsWith("verification-tests/") ||
            file.startsWith("test/");
        const hasCompatImport = /(?:require(?:\.resolve)?\s*\(\s*['"][^'"]*discordCompat|from\s+['"][^'"]*discordCompat)/.test(source);
        if (hasCompatImport || (!isTestFile && /\bdiscordCompat\b/.test(source))) {
            findings.push(`${file}: legacy discordCompat reference found; import discordBuilders.js or discordMappings.js`);
        }
    }
}

function checkSplitCompatFiles(findings) {
    const buildersPath = "discord/core/discordBuilders.js";
    const mappingsPath = "discord/core/discordMappings.js";
    for (const file of [buildersPath, mappingsPath]) {
        if (!pathExists(file)) {
            findings.push(`${file}: missing required split Discord compatibility module`);
            continue;
        }
        const source = readText(file);
        const lines = countLines(source);
        if (lines > MAX_COMPAT_SPLIT_FILE_LINES) {
            findings.push(`${file}: ${lines} lines exceeds split module limit (${MAX_COMPAT_SPLIT_FILE_LINES})`);
        }
    }

    if (pathExists(buildersPath) && /discordMappings/.test(readText(buildersPath))) {
        findings.push(`${buildersPath}: must stay decoupled from discordMappings.js`);
    }
    if (pathExists(mappingsPath) && /discordBuilders/.test(readText(mappingsPath))) {
        findings.push(`${mappingsPath}: must stay decoupled from discordBuilders.js`);
    }
}

function checkCommandDatabaseBoundary(file, source, findings) {
    const isCommandOrFeature = file.startsWith("discord/commands/") ||
        file.startsWith("discord/features/") ||
        file.startsWith("discord/guards/");
    if (!isCommandOrFeature) return;

    if (/sqlite\/(?:connection|database)/.test(source)) {
        findings.push(`${file}: must access SQLite through database/repositories/ rather than database/sqlite/connection`);
    }
    if (/(?:require(?:\.resolve)?\s*\(\s*["']better-sqlite3["']|from\s+["']better-sqlite3["'])/.test(source)) {
        findings.push(`${file}: direct better-sqlite3 driver import is forbidden outside database/ infrastructure`);
    }
    if (/\bgetDatabase\s*\(/.test(source) || /(?:^|[^\w$])(?:[A-Za-z_$][\w$]*|\))\s*\.\s*prepare\s*\(/m.test(source)) {
        findings.push(`${file}: raw SQL (.prepare / getDatabase) is forbidden outside database/ infrastructure`);
    }
}

function checkProductionBoundaries(findings) {
    const prodFiles = [
        ...walkJavaScriptFiles("discord", { includeTests: false }),
        ...walkJavaScriptFiles("database", { includeTests: false })
    ].filter(file => file !== "discord/systemProvider.js");

    for (const file of prodFiles) {
        const source = readText(file);
        const lines = countLines(source);
        const ceiling = LEGACY_LARGE_FILE_CEILINGS[file] || MAX_NEW_PRODUCTION_FILE_LINES;
        if (lines > ceiling) {
            findings.push(`${file}: ${lines} lines exceeds boundary limit (${ceiling}); split new logic into modular files`);
        }

        const isVoiceWorker = file.startsWith("discord/voiceWorker/");
        if (!isVoiceWorker && /["']discord\.js-selfbot-v13["']/.test(source)) {
            findings.push(`${file}: discord.js-selfbot-v13 is restricted strictly to discord/voiceWorker/`);
        }

        checkCommandDatabaseBoundary(file, source, findings);
    }
}

function main() {
    const findings = [];
    checkRemovedCompatModule(findings);
    checkSplitCompatFiles(findings);
    checkProductionBoundaries(findings);

    if (findings.length) {
        console.error("[ARCHITECTURE] boundary violations found:");
        for (const item of findings) console.error(`- ${item}`);
        process.exitCode = 1;
        return;
    }

    console.log("[ARCHITECTURE] module split, self-client isolation, SQL layer boundary, and file-size guards verified.");
}

if (require.main === module) main(); // NOSONAR -- Node.js CommonJS entry-point guard; S3403 false positive.

module.exports = {
    LEGACY_LARGE_FILE_CEILINGS,
    MAX_NEW_PRODUCTION_FILE_LINES,
    checkCommandDatabaseBoundary,
    checkProductionBoundaries,
    checkRemovedCompatModule,
    checkSplitCompatFiles,
    countLines,
    main,
    pathExists,
    resolveRepositoryPath
};
