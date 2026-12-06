"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const Database = require("better-sqlite3");
const { getFilesystemFreeSpace, getDatabaseFootprint } = require("./quota");

const DEFAULT_MAX_BACKUPS = 2;
const DEFAULT_INCOMPLETE_LOCK_GRACE_MS = 5000;
const DEFAULT_LOCK_MAX_AGE_MS = 30 * 60 * 1000;
const PROCESS_INSTANCE_ID = crypto.randomUUID();
const inFlightBackups = new Map();

function isPidRunning(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err?.code === "EPERM";
    }
}

function readLinuxBootId() {
    if (process.platform !== "linux") return null;
    try {
        return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
    } catch {
        return null;
    }
}

function readLinuxProcessStartTicks(pid) {
    if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return null;
    try {
        const statText = fs.readFileSync(`/proc/${pid}/stat`, "utf8"); // nosemgrep -- pid is a validated positive integer.
        const rparen = statText.lastIndexOf(")");
        if (rparen === -1) return null;
        const fieldsAfterComm = statText.slice(rparen + 2).trim().split(/\s+/);
        // Field 22 in /proc/<pid>/stat (1-based) is starttime; after pid(1) and comm(2), index 19 is field 22.
        const startTicks = fieldsAfterComm.at(19);
        return startTicks && /^\d+$/.test(startTicks) ? startTicks : null;
    } catch {
        return null;
    }
}

function isPidReusedOnLinux(raw, pid) {
    if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return false;
    if (!raw || typeof raw !== "object") return false;
    if (raw.linuxBootId) {
        const currentBootId = readLinuxBootId();
        if (currentBootId && currentBootId !== raw.linuxBootId) {
            return true;
        }
    }
    if (raw.linuxStartTicks) {
        const currentStartTicks = readLinuxProcessStartTicks(pid);
        if (currentStartTicks && currentStartTicks !== String(raw.linuxStartTicks)) {
            return true;
        }
    }
    return false;
}

function isBackupLockStale(raw, stat, { incompleteLockGraceMs, lockMaxAgeMs, now = Date.now() }) {
    if (!raw || typeof raw !== "object") {
        return Boolean(stat && (now - stat.mtimeMs) >= incompleteLockGraceMs);
    }
    const ownerPid = Number(raw.pid);
    if (!Number.isInteger(ownerPid) || ownerPid <= 0 || !isPidRunning(ownerPid)) {
        return true;
    }
    if (ownerPid === process.pid && raw.instanceId && raw.instanceId !== PROCESS_INSTANCE_ID) {
        return true;
    }
    if (ownerPid !== process.pid && isPidReusedOnLinux(raw, ownerPid)) {
        return true;
    }
    // Live owner confirmed; do not expire a running backup purely on elapsed lockMaxAgeMs.
    void lockMaxAgeMs;
    return false;
}

function tryWriteNewBackupLock(lockPath) {
    if (path.basename(lockPath) !== ".backup.lock") {
        throw new Error("Invalid backup lock path");
    }
    let fd = null;
    try {
        fd = fs.openSync(lockPath, "wx", 0o600); // nosemgrep -- lockPath is resolved strictly to .backup.lock inside validated backupDir.
        const payload = JSON.stringify({
            pid: process.pid,
            instanceId: PROCESS_INSTANCE_ID,
            createdAt: Date.now(),
            linuxBootId: readLinuxBootId(),
            linuxStartTicks: readLinuxProcessStartTicks(process.pid)
        });
        fs.writeFileSync(fd, payload); // nosemgrep -- writes to exclusive descriptor opened above.
        fs.closeSync(fd);
        fd = null;
    } catch (err) {
        if (fd !== null) {
            try { fs.closeSync(fd); } catch (_) {}
            try { fs.unlinkSync(lockPath); } catch (_) {} // nosemgrep -- removes only the incomplete lock created by this attempt.
        }
        throw err;
    }
}

function tryClearStaleBackupLock(lockPath, lockOptions) {
    let stat = null;
    let parsed = null;
    try {
        stat = fs.statSync(lockPath); // nosemgrep -- lockPath is resolved inside validated backupDir.
        const content = fs.readFileSync(lockPath, "utf8"); // nosemgrep -- lockPath is resolved inside validated backupDir.
        parsed = JSON.parse(content);
    } catch (_) {
        parsed = null;
    }

    if (!isBackupLockStale(parsed, stat, lockOptions)) {
        return false;
    }
    try {
        fs.unlinkSync(lockPath); // nosemgrep -- stale/abandoned lock verified before removal.
        return true;
    } catch (unlinkErr) {
        return unlinkErr?.code === "ENOENT";
    }
}

