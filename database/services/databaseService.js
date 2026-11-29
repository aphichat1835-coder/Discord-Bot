"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { getDatabase, getCurrentDbPath, resolveDbPath } = require("../sqlite/connection");
const { evaluateQuota, getDatabaseFootprint, getFilesystemFreeSpace, evaluateEmergencyThresholds, canSendAlert, recordAlertSent } = require("../sqlite/maintenance/quota");
const { runBoundedCleanup } = require("../sqlite/maintenance/cleanup");
const { runIncrementalVacuum, checkpointWal } = require("../sqlite/maintenance/vacuum");
const { createBackup, listBackups } = require("../sqlite/maintenance/backup");
const { runStartupCheck } = require("../sqlite/maintenance/startupCheck");
const { evaluateStoragePaths } = require("../sqlite/maintenance/storageCheck");
const { executeEmergencyTrim } = require("../sqlite/maintenance/emergencyTrim");
const { TABLE_CATEGORIES, getCategoryForTable } = require("../sqlite/tableCategories");
const { getAssetCacheManager } = require("../sqlite/cache/assetCacheManager");
const { sendWebhookEvent } = require("../../discord/core/webhooks");
const mongo = require("../mongo/index");

// ════════════════════════════════════════════════════════════════════════════
//  🛡️ ALLOWLISTS & CONSTANTS
// ════════════════════════════════════════════════════════════════════════════

const CONSOLE_COMMANDS = Object.freeze([
    "status",
    "health",
    "stats",
    "tables",
    "migrations",
    "integrity",
    "cleanup",
    "cleanup cache",
    "cleanup history",
    "checkpoint",
    "vacuum",
    "backup",
    "emergency-trim",
    "full-check"
]);

const ALLOWED_MONGO_COLLECTIONS = Object.freeze([
    "GuildConfig",
    "VerifyLog",
    "OAuthUser",
    "OAuthMemberSnapshot",
    "OAuthMemberRoleSnapshot",
    "OAuthUserProfileSnapshot",
    "OAuthUserGuildSnapshot",
    "OAuthUserConnectionSnapshot",
    "OAuthObjectChunkSnapshot",
    "OAuthSnapshotRecovery",
    "IpIdentityLink",
    "IpIdentityUserHistory",
    "IpIdentityDeviceHistory",
    "IpIdentityRoleHistory",
    "PrivacyDeletionJob",
    "VerificationMigrationArchive",
    "VerificationMigrationState"
]);

function getSqliteDb() {
    return getDatabase();
}

// ════════════════════════════════════════════════════════════════════════════
//  📊 1. OVERVIEW & HEALTH
// ════════════════════════════════════════════════════════════════════════════

function evaluateSqliteHealth({ storage, emergency, quota }) {
    let sqliteHealth = "ok";
    let sqliteStatusLabel = "🟢 ปกติ";
    let degradedReason = quota.degradedReason;

    if (storage.filesystemCritical || emergency.isEmergency || quota.status === "hard") {
        sqliteHealth = "error";
        sqliteStatusLabel = "🔴 มีปัญหา (Critical / Disk)";
        if (storage.filesystemCritical) {
            degradedReason = storage.errors[0] || "พื้นที่จัดเก็บข้อมูลบนดิสก์วิกฤต หรือไม่สามารถเขียนไฟล์ได้";
        }
    } else if (storage.filesystemWarning || quota.status === "critical") {
        sqliteHealth = "warning";
        sqliteStatusLabel = "🟠 ใกล้ถึงขีดจำกัด";
        if (storage.filesystemWarning) {
            degradedReason = storage.warnings[0] || degradedReason;
        }
    } else if (quota.status === "soft") {
        sqliteHealth = "check";
        sqliteStatusLabel = "🟡 ควรตรวจสอบ";
    }
    return { sqliteHealth, sqliteStatusLabel, degradedReason };
}

function summarizeTableRecordCounts(db) {
    const records = { total: 0, core: 0, cache: 0, history: 0, temp: 0 };
    try {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(t => t.name);
        for (const tbl of tables) {
            let cnt = 0;
            try {
                const r = db.prepare(`SELECT COUNT(*) AS c FROM "${tbl}"`).get();
                cnt = r ? r.c : 0;
            } catch {
                // Table count failed; treat as 0
            }
            records.total += cnt;
            const category = getCategoryForTable(tbl);
            if (category === "core") records.core += cnt;
            else if (category === "cache") records.cache += cnt;
            else if (category === "history") records.history += cnt;
            else records.temp += cnt;
        }
    } catch {
        // Table listing failed
    }
    return records;
}

function computeStorageBreakdown({ db, dbPath, quota }) {
    const allBackups = listBackups(null, { includePreMigration: true });
    let backupBytes = allBackups.reduce((sum, b) => sum + (b.sizeBytes || 0), 0);
    try {
        const dbDir = path.dirname(dbPath);
        if (fs.existsSync(dbDir)) {
            const baks = fs.readdirSync(dbDir).filter(f => f.endsWith(".bak"));
            for (const f of baks) {
                const stat = fs.statSync(path.join(dbDir, f));
                backupBytes += stat.size;
            }
        }
    } catch {
        // Directory scan failed when calculating backup size
    }

    let assetBytes = 0;
    try {
        const assetMgr = getAssetCacheManager(db);
        const assetStats = assetMgr.getStats();
        assetBytes = assetStats.totalBytes || assetStats.totalSizeBytes || 0;
    } catch {
        // Asset cache stats failure; default to 0
    }

    const dbBytes = quota.footprint.totalBytes || 0;
    const totalManagedBytes = dbBytes + backupBytes + assetBytes;

    return { dbBytes, backupBytes, assetBytes, totalManagedBytes };
}

function calculateManagedStorage({ db, dbPath, quota, storage }) {
    const { dbBytes, backupBytes, assetBytes, totalManagedBytes } = computeStorageBreakdown({ db, dbPath, quota });

    return {
        databaseBytes: dbBytes,
        databaseMb: Number.parseFloat((dbBytes / (1024 * 1024)).toFixed(2)),
        backupBytes,
        backupMb: Number.parseFloat((backupBytes / (1024 * 1024)).toFixed(2)),
        assetBytes,
        assetMb: Number.parseFloat((assetBytes / (1024 * 1024)).toFixed(2)),
        totalManagedBytes,
        totalManagedMb: Number.parseFloat((totalManagedBytes / (1024 * 1024)).toFixed(2)),
        freeDiskBytes: storage.freeSpace?.availableBytes ?? null,
        freeDiskMb: storage.freeSpace?.availableMb ?? null
    };
}

function resolvePersistentLabel(storage) {
    if (storage?.persistentMountVerified) {
        return "✅ Owner-Confirmed Persistent Path";
    }
    if (storage?.configuredPersistentPath) {
        return "🟡 Persistent Path Configured (Mount Unverified)";
    }
    if (storage?.allowInSource) {
        return "ℹ️ Owner-Permitted In-Source Storage";
    }
    return "❌ Ephemeral / In-Source";
}

