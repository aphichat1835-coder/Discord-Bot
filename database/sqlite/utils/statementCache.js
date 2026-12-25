"use strict";

class StatementCache {
    constructor() {
        this._byDb = new WeakMap();
    }

    prepare(db, sql) {
        let map = this._byDb.get(db);
        if (!map) {
            map = new Map();
            this._byDb.set(db, map);
        }
        let stmt = map.get(sql);
        if (!stmt) {
            stmt = db.prepare(sql);
            map.set(sql, stmt);
        }
        return stmt;
    }
}

module.exports = { StatementCache };
