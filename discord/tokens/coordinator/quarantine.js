'use strict';

const { sanitizeLogText } = require('../../core/safeLogger');
const { cleanupInactiveTokenState } = require('./tokenState');
const {
    isTokenHashString,
    isLikelyDiscordToken,
    fetchTokenProfileLive,
    buildTokenAccountFields
} = require('./tokenProfileHelper');

/**
 * Register a subsystem with the coordinator to receive lifecycle events
 * @param {object} coordinator
 * @param {{ name: string, onTokenQuarantined?: (tokenHash: string, reason: string, state: object) => void, onTokenActive?: (tokenHash: string, state: object) => void }} config
 */
function registerSubsystem(coordinator, config) {
    if (!config?.name || typeof config.name !== 'string') {
        throw new TypeError('registerSubsystem requires a valid string name');
    }
    coordinator.subsystems.set(config.name, {
        onTokenQuarantined: typeof config.onTokenQuarantined === 'function' ? config.onTokenQuarantined : null,
        onTokenActive: typeof config.onTokenActive === 'function' ? config.onTokenActive : null
    });
}

/**
 * Unregister a subsystem
 * @param {object} coordinator
 * @param {string} name
 * @returns {boolean}
 */
function unregisterSubsystem(coordinator, name) {
    if (!name) return false;
    return coordinator.subsystems.delete(String(name));
}

/**
 * Quarantine a token across the entire system with alert throttling
 * @param {object} coordinator
 * @param {string} token
 * @param {string} [reason]
 * @returns {boolean}
 */
function quarantineToken(coordinator, token, reason = 'Token Invalid or Revoked') {
    coordinator.rememberToken?.(token);
    const hash = coordinator.hashToken(token);
    if (!hash) return false;

    const safeReason = sanitizeLogText(String(reason || 'Token Invalid or Revoked'));
    const state = coordinator._getOrCreateState(hash);
    const now = Date.now();
    coordinator._quarantineSeq = (coordinator._quarantineSeq || 0) + 1;
    state.quarantineGeneration = coordinator._quarantineSeq;
    state.quarantine = {
        quarantinedAt: now,
        reason: safeReason,
        generation: state.quarantineGeneration
    };
    state.lastActivity = now;

    // Resolve profile before clearing profileCache so alert embed still has account context
    const rawToken = coordinator.resolveRawToken ? coordinator.resolveRawToken(token) : String(token || '');
    const cachedProfile = coordinator.getCachedTokenProfile?.(rawToken) || coordinator.getCachedTokenProfile?.(hash) || null;

    // Invalidate cached profile
    coordinator.profileCache.delete(hash);

    // Emit high-speed In-Memory event to all listeners
    coordinator.emit('token:quarantined', { tokenHash: hash, reason: safeReason, state });

    // Notify registered subsystems to gracefully clean up
    for (const sub of coordinator.subsystems.values()) {
        if (typeof sub?.onTokenQuarantined === 'function') {
            try {
                sub.onTokenQuarantined(hash, safeReason, state);
            } catch {
                // Safe swallow to avoid cascade
            }
        }
    }

    // Send alert webhook with throttling cooldown per token
    const lastAlert = coordinator.alertHistory.get(hash) || 0;
    const shouldSendAlert = (now - lastAlert) > coordinator.alertCooldownMs;

    if (shouldSendAlert) {
        coordinator.alertHistory.set(hash, now);
        try {
            const { sendWebhookEvent } = require('../../core/webhooks');
            if (typeof sendWebhookEvent === 'function') {
                sendWebhookEvent({
                    target: 'ALERT',
                    severity: 'ERROR',
                    category: 'TOKEN',
                    code: 'token.quarantined',
                    state: 'OPEN',
                    title: 'กักกัน Token ชั่วคราว',
                    description: 'โทเคนใช้ไม่ได้หรือหมดอายุ จึงระงับงานที่ใช้โทเคนนี้ไว้ก่อน',
                    fields: buildTokenAccountFields(rawToken, cachedProfile, [
                        { name: 'สาเหตุ', value: safeReason, inline: false }
                    ]),
                    thumbnailUrl: cachedProfile?.avatarUrl || null,
                    action: 'เช็กโทเคนหรือเปลี่ยนใหม่ใน Dashboard',
                    dedupeKey: `token-quarantine:${hash}`,
                    dedupeMs: coordinator.alertCooldownMs
                }).catch(() => {});
            }
        } catch {
            // Webhooks module not available in isolated unit tests
        }
    }

    return true;
}

