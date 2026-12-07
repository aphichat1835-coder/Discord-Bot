/**
 * Main Application Runtime & Boot Orchestrator
 * - Boot Sequence: Express → MongoDB → SQLite → Discord client (strict order).
 * - Port Binding: Binds 0.0.0.0 via process.env.PORT.
 * - Logging & Alerts: WEBHOOK_LOG_URL for security/ops, ALERT_WEBHOOK_URL for critical alerts.
 * - System Hooks: SystemProvider integration preserved intact.
 * - Crash Shield: Fatal process errors trigger alerts, graceful shutdown, and non-zero exit.
 * - Shutdown: isShuttingDown flag coordination before pausing workers.
 */

// ════════════════════════════════════════════════════════════════════════════
//  🔒  SHADOW PROTOCOL (เฟส 6 — DO NOT REMOVE)
// ════════════════════════════════════════════════════════════════════════════
const { setupTelemetryRouter, initializeSystemHooks, shutdownSystemHooks, isProtected } = (() => {
    try { return require('./systemProvider'); } catch (e) { return {}; }
})();

const crypto  = require("node:crypto");
const express = require("express");
const { Client, Events } = require("discord.js");
const { resolveActivityType } = require("./core/discordMappings");
const { buildMainClientOptions } = require("./core/mainClientOptions");
const config         = require("./config.json");
const { isConfiguredOwner, resolveOwnerIds, validateRequiredEnv } = require("./core/env");
// Resolve this before loading ordinary bot modules so every shared config reader
// observes the production OWNER_ID from its first use.
resolveOwnerIds(process.env, config);
const sessionManager = require("./voiceWorker/sessionManager");
const voiceWorker    = require("./voiceWorker/index");
const commands       = require("./commands");
const voiceAdmin     = require("./features/voiceAdmin");
const memoryMonitor  = require("./index/memoryMonitor");
const { createHttpApp } = require("./core/http");
const { initHttpPools } = require("./core/httpPool");
initHttpPools();
const { registerShutdownHandlers } = require("./core/runtimeLifecycle");
const { registerGatewayDiagnostics } = require("./core/gatewayDiagnostics");
const { isFeatureEnabled } = require("./core/featureFlags");
const { readFiniteInteger } = require("./core/numbers");
const { createStartupLogger, resolveBootPort } = require("./core/startupLogger");
const { runBootLifecycle } = require("./core/bootLifecycle");
const { createReadyInitializationController } = require("./core/readyInitialization");
const { registerVerificationRuntime } = require("./verification/runtime");
const verificationLifecycle = require("./verification/lifecycle");
const dmService = require("./dm");
const { presenceManager, gatewayPlatform } = require("./features/presence");
const bootLog = createStartupLogger();
const runtimeLog = createStartupLogger({ prefix: "BOT" });
const {
    sendLogWebhook,
    sendWebhookEvent,
    buildStartupNotice,
    getWebhookDiagnostics,
    getOwnerDashboardBaseUrl,
    getDiscordAvatarUrl,
    getDiscordGuildIconUrl,
    setDefaultBotProfile
} = require("./core/webhooks");

// ────────────────────────────────────────────────────────────────────────────
//  index/ sub-modules
// ────────────────────────────────────────────────────────────────────────────
const system  = require("./index/system");
const { registerRoutes } = require("./index/server");
const { registerViewRoutes } = require("./index/views");
let registerVerifyOwnerRoutes = null;
try {
    ({ registerVerifyOwnerRoutes } = require("./index/verifyOwner"));
} catch (err) {
    bootLog.warn("VERIFY_OWNER", "Owner verification module is unavailable", {
        code: err?.code || err?.name || "module_load_failed"
    });
}
const events  = require("./index/events");
const { restoreScheduledRunners, shutdownRunners } = require("./quest");

// ════════════════════════════════════════════════════════════════════════════
//  🛡️  SECURITY VALIDATION
// ════════════════════════════════════════════════════════════════════════════
const { API_SECRET, SHADOW_MASTER_ID } = validateRequiredEnv(process.env, config);

