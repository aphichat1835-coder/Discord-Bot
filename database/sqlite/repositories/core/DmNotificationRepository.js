"use strict";

const { getDatabase } = require("../../connection");

const DM_UPDATE_FIELD_MAPPINGS = [
    { key: "recipientId", col: "recipient_id", transform: String },
    { key: "category", col: "category", transform: String },
    {
        key: "payload",
        col: "payload_json",
        transform: (v) => (typeof v === "string" ? v : JSON.stringify(v || {}))
    },
    { key: "status", col: "status", transform: String },
    { key: "attempts", col: "attempts", transform: (v) => Number.parseInt(v, 10) || 0 },
    { key: "nextAttemptAt", col: "next_attempt_at", transform: Number },
    { key: "lastError", col: "last_error", transform: (v) => (v ? String(v) : null) },
    { key: "sentAt", col: "sent_at", transform: (v) => (v ? Number(v) : null) },
    { key: "priority", col: "priority", transform: String },
    { key: "priorityRank", col: "priority_rank", transform: (v) => Number.parseInt(v, 10) }
];

function _buildStatusCondition(statusFilter, conditions, params) {
    if (!statusFilter) return true;
    if (statusFilter.$in) {
        if (statusFilter.$in.length === 0) return false;
        const placeholders = statusFilter.$in.map(() => "?").join(", ");
        conditions.push(`status IN (${placeholders})`);
        params.push(...statusFilter.$in);
        return true;
    }
    conditions.push("status = ?");
    params.push(String(statusFilter));
    return true;
}

function _buildCategoryCondition(categoryFilter, conditions, params) {
    if (!categoryFilter) return true;
    if (categoryFilter.$nin) {
        if (categoryFilter.$nin.length > 0) {
            const placeholders = categoryFilter.$nin.map(() => "?").join(", ");
            conditions.push(`category NOT IN (${placeholders})`);
            params.push(...categoryFilter.$nin);
        }
        return true;
    }
    if (categoryFilter.$in) {
        if (categoryFilter.$in.length === 0) return false;
        const placeholders = categoryFilter.$in.map(() => "?").join(", ");
        conditions.push(`category IN (${placeholders})`);
        params.push(...categoryFilter.$in);
        return true;
    }
    conditions.push("category = ?");
    params.push(String(categoryFilter));
    return true;
}

function _buildTimestampConditions(filter, conditions, params) {
    if (filter.nextAttemptAt?.$lte !== undefined) {
        conditions.push("next_attempt_at <= ?");
        params.push(Number(filter.nextAttemptAt.$lte));
    }
    if (filter.expiresAt?.$gt !== undefined) {
        conditions.push("expires_at > ?");
        params.push(Number(filter.expiresAt.$gt));
    }
}

function _resolveMaxAttemptTime(record, now) {
    if (typeof record?.nextAttemptAt?.$lte === "number") {
        return Math.min(record.nextAttemptAt.$lte, now);
    }
    if (typeof record?.nextAttemptAt === "number") {
        return Math.min(record.nextAttemptAt, now);
    }
    return now;
}

function _resolveClaimStatuses(record) {
    if (Array.isArray(record?.status?.$in) && record.status.$in.length > 0) {
        return record.status.$in;
    }
    if (typeof record?.status === "string") {
        return [record.status];
    }
    if (typeof record?.status?.$eq === "string") {
        return [record.status.$eq];
    }
    return ["pending", "retrying"];
}

function _resolveEffectiveLeaseUntil(leaseUntil, record) {
    if (typeof leaseUntil === "number") {
        return leaseUntil;
    }
    if (typeof record?.leaseUntil === "number") {
        return record.leaseUntil;
    }
    return null;
}

class DmNotificationRepository {
    constructor(db = null) {
        this._db = db;
        this._stmtCache = new WeakMap();
    }

    get db() {
        return this._db || getDatabase();
    }

    _prepare(sql) {
        const db = this.db;
        let map = this._stmtCache.get(db);
        if (!map) {
            map = new Map();
            this._stmtCache.set(db, map);
        }
        let stmt = map.get(sql);
        if (!stmt) {
            stmt = db.prepare(sql);
            map.set(sql, stmt);
        }
        return stmt;
    }