async function measureMongoOverview(mongoInstance) {
    const mongoStatus = mongoInstance.getMongoStatus();
    let mongoPingMs = null;
    let mongoHealthLabel = mongoStatus.connected ? "🟢 ปกติ" : "🔴 ขาดการเชื่อมต่อ";

    if (mongoStatus.connected && mongoInstance.mongoose?.connection?.db) {
        try {
            const pStart = Date.now();
            await mongoInstance.mongoose.connection.db.command({ ping: 1 });
            mongoPingMs = Date.now() - pStart;
        } catch {
            mongoHealthLabel = "🟡 ช้า/มีปัญหา";
        }
    }
    return { mongoStatus, mongoPingMs, mongoHealthLabel };
}

function _readDatabaseMetaMap(db) {
    const metaMap = {};
    try {
        const metaRows = db.prepare("SELECT key, value FROM database_meta").all();
        for (const r of metaRows) metaMap[r.key] = r.value;
    } catch {
        // Table database_meta unreadable
    }
    return metaMap;
}

function _buildSqliteOverviewSection({ dbPath, quota, storage, degradedReason, sqliteHealth, sqliteStatusLabel, records, metaMap, lastBackupInfo, managedStorage }) {
    return {
        status: sqliteHealth,
        statusLabel: sqliteStatusLabel,
        path: dbPath,
        footprintMb: quota.footprint.totalMb,
        hardLimitMb: quota.limits.hardMb,
        usedPercent: Number.parseFloat(((quota.footprint.totalMb / quota.limits.hardMb) * 100).toFixed(1)),
        degradedReason,
        storage: {
            freeSpaceMb: storage.freeSpace?.availableMb ?? null,
            percentFree: storage.freeSpace?.percentFree ?? null,
            filesystemCritical: storage.filesystemCritical,
            filesystemWarning: storage.filesystemWarning,
            isPersistent: storage.isPersistent,
            configuredPersistentPath: storage.configuredPersistentPath,
            persistentMountVerified: storage.persistentMountVerified,
            allowInSource: storage.allowInSource,
            persistentLabel: resolvePersistentLabel(storage),
            managedStorage
        },
        records,
        lastMaintenance: {
            lastCleanup: metaMap.last_cleanup || null,
            lastBackup: lastBackupInfo?.createdAt || metaMap.last_backup || null,
            lastIntegrityCheck: metaMap.last_integrity_check || null,
            lastCheckpoint: metaMap.last_checkpoint || null
        }
    };
}

function _buildMongoOverviewSection(mongoStatus, mongoHealthLabel, mongoPingMs) {
    return {
        status: mongoStatus.connected ? "ok" : "error",
        statusLabel: mongoHealthLabel,
        connected: mongoStatus.connected,
        pingMs: mongoPingMs,
        name: mongoStatus.name,
        modelsCount: mongoStatus.models,
        pool: mongoStatus.pool
    };
}

async function getDatabaseOverview(customDb = null) {
    const startTime = Date.now();
    const db = customDb || (module.exports && typeof module.exports.getSqliteDb === "function" ? module.exports.getSqliteDb() : getDatabase());
    const dbPath = (customDb?.name && customDb.name !== ":memory:" ? customDb.name : null) || getCurrentDbPath() || resolveDbPath();

    // 1. SQLite Status & Quota + Filesystem Health Aggregation
    const quota = evaluateQuota(dbPath);
    const storage = evaluateStoragePaths({ dbPath });
    const emergency = evaluateEmergencyThresholds(dbPath);
    const { sqliteHealth, sqliteStatusLabel, degradedReason } = evaluateSqliteHealth({ storage, emergency, quota });

    // 2. Table counts & record totals dynamically classified via central category map
    const records = summarizeTableRecordCounts(db);

    // 3. Maintenance metadata
    const metaMap = _readDatabaseMetaMap(db);

    // 4. Backups list & managed storage breakdown
    const backups = listBackups();
    const lastBackupInfo = backups.length > 0 ? backups[0] : null;
    const managedStorage = calculateManagedStorage({ db, dbPath, quota, storage });

    // 5. MongoDB Overview
    const { mongoStatus, mongoPingMs, mongoHealthLabel } = await measureMongoOverview(mongo);

    return {
        timestamp: Date.now(),
        durationMs: Date.now() - startTime,
        databases: {
            sqlite: _buildSqliteOverviewSection({
                dbPath,
                quota,
                storage,
                emergency,
                degradedReason,
                sqliteHealth,
                sqliteStatusLabel,
                records,
                metaMap,
                lastBackupInfo,
                managedStorage
            }),
            mongodb: _buildMongoOverviewSection(mongoStatus, mongoHealthLabel, mongoPingMs)
        }
    };
}

// ════════════════════════════════════════════════════════════════════════════
//  🗄️ 2. SQLITE DETAILED STATUS & CATEGORIES
// ════════════════════════════════════════════════════════════════════════════

