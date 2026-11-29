"use strict";

const mongoose = require("mongoose");
const { sendWebhookEvent } = require("../../discord/core/webhooks");

const MONGO_POOL_CONFIG = Object.freeze({
    maxPoolSize: 20,
    minPoolSize: 2,
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 45000
});

let dbConnected = false;
let wasPreviouslyConnected = false;
let isExplicitShutdown = false;
let externalConnectionOwner = false;
let mongoIncidentSeq = 0;
let currentMongoIncidentId = 0;

function shouldSuppressMongoAlerts() {
    return externalConnectionOwner || mongoose.connection?.__mongoConnectionAlertsOwnedBy === "sessionManager";
}

function setExternalConnectionOwner(enabled = true) {
    externalConnectionOwner = Boolean(enabled);
}

mongoose.connection.on("connected", () => {
    const suppressAlerts = shouldSuppressMongoAlerts();
    if (!suppressAlerts) {
        console.log("[DATABASE] 🟢 MongoDB Connection Active.");
    }
    const isReconnected = wasPreviouslyConnected && !dbConnected;
    dbConnected = true;
    wasPreviouslyConnected = true;

    if (isReconnected && !suppressAlerts) {
        const incidentId = currentMongoIncidentId || ++mongoIncidentSeq;
        currentMongoIncidentId = 0;
        try {
            const unixNow = Math.floor(Date.now() / 1000);
            sendWebhookEvent({
                target: "ALERT",
                severity: "SUCCESS",
                category: "DATA",
                code: "mongo.connection.restored",
                state: "RESOLVED",
                title: "MongoDB Atlas กลับมาเชื่อมต่อแล้ว",
                description: "เชื่อมต่อคลัสเตอร์ได้ตามปกติแล้ว",
                context: {
                    "โฮสต์": mongoose.connection.host || "Atlas Cluster",
                    "ฐานข้อมูล": mongoose.connection.name || "N/A"
                },
                fields: [
                    { name: "เวลา", value: `<t:${unixNow}:T> (<t:${unixNow}:R>)`, inline: true, raw: true }
                ],
                dedupeKey: `mongo-connection-restored:${incidentId}`,
                dedupeMs: 60 * 1000
            }).catch(() => {});
        } catch (_) {
            // Best-effort alert webhook dispatch; must not interrupt MongoDB lifecycle listener
        }
    } else if (isReconnected) {
        currentMongoIncidentId = 0;
    }
});

mongoose.connection.on("disconnected", () => {
    const suppressAlerts = shouldSuppressMongoAlerts();
    if (!suppressAlerts) {
        console.error("[DATABASE] 🔴 MongoDB Connection Lost.");
    }
    const hadConnection = dbConnected;
    dbConnected = false;

    if (hadConnection && !isExplicitShutdown && !suppressAlerts) {
        if (!currentMongoIncidentId) currentMongoIncidentId = ++mongoIncidentSeq;
        try {
            const unixNow = Math.floor(Date.now() / 1000);
            sendWebhookEvent({
                target: "ALERT",
                severity: "CRITICAL",
                category: "DATA",
                code: "mongo.connection.lost",
                state: "OPEN",
                title: "MongoDB Atlas ขาดการเชื่อมต่อ",
                description: "ไม่สามารถเชื่อมต่อคลัสเตอร์ได้ชั่วคราว",
                context: {
                    "โฮสต์": mongoose.connection.host || "Atlas Cluster"
                },
                fields: [
                    { name: "เวลา", value: `<t:${unixNow}:T> (<t:${unixNow}:R>)`, inline: true, raw: true }
                ],
                dedupeKey: "mongo-connection-lost",
                dedupeMs: 5 * 60 * 1000
            }).catch(() => {});
        } catch (_) {
            // Best-effort alert webhook dispatch; must not interrupt MongoDB disconnect listener
        }
    }
});

mongoose.connection.on("error", (err) => {
    const suppressAlerts = shouldSuppressMongoAlerts();
    if (!suppressAlerts) {
        console.error(`[DATABASE] ❌ MongoDB Error: ${err.message}`);
    }
    const hadConnection = dbConnected;
    dbConnected = false;

    if (hadConnection && !isExplicitShutdown && !suppressAlerts) {
        if (!currentMongoIncidentId) currentMongoIncidentId = ++mongoIncidentSeq;
        try {
            const unixNow = Math.floor(Date.now() / 1000);
            sendWebhookEvent({
                target: "ALERT",
                severity: "CRITICAL",
                category: "DATA",
                code: "mongo.connection.error",
                state: "OPEN",
                title: "การเชื่อมต่อ MongoDB Atlas ขัดข้อง",
                description: `\`\`\`\n${err.message}\n\`\`\``,
                context: {
                    "ข้อความ Error": err.message
                },
                fields: [
                    { name: "เวลา", value: `<t:${unixNow}:T> (<t:${unixNow}:R>)`, inline: true, raw: true }
                ],
                dedupeKey: "mongo-connection-error",
                dedupeMs: 5 * 60 * 1000
            }).catch(() => {});
        } catch (_) {
            // Best-effort alert webhook dispatch; must not interrupt MongoDB disconnect listener
        }
    }
});

async function connectMongo(customUri = null) {
    const uri = customUri || process.env.MONGO_URI;
    if (!uri) {
        throw new Error("[DATABASE] ❌ FATAL: Missing MONGO_URI Environment Variable. System cannot start.");
    }

    externalConnectionOwner = false;

    if (mongoose.connection.readyState === 1) {
        dbConnected = true;
        return mongoose.connection;
    }

    await mongoose.connect(uri, {
        serverSelectionTimeoutMS: MONGO_POOL_CONFIG.serverSelectionTimeoutMS,
        socketTimeoutMS: MONGO_POOL_CONFIG.socketTimeoutMS,
        maxPoolSize: MONGO_POOL_CONFIG.maxPoolSize,
        minPoolSize: MONGO_POOL_CONFIG.minPoolSize
    });

    dbConnected = true;
    return mongoose.connection;
}

async function disconnectMongo() {
    isExplicitShutdown = true;
    if (mongoose.connection.readyState === 0) {
        dbConnected = false;
        return;
    }
    await mongoose.disconnect();
    dbConnected = false;
}

function isMongoConnected() {
    return Boolean(dbConnected && mongoose.connection.readyState === 1);
}

function getMongoStatus() {
    return {
        connected: dbConnected,
        readyState: mongoose.connection.readyState,
        host: mongoose.connection.host || null,
        name: mongoose.connection.name || null,
        pool: MONGO_POOL_CONFIG,
        models: mongoose.modelNames().length
    };
}

function _resetStateForTesting() {
    dbConnected = false;
    wasPreviouslyConnected = false;
    isExplicitShutdown = false;
    externalConnectionOwner = false;
}

module.exports = {
    connectMongo,
    disconnectMongo,
    connectDB: connectMongo,
    disconnectDB: disconnectMongo,
    isMongoConnected,
    getMongoStatus,
    setExternalConnectionOwner,
    _resetStateForTesting,
    MONGO_POOL_CONFIG,
    mongoose
};

