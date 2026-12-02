"use strict";

const { getDatabase } = require("../../connection");
const { StatementCache } = require("../../utils/statementCache");

const SQL_UPSERT_RUNTIME = `
    INSERT INTO voice_session_runtime (
        session_id, server_id, owner_id, state,
        last_heartbeat, last_activity, reconnect_count,
        status_label, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
        server_id = excluded.server_id,
        owner_id = excluded.owner_id,
        state = excluded.state,
        last_heartbeat = excluded.last_heartbeat,
        last_activity = excluded.last_activity,
        reconnect_count = excluded.reconnect_count,
        status_label = excluded.status_label,
        updated_at = excluded.updated_at
`;
const SQL_HEARTBEAT = "UPDATE voice_session_runtime SET last_heartbeat = ?, updated_at = ? WHERE session_id = ?";
const SQL_GET = "SELECT * FROM voice_session_runtime WHERE session_id = ?";
const SQL_LIST = "SELECT * FROM voice_session_runtime ORDER BY updated_at DESC";
const SQL_DELETE = "DELETE FROM voice_session_runtime WHERE session_id = ?";

class VoiceSessionRuntimeRepository {
    constructor(db = null) {
        this.getDb = () => db || getDatabase();
        this._stmts = new StatementCache();
    }

    _stmt(sql) {
        return this._stmts.prepare(this.getDb(), sql);
    }

    upsertSessionRuntime(data) {
        if (!data?.sessionId) throw new TypeError("sessionId is required");
        const now = Date.now();

        this._stmt(SQL_UPSERT_RUNTIME).run(
            String(data.sessionId),
            String(data.serverId || ""),
            String(data.ownerId || ""),
            String(data.state || "active"),
            data.lastHeartbeat || now,
            data.lastActivity || now,
            data.reconnectCount || 0,
            data.statusLabel || "ready",
            now
        );

        return this.getSessionRuntime(data.sessionId);
    }

    recordHeartbeat(sessionId, timestamp = Date.now()) {
        if (!sessionId) return false;
        const result = this._stmt(SQL_HEARTBEAT).run(timestamp, timestamp, String(sessionId));
        return result.changes > 0;
    }

    getSessionRuntime(sessionId) {
        if (!sessionId) return null;
        return this._stmt(SQL_GET).get(String(sessionId)) || null;
    }

    listActiveSessionRuntimes() {
        return this._stmt(SQL_LIST).all();
    }

    deleteSessionRuntime(sessionId) {
        if (!sessionId) return false;
        const result = this._stmt(SQL_DELETE).run(String(sessionId));
        return result.changes > 0;
    }
}

module.exports = VoiceSessionRuntimeRepository;