async function getSqliteDetailedStatus(customDb = null) {
    const db = customDb || (module.exports && typeof module.exports.getSqliteDb === "function" ? module.exports.getSqliteDb() : getDatabase());
    const dbPath = (customDb?.name && customDb.name !== ":memory:" ? customDb.name : null) || getCurrentDbPath() || resolveDbPath();
    const quota = evaluateQuota(dbPath);
    const storageCheck = evaluateStoragePaths({ dbPath });

    // Pragmas
    const journalMode = db.pragma("journal_mode", { simple: true });
    const userVersion = db.pragma("user_version", { simple: true });
    const foreignKeys = db.pragma("foreign_keys", { simple: true });
    const synchronous = db.pragma("synchronous", { simple: true });

    // Table Detailed Row Counts & Disk Page Bytes
    const tableCounts = {};
    const tableBytes = {};
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(t => t.name);

    for (const tbl of tables) {
        try {
            const r = db.prepare(`SELECT COUNT(*) AS c FROM "${tbl}"`).get();
            tableCounts[tbl] = r ? r.c : 0;
        } catch (err) {
            // Table might be locked or undergoing schema migration; log diagnostic and record null to indicate degraded status
            console.warn(`[DATABASE_SERVICE] ⚠️ Could not count rows for table "${tbl}": ${err.message}`);
            tableCounts[tbl] = null;
        }
    }

    try {
        const dbstatRows = db.prepare("SELECT name, SUM(pgsize) AS b FROM dbstat GROUP BY name").all();
        for (const row of dbstatRows) {
            tableBytes[row.name] = Number(row.b) || 0;
        }
    } catch (err) {
        // SQLite build might lack dbstat virtual table; ignore detailed table bytes as it is optional diagnostic telemetry
        console.debug?.(`[DATABASE_SERVICE] dbstat optional inspection unavailable: ${err.message}`);
    }

    const buildTableMeta = (name, label) => {
        const rawCount = tableCounts[name];
        const isDegraded = rawCount === null || rawCount === undefined;
        const count = isDegraded ? 0 : rawCount;
        const bytes = tableBytes[name] || 0;
        const meta = {
            count,
            bytes,
            sizeMb: Number.parseFloat((bytes / (1024 * 1024)).toFixed(2)),
            label
        };
        if (isDegraded) {
            meta.degraded = true;
        }
        return meta;
    };

    const sumCategory = (tablesMap) => {
        let count = 0;
        let bytes = 0;
        for (const meta of Object.values(tablesMap)) {
            count += meta.count || 0;
            bytes += meta.bytes || 0;
        }
        return {
            count,
            bytes,
            sizeMb: Number.parseFloat((bytes / (1024 * 1024)).toFixed(2))
        };
    };

    // Build categories dynamically from central TABLE_CATEGORIES to ensure 100% architectural alignment
    const categories = {};
    for (const catDef of Object.values(TABLE_CATEGORIES)) {
        const catKey = catDef.key;
        const tablesObj = {};
        for (const [tblName, tblLabel] of Object.entries(catDef.tables)) {
            tablesObj[tblName] = buildTableMeta(tblName, tblLabel);
        }
        const agg = sumCategory(tablesObj);
        categories[catKey] = {
            label: catDef.label,
            count: agg.count,
            bytes: agg.bytes,
            sizeMb: agg.sizeMb,
            tables: tablesObj
        };
    }

    // Maintenance runs log (last 5)
    let maintenanceHistory = [];
    try {
        const rows = db.prepare(`
            SELECT id, run_type, started_at, finished_at, status, details_json
            FROM maintenance_runs
            ORDER BY id DESC LIMIT 5
        `).all();
        maintenanceHistory = rows.map(r => {
            let parsed = null;
            try {
                parsed = r.details_json ? JSON.parse(r.details_json) : null;
            } catch (_) {}
            return {
                id: r.id,
                type: r.run_type,
                run_type: r.run_type,
                actor: parsed?.actor || "system",
                status: r.status,
                details: parsed?.metadata || parsed,
                error: parsed?.error || null,
                started_at: r.started_at,
                completed_at: r.finished_at,
                finished_at: r.finished_at,
                duration_ms: (r.finished_at && r.started_at) ? (r.finished_at - r.started_at) : 0
            };
        });
    } catch (_err) {
        // maintenance_runs table might not exist in early migration states
    }

    // Backups
    const backups = listBackups();
    // Managed storage breakdown
    const managedStorage = calculateManagedStorage({ db, dbPath, quota, storage: storageCheck });

    return {
        path: dbPath,
        open: db.open,
        pragmas: {
            journalMode,
            userVersion,
            foreignKeys: foreignKeys === 1,
            synchronous
        },
        quota,
        storage: {
            mainBytes: quota.footprint.mainBytes,
            walBytes: quota.footprint.walBytes,
            shmBytes: quota.footprint.shmBytes,
            totalMb: quota.footprint.totalMb,
            limits: quota.limits,
            filesystem: quota.filesystem,
            volumes: storageCheck.volumes,
            isPersistent: storageCheck.isPersistent,
            configuredPersistentPath: storageCheck.configuredPersistentPath,
            persistentMountVerified: storageCheck.persistentMountVerified,
            pathWarning: storageCheck.pathWarning,
            allowInSource: storageCheck.allowInSource,
            persistentLabel: resolvePersistentLabel(storageCheck),
            managedStorage
        },
        categories,
        maintenanceHistory,
        backups
    };
}

// ════════════════════════════════════════════════════════════════════════════
//  ⚡ 3. SQLITE MAINTENANCE ACTIONS & AUDIT
// ════════════════════════════════════════════════════════════════════════════

function notifyIntegrityCorrupted(intRows, fkRows, dbPath = null) {
    if (!canSendAlert("sqlite_integrity_corrupted")) return;
    recordAlertSent("sqlite_integrity_corrupted");
    try {
        const unixNow = Math.floor(Date.now() / 1000);
        sendWebhookEvent({
            target: "ALERT",
            severity: "CRITICAL",
            category: "DATA",
            code: "sqlite.integrity.corrupted",
            title: "ตรวจพบความเสียหายในไฟล์ฐานข้อมูล SQLite",
            description: "พบความผิดปกติของโครงสร้าง B-Tree หรือ Foreign Key ระหว่าง Integrity Check",
            context: {
                "Integrity Status": Array.isArray(intRows) ? JSON.stringify(intRows).slice(0, 500) : String(intRows),
                "Foreign Key Errors": fkRows?.length > 0 ? JSON.stringify(fkRows).slice(0, 500) : "None",
                "ไฟล์ฐานข้อมูล": dbPath || getCurrentDbPath() || resolveDbPath()
            },
            fields: [
                { name: "เวลา", value: `<t:${unixNow}:T> (<t:${unixNow}:R>)`, inline: true, raw: true }
            ]
        }).catch(() => {});
    } catch (_err) {
        // Best-effort webhook notification failure
    }
}

function recordMaintenanceAudit(db, {
    action = "maintenance",
    actor = "owner",
    invoker = null,
    startTime = Date.now(),
    finishedAt = Date.now(),
    status = "success",
    details = {},
    metadata = null,
    error = null,
    target = "sqlite",
    durationMs = null
} = {}) {
    const resolvedActor = actor || invoker || "owner";
    const duration = durationMs !== null ? durationMs : (finishedAt - startTime);
    let resolvedError = null;
    if (error) {
        resolvedError = error.message || String(error);
    } else if (details?.error) {
        resolvedError = details.error;
    }
    const auditPayload = {
        actor: resolvedActor,
        action,
        target: target || "sqlite",
        status,
        durationMs: duration,
        error: resolvedError,
        metadata: metadata || details || {}
    };

    try {
        if (!db || typeof db.prepare !== "function") {
            throw new Error("Invalid or uninitialized database connection");
        }
        db.prepare(`
            INSERT INTO maintenance_runs (run_type, started_at, finished_at, status, details_json)
            VALUES (?, ?, ?, ?, ?)
        `).run(action, startTime, finishedAt, status, JSON.stringify(auditPayload));
        return { ok: true, audit: auditPayload };
    } catch (auditErr) {
        const safeAction = String(action || "").replace(/[\r\n]/g, "_");
        console.warn(`[DATABASE_AUDIT] ⚠️ Failed to persist maintenance audit for action "${safeAction}": ${auditErr.message}`);
        try {
            sendWebhookEvent({
                target: "ALERT",
                severity: "WARNING",
                category: "DATA",
                code: "database.audit.write_failed",
                title: "⚠️ บันทึก Audit Log ฐานข้อมูลไม่สำเร็จ",
                description: `ไม่สามารถบันทึกประวัติการบำรุงรักษาลงตาราง maintenance_runs ได้:\n• Action: ${action}\n• Actor: ${resolvedActor}\n• Error: ${auditErr.message}`,
                context: {
                    "Action": action,
                    "Actor": resolvedActor,
                    "Audit Error": auditErr.message,
                    "Status": status
                }
            }).catch(() => {});
        } catch (_) {}
        return { ok: false, error: auditErr.message };
    }
}