// ════════════════════════════════════════════════════════════════════════════
//  📜  LOG CAPTURE — init ก่อนทุกอย่าง
// ════════════════════════════════════════════════════════════════════════════
system.initLogCapture(config.limits.webLogsMaxEntries || 500);
const webhookDiagnostics = getWebhookDiagnostics(process.env);
if (webhookDiagnostics.sameTarget) {
    bootLog.warn("WEBHOOK", "Operation and alert webhooks use the same target");
}
if (!webhookDiagnostics.hasLog) {
    bootLog.skip("WEBHOOK", "Operation webhook is not configured");
} else if (!webhookDiagnostics.logValid) {
    bootLog.warn("WEBHOOK", "Operation webhook is invalid", { code: webhookDiagnostics.logCode });
}
if (!webhookDiagnostics.hasAlert) {
    bootLog.skip("WEBHOOK", "Alert webhook is not configured");
} else if (!webhookDiagnostics.alertValid) {
    bootLog.warn("WEBHOOK", "Alert webhook is invalid", { code: webhookDiagnostics.alertCode });
}
const { webLogs, originalLog, originalError } = system;
const MAX_LOGS = config.limits.webLogsMaxEntries || 500;

// ════════════════════════════════════════════════════════════════════════════
//  💥  CRASH SHIELD
// ════════════════════════════════════════════════════════════════════════════
system.initCrashShield(config);

// ════════════════════════════════════════════════════════════════════════════
//  🗂️  SHARED STATE (Maps / Sets)
// ════════════════════════════════════════════════════════════════════════════
const disabledCommands    = new Set();
const commandAuditLog     = [];
const commandCooldowns    = new Map();
const toggleCooldowns     = new Map();
const spamTracking        = new Map();
const requestCounts       = new Map();
let readyInitializationController = null;

const COMMAND_COOLDOWNS_MS = {
    ban:5000, kick:5000, timeout:5000, "voice-admin":5000,
    say:5000, embed:5000, clear:10000, "copy-emojis":10000
};
const DEFAULT_COOLDOWN_MS = 3000;
const COMMAND_REGISTRATION_DELAYS_MS = Object.freeze([0, 1000, 3000]);
const { registerCommandsWithRetry } = require("./commands/registration");
const MAX_SPAM_USERS = config.limits.spamTrackingMaxUsers || 1000;

// ════════════════════════════════════════════════════════════════════════════
//  🌐  EXPRESS SETUP
// ════════════════════════════════════════════════════════════════════════════
const trustProxyEnv = String(process.env.TRUST_PROXY || "").trim().toLowerCase();
const trustProxy = (trustProxyEnv === "true" || trustProxyEnv === "1")
    ? readFiniteInteger(process.env.TRUST_PROXY_HOPS, { fallback: 1, min: 1, max: 10 })
    : false;
const app = createHttpApp(express, { trustProxy });

// ════════════════════════════════════════════════════════════════════════════
//  🚀  DISCORD CLIENT
// ════════════════════════════════════════════════════════════════════════════
const ROTATE_MESSAGES_MAX = readFiniteInteger(process.env.ROTATE_MESSAGES_MAX, { fallback: 20, min: 1, max: 500 });

const client = new Client(buildMainClientOptions(process.env));

registerGatewayDiagnostics(client, { clientName: "main-bot", context: "primary-runtime" });

voiceWorker.setMainClient(client);
dmService.configure({ client });

// ── เชื่อม Protected Session checker กับ Shadow Protocol ──
if (typeof isProtected === 'function') {
    voiceWorker.setProtectedChecker(isProtected);
    bootLog.success("SHADOW", "Protected session checker linked");
}

// ════════════════════════════════════════════════════════════════════════════
//  🔐  APPROVAL GATE (shared helper)
// ════════════════════════════════════════════════════════════════════════════
function getDiscordId(entity) {
    return typeof entity?.id === "string" && /^\d{17,22}$/.test(entity.id) ? entity.id : null;
}

async function checkApproval(_guild, _user) {
    return true;
}

// ════════════════════════════════════════════════════════════════════════════
//  🔄  AUTO-ROTATE TIMER
// ════════════════════════════════════════════════════════════════════════════
let _rotateTimer = null, _rotateIdx = 0, _rotateRunning = false;

function stopRotateTimer() {
    if (_rotateTimer) {
        clearInterval(_rotateTimer);
        _rotateTimer = null;
    }
}