function acquireBackupFileLock(backupDir, options = {}) {
    const resolvedDir = path.resolve(backupDir);
    const lockPath = path.join(resolvedDir, ".backup.lock");
    const incompleteLockGraceMs = Number.isFinite(Number(options.incompleteLockGraceMs))
        ? Math.max(0, Number(options.incompleteLockGraceMs))
        : DEFAULT_INCOMPLETE_LOCK_GRACE_MS;
    const lockMaxAgeMs = Number.isFinite(Number(options.lockMaxAgeMs))
        ? Math.max(1000, Number(options.lockMaxAgeMs))
        : DEFAULT_LOCK_MAX_AGE_MS;

    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            tryWriteNewBackupLock(lockPath);
            return () => {
                try { fs.unlinkSync(lockPath); } catch (_) {} // nosemgrep -- lockPath is owned .backup.lock inside validated backupDir.
            };
        } catch (err) {
            if (err?.code !== "EEXIST") throw err;
            if (tryClearStaleBackupLock(lockPath, { incompleteLockGraceMs, lockMaxAgeMs })) {
                continue;
            }
            throw new Error("การสำรองข้อมูลกำลังดำเนินการอยู่ในโปรเซสอื่นแล้ว (Backup lock active)");
        }
    }
    throw new Error("ไม่สามารถล็อกโฟลเดอร์สำรองข้อมูลได้");
}

function computeFileSha256(filePath) {
    return new Promise((resolve, reject) => {
        try {
            const hash = crypto.createHash("sha256");
            const stream = fs.createReadStream(filePath);
            stream.on("data", chunk => hash.update(chunk));
            stream.on("end", () => resolve(hash.digest("hex")));
            stream.on("error", err => reject(err));
        } catch (err) {
            reject(err);
        }
    });
}

function resolveBackupDir(customDir = null) {
    if (customDir) return path.resolve(customDir);
    if (process.env.SQLITE_BACKUP_DIR?.trim()) {
        return path.resolve(process.env.SQLITE_BACKUP_DIR.trim());
    }
    // Auto-detection: If host has mounted a writable /persistent volume, use it automatically
    try {
        if (fs.existsSync("/persistent")) {
            fs.accessSync("/persistent", fs.constants.R_OK | fs.constants.W_OK);
            return path.resolve("/persistent", "backups");
        }
    } catch (_) {}
    return path.resolve(process.cwd(), "backups");
}

function listBackups(customDir = null, options = {}) {
    const backupDir = resolveBackupDir(customDir);
    if (!fs.existsSync(backupDir)) return [];

    const includePreMigration = options.includePreMigration || false;

    return fs.readdirSync(backupDir)
        .filter(f => {
            if (!f.startsWith("sqlite_backup_") || !f.endsWith(".sqlite")) return false;
            if (!includePreMigration && f.startsWith("sqlite_backup_pre_migration_")) return false;
            return true;
        })
        .map(f => {
            const p = path.join(backupDir, f);
            const stat = fs.statSync(p);
            return {
                filename: f,
                path: p,
                sizeBytes: stat.size,
                sizeMb: Number.parseFloat((stat.size / (1024 * 1024)).toFixed(2)),
                createdAt: new Date(stat.mtimeMs).toISOString(),
                mtime: stat.mtimeMs
            };
        })
        .sort((a, b) => b.mtime - a.mtime);
}

function listPreMigrationBackups(customDir = null) {
    const backupDir = resolveBackupDir(customDir);
    if (!fs.existsSync(backupDir)) return [];

    return fs.readdirSync(backupDir)
        .filter(f => f.startsWith("sqlite_backup_pre_migration_") && f.endsWith(".sqlite"))
        .map(f => {
            const p = path.join(backupDir, f);
            const stat = fs.statSync(p);
            return {
                filename: f,
                path: p,
                sizeBytes: stat.size,
                sizeMb: Number.parseFloat((stat.size / (1024 * 1024)).toFixed(2)),
                createdAt: new Date(stat.mtimeMs).toISOString(),
                mtime: stat.mtimeMs
            };
        })
        .sort((a, b) => b.mtime - a.mtime);
}

function cleanupBackupFiles(paths) {
    for (const p of paths) {
        if (p && fs.existsSync(p)) {
            try {
                fs.unlinkSync(p);
            } catch (_unlinkErr) {
                // Best-effort cleanup of temporary backup files
            }
        }
    }
}

function validateBackupSpace(db, backupDir, options = {}) {
    if (options.skipSpaceCheck || !db.name || !fs.existsSync(db.name)) {
        return;
    }
    const footprint = getDatabaseFootprint(db.name);
    const requiredBytes = Math.max(footprint.totalBytes * 1.5, 50 * 1024 * 1024);
    const freeSpace = getFilesystemFreeSpace(backupDir);

    if (freeSpace.availableBytes !== null && freeSpace.availableBytes < requiredBytes) {
        const neededMb = (requiredBytes / (1024 * 1024)).toFixed(1);
        const availMb = freeSpace.availableMb;
        throw new Error(`พื้นที่ดิสก์คงเหลือไม่เพียงพอสำหรับการสำรองข้อมูล (ต้องการพื้นที่ว่างอย่างน้อย ${neededMb} MB, มีอยู่ ${availMb} MB)`);
    }
}