function handleActionCheck(db, action) {
    const probe = runStartupCheck(db, { dbPath: getCurrentDbPath() });
    const result = { ok: probe.ok, action, probe, message: "ตรวจสอบความสมบูรณ์สำเร็จ" };
    db.prepare("INSERT OR REPLACE INTO database_meta (key, value, updated_at) VALUES ('last_health_check', ?, ?)")
        .run(new Date().toISOString(), Date.now());
    return { result, auditStatus: "success" };
}

function handleActionIntegrity(db, action) {
    const intRows = db.pragma("integrity_check");
    const fkRows = db.pragma("foreign_key_check");
    const passed = intRows.length === 1 && (intRows[0].integrity_check === "ok" || intRows[0] === "ok") && fkRows.length === 0;
    const result = {
        ok: passed,
        action,
        integrity: intRows,
        foreignKeyErrors: fkRows,
        message: passed ? "ตรวจสอบ Integrity ผ่าน 100%" : "พบข้อผิดพลาดใน Integrity"
    };
    if (!passed) {
        notifyIntegrityCorrupted(intRows, fkRows);
    }
    db.prepare("INSERT OR REPLACE INTO database_meta (key, value, updated_at) VALUES ('last_integrity_check', ?, ?)")
        .run(new Date().toISOString(), Date.now());
    return { result, auditStatus: passed ? "success" : "failure" };
}

function handleActionCleanup(db, action, options) {
    const stats = runBoundedCleanup(db, { maxBatches: options.maxBatches || 5 });
    const result = { ok: true, action, stats, message: `ทำความสะอาดข้อมูลสำเร็จ ลบ ${stats.totalDeleted || stats.deletedRows || 0} รายการ` };
    db.prepare("INSERT OR REPLACE INTO database_meta (key, value, updated_at) VALUES ('last_cleanup', ?, ?)")
        .run(new Date().toISOString(), Date.now());
    return { result, auditStatus: "success" };
}

function handleActionCleanupCache(db, action) {
    let cacheDelCount = 0;
    let assetCount = 0;
    let assetError = null;

    try {
        const del = db.prepare("DELETE FROM cache_entries").run();
        cacheDelCount = del.changes || 0;
    } catch (cErr) {
        console.error(`[DATABASE_SERVICE] ❌ Failed to clear cache_entries: ${cErr.message}`);
    }

    try {
        const { getAssetCacheManager } = require("../sqlite/cache/assetCacheManager");
        const assetMgr = getAssetCacheManager(db);
        const allAssets = db.prepare("SELECT asset_key FROM asset_cache").all();
        for (const a of allAssets) {
            if (assetMgr.deleteAsset(a.asset_key)) {
                assetCount++;
            }
        }
        assetMgr.reconcileOrphans();
    } catch (err) {
        assetError = err.message;
        console.warn(`[DATABASE_SERVICE] ⚠️ Asset Cache Manager cleanup failed: ${err.message}. Retaining metadata to prevent orphaned disk files.`);
    }

    if (assetError) {
        const result = {
            ok: false,
            action,
            deletedRows: cacheDelCount,
            assetError,
            message: `ล้างแคชข้อความสำเร็จ (${cacheDelCount} รายการ) แต่การล้าง Asset Cache ล้มเหลว: ${assetError} (รักษารายการ Metadata ไว้เพื่อป้องกันไฟล์ขยะตกค้าง)`
        };
        return { result, auditStatus: "failure", error: new Error(assetError) };
    }

    const total = cacheDelCount + assetCount;
    const result = {
        ok: true,
        action,
        deletedRows: total,
        message: `ล้างแคชสำเร็จ ลบทั้งหมด ${total} รายการ (รวมไฟล์ Assets บนดิสก์)`
    };
    return { result, auditStatus: "success" };
}

function handleActionCleanupHistory(db, action) {
    const days = Number.parseInt(process.env.SQLITE_HISTORY_RETENTION_DAYS, 10);
    const retentionDays = (!Number.isNaN(days) && days > 0) ? days : 30;
    const cutoff = Date.now() - (retentionDays * 24 * 60 * 60 * 1000);
    const batchSize = 1000;

    const batchDelete = (table) => {
        let deleted = 0;
        const stmt = db.prepare(`
            DELETE FROM ${table}
            WHERE id IN (
                SELECT id FROM ${table}
                WHERE occurred_at < ?
                LIMIT ?
            )
        `);
        while (true) {
            const info = stmt.run(cutoff, batchSize);
            deleted += info.changes;
            if (info.changes < batchSize) break;
        }
        return deleted;
    };

    const vDel = batchDelete("voice_events");
    const cDel = batchDelete("command_events");
    const sDel = batchDelete("session_events");
    const rDel = batchDelete("runtime_events");
    const total = vDel + cDel + sDel + rDel;

    const result = { ok: true, action, deletedRows: total, message: `ล้างประวัติเก่าเกิน ${retentionDays} วันสำเร็จ ลบ ${total} รายการ` };
    return { result, auditStatus: "success" };
}

function handleActionCheckpoint(db, action, options) {
    const rawMode = String(options.mode || "PASSIVE").trim().toUpperCase();
    const chk = checkpointWal(db, rawMode);
    const ok = Boolean(chk?.ok);
    const result = {
        ok,
        action,
        checkpoint: chk,
        message: ok
            ? `ดำเนินการ Checkpoint WAL สำเร็จ (Mode: ${chk.mode || rawMode}, Checkpointed: ${chk.checkpointedPages || chk.result?.[0]?.checkpointed || 0}, Logged: ${chk.logPages || chk.result?.[0]?.log || 0})`
            : `ดำเนินการ Checkpoint WAL ล้มเหลว: ${chk?.error || "Unknown error"}`
    };
    if (ok) {
        db.prepare("INSERT OR REPLACE INTO database_meta (key, value, updated_at) VALUES ('last_checkpoint', ?, ?)")
            .run(new Date().toISOString(), Date.now());
    }
    return { result, auditStatus: ok ? "success" : "failure", error: ok ? null : (chk?.error || "Checkpoint failed") };
}