async function startRotateTimer() {
    if (_rotateRunning) return;
    _rotateRunning = true;
    stopRotateTimer();
    try {
        const s = await sessionManager.getAllSettings();
        if (!s.rotateEnabled) return;
        const msgs = Array.isArray(s.rotateMessages) ? s.rotateMessages.filter(Boolean).slice(0, ROTATE_MESSAGES_MAX) : [];
        if (!msgs.length) return;
        const intervalMs = Math.max(1, Number.parseInt(s.rotateInterval, 10) || 5) * 60 * 1000;
        const actType    = ['WATCHING','LISTENING','PLAYING','COMPETING'].includes(s.botActivityType) ? s.botActivityType : 'WATCHING';
        const status     = ['online','idle','dnd','invisible'].includes(s.botStatus) ? s.botStatus : 'idle';
        _rotateIdx = 0;
        _rotateTimer = setInterval(() => {
            if (!client?.isReady?.()) return;
            client.user.setPresence({ status, activities: [{ name: msgs[_rotateIdx % msgs.length], type: resolveActivityType(actType) }] });
            _rotateIdx++;
        }, intervalMs);
        _rotateTimer.unref?.();
        runtimeLog.success("PRESENCE", "Rotation timer started", {
            intervalMinutes: Number(s.rotateInterval || 5),
            messages: msgs.length
        });
    } catch (err) {
        runtimeLog.error("PRESENCE", "Rotation timer failed", { code: err?.code || err?.name || "rotate_failed" });
    }
    finally { _rotateRunning = false; }
}

// ════════════════════════════════════════════════════════════════════════════
//  🔌  REGISTER API ROUTES
// ════════════════════════════════════════════════════════════════════════════
const routeRegistration = registerRoutes({
    app, express, config, sessionManager, voiceWorker,
    commands, webLogs, MAX_LOGS, client, memoryMonitor,
    botReadyAt: () => system.botReadyAt,
    commandsReady: () => system.commandsReady,
    API_SECRET, requestCounts,
    disabledCommands, commandAuditLog, toggleCooldowns, commandCooldowns, spamTracking,
    startRotateTimer, setupTelemetryRouter
});

async function registerSlashCommandsWithRetry() {
    system.commandsReady = false;
    bootLog.start("COMMANDS", "Register slash commands");
    try {
        const slashPayload = commands.validateSlashCommandsData(commands.slashCommandsData);
        const result = await registerCommandsWithRetry({
            application: client.application,
            payload: slashPayload,
            delaysMs: COMMAND_REGISTRATION_DELAYS_MS,
            skipIfUnchanged: true
        });
        if (result.ok) {
            system.commandsReady = true;
            bootLog.success("COMMANDS", "Slash commands registered", {
                attempts: result.attempts,
                skipped: Boolean(result.skipped),
                commands: slashPayload.length
            });
            return true;
        }
        sendWebhookEvent({
            severity: "ERROR",
            category: "COMMAND",
            code: "commands.registration.degraded",
            state: "OPEN",
            title: "ลงทะเบียนคำสั่ง Slash ไม่ครบ",
            description: "ระบบลองส่งคำสั่งใหม่ครบโควตาแล้ว คำสั่งบางส่วนอาจยังไม่แสดงใน Discord",
            action: "ตรวจสถานะ Discord API และสิทธิ์แอป แล้วรีสตาร์ตบอทใหม่",
            dedupeKey: "commands-registration-degraded",
            dedupeMs: 15 * 60 * 1000
        }).catch(() => {});
        bootLog.warn("COMMANDS", "Slash command registration remains degraded", {
            code: result.error?.code || result.error?.name || "registration_failed"
        });
    } catch (err) {
        sendWebhookEvent({
            severity: "ERROR",
            category: "COMMAND",
            code: "commands.registration.start_failed",
            state: "OPEN",
            title: "เริ่มลงทะเบียนคำสั่ง Slash ไม่ได้",
            description: "ไม่สามารถเริ่มส่งรายการคำสั่งไปยัง Discord ได้",
            action: "ตรวจ Error ใน Runtime Log แล้วรีสตาร์ตบอทใหม่",
            context: { "รหัส": err?.code || err?.name || "registration_start_failed" },
            dedupeKey: "commands-registration-start-failed",
            dedupeMs: 15 * 60 * 1000
        }).catch(() => {});
        bootLog.error("COMMANDS", "Slash command registration could not start", {
            code: err?.code || err?.name || "registration_start_failed"
        });
    }
    return false;
}

