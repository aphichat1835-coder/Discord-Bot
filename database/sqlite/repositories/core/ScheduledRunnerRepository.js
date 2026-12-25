"use strict";

const { getDatabase } = require("../../connection");
function toTimestamp(value) {
    return value ? new Date(value).getTime() : null;
}

const UPDATE_FIELD_MAPPINGS = [
    { key: "guildId", col: "guild_id", transform: (v) => (v ? String(v) : null) },
    { key: "username", col: "username", transform: String },
    { key: "token_ciphertext", col: "token_ciphertext", transform: String },
    { key: "token_iv", col: "token_iv", transform: String },
    { key: "token_tag", col: "token_tag", transform: String },
    { key: "token_salt", col: "token_salt", transform: String },
    { key: "mode", col: "mode", transform: (v) => String(v || "scheduled") },
    { key: "channelId", col: "channel_id", transform: (v) => (v ? String(v) : "dm") },
    { key: "enabled", col: "enabled", transform: (v) => (v ? 1 : 0) },
    { key: "nextCheckAt", col: "next_check_at", transform: toTimestamp },
    { key: "lastCheckAt", col: "last_check_at", transform: toTimestamp },
    { key: "lastError", col: "last_error", transform: (v) => (v ? String(v) : null) }
];

function buildScheduledRunnerUpdate(updates) {
    const setClauses = [];
    const values = [];

    for (const field of UPDATE_FIELD_MAPPINGS) {
        if (updates[field.key] !== undefined) {
            setClauses.push(`${field.col} = ?`);
            values.push(field.transform(updates[field.key]));
        }
    }

    return { setClauses, values };
}

class ScheduledRunnerRepository {
    constructor(db = null) {
        this._db = db;
    }

    get db() {
        return this._db || getDatabase();
    }

    create(data) {
        const now = Date.now();
        const stmt = this.db.prepare(`
            INSERT INTO scheduled_runners (
                owner_id, guild_id, channel_id, account_id, username,
                token_ciphertext, token_iv, token_tag, token_salt,
                mode, enabled, next_check_at, last_check_at, last_error,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const info = stmt.run(
            String(data.ownerId),
            data.guildId ? String(data.guildId) : null,
            data.channelId ? String(data.channelId) : 'dm',
            String(data.accountId),
            String(data.username || ""),
            String(data.token_ciphertext),
            String(data.token_iv),
            String(data.token_tag),
            String(data.token_salt),
            String(data.mode || "scheduled"),
            data.enabled !== false ? 1 : 0,
            data.nextCheckAt ? new Date(data.nextCheckAt).getTime() : null,
            data.lastCheckAt ? new Date(data.lastCheckAt).getTime() : null,
            data.lastError ? String(data.lastError) : null,
            now,
            now
        );

        return this.findById(info.lastInsertRowid);
    }

    findById(id) {
        const row = this.db.prepare("SELECT * FROM scheduled_runners WHERE id = ?").get(id);
        return row ? this._hydrate(row) : null;
    }

    findOne(filter = {}) {
        const conditions = [];
        const params = [];

        if (filter.ownerId !== undefined) {
            conditions.push("owner_id = ?");
            params.push(String(filter.ownerId));
        }
        if (filter.accountId !== undefined) {
            conditions.push("account_id = ?");
            params.push(String(filter.accountId));
        }
        if (filter.enabled !== undefined) {
            conditions.push("enabled = ?");
            params.push(filter.enabled ? 1 : 0);
        }

        const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
        const row = this.db.prepare(`SELECT * FROM scheduled_runners ${whereClause} LIMIT 1`).get(...params);
        return row ? this._hydrate(row) : null;
    }

    find(filter = {}, options = {}) {
        const conditions = [];
        const params = [];

        if (filter.ownerId !== undefined) {
            conditions.push("owner_id = ?");
            params.push(String(filter.ownerId));
        }
        if (filter.enabled !== undefined) {
            conditions.push("enabled = ?");
            params.push(filter.enabled ? 1 : 0);
        }
        if (filter.guildId !== undefined) {
            conditions.push("guild_id = ?");
            params.push(String(filter.guildId));
        }

        const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
        const orderBy = (options.sort === "desc" || options.sort?.created_at === -1 || options.sort?.createdAt === -1)
            ? "ORDER BY created_at DESC"
            : "ORDER BY created_at ASC";
        const rows = this.db.prepare(`SELECT * FROM scheduled_runners ${whereClause} ${orderBy}`).all(...params);
        return rows.map(r => this._hydrate(r));
    }

    updateById(id, updates = {}) {
        const { setClauses, values } = buildScheduledRunnerUpdate(updates);

        if (setClauses.length === 0) return this.findById(id);

        setClauses.push("updated_at = ?");
        values.push(Date.now(), id);

        this.db.prepare(`UPDATE scheduled_runners SET ${setClauses.join(", ")} WHERE id = ?`).run(...values);
        return this.findById(id);
    }

    deleteById(id, ownerId = null) {
        if (ownerId != null) {
            const res = this.db.prepare("DELETE FROM scheduled_runners WHERE id = ? AND owner_id = ?").run(id, String(ownerId));
            return res.changes > 0;
        }
        const res = this.db.prepare("DELETE FROM scheduled_runners WHERE id = ?").run(id);
        return res.changes > 0;
    }

    deleteMany(filter = {}) {
        if (filter.ownerId) {
            const res = this.db.prepare("DELETE FROM scheduled_runners WHERE owner_id = ?").run(String(filter.ownerId));
            return res.changes;
        }
        const res = this.db.prepare("DELETE FROM scheduled_runners").run();
        return res.changes;
    }

    count(filter = {}) {
        if (filter.enabled !== undefined) {
            const row = this.db.prepare("SELECT count(*) as count FROM scheduled_runners WHERE enabled = ?").get(filter.enabled ? 1 : 0);
            return row ? row.count : 0;
        }
        const row = this.db.prepare("SELECT count(*) as count FROM scheduled_runners").get();
        return row ? row.count : 0;
    }

    _hydrate(row) {
        return {
            _id: String(row.id),
            id: row.id,
            ownerId: row.owner_id,
            guildId: row.guild_id,
            channelId: (row.channel_id === 'dm' || !row.channel_id) ? null : row.channel_id,
            accountId: row.account_id,
            username: row.username,
            token_ciphertext: row.token_ciphertext,
            token_iv: row.token_iv,
            token_tag: row.token_tag,
            token_salt: row.token_salt,
            mode: row.mode,
            enabled: Boolean(row.enabled),
            nextCheckAt: row.next_check_at ? new Date(row.next_check_at) : null,
            lastCheckAt: row.last_check_at ? new Date(row.last_check_at) : null,
            lastError: row.last_error,
            createdAt: new Date(row.created_at),
            updatedAt: new Date(row.updated_at)
        };
    }
}

module.exports = ScheduledRunnerRepository;