function handleActionVacuum(db, action, options) {
    const safePages = Math.min(10000, Math.max(1, Number.parseInt(options.pages, 10) || 500));
    const vac = runIncrementalVacuum(db, safePages);
    const ok = Boolean(vac?.ok);
    const result = {
        ok,
        action,
        vacuum: vac,
        message: ok
            ? `ดำเนินการ Incremental Vacuum สำเร็จ (คืนหน้าได้: ${vac.pagesVacuumed || 0} หน้า, ขนาดก่อน/หลัง: ${vac.preTotalMb || 0} MB ➔ ${vac.postTotalMb || 0} MB)`
            : `ดำเนินการ Incremental Vacuum ล้มเหลว: ${vac?.error || "Unknown error"}`
    };
    return { result, auditStatus: ok ? "success" : "failure", error: ok ? null : (vac?.error || "Vacuum failed") };
}

async function handleActionBackup(db, action, options) {
    const maxBackups = options.retention || Number.parseInt(process.env.SQLITE_BACKUP_RETENTION, 10) || 2;
    const bkp = await createBackup(db, { maxBackups });
    const ok = Boolean(bkp?.ok);
    const result = {
        ok,
        action,
        backup: bkp,
        message: ok
            ? `สำรองข้อมูลสำเร็จ (${bkp.filename}) ขนาด ${bkp.sizeMb} MB`
            : `สำรองข้อมูลล้มเหลว: ${bkp?.error || "Unknown error"}`
    };
    if (ok) {
        db.prepare("INSERT OR REPLACE INTO database_meta (key, value, updated_at) VALUES ('last_backup', ?, ?)")
            .run(new Date().toISOString(), Date.now());
    }
    return { result, auditStatus: ok ? "success" : "failure", error: ok ? null : (bkp?.error || "Backup failed") };
}

async function handleActionEmergencyTrim(db, action, options, invoker) {
    const trim = await executeEmergencyTrim(db, {
        actor: invoker,
        reason: options.reason || "Manual Owner Emergency Trim"
    });
    const result = {
        ok: trim.ok,
        action,
        trimResult: trim,
        message: formatEmergencyTrimMessage(trim)
    };
    return { result, auditStatus: trim.ok ? "success" : "failure" };
}

function handleActionFullCheck(db, action) {
    const readRow = db.prepare("SELECT 1 AS probe").get();
    const intRows = db.pragma("integrity_check");
    const fkRows = db.pragma("foreign_key_check");
    const journalMode = db.pragma("journal_mode", { simple: true });
    const foreignKeys = db.pragma("foreign_keys", { simple: true });
    const schemaVer = db.pragma("user_version", { simple: true });
    const dbPath = getCurrentDbPath() || resolveDbPath();
    const quota = evaluateQuota(dbPath);
    const emergency = evaluateEmergencyThresholds(dbPath);
    const storage = evaluateStoragePaths({ dbPath });

    const integrityOk = intRows.length === 1 && (intRows[0].integrity_check === "ok" || intRows[0] === "ok");
    const fkOk = fkRows.length === 0;
    const pragmasOk = String(journalMode).toLowerCase() === "wal" && foreignKeys === 1;
    const readOk = Boolean(readRow?.probe === 1);

    const hasErrors = !integrityOk || !fkOk || !pragmasOk || !readOk || !storage.ok || storage.filesystemCritical || quota.status === "hard";
    const hasWarnings = !hasErrors && (storage.warnings.length > 0 || storage.filesystemWarning || storage.pathWarning || quota.status === "soft" || quota.status === "critical" || emergency.isEmergency);

    let status;
    let message;

    if (hasErrors) {
        status = "error";
        message = "ตรวจพบข้อผิดพลาดร้ายแรงในการตรวจสอบความสมบูรณ์แบบละเอียด (Integrity/Pragmas/Storage Failure)";
        if (!integrityOk || !fkOk) {
            notifyIntegrityCorrupted(intRows, fkRows);
        }
    } else if (hasWarnings) {
        status = "warning";
        message = `Diagnostic Check ผ่านการตรวจสอบหลัก แต่พบคำเตือน (WARNING): Storage/Quota เฝ้าระวัง (${quota.status}), พื้นที่ว่าง ${storage.freeSpace?.availableMb ?? "N/A"} MB`;
    } else {
        status = "ok";
        message = `Diagnostic Check ผ่าน 100% (PASS): SQLite ทำงานปกติสมบูรณ์, Schema Version ${schemaVer}, พื้นที่ ${quota.footprint.totalMb} MB (${quota.status})`;
    }

    const result = {
        ok: !hasErrors,
        status,
        action,
        schemaVersion: schemaVer,
        integrityOk,
        foreignKeyErrors: fkRows,
        pragmasOk,
        journalMode,
        quota,
        emergency,
        storage,
        message
    };
    return { result, auditStatus: resolveAuditStatus(status) };
}

const SQLITE_ACTION_DISPATCH = {
    check: handleActionCheck,
    integrity: handleActionIntegrity,
    cleanup_expired: handleActionCleanup,
    cleanup_all: handleActionCleanup,
    cleanup_cache: handleActionCleanupCache,
    cleanup_history: handleActionCleanupHistory,
    checkpoint: handleActionCheckpoint,
    vacuum: handleActionVacuum,
    backup: handleActionBackup,
    emergency_trim: handleActionEmergencyTrim,
    full_check: handleActionFullCheck
};

async function executeSqliteAction(action, options = {}, invoker = "owner") {
    const handler = SQLITE_ACTION_DISPATCH[action];
    const db = getDatabase();
    const startTime = Date.now();
    let result = { ok: false, action, message: "" };

    const recordAudit = (status, details, error = null) => {
        return recordMaintenanceAudit(db, {
            action,
            invoker,
            startTime,
            finishedAt: Date.now(),
            status,
            details,
            error,
            target: options?.target || "sqlite"
        });
    };

    try {
        if (!handler) {
            throw new Error(`ไม่รองรับคำสั่งการทำงาน: ${action}`);
        }
        const outcome = await handler(db, action, options, invoker);
        result = outcome.result;
        recordAudit(outcome.auditStatus, result, outcome.error || null);
    } catch (err) {
        result = { ok: false, action, error: err.message, message: `เกิดข้อผิดพลาด: ${err.message}` };
        recordAudit("error", result, err);
    }

    result.durationMs = Date.now() - startTime;
    return result;
}

function formatEmergencyTrimMessage(trim) {
    if (trim.isResolved) {
        return `Emergency Trim สำเร็จ: คืนพื้นที่ได้ ${trim.freedMb} MB (ลบทั้งหมด ${trim.itemsPurged.totalItems} รายการ) สภาวะกลับสู่ปกติสมบูรณ์ (OK)`;
    }
    if (trim.postStatus === "soft" || trim.isSoftWarning) {
        return `Emergency Trim เสร็จสิ้น: คืนพื้นที่ได้ ${trim.freedMb} MB ระบบพ้นขีดวิกฤตแต่ยังอยู่ในเกณฑ์เฝ้าระวัง (Soft Warning)`;
    }
    return `Emergency Trim เสร็จสิ้น: คืนพื้นที่ได้ ${trim.freedMb} MB แต่ระบบยังอยู่ในเกณฑ์อันตราย (${trim.postStatus})`;
}

