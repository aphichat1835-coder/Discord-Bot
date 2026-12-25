#!/usr/bin/env node
"use strict";

const Database = require("better-sqlite3");
const { openDatabase, closeDatabase, resolveDbPath } = require("../../database/sqlite/connection");
const { createBackup, resolveBackupDir } = require("../../database/sqlite/maintenance/backup");

function parseArgs() {
    const args = process.argv.slice(2);
    let customDb = null;
    let customDest = null;
    let maxBackups = 2;
    let liveMode = false;

    for (let i = 0; i < args.length; i++) {
        const flag = args.at(i);
        const nextValue = args.at(i + 1);
        if ((flag === "--db" || flag === "-d") && nextValue) {
            customDb = nextValue;
            i++;
        } else if ((flag === "--dest" || flag === "-o") && nextValue) {
            customDest = nextValue;
            i++;
        } else if (flag === "--keep" && nextValue) {
            maxBackups = Number.parseInt(nextValue, 10) || 5;
            i++;
        } else if (flag === "--live") {
            liveMode = true;
        }
    }
    return { customDb, customDest, maxBackups, liveMode };
}

async function main() {
    console.log("[BACKUP-SQLITE] 📦 Starting SQLite online backup...");
    const { customDb, customDest, maxBackups, liveMode } = parseArgs();
    const dbPath = resolveDbPath(customDb);
    const backupDir = resolveBackupDir(customDest);

    console.log(`[BACKUP-SQLITE] 📁 Source DB:   ${dbPath}`);
    console.log(`[BACKUP-SQLITE] 📂 Target Dir:  ${backupDir}`);

    let db = null;
    let openedViaConnection = false;
    let readonlyDb = null;
    try {
        if (liveMode) {
            readonlyDb = new Database(dbPath, { readonly: true, fileMustExist: true });
            db = readonlyDb;
        } else {
            try {
                db = openDatabase({ path: dbPath });
                openedViaConnection = true;
            } catch (openErr) {
                if (openErr?.code === "SQLITE_PROCESS_LOCKED") {
                    console.log("[BACKUP-SQLITE] ℹ️ Active writer lock detected; switching to readonly live WAL snapshot...");
                    readonlyDb = new Database(dbPath, { readonly: true, fileMustExist: true });
                    db = readonlyDb;
                } else {
                    throw openErr;
                }
            }
        }
        const result = await createBackup(db, { backupDir, maxBackups });

        console.log("------------------------------------------------------------");
        console.log(`[BACKUP-SQLITE] Status:    ✅ SUCCESS`);
        console.log(`[BACKUP-SQLITE] File:      ${result.path}`);
        console.log(`[BACKUP-SQLITE] Size:      ${result.sizeMb} MB (${result.sizeBytes} bytes)`);
        console.log(`[BACKUP-SQLITE] Timestamp: ${result.timestamp}`);
        console.log("------------------------------------------------------------");
    } catch (err) {
        console.error(`[BACKUP-SQLITE] ❌ FATAL ERROR during backup: ${err.message}`);
        process.exitCode = 1;
    } finally {
        if (openedViaConnection) {
            closeDatabase();
        } else if (readonlyDb) {
            try { readonlyDb.close(); } catch (_) {}
        }
    }
}

main().catch(err => {
    console.error("[BACKUP-SQLITE] Unhandled rejection:", err);
    process.exit(1);
});
