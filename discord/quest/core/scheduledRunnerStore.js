'use strict';

const questRepositories = require('../../../database/repositories/quest');
const { encryptToken, decryptToken } = require('./tokenCrypto');

async function createScheduledRunner({
    ownerId,
    guildId = null,
    channelId,
    accountId,
    username = '',
    token,
    nextCheckAt = null
}) {
    const encrypted = encryptToken(token, ownerId, accountId);
    return questRepositories.getScheduledRunnerRepository().create({
        ownerId,
        guildId,
        channelId,
        accountId,
        username,
        token_ciphertext: encrypted.ciphertext,
        token_iv: encrypted.iv,
        token_tag: encrypted.tag,
        token_salt: encrypted.salt,
        mode: 'scheduled',
        enabled: true,
        nextCheckAt
    });
}

async function upsertScheduledRunner({
    ownerId,
    guildId = null,
    channelId,
    accountId,
    username = '',
    token,
    nextCheckAt = null
}) {
    const existing = await findScheduledRunner(ownerId, accountId);
    if (existing?._id) {
        const encrypted = encryptToken(token, ownerId, accountId);
        const updated = await updateScheduledRunner(String(existing._id), {
            guildId,
            channelId,
            username,
            token_ciphertext: encrypted.ciphertext,
            token_iv: encrypted.iv,
            token_tag: encrypted.tag,
            token_salt: encrypted.salt,
            mode: 'scheduled',
            enabled: true,
            lastError: null,
            nextCheckAt
        });
        if (!updated) {
            throw new Error('Failed to update existing scheduled runner');
        }
        return { record: updated, createdNew: false, previousRecord: existing };
    }
    const created = await createScheduledRunner({
        ownerId,
        guildId,
        channelId,
        accountId,
        username,
        token,
        nextCheckAt
    });
    return { record: created, createdNew: true, previousRecord: null };
}

async function getScheduledRunner(id) {
    return questRepositories.getScheduledRunnerRepository().findById(id);
}

async function findScheduledRunner(ownerId, accountId) {
    return questRepositories.getScheduledRunnerRepository().findOne({ ownerId, accountId });
}

async function findAnyScheduledRunner(accountId) {
    return questRepositories.getScheduledRunnerRepository().findOne({ accountId, enabled: true });
}

async function listScheduledRunners(ownerId = null) {
    const filter = { enabled: true };
    if (ownerId != null) filter.ownerId = ownerId;
    return questRepositories.getScheduledRunnerRepository().find(filter);
}

async function updateScheduledRunner(id, updates = {}) {
    return questRepositories.getScheduledRunnerRepository().updateById(id, updates);
}

async function restoreScheduledRunnerRecord(id, previousRecord) {
    if (!id || !previousRecord) return null;
    return updateScheduledRunner(id, {
        guildId: previousRecord.guildId ?? null,
        channelId: previousRecord.channelId,
        username: previousRecord.username ?? '',
        token_ciphertext: previousRecord.token_ciphertext,
        token_iv: previousRecord.token_iv,
        token_tag: previousRecord.token_tag,
        token_salt: previousRecord.token_salt,
        mode: previousRecord.mode || 'scheduled',
        enabled: previousRecord.enabled,
        lastError: previousRecord.lastError ?? null,
        nextCheckAt: previousRecord.nextCheckAt ?? null
    });
}

async function deleteScheduledRunner(id, ownerId = null) {
    return questRepositories.getScheduledRunnerRepository().deleteById(id, ownerId);
}

async function deleteAllScheduledRunners(ownerId) {
    return questRepositories.getScheduledRunnerRepository().deleteMany({ ownerId });
}

function decryptRunnerRecordToken(record) {
    if (!record) throw new Error('Scheduled runner record is required');
    return decryptToken({
        ciphertext: record.token_ciphertext,
        iv: record.token_iv,
        tag: record.token_tag,
        salt: record.token_salt
    }, record.ownerId, record.accountId);
}

module.exports = {
    createScheduledRunner,
    upsertScheduledRunner,
    getScheduledRunner,
    findScheduledRunner,
    findAnyScheduledRunner,
    listScheduledRunners,
    updateScheduledRunner,
    restoreScheduledRunnerRecord,
    deleteScheduledRunner,
    deleteAllScheduledRunners,
    decryptRunnerRecordToken
};