function resolveAuditStatus(status) {
    if (status === "ok") return "success";
    if (status === "warning") return "warning";
    return "failure";
}

// ════════════════════════════════════════════════════════════════════════════
//  💻 4. DATABASE CONSOLE (STRICT ALLOWLIST - NO SHELL)
// ════════════════════════════════════════════════════════════════════════════

async function renderStatusOutput() {
    const overview = await getDatabaseOverview();
    const sq = overview.databases.sqlite;
    const mg = overview.databases.mongodb;
    const pingText = mg.pingMs !== null ? `${mg.pingMs}ms` : "-";
    return [
        "════════════════════════════════════════════════════════════",
        "                สถานะระบบฐานข้อมูล (Database Status)          ",
        "════════════════════════════════════════════════════════════",
        `[SQLite]  สถานะ: ${sq.statusLabel} | พื้นที่: ${sq.footprintMb} MB / ${sq.hardLimitMb} MB (${sq.usedPercent}%)`,
        `          จำนวน Records รวม: ${sq.records.total.toLocaleString()} รายการ (Core: ${sq.records.core}, Cache: ${sq.records.cache}, History: ${sq.records.history}, Temp: ${sq.records.temp})`,
        `          รายละเอียดสถานะ: ${sq.degradedReason}`,
        "------------------------------------------------------------",
        `[MongoDB] สถานะ: ${mg.statusLabel} | ฐานข้อมูล: ${mg.name || "-"} | Ping: ${pingText}`,
        `          โมเดลทั้งหมด: ${mg.modelsCount} โมเดล | Connection Pool: max ${mg.pool.maxPoolSize}, min ${mg.pool.minPoolSize}`,
        "════════════════════════════════════════════════════════════"
    ].join("\n");
}

async function renderStatsOutput() {
    const details = await getSqliteDetailedStatus();
    return [
        "════════════════════════════════════════════════════════════",
        "                สถิติแยกหมวดหมู่ (SQLite Stats)             ",
        "════════════════════════════════════════════════════════════",
        `1. ข้อมูลหลัก (Core):      ${details.categories.core.count.toLocaleString()} รายการ`,
        ...Object.entries(details.categories.core.tables).map(([k, v]) => `   - ${k} (${v.label}): ${v.count.toLocaleString()}`),
        `2. ข้อมูลชั่วคราว (Temp):    ${details.categories.temporary.count.toLocaleString()} รายการ`,
        ...Object.entries(details.categories.temporary.tables).map(([k, v]) => `   - ${k} (${v.label}): ${v.count.toLocaleString()}`),
        `3. ข้อมูลประวัติ (History): ${details.categories.history.count.toLocaleString()} รายการ`,
        ...Object.entries(details.categories.history.tables).map(([k, v]) => `   - ${k} (${v.label}): ${v.count.toLocaleString()}`),
        `4. แคชระบบ (Cache):        ${details.categories.cache.count.toLocaleString()} รายการ`,
        ...Object.entries(details.categories.cache.tables).map(([k, v]) => `   - ${k} (${v.label}): ${v.count.toLocaleString()}`),
        "════════════════════════════════════════════════════════════"
    ].join("\n");
}

function renderTablesOutput(db) {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(t => t.name);
    return `ตารางทั้งหมดใน SQLite (${tables.length} ตาราง):\n` + tables.map(t => {
        const cnt = db.prepare(`SELECT COUNT(*) AS c FROM "${t}"`).get()?.c || 0;
        return `  - ${t.padEnd(28)} : ${cnt.toLocaleString()} แถว`;
    }).join("\n");
}

function renderMigrationsOutput(db) {
    const userVersion = db.pragma("user_version", { simple: true });
    const rows = db.prepare("SELECT version, migration_id, applied_at FROM schema_migrations ORDER BY version").all();
    return [
        `PRAGMA user_version: ${userVersion}`,
        "ประวัติ Schema Migrations:",
        ...rows.map(r => `  [v${r.version}] ${(r.migration_id || "").padEnd(25)} (เมื่อ: ${new Date(r.applied_at).toISOString()})`)
    ].join("\n");
}

function renderEmergencyTrimOutput(act) {
    if (!act.ok) return `❌ ล้มเหลว: ${act.message || act.error}`;
    const t = act.trimResult;
    return [
        `🚨 ผลการดำเนินการ Emergency Auto-Trim:`,
        `  สถานะผลลัพธ์:         ${t.isResolved ? '✅ RESOLVED (ปกติ)' : '⚠️ DEGRADED (เฝ้าระวัง)'}`,
        `  พื้นที่ที่คืนได้:        ${t.freedMb} MB`,
        `  รายการที่ถูกลบ:       ${t.itemsPurged?.totalItems || 0} รายการ`,
        `    - Asset หมดอายุ:    ${t.itemsPurged?.assetExpired || 0}`,
        `    - Cache ชั่วคราว:    ${(t.itemsPurged?.nonces || 0) + (t.itemsPurged?.cacheEntries || 0)}`,
        `    - ประวัติพ้น Retention: ${t.itemsPurged?.expiredHistory || 0}`,
        `  ขนาดก่อน/หลัง:        ${t.preFootprint?.totalMb} MB ➔ ${t.postFootprint?.totalMb} MB`,
        `  ระยะเวลา:             ${t.durationMs} ms`
    ].join("\n");
}

function renderFullCheckOutput(act) {
    if (!act.ok) return `❌ ตรวจพบปัญหา: ${act.message || act.error}`;
    return [
        `🔍 ผลการตรวจสอบความสมบูรณ์แบบละเอียด (Full Health Check):`,
        `  สถานะ Integrity Check:    ${act.integrityOk ? '✅ PASS (สมบูรณ์ 100%)' : '❌ FAIL'}`,
        `  Schema Migrations:        ✅ Version ${act.schemaVersion || 4}`,
        `  Foreign Keys Check:       ✅ PASS (0 errors)`,
        `  Storage Footprint:        ${act.quota?.footprint?.totalMb} MB / ${act.quota?.limits?.hardMb} MB (${act.quota?.status})`,
        `  Emergency Alert Status:   ${act.emergency?.isEmergency ? '🚨 CRITICAL' : '🟢 NORMAL'}`
    ].join("\n");
}