function _dispatchQuarantineReleasedLog({ rawToken, profile, releasedBy }) {
    try {
        const { sendWebhookEvent } = require('../../core/webhooks');
        if (typeof sendWebhookEvent !== 'function') return;
        const extraFields = [
            { name: 'ผู้ดำเนินการ', value: releasedBy || 'Token Coordinator', inline: true }
        ];
        sendWebhookEvent({
            target: 'LOG',
            severity: 'SUCCESS',
            category: 'TOKEN',
            code: 'token.quarantine_released',
            title: 'ปลดกักกัน Token แล้ว',
            description: profile
                ? `ปลดกักกันบัญชี **${profile.globalName || profile.username}** แล้ว โทเคนกลับมาใช้งานได้ตามปกติ`
                : 'โทเคนกลับมาใช้งานได้ตามปกติ',
            fields: buildTokenAccountFields(rawToken, profile, extraFields),
            thumbnailUrl: profile?.avatarUrl || null
        }).catch(() => {});
    } catch {}
}

/**
 * Release a token from quarantine
 * @param {object} coordinator
 * @param {string} token
 * @param {object} [options]
 * @returns {boolean}
 */
function releaseQuarantine(coordinator, token, options = {}) {
    coordinator.rememberToken?.(token);
    const hash = coordinator.hashToken(token);
    if (!hash) return false;

    const state = coordinator.tokenStates.get(hash);
    if (!state?.quarantine) {
        return false;
    }
    if (options?.expectedGeneration !== undefined && Number(state.quarantineGeneration || 0) !== Number(options.expectedGeneration)) {
        return false;
    }

    const rawToken = coordinator.resolveRawToken ? coordinator.resolveRawToken(token) : String(token || '');
    const cachedProfile = options?.profile ||
        coordinator.getCachedTokenProfile?.(rawToken) ||
        coordinator.getCachedTokenProfile?.(hash) ||
        null;

    state.quarantine = null;
    state.lastActivity = Date.now();
    coordinator.alertHistory.delete(hash);
    coordinator.emit('token:released', { tokenHash: hash });

    const canProbeLive = !cachedProfile &&
        !isTokenHashString(rawToken) &&
        isLikelyDiscordToken(rawToken) &&
        !process.env.NODE_TEST_CONTEXT &&
        process.env.NODE_ENV !== 'test';

    if (canProbeLive) {
        Promise.resolve().then(async () => {
            const liveProfile = await fetchTokenProfileLive(rawToken);
            _dispatchQuarantineReleasedLog({
                rawToken,
                profile: liveProfile || cachedProfile,
                releasedBy: options?.releasedBy
            });
        }).catch(() => {});
    } else {
        _dispatchQuarantineReleasedLog({
            rawToken,
            profile: cachedProfile,
            releasedBy: options?.releasedBy
        });
    }

    cleanupInactiveTokenState(coordinator, hash, state);
    return true;
}

function getQuarantineGeneration(coordinator, token) {
    const hash = coordinator.hashToken(token);
    return Number(coordinator.tokenStates.get(hash)?.quarantineGeneration || 0);
}

/**
 * Check if a token is currently quarantined
 * @param {object} coordinator
 * @param {string} token
 * @returns {boolean}
 */
function isQuarantined(coordinator, token) {
    const hash = coordinator.hashToken(token);
    return Boolean(coordinator.tokenStates.get(hash)?.quarantine);
}

/**
 * Get details of quarantine for a token
 * @param {object} coordinator
 * @param {string} token
 * @returns {{ quarantinedAt: number, reason: string } | null}
 */
function getQuarantineDetails(coordinator, token) {
    const hash = coordinator.hashToken(token);
    return coordinator.tokenStates.get(hash)?.quarantine || null;
}

module.exports = {
    registerSubsystem,
    unregisterSubsystem,
    quarantineToken,
    releaseQuarantine,
    isQuarantined,
    getQuarantineDetails,
    getQuarantineGeneration
};
