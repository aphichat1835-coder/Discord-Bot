'use strict';

const https = require('node:https');
const crypto = require('node:crypto');

let poolInitialized = false;

const sharedHttpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 30000,
    maxSockets: 64,
    maxFreeSockets: 16
});

function initHttpPools() {
    if (poolInitialized || String(process.env.DISABLE_UNDICI_POOL || '').toLowerCase() === 'true') {
        return false;
    }
    poolInitialized = true;
    try {
        const { Agent, setGlobalDispatcher } = require('undici');
        const agent = new Agent({
            connections: 64,
            pipelining: 1,
            keepAliveTimeout: 30000,
            keepAliveMaxTimeout: 300000,
            connectTimeout: 10000
        });
        setGlobalDispatcher(agent);
        return true;
    } catch {
        return false;
    }
}

function readHeaderCaseInsensitive(headers, name) {
    if (typeof headers.get === 'function') {
        return headers.get(name) ?? headers.get(name.toLowerCase());
    }
    const lowerTarget = String(name).toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
        if (String(key).toLowerCase() === lowerTarget) {
            return value;
        }
    }
    return undefined;
}

class RouteRateLimitTracker {
    constructor(maxEntries = 1000) {
        this.maxEntries = maxEntries;
        this.buckets = new Map();
    }

    _hashKey(scope, routeKey) {
        const s = scope ? crypto.createHash('sha256').update(String(scope)).digest('hex').slice(0, 12) : 'global';
        return `${s}:${routeKey}`;
    }

    getDelayMs(scope, routeKey, now = Date.now()) {
        if (!routeKey) return 0;
        const key = this._hashKey(scope, routeKey);
        const entry = this.buckets.get(key);
        if (!entry) return 0;
        if (entry.resetAt <= now) {
            this.buckets.delete(key);
            return 0;
        }
        return entry.remaining === 0 ? Math.min(60000, entry.resetAt - now) : 0;
    }

    recordHeaders(scope, routeKey, headers, now = Date.now()) {
        if (!routeKey || !headers) return;
        const remainingRaw = readHeaderCaseInsensitive(headers, 'X-RateLimit-Remaining');
        const resetAfterRaw = readHeaderCaseInsensitive(headers, 'X-RateLimit-Reset-After')
            ?? readHeaderCaseInsensitive(headers, 'Retry-After');
        if (remainingRaw === undefined || remainingRaw === null || resetAfterRaw === undefined || resetAfterRaw === null) {
            return;
        }

        const remaining = Number.parseInt(String(remainingRaw), 10);
        const resetAfterSec = Number.parseFloat(String(resetAfterRaw));
        if (!Number.isFinite(remaining) || !Number.isFinite(resetAfterSec) || resetAfterSec < 0) return;

        const key = this._hashKey(scope, routeKey);
        this.buckets.delete(key);
        if (this.buckets.size >= this.maxEntries) {
            const oldest = this.buckets.keys().next().value;
            if (oldest) this.buckets.delete(oldest);
        }
        this.buckets.set(key, {
            remaining,
            resetAt: now + Math.min(60000, Math.ceil(resetAfterSec * 1000)) + 25
        });
    }
}

module.exports = {
    sharedHttpsAgent,
    initHttpPools,
    RouteRateLimitTracker
};