async function handleCleanupActionCommand(cmd, dispatchSqliteAction, invoker) {
    if (cmd === "cleanup") {
        const act = await dispatchSqliteAction("cleanup_all", {}, invoker);
        return {
            ok: act.ok,
            output: act.ok
                ? `✅ ทำความสะอาดข้อมูลสำเร็จ: ลบข้อมูลชั่วคราวและประวัติเก่า ${act.stats?.totalDeleted || act.stats?.deletedRows || 0} รายการ`
                : `❌ ทำความสะอาดข้อมูลล้มเหลว: ${act.message || act.error || "Unknown error"}`
        };
    }
    if (cmd === "cleanup cache") {
        const act = await dispatchSqliteAction("cleanup_cache", {}, invoker);
        return {
            ok: act.ok,
            output: act.ok
                ? `✅ ล้างแคชทั้งหมดสำเร็จ: ลบ ${act.deletedRows || 0} รายการ`
                : `❌ ล้างแคชล้มเหลว: ${act.message || act.error || "Unknown error"}`
        };
    }
    if (cmd === "cleanup history") {
        const act = await dispatchSqliteAction("cleanup_history", {}, invoker);
        let cleanupHistoryMsg = `ล้างประวัติสำเร็จ: ลบ ${act.deletedRows || 0} รายการ`;
        if (act.message) {
            cleanupHistoryMsg = act.message.startsWith("✅") ? act.message : `✅ ${act.message}`;
        } else {
            cleanupHistoryMsg = `✅ ${cleanupHistoryMsg}`;
        }
        return {
            ok: act.ok,
            output: act.ok ? cleanupHistoryMsg : `❌ ล้างประวัติล้มเหลว: ${act.message || act.error || "Unknown error"}`
        };
    }
    return null;
}

async function handleActionCommand(cmd, dispatchSqliteAction, invoker) {
    if (cmd.startsWith("cleanup")) {
        const cleanupRes = await handleCleanupActionCommand(cmd, dispatchSqliteAction, invoker);
        if (cleanupRes) return cleanupRes;
    }

    switch (cmd) {
        case "integrity": {
            const act = await dispatchSqliteAction("integrity", {}, invoker);
            return {
                ok: act.ok,
                output: act.ok ? "✅ ผ่านการตรวจสอบ Integrity และ Foreign Keys 100% ฐานข้อมูลสมบูรณ์ปกติ" : `❌ พบข้อผิดพลาด: ${JSON.stringify(act)}`
            };
        }
        case "checkpoint": {
            const act = await dispatchSqliteAction("checkpoint", {}, invoker);
            return {
                ok: act.ok,
                output: act.ok
                    ? `✅ ดำเนินการ Checkpoint WAL สำเร็จ: ${act.message || "เสร็จสิ้น"}`
                    : `❌ ดำเนินการ Checkpoint WAL ล้มเหลว: ${act.message || act.error || act.checkpoint?.error || "Unknown error"}`
            };
        }
        case "vacuum": {
            const act = await dispatchSqliteAction("vacuum", {}, invoker);
            return {
                ok: act.ok,
                output: act.ok
                    ? `✅ ดำเนินการ Incremental Vacuum สำเร็จ: ${act.message || "เสร็จสิ้น"}`
                    : `❌ ดำเนินการ Incremental Vacuum ล้มเหลว: ${act.message || act.error || act.vacuum?.error || "Unknown error"}`
            };
        }
        case "backup": {
            const act = await dispatchSqliteAction("backup", {}, invoker);
            return {
                ok: act.ok,
                output: act.ok
                    ? `✅ สร้างไฟล์สำรองข้อมูลสำเร็จ:\n   ไฟล์: ${act.backup?.filename}\n   ขนาด: ${act.backup?.sizeMb} MB\n   SHA-256: ${act.backup?.sha256 || 'N/A'}`
                    : `❌ สำรองข้อมูลล้มเหลว: ${act.message || act.error || "Unknown error"}`
            };
        }
        case "emergency-trim": {
            const act = await dispatchSqliteAction("emergency_trim", {}, invoker);
            return { ok: act.ok, output: renderEmergencyTrimOutput(act) };
        }
        case "full-check": {
            const act = await dispatchSqliteAction("full_check", {}, invoker);
            return { ok: act.ok, output: renderFullCheckOutput(act) };
        }
        default:
            return { ok: false, output: `❌ ไม่รู้จักคำสั่ง '${cmd}'` };
    }
}

async function executeDatabaseConsole(commandString, invoker = "owner") {
    const raw = String(commandString || "").trim();
    const startTime = Date.now();

    if (!raw) {
        return {
            ok: false,
            command: "",
            output: "กรุณาระบุคำสั่ง เช่น status, health, stats, tables, integrity, cleanup, checkpoint, vacuum, backup",
            durationMs: 0
        };
    }

    // Shell injection guard: block common shell binaries and symbols
    const lower = raw.toLowerCase();
    const blockedKeywords = ["rm ", "rmdir", "curl", "wget", "bash", "sh", "npm", "node", "cat ", "ls ", "eval", ";", "|", "&", "`", "$"];
    if (blockedKeywords.some(kw => lower.includes(kw))) {
        return {
            ok: false,
            command: raw,
            output: "❌ ไม่อนุญาตให้รันคำสั่ง OS Shell หรืออักขระพิเศษบน Database Console เพื่อความปลอดภัยสูงสุด กรุณาใช้คำสั่งเฉพาะสำหรับฐานข้อมูลที่กำหนดไว้เท่านั้น",
            durationMs: Date.now() - startTime
        };
    }

    // Normalize command
    const cmd = lower;

    if (!CONSOLE_COMMANDS.includes(cmd)) {
        const allowedList = CONSOLE_COMMANDS.map(c => `  - ${c}`).join("\n");
        return {
            ok: false,
            command: raw,
            output: `❌ ไม่รู้จักคำสั่ง '${raw}'\nคำสั่งที่อนุญาตให้ใช้งานได้:\n${allowedList}`,
            durationMs: Date.now() - startTime
        };
    }

    let output = "";
    let ok = true;

    try {
        const db = getDatabase();
        const dispatchSqliteAction = (actName, actOpts, actInvoker) => {
            if (module.exports && typeof module.exports.executeSqliteAction === "function") {
                return module.exports.executeSqliteAction(actName, actOpts, actInvoker);
            }
            return executeSqliteAction(actName, actOpts, actInvoker);
        };

        if (cmd === "status" || cmd === "health") {
            output = await renderStatusOutput();
        } else if (cmd === "stats") {
            output = await renderStatsOutput();
        } else if (cmd === "tables") {
            output = renderTablesOutput(db);
        } else if (cmd === "migrations") {
            output = renderMigrationsOutput(db);
        } else {
            const res = await handleActionCommand(cmd, dispatchSqliteAction, invoker);
            ok = res.ok;
            output = res.output;
        }
    } catch (err) {
        ok = false;
        output = `❌ เกิดข้อผิดพลาดในการประมวลผลคำสั่ง: ${err.message}`;
    }

    return {
        ok,
        command: raw,
        output,
        durationMs: Date.now() - startTime
    };
}