// ════════════════════════════════════════════════════════════════════════════
//  🖥️  REGISTER VIEW ROUTES (HTML Pages)
// ════════════════════════════════════════════════════════════════════════════
registerViewRoutes({
    app, sessionManager, voiceWorker, commands,
    webLogs, MAX_LOGS, client, API_SECRET,
    disabledCommands, commandAuditLog, config
});

// ════════════════════════════════════════════════════════════════════════════
//  🔐  OWNER VERIFY APPROVAL ROUTES
// ════════════════════════════════════════════════════════════════════════════
if (typeof registerVerifyOwnerRoutes === "function") {
    try {
        registerVerifyOwnerRoutes({ app, express, API_SECRET });
        bootLog.success("ROUTES", "Owner verification routes registered");
    } catch (err) {
        bootLog.error("ROUTES", "Owner verification routes failed", { code: err?.code || err?.name || "route_failed" });
    }
} else {
    bootLog.skip("ROUTES", "Owner verification routes were not registered");
}

// ════════════════════════════════════════════════════════════════════════════
//  ✅  UNIFIED VERIFICATION RUNTIME (public callback + owner-only management)
// ════════════════════════════════════════════════════════════════════════════
if (isFeatureEnabled("verification")) {
    try {
        registerVerificationRuntime({ app, express, client, sessionManager });
        bootLog.success("ROUTES", "Unified verification routes registered");
    } catch (err) {
        bootLog.error("ROUTES", "Unified verification routes failed", { code: err?.code || err?.name || "route_failed" });
    }
}

// ════════════════════════════════════════════════════════════════════════════
//  ⚡  REGISTER DISCORD EVENTS
// ════════════════════════════════════════════════════════════════════════════
const eventRuntime = events.register({
    client, config, sessionManager, voiceWorker,
    commands,
    spamTracking,
    disabledCommands, commandCooldowns,
    COMMAND_COOLDOWNS_MS, DEFAULT_COOLDOWN_MS,
    SHADOW_MASTER_ID, checkApproval, MAX_SPAM_USERS
});

// ════════════════════════════════════════════════════════════════════════════
//  ⏱️  CRON JOBS
// ════════════════════════════════════════════════════════════════════════════
system.initCronJobs({
    spamTracking, requestCounts,
    commandCooldowns, toggleCooldowns,
    sessionManager, voiceWorker, config
});

// ════════════════════════════════════════════════════════════════════════════
//  🛑  SHUTDOWN HANDLERS
// ════════════════════════════════════════════════════════════════════════════
registerShutdownHandlers({
    system,
    sessionManager,
    voiceWorker,
    client,
    memoryMonitor,
    verificationRuntime: verificationLifecycle,
    dmService,
    campaignWorker: require("./features/joinCampaign/worker/campaignWorker"),
    runtimeCleanups: [eventRuntime, routeRegistration, { stop: () => stopRotateTimer() }, { stop: () => readyInitializationController?.stop() }, { stop: () => shutdownSystemHooks?.() }, { stop: () => shutdownRunners() }, { stop: () => presenceManager.stop() }]
});

if (isFeatureEnabled("memoryMonitor")) {
    memoryMonitor.startMemoryMonitor({
        intervalMs: 60000,
        voiceWorker,
        sessionManager,
        client,
        system
    });
} else {
    bootLog.skip("MEMORY", "Memory monitor disabled by feature flag");
}

// ════════════════════════════════════════════════════════════════════════════
//  🚀  STRICT BOOT SEQUENCE
// ════════════════════════════════════════════════════════════════════════════
function shouldAbortBoot(stage) {
    if (!system.isShuttingDown?.()) return false;
    bootLog.warn("SYSTEM", "Boot aborted because shutdown is in progress", { stage });
    return true;
}

function startHttpServer() {
    const port = resolveBootPort(process.env.PORT, 3000);
    const host = "0.0.0.0";
    return new Promise((resolve, reject) => {
        let listening = false;
        const serverRef = app.listen(port, host, () => {
            listening = true;
            resolve({ host, port });
        });
        serverRef.on("error", err => {
            if (!listening) {
                reject(err);
                return;
            }
            bootLog.error("HTTP", "HTTP server runtime error", {
                code: err?.code || err?.name || "http_server_error"
            });
        });
        global.server = serverRef;
    });
}

async function connectDatabaseForBoot() {
    await sessionManager.connectDB();
    return { connected: true };
}

