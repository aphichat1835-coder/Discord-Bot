const crypto = require("node:crypto");

const registeredPayloadHashes = new WeakMap();

async function registerCommandsWithRetry({
    application,
    payload,
    delaysMs = [0],
    wait = null,
    skipIfUnchanged = false
}) {
    if (!application?.commands?.set) throw new Error("COMMAND_APPLICATION_UNAVAILABLE");
    const payloadHash = skipIfUnchanged
        ? crypto.createHash("sha256").update(JSON.stringify(payload || [])).digest("hex")
        : null;
    if (skipIfUnchanged && registeredPayloadHashes.get(application) === payloadHash) {
        return { ok: true, attempts: 0, skipped: true, error: null };
    }

    const sleep = wait || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    let lastError = null;
    let attempts = 0;
    for (const delayMs of delaysMs) {
        if (delayMs > 0) await sleep(delayMs);
        attempts++;
        try {
            await application.commands.set(payload);
            if (payloadHash) registeredPayloadHashes.set(application, payloadHash);
            return { ok: true, attempts, skipped: false, error: null };
        } catch (err) {
            lastError = err;
        }
    }
    return { ok: false, attempts, skipped: false, error: lastError };
}

module.exports = { registerCommandsWithRetry };