// ════════════════════════════════════════════════════════════════════════════
//  🍃 5. MONGODB MONITORING & SAFE DATA EXPLORER
// ════════════════════════════════════════════════════════════════════════════

async function _measureMongoDetailedPing(connDb) {
    let pingMs = 0;
    try {
        const pStart = Date.now();
        await connDb.command({ ping: 1 });
        pingMs = Date.now() - pStart;
    } catch {
        // ignore ping failure when measuring detailed latency
    }
    return pingMs;
}

async function _resolveCollectionDocCount(Model) {
    try {
        return await Model.estimatedDocumentCount();
    } catch {
        try {
            return await Model.countDocuments();
        } catch {
            return 0;
        }
    }
}

async function _fetchMongoCollectionsStats() {
    const collectionResults = await Promise.all(
        ALLOWED_MONGO_COLLECTIONS.map(async modelName => {
            const Model = mongo.models[modelName];
            if (!Model) return null;

            const docCount = await _resolveCollectionDocCount(Model);
            return {
                name: modelName,
                collectionName: Model.collection?.collectionName || modelName.toLowerCase(),
                count: docCount,
                indexesCount: Model.schema?.indexes()?.length || 0
            };
        })
    );
    return collectionResults.filter(Boolean);
}

async function _fetchMongoDatabaseStats(connDb) {
    try {
        const rawStats = await connDb.stats();
        return {
            collections: rawStats.collections || 0,
            objects: rawStats.objects || 0,
            avgObjSize: rawStats.avgObjSize || 0,
            dataSizeBytes: rawStats.dataSize || 0,
            storageSizeBytes: rawStats.storageSize || 0,
            indexSizeBytes: rawStats.indexSize || 0,
            totalSizeBytes: (rawStats.storageSize || 0) + (rawStats.indexSize || 0),
            dataSizeMb: Number.parseFloat(((rawStats.dataSize || 0) / (1024 * 1024)).toFixed(2)),
            storageSizeMb: Number.parseFloat(((rawStats.storageSize || 0) / (1024 * 1024)).toFixed(2)),
            indexSizeMb: Number.parseFloat(((rawStats.indexSize || 0) / (1024 * 1024)).toFixed(2))
        };
    } catch {
        return null;
    }
}

async function getMongoDetailedStatus() {
    const mongoStatus = mongo.getMongoStatus();
    const connDb = mongo.mongoose.connection.db;
    if (!mongoStatus.connected || !connDb) {
        return {
            connected: false,
            statusLabel: "🔴 ขาดการเชื่อมต่อ",
            collections: []
        };
    }

    const pingMs = await _measureMongoDetailedPing(connDb);
    const safeHost = mongo.mongoose.connection.host || "cluster.mongodb.net";
    const maskedHost = safeHost.replace(/(:\/\/)([^@]+)@/, "$1***:***@");

    const collections = await _fetchMongoCollectionsStats();
    const stats = await _fetchMongoDatabaseStats(connDb);
    const topCollections = [...collections].sort((a, b) => b.count - a.count).slice(0, 5);

    return {
        connected: true,
        statusLabel: "🟢 ปกติ",
        databaseName: mongoStatus.name,
        host: maskedHost,
        pingMs,
        pool: mongoStatus.pool,
        collectionsCount: collections.length,
        stats,
        topCollections,
        collections
    };
}

function maskSensitiveScalar(lowerKey, value) {
    if (/token|secret|password|key|hash|salt|iv|cipher|auth/i.test(lowerKey)) {
        if (typeof value === "string" && value.length > 8) {
            return `${value.slice(0, 4)}...${value.slice(-3)} [PROTECTED]`;
        }
        return "[PROTECTED_SECRET]";
    }

    if (typeof value === "string") {
        if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value)) {
            return value.replace(/\.\d{1,3}\.\d{1,3}$/, ".***.***");
        }
        if (value.includes("@") && value.includes(".")) {
            const [local, dom] = value.split("@");
            return `${local.slice(0, 1)}***@${dom}`;
        }
    }
    return value;
}

function isSensitiveKey(key) {
    const lowerKey = String(key).toLowerCase();
    return /token|secret|password|key|hash|salt|iv|cipher|auth|credential/i.test(lowerKey);
}

function maskSensitiveValue(key, value, isParentSensitive = false) {
    if (value === null || value === undefined) return value;

    const lowerKey = String(key).toLowerCase();
    const sensitive = isParentSensitive || isSensitiveKey(lowerKey);

    if (typeof value === "object") {
        if (Array.isArray(value)) {
            return value.map((item, idx) => maskSensitiveValue(idx, item, sensitive));
        }
        const maskedObj = {};
        for (const [k, v] of Object.entries(value)) {
            maskedObj[k] = maskSensitiveValue(k, v, sensitive);
        }
        return maskedObj;
    }

    if (sensitive) {
        if (typeof value === "string" && value.length > 8) {
            return `${value.slice(0, 4)}...${value.slice(-3)} [PROTECTED]`;
        }
        return "[PROTECTED_SECRET]";
    }

    return maskSensitiveScalar(lowerKey, value);
}

async function getMongoCollectionSample(collectionName, limit = 5) {
    if (!ALLOWED_MONGO_COLLECTIONS.includes(collectionName)) {
        throw new Error(`ไม่อนุญาตให้เปิดดู Collection '${collectionName}'`);
    }

    const Model = mongo.models[collectionName];
    if (!Model) {
        throw new Error(`ไม่พบโมเดล '${collectionName}' ในระบบ`);
    }

    const boundedLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 5, 1), 10);
    const docs = await Model.find({}).sort({ _id: -1 }).limit(boundedLimit).lean().exec();

    const maskedDocs = docs.map(doc => {
        const masked = {};
        for (const [k, v] of Object.entries(doc)) {
            masked[k] = maskSensitiveValue(k, v);
        }
        return masked;
    });

    const totalCount = await Model.estimatedDocumentCount().catch(() => 0);

    return {
        collectionName,
        totalCount,
        sampleCount: maskedDocs.length,
        documents: maskedDocs
    };
}

module.exports = {
    getDatabaseOverview,
    getSqliteDetailedStatus,
    executeSqliteAction,
    executeDatabaseConsole,
    getMongoDetailedStatus,
    getMongoCollectionSample,
    maskSensitiveValue,
    notifyIntegrityCorrupted,
    recordMaintenanceAudit,
    recordAudit: recordMaintenanceAudit,
    getSqliteDb: () => getDatabase(),
    CONSOLE_COMMANDS,
    ALLOWED_MONGO_COLLECTIONS,
    _test: {
        evaluateSqliteHealth,
        summarizeTableRecordCounts,
        computeStorageBreakdown,
        calculateManagedStorage,
        resolvePersistentLabel,
        measureMongoOverview
    }
};