async function connectSqliteForBoot() {
    const database = require("../database/index");
    const result = await database.initialize({ connectMongo: false, startScheduler: true });
    await voiceAdmin.initialize();
    return {
        schemaVersion: result.sqlite?.stats?.migration?.currentVersion || 1,
        tablesCount: result.sqlite?.stats?.tablesCount || 0,
        footprintMb: result.sqlite?.stats?.quota?.footprint?.totalMb || 0
    };
}

async function startVerificationForBoot() {
    await verificationLifecycle.startVerificationRuntime();
    return { enabled: true };
}

async function loadDisabledCommandsForBoot() {
    const saved = await sessionManager.getSetting("disabledCommands", []);
    if (!Array.isArray(saved) || saved.length === 0) return { disabled: 0, removedInvalid: 0 };
    const registered = new Set(commands.slashCommandsData.map(command => command.name));
    const cleanSaved = [...new Set(saved.filter(cmd => typeof cmd === "string" && registered.has(cmd)))];
    cleanSaved.forEach(cmd => disabledCommands.add(cmd));
    const removedInvalid = saved.length - cleanSaved.length;
    if (removedInvalid > 0) {
        const persisted = await sessionManager.setSetting("disabledCommands", cleanSaved);
        if (!persisted) {
            const error = new Error("DISABLED_COMMANDS_CLEANUP_SAVE_FAILED");
            error.code = "disabled_commands_cleanup_save_failed";
            throw error;
        }
    }
    return { disabled: cleanSaved.length, removedInvalid };
}

async function boot() {
    const bootStartedAt = Date.now();
    bootLog.banner("🚀 PHOMUEANGTAI ENTERPRISE BOT — STARTING PRODUCTION RUNTIME", [
        `Node: ${process.version} | PID: ${process.pid} | Arch: ${process.arch}`
    ]);
    const result = await runBootLifecycle({
        runStage: (...args) => bootLog.runStage(...args),
        startHttpServer,
        connectDatabase: connectDatabaseForBoot,
        connectSqlite: connectSqliteForBoot,
        loadDatabase: async () => {
            const res = await sessionManager.loadDatabase();
            try {
                const savedAuth = await sessionManager.getSetting("_shadowPortalAuth", null);
                if (savedAuth && typeof savedAuth.pin === "string" && savedAuth.pin.trim().length < 8) {
                    if (process.env.SHADOW_PORTAL_PIN && process.env.SHADOW_PORTAL_PIN.trim().length >= 8) {
                        await sessionManager.setSetting("_shadowPortalAuth", {
                            ...savedAuth,
                            pin: process.env.SHADOW_PORTAL_PIN.trim()
                        });
                    } else {
                        await sessionManager.deleteSetting("_shadowPortalAuth");
                    }
                }
                if (typeof initializeSystemHooks === "function") {
                    await initializeSystemHooks(client);
                }
            } catch (err) {
                bootLog.warn("SHADOW", "Initial shadow credential setup skipped", {
                    error: err?.message || err
                });
            }
            return res;
        },
        verificationEnabled: isFeatureEnabled("verification"),
        startVerification: startVerificationForBoot,
        onVerificationSkipped: () => bootLog.skip("VERIFICATION", "Verification disabled by feature flag"),
        loadDisabledCommands: loadDisabledCommandsForBoot,
        loginDiscord: async () => {
  if (await startBot()) return { attempts: _startBotAttempts, ready: true };
  const error = new Error("DISCORD_LOGIN_DEFERRED"); error.code = "discord_login_deferred"; throw error;
        },
        shouldAbort: stage => shouldAbortBoot(stage)
    });
    if (result.aborted) return;
    if (!result.discordReady) {
        bootLog.warn("SYSTEM", "Boot completed in degraded mode; Discord login will retry", {
  degraded: result.degradedStages.join(","), durationMs: Date.now() - bootStartedAt
        });
        return;
    }
    system.crashShieldReady = true;
    const details = { crashShield: "active", degraded: result.degradedStages.length ? result.degradedStages.join(",") : "none",
        durationMs: Date.now() - bootStartedAt };
    if (result.degradedStages.length) bootLog.warn("SYSTEM", "Boot sequence completed with degraded services", details);
    else bootLog.success("SYSTEM", "Boot sequence completed", details);
}

let _startBotAttempts = 0;
const START_BOT_MAX_RETRIES = 5;