async function executeNativeBackup(db, tempPath, targetPath) {
    try {
        await db.backup(tempPath);
    } catch (err) {
        cleanupBackupFiles([tempPath, targetPath]);
        throw new Error(`การสำรองข้อมูล SQLite ล้มเหลวระหว่างเขียนไฟล์: ${err.message}`);
    }
}

function verifyBackupIntegrity(tempPath) {
    let verifyDb = null;
    let verified = false;
    let quickCheckOutput = null;
    try {
        verifyDb = new Database(tempPath, { readonly: true, fileMustExist: true });
        const checkRows = verifyDb.pragma("quick_check(1)");
        verified = checkRows.length === 1 && (checkRows[0].quick_check === "ok" || checkRows[0] === "ok");
        quickCheckOutput = checkRows;
    } catch (err) {
        verified = false;
        quickCheckOutput = [err.message];
    } finally {
        if (verifyDb) {
            try { verifyDb.close(); } catch (_) {}
        }
    }
    return { verified, quickCheckOutput };
}

async function _executeCreateBackup(db, backupDir, options = {}) {
    const startTime = Date.now();
    if (!fs.existsSync(backupDir)) {
        fs.mkdirSync(backupDir, { recursive: true });
    }

    const releaseLock = acquireBackupFileLock(backupDir, options);
    try {
        validateBackupSpace(db, backupDir, options);

        const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
        const uniqueSuffix = crypto.randomBytes(2).toString("hex");
        const filename = options.filename || `sqlite_backup_${timestamp}_${uniqueSuffix}.sqlite`;
        const targetPath = path.join(backupDir, filename);
        const tempPath = path.join(backupDir, `${filename}.tmp`);

        cleanupBackupFiles([tempPath]);

        await executeNativeBackup(db, tempPath, targetPath);

        const { verified, quickCheckOutput } = verifyBackupIntegrity(tempPath);
        if (!verified) {
            cleanupBackupFiles([tempPath, targetPath]);
            throw new Error(`ไฟล์สำรองข้อมูลไม่ผ่านการตรวจสอบความสมบูรณ์ (Quick Check Failed): ${JSON.stringify(quickCheckOutput)}`);
        }

        const sha256 = await computeFileSha256(tempPath);

        // Atomically promote temporary backup to targetPath
        fs.renameSync(tempPath, targetPath);

        const stat = fs.statSync(targetPath);
        const durationMs = Date.now() - startTime;

        // Apply rotation to keep storage bounded (default: 2 sets)
        const maxBackups = options.maxBackups || DEFAULT_MAX_BACKUPS;
        rotateBackups(backupDir, maxBackups);

        return {
            ok: true,
            verified: true,
            path: targetPath,
            filename,
            sizeBytes: stat.size,
            sizeMb: Number.parseFloat((stat.size / (1024 * 1024)).toFixed(2)),
            sha256,
            durationMs,
            timestamp
        };
    } finally {
        releaseLock();
    }
}

async function createBackup(db, options = {}) {
    if (!db) throw new TypeError("createBackup requires an active database");

    const backupDir = resolveBackupDir(options.backupDir);
    const lockKey = backupDir;
    const requestedFilename = options.filename ? String(options.filename) : null;
    const maxBackups = options.maxBackups || DEFAULT_MAX_BACKUPS;
    while (inFlightBackups.has(lockKey)) {
        await inFlightBackups.get(lockKey).promise.catch(() => {});
    }

    const backupPromise = _executeCreateBackup(db, backupDir, options).finally(() => {
        if (inFlightBackups.get(lockKey)?.promise === backupPromise) {
            inFlightBackups.delete(lockKey);
        }
    });
    inFlightBackups.set(lockKey, {
        db,
        requestedFilename,
        maxBackups,
        promise: backupPromise
    });
    return backupPromise;
}

function rotateBackups(backupDir, maxToKeep = DEFAULT_MAX_BACKUPS) {
    if (!fs.existsSync(backupDir)) return;
    const backups = listBackups(backupDir);

    if (backups.length > maxToKeep) {
        const toDelete = backups.slice(maxToKeep);
        for (const item of toDelete) {
            try {
                fs.unlinkSync(item.path);
            } catch (_) {}
        }
    }
}

module.exports = {
    createBackup,
    rotateBackups,
    resolveBackupDir,
    listBackups,
    listPreMigrationBackups,
    computeFileSha256,
    DEFAULT_MAX_BACKUPS
};