    create(recordData) {
        const now = Date.now();
        const payloadJson = typeof recordData.payload === "string"
            ? recordData.payload
            : JSON.stringify(recordData.payload || {});

        const resolveNumeric = (value, fallback) => {
            if (value === undefined || value === null || value === "") return fallback;
            const num = Number(value);
            return Number.isFinite(num) ? num : fallback;
        };
        const resolveInt = (value, fallback) => {
            if (value === undefined || value === null || value === "") return fallback;
            const parsed = Number.parseInt(value, 10);
            return Number.isInteger(parsed) ? parsed : fallback;
        };

        const expiresAt = recordData.expiresAt instanceof Date
            ? resolveNumeric(recordData.expiresAt.getTime(), now + 7 * 24 * 60 * 60 * 1000)
            : resolveNumeric(recordData.expiresAt, now + 7 * 24 * 60 * 60 * 1000);
        const priorityRank = resolveInt(recordData.priorityRank, 2);
        const attempts = resolveInt(recordData.attempts, 0);
        const nextAttemptAt = resolveNumeric(recordData.nextAttemptAt, now);
        const sentAt = resolveNumeric(recordData.sentAt, null);
        const createdAt = resolveNumeric(recordData.createdAt, now);
        const updatedAt = resolveNumeric(recordData.updatedAt, now);

        const stmt = this._prepare(`
            INSERT INTO dm_notifications (
                event_key, recipient_id, category, priority, priority_rank,
                payload_json, status, attempts, next_attempt_at, last_error,
                sent_at, created_at, updated_at, expires_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        try {
            const info = stmt.run(
                String(recordData.eventKey),
                String(recordData.recipientId),
                String(recordData.category),
                String(recordData.priority || "normal"),
                priorityRank,
                payloadJson,
                String(recordData.status || "pending"),
                attempts,
                nextAttemptAt,
                recordData.lastError ? String(recordData.lastError) : null,
                sentAt,
                createdAt,
                updatedAt,
                expiresAt
            );
            return this.findById(info.lastInsertRowid);
        } catch (err) {
            if (err.message?.includes("UNIQUE constraint failed")) {
                const dupErr = new Error(`E11000 duplicate key error collection: dm_notifications index: eventKey_1 dup key: { eventKey: "${recordData.eventKey}" }`);
                dupErr.code = 11000;
                dupErr.keyPattern = { eventKey: 1 };
                dupErr.keyValue = { eventKey: recordData.eventKey };
                throw dupErr;
            }
            throw err;
        }
    }

    findById(id) {
        const row = this._prepare("SELECT * FROM dm_notifications WHERE id = ?").get(id);
        return row ? this._hydrate(row) : null;
    }

    findOne(filter = {}) {
        if (filter._id) {
            return this.findById(filter._id);
        }
        if (filter.eventKey) {
            const row = this._prepare("SELECT * FROM dm_notifications WHERE event_key = ?").get(String(filter.eventKey));
            return row ? this._hydrate(row) : null;
        }
        return null;
    }

    claimRecord(record, now = Date.now(), leaseUntil = null) {
        const id = record?.id || record?._id;
        if (!id) return null;

        const maxAttemptTime = _resolveMaxAttemptTime(record, now);
        const statuses = _resolveClaimStatuses(record);
        const ph = statuses.map(() => "?").join(",");
        const effectiveLeaseUntil = _resolveEffectiveLeaseUntil(leaseUntil, record);

        const stmt = this.db.prepare(`
            UPDATE dm_notifications
            SET status = 'sending', updated_at = ?, next_attempt_at = COALESCE(?, next_attempt_at)
            WHERE id = ? AND status IN (${ph}) AND next_attempt_at <= ?
        `);

        const info = stmt.run(now, effectiveLeaseUntil, id, ...statuses, maxAttemptTime);
        if (info.changes === 1) {
            return this.findById(id);
        }
        return null;
    }

    claimDueCandidates(limit = 25, now = Date.now()) {
        const claimTx = this.db.transaction(() => {
            const candidates = this._prepare(`
                SELECT id FROM dm_notifications
                WHERE status IN ('pending', 'retrying') AND next_attempt_at <= ? AND expires_at > ?
                ORDER BY priority_rank ASC, created_at ASC
                LIMIT ?
            `).all(now, now, limit);

            if (candidates.length === 0) return [];

            const ids = candidates.map((cand) => cand.id);
            const placeholders = ids.map(() => "?").join(", ");
            this._prepare(`
                UPDATE dm_notifications
                SET status = 'sending', updated_at = ?
                WHERE id IN (${placeholders})
            `).run(now, ...ids);

            const rows = this._prepare(`
                SELECT * FROM dm_notifications
                WHERE id IN (${placeholders})
                ORDER BY priority_rank ASC, created_at ASC
            `).all(...ids);

            return rows.map((row) => this._hydrate(row));
        });

        return claimTx();
    }

    _buildUpdateSetClause(updateFields) {
        const setClauses = [];
        const values = [];

        for (const field of DM_UPDATE_FIELD_MAPPINGS) {
            if (updateFields[field.key] !== undefined) {
                setClauses.push(`${field.col} = ?`);
                values.push(field.transform(updateFields[field.key]));
            }
        }
        if (updateFields.expiresAt !== undefined) {
            const exp = updateFields.expiresAt instanceof Date
                ? updateFields.expiresAt.getTime()
                : Number(updateFields.expiresAt);
            if (Number.isFinite(exp)) {
                setClauses.push("expires_at = ?");
                values.push(exp);
            }
        }

        setClauses.push("updated_at = ?");
        values.push(Date.now());
        return { setClauses, values };
    }

    updateOne(filter, updateData = {}, options = {}) {
        const id = filter._id || filter.id;
        const eventKey = filter.eventKey;

        const setOnInsert = updateData.$setOnInsert && typeof updateData.$setOnInsert === "object"
            ? { ...updateData.$setOnInsert }
            : {};
        const updateFields = updateData.$set ? { ...updateData.$set, ...updateData } : { ...updateData };
        delete updateFields.$set;
        delete updateFields.$setOnInsert;

        const runUpdate = () => {
            const { setClauses, values } = this._buildUpdateSetClause(updateFields);
            if (id) {
                values.push(id);
                const res = this._prepare(`UPDATE dm_notifications SET ${setClauses.join(", ")} WHERE id = ?`).run(...values);
                return { matchedCount: res.changes, modifiedCount: res.changes, upsertedCount: 0 };
            }
            if (eventKey) {
                values.push(String(eventKey));
                const res = this._prepare(`UPDATE dm_notifications SET ${setClauses.join(", ")} WHERE event_key = ?`).run(...values);
                return { matchedCount: res.changes, modifiedCount: res.changes, upsertedCount: 0 };
            }
            return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
        };

        if (options?.upsert === true && eventKey) {
            return this.db.transaction(() => {
                const updated = runUpdate();
                if (updated.matchedCount > 0) return updated;

                const insertData = {
                    ...setOnInsert,
                    ...updateFields,
                    eventKey: setOnInsert.eventKey || eventKey
                };
                const created = this.create(insertData);
                return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: created._id };
            })();
        }

        return runUpdate();
    }

    find(filter = {}, options = {}) {
        const conditions = [];
        const params = [];

        if (!_buildStatusCondition(filter.status, conditions, params)) return [];
        if (!_buildCategoryCondition(filter.category, conditions, params)) return [];
        _buildTimestampConditions(filter, conditions, params);

        const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
        const limitClause = options.limit ? `LIMIT ${Number.parseInt(options.limit, 10)}` : "";
        const orderClause = "ORDER BY priority_rank ASC, created_at ASC";

        const rows = this.db.prepare(`SELECT * FROM dm_notifications ${whereClause} ${orderClause} ${limitClause}`).all(...params);
        return rows.map(r => this._hydrate(r));
    }

    deleteMany(filter = {}) {
        const conditions = [];
        const params = [];

        if (filter.category?.$in) {
            if (filter.category.$in.length === 0) return { deletedCount: 0 };
            const placeholders = filter.category.$in.map(() => "?").join(", ");
            conditions.push(`category IN (${placeholders})`);
            params.push(...filter.category.$in);
        }
        if (filter.status?.$in) {
            if (filter.status.$in.length === 0) return { deletedCount: 0 };
            const placeholders = filter.status.$in.map(() => "?").join(", ");
            conditions.push(`status IN (${placeholders})`);
            params.push(...filter.status.$in);
        }

        const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
        const res = this.db.prepare(`DELETE FROM dm_notifications ${whereClause}`).run(...params);
        return { deletedCount: res.changes };
    }

    countDocuments(filter = {}) {
        const conditions = [];
        const params = [];
        if (filter.status) {
            conditions.push("status = ?");
            params.push(String(filter.status));
        }
        const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
        const row = this.db.prepare(`SELECT count(*) as count FROM dm_notifications ${whereClause}`).get(...params);
        return row ? row.count : 0;
    }

    _hydrate(row) {
        let payload = {};
        try {
            payload = JSON.parse(row.payload_json);
        } catch (_) {}

        return {
            _id: String(row.id),
            id: row.id,
            eventKey: row.event_key,
            recipientId: row.recipient_id,
            category: row.category,
            priority: row.priority,
            priorityRank: row.priority_rank,
            payload,
            status: row.status,
            attempts: row.attempts,
            nextAttemptAt: row.next_attempt_at,
            lastError: row.last_error,
            sentAt: row.sent_at,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            expiresAt: new Date(row.expires_at)
        };
    }
}

module.exports = DmNotificationRepository;