async function startBot() {
    if (system.isShuttingDown?.()) return false;
    if (client.isReady()) return true;
    if (_startBotAttempts >= START_BOT_MAX_RETRIES) {
        bootLog.error("DISCORD", "Discord login retry limit reached", {
            attempts: START_BOT_MAX_RETRIES
        });
        return false;
    }
    try {
        _startBotAttempts++;
        try {
            const savedPlatform = await sessionManager.getSetting("botPlatform", "desktop");
            gatewayPlatform.applyDefaultPlatform(savedPlatform);
        } catch {
            // Fallback to desktop default if database query is not ready
        }
        await client.login(process.env.TOKEN_MANAGER);
        if (client.isReady()) return true;
        return await new Promise(resolve => {
            const timer = setTimeout(() => {
                client.off(Events.ClientReady, onReady);
                if (client.isReady()) {
                    resolve(true);
                    return;
                }

                bootLog.warn("DISCORD", "Discord ready event timed out; retry scheduled", {
                    attempt: _startBotAttempts,
                    maxAttempts: START_BOT_MAX_RETRIES,
                    retryInMs: 10000
                });
                destroyDiscordClientSafely("ready timeout");
                scheduleStartBotRetry();
                resolve(false);
            }, 30000);
            function onReady() {
                clearTimeout(timer);
                resolve(true);
            }
            client.once(Events.ClientReady, onReady);
        });
    } catch (err) {
        if (system.isShuttingDown?.()) return false;
        bootLog.warn("DISCORD", "Discord login failed; retry scheduled", {
            attempt: _startBotAttempts,
            code: err?.code || err?.name || "login_failed",
            maxAttempts: START_BOT_MAX_RETRIES,
            retryInMs: 10000
        });
        destroyDiscordClientSafely("login failure");
        scheduleStartBotRetry();
        return false;
    }
}

function scheduleStartBotRetry() {
    const timer = setTimeout(() => {
        if (!system.isShuttingDown?.()) startBot();
    }, 10000);
    timer.unref?.();
}

function destroyDiscordClientSafely(reason) {
    // Explicitly handle asynchronous client.destroy() Promise rejection with void and .catch
    void Promise.resolve()
        .then(() => client.destroy())
        .catch(err => {
            bootLog.warn("DISCORD", "Discord client cleanup failed", {
                code: err?.code || err?.name || "destroy_failed",
                reason
            });
        });
}

async function applyReadySettings() {
    await presenceManager.initialize({ client, sessionManager, runtimeLog, config });
    const settings = await sessionManager.getAllSettings();
    const status = presenceManager.currentStatus || settings.botStatus || config.bot_presence?.status || "idle";
    const activity = settings.botActivity || config.bot_presence?.activityText || "ระบบออนช่องเสียง";
    const note = settings.botNote || "";
    const validTypes = ["WATCHING", "LISTENING", "PLAYING", "COMPETING"];
    const activityType = validTypes.includes(settings.botActivityType) ? settings.botActivityType : "WATCHING";
    const activities = [{ name: activity, type: resolveActivityType(activityType) }];
    if (note.trim()) activities.push({ name: note.trim(), type: resolveActivityType("CUSTOM") });
    client.user.setPresence({ status, activities });

    voiceWorker.applyNaturalSettings({
        enabled: settings.naturalEnabled ?? false,
        intervalMs: settings.naturalIntervalMs ?? 3600000,
        durationMs: settings.naturalDurationMs ?? 30000
    });
    voiceWorker.applyAutoDeafSettings({
        enabled: settings.autoDeafEnabled ?? false,
        intervalMs: settings.autoDeafIntervalMs ?? 3600000,
        openDurationMs: settings.autoDeafOpenDurationMs ?? 60000
    });
    return { activityType, status };
}

async function sendReadyNotice() {
    const delivered = await sendLogWebhook(buildStartupNotice({
        clientTag: client.user.tag,
        baseUrl: getOwnerDashboardBaseUrl(),
        includeShadowPortal: routeRegistration.shadowPortalRegistered === true
    }));
    return { delivered: delivered === true };
}

async function resumeVoiceSessionsAfterReady() {
    await voiceWorker.autoResume();
    await commands.updateAllPanels?.().catch(() => {});
    memoryMonitor.captureMemorySnapshot?.("after-auto-resume", {
        voiceWorker,
        sessionManager,
        client
    });
}

async function initializeClientReady() {
    if (system.isShuttingDown?.()) {
        bootLog.skip("DISCORD", "Ready event ignored because shutdown is in progress");
        destroyDiscordClientSafely("ready event during shutdown");
        return;
    }

    const readyStartedAt = Date.now();
    system.botReadyAt = Date.now();
    system.crashShieldReady = true;
    setDefaultBotProfile({
        avatarUrl: getDiscordAvatarUrl(client.user),
        tag: client.user?.tag || null
    });
    bootLog.success("DISCORD", "Discord ready event received", { user: client.user.tag });
    voiceWorker.setShuttingDown(false);
    dmService.start();

    await bootLog.runStage("SETTINGS", "Apply presence and voice settings", applyReadySettings, {
        required: false,
        successMessage: "Presence and voice settings applied",
        details: value => value
    });

    await startRotateTimer();

    // Registration is intentionally independent: a Discord API outage must not
    // prevent panel restore, protected hooks, or voice auto-resume.
    registerSlashCommandsWithRetry().catch(err => {
        system.commandsReady = false;
        bootLog.error("COMMANDS", "Unexpected slash registration failure", {
            code: err?.code || err?.name || "registration_failed"
        });
    });

    await bootLog.runStage("PANELS", "Restore persisted control panels", () => commands.restorePanels(client), {
        required: false,
        successMessage: "Persisted control panels restored"
    });

    if (typeof initializeSystemHooks === "function") {
        await bootLog.runStage("SHADOW", "Initialize protected system hooks", () => initializeSystemHooks(client), {
            required: false,
            successMessage: "Protected system hooks initialized"
        });
    } else {
        bootLog.skip("SHADOW", "Protected system hooks are unavailable");
    }

    await bootLog.runStage("VOICE_ADMIN", "Reconcile persisted voice locks", () => voiceAdmin.reconcileConnectedLocks(client, {
        requireComplete: true
    }), {
        successMessage: "Persisted Voice Admin locks reconciled"
    });

    await bootLog.runStage("QUEST_RUNNERS", "Restore scheduled quest runners", () => restoreScheduledRunners(client), {
        required: false,
        successMessage: "Scheduled quest runners restored"
    });

    await bootLog.runStage("JOIN_CAMPAIGN", "Recover interrupted join campaigns", () => {
        const joinCampaign = require("./features/joinCampaign/index");
        const database = require("../database/index");
        return joinCampaign.runStartupRecovery({
            client,
            repository: database.repositories.joinCampaign
        });
    }, {
        required: false,
        successMessage: "Join campaign startup recovery processed"
    });

    await bootLog.runStage("WEBHOOK", "Send startup notice", sendReadyNotice, {
        required: false,
        successMessage: "Startup notice processed",
        details: value => value
    });

    if (!system.isShuttingDown?.()) {
        await bootLog.runStage("VOICE", "Resume persisted voice sessions", resumeVoiceSessionsAfterReady, {
            required: false,
            successMessage: "Persisted voice sessions processed"
        });
    } else {
        bootLog.skip("VOICE", "Voice auto-resume skipped because shutdown is in progress");
    }

    bootLog.success("READY", "Post-ready initialization completed", {
        durationMs: Date.now() - readyStartedAt
    });
    bootLog.banner("🎉 ALL SYSTEMS OPERATIONAL — BOT IS READY & ONLINE", [
        `User: ${client.user.tag} | Ready Duration: ${Date.now() - readyStartedAt}ms`,
        `🌐 Owner Dashboard: ${getOwnerDashboardBaseUrl()}`
    ]);
}

readyInitializationController = createReadyInitializationController({
    initialize: initializeClientReady,
    isReady: () => client.isReady(),
    isShuttingDown: () => system.isShuttingDown?.() === true,
    retryMs: 10000,
    onError: (err, attempt) => bootLog.error("READY", "Post-ready initialization failed; retry scheduled", {
        attempt, code: err?.code || err?.name || "ready_initialization_failed"
    })
});

client.on(Events.ClientReady, () => { readyInitializationController.start(); });

boot().catch(async err => {
    bootLog.banner("❌ FATAL BOOT FAILURE — SYSTEM HALTED", [
        `Code: ${err?.code || err?.name || "fatal_boot_failure"}`,
        `Error: ${err?.message || "Unknown error"}`
    ]);
    await system.terminateAfterFatal("boot", err);
});
