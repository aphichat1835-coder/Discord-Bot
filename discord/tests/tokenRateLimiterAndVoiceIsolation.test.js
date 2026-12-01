'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const tokenCoordinator = require('../tokens/tokenCoordinator');

// Pre-warm lazy requires so subsequent backoff timing assertions are precise
try {
    tokenCoordinator.applyTokenBackoff('warmup-token', 10, { subsystem: 'warmup' });
} catch {}

test.beforeEach(() => {
    tokenCoordinator.reset();
});

// ══════════════════════════════════════════════════════════════════════════════
// PART A: TOKEN RATE LIMITER CONCURRENCY & RESERVATION TESTS
// ══════════════════════════════════════════════════════════════════════════════

test('Rate Limiter: concurrent requests exceeding initial capacity are paced correctly via queue', async () => {
    const token = 'token-rate-limit-concurrency';
    const totalRequests = 8;
    const completedTimestamps = [];

    // Capacity is 4, refill rate is 2 per second (1 token per 500ms)
    const promises = Array.from({ length: totalRequests }, (_, i) =>
        tokenCoordinator.executeWithToken(token, 'worker', async () => {
            completedTimestamps.push(Date.now());
            return i;
        }, { maxWaitMs: 10000 })
    );

    const results = await Promise.all(promises);
    assert.equal(results.length, totalRequests);

    // First 4 requests should execute almost immediately (burst)
    const burstCompleted = completedTimestamps.slice(0, 4);
    const burstDuration = burstCompleted[3] - burstCompleted[0];
    assert.ok(burstDuration < 150, `Initial burst duration was ${burstDuration}ms`);

    // The remaining 4 requests must wait for refill: at 2 tokens/sec, each takes ~500ms
    const totalDuration = completedTimestamps[completedTimestamps.length - 1] - completedTimestamps[0];
    assert.ok(totalDuration >= 1800, `Total duration for 8 requests was ${totalDuration}ms, expected >= 1800ms`);
});

test('Rate Limiter: concurrent requests when bucket is exhausted do not thunder-herd', async () => {
    const token = 'token-exhausted-herd';

    // Exhaust initial capacity
    for (let i = 0; i < 4; i++) {
        await tokenCoordinator.executeWithToken(token, 'drain', async () => 'drained');
    }

    // Now fire 4 concurrent requests when bucket is empty
    const startTime = Date.now();
    const timestamps = [];
    const promises = Array.from({ length: 4 }, (_, i) =>
        tokenCoordinator.executeWithToken(token, 'concurrentDrain', async () => {
            timestamps.push(Date.now() - startTime);
            return i;
        }, { maxWaitMs: 5000 })
    );

    await Promise.all(promises);
    assert.equal(timestamps.length, 4);

    // Each request must be paced by refill (refillRatePerSec = 2 => ~500ms between each)
    for (let i = 1; i < timestamps.length; i++) {
        const gap = timestamps[i] - timestamps[i - 1];
        assert.ok(gap >= 350, `Gap between request ${i - 1} and ${i} was only ${gap}ms, expected >= 350ms`);
    }
});

test('Rate Limiter: respects shared backoff across different subsystems using same token', async () => {
    const token = 'token-shared-backoff';

    const startTime = Date.now();
    // Apply 400ms backoff
    tokenCoordinator.applyTokenBackoff(token, 400, { subsystem: 'subsystemA', reason: '429_test' });

    let subBExecutedAt = 0;

    // Subsystem B attempts to execute on the same token
    await tokenCoordinator.executeWithToken(token, 'subsystemB', async () => {
        subBExecutedAt = Date.now();
        return 'done';
    }, { maxWaitMs: 3000 });

    const elapsed = subBExecutedAt - startTime;
    assert.ok(elapsed >= 350, `Subsystem B waited only ${elapsed}ms, expected to honor shared backoff >= 350ms`);
});

test('Rate Limiter: parses retry-after in various header and error formats', () => {
    // 1. HTTP header format string in seconds
    const err1 = { response: { headers: { get: (h) => h.toLowerCase() === 'retry-after' ? '1.5' : null } } };
    assert.equal(tokenCoordinator._parse429WaitMs(err1), 1600); // 1500 + 100

    // 2. Object headers with case insensitivity
    const err2 = { headers: { 'Retry-After': '2' } };
    assert.equal(tokenCoordinator._parse429WaitMs(err2), 2100);

    // 3. DiscordAPIError retryAfter in milliseconds
    const err3 = { retryAfter: 800 };
    assert.equal(tokenCoordinator._parse429WaitMs(err3), 900); // 800 + 100

    // 4. DiscordAPIError retry_after in seconds (< 100)
    const err4 = { retry_after: 3.5 };
    assert.equal(tokenCoordinator._parse429WaitMs(err4), 3600);

    // 5. Raw error payload retry_after
    const err5 = { rawError: { retry_after: 500 } }; // 500ms (> 100)
    assert.equal(tokenCoordinator._parse429WaitMs(err5), 600);

    // 6. Minimum bounded floor check
    const errMin = { retry_after: 0.05 }; // 50ms
    assert.ok(tokenCoordinator._parse429WaitMs(errMin) >= 300);
});

test('Rate Limiter: timeout rejects gracefully without corrupting subsequent queue items', async () => {
    const token = 'token-timeout-queue';

    // Drain capacity
    for (let i = 0; i < 4; i++) {
        await tokenCoordinator.executeWithToken(token, 'drain', async () => 'ok');
    }

    // Queue item 1 with short maxWaitMs (100ms) - should timeout because refill takes 500ms
    const timeoutPromise = tokenCoordinator.executeWithToken(token, 'timedOutTask', async () => 'never', { maxWaitMs: 100 });

    await assert.rejects(
        () => timeoutPromise,
        (err) => err.code === 'RATE_LIMIT_TIMEOUT'
    );

    // Queue item 2 with sufficient maxWaitMs (3000ms) - should still succeed when refilled!
    const successResult = await tokenCoordinator.executeWithToken(token, 'patientTask', async () => 'success', { maxWaitMs: 3000 });
    assert.equal(successResult, 'success');
});

test('Rate Limiter: priority CRITICAL is scheduled ahead of NORMAL in the queue without unlimited bypass', async () => {
    const token = 'token-priority-order';

    // Drain capacity
    for (let i = 0; i < 4; i++) {
        await tokenCoordinator.executeWithToken(token, 'drain', async () => 'ok');
    }

    const executionOrder = [];

    // Enqueue 2 NORMAL tasks
    const p1 = tokenCoordinator.executeWithToken(token, 'normalTask1', async () => {
        executionOrder.push('normal-1');
    }, { priority: 'NORMAL', maxWaitMs: 5000 });

    const p2 = tokenCoordinator.executeWithToken(token, 'normalTask2', async () => {
        executionOrder.push('normal-2');
    }, { priority: 'NORMAL', maxWaitMs: 5000 });

    // Enqueue CRITICAL task right after
    const pCrit = tokenCoordinator.executeWithToken(token, 'criticalVoiceKeepalive', async () => {
        executionOrder.push('critical-voice');
    }, { priority: 'CRITICAL', maxWaitMs: 5000 });

    await Promise.all([p1, p2, pCrit]);

    // Critical task jumps ahead of normal tasks waiting in the queue
    assert.deepEqual(executionOrder, ['critical-voice', 'normal-1', 'normal-2']);
});

test('Rate Limiter: different tokens do not block or serialize each other', async () => {
    const tokenA = 'token-independent-A';
    const tokenB = 'token-independent-B';

    // Drain token A
    for (let i = 0; i < 4; i++) {
        await tokenCoordinator.executeWithToken(tokenA, 'drainA', async () => 'ok');
    }

    const start = Date.now();
    // Token B has fresh capacity and should execute immediately without waiting for Token A
    const resB = await tokenCoordinator.executeWithToken(tokenB, 'taskB', async () => 'immediate-b');
    const elapsedB = Date.now() - start;

    assert.equal(resB, 'immediate-b');
    assert.ok(elapsedB < 100, `Token B took ${elapsedB}ms, expected immediate execution`);
});

test('runTask: timeout aborts controller and does not prematurely wipe ongoing activity state', async () => {
    const token = 'token-runtask-abort';
    let receivedSignal = null;

    const timeoutPromise = tokenCoordinator.runTask(token, { subsystem: 'longTask', timeoutMs: 150 }, async ({ signal }) => {
        receivedSignal = signal;
        await new Promise((resolve) => setTimeout(resolve, 500));
        return 'late-result';
    });

    await assert.rejects(
        () => timeoutPromise,
        (err) => err.code === 'TASK_TIMEOUT'
    );

    // Verify AbortSignal was triggered
    assert.ok(receivedSignal);
    assert.equal(receivedSignal.aborted, true);

    // While the background promise is still sleeping, activity remains active
    assert.equal(tokenCoordinator.hasActivity(token, 'longTask'), true);

    // After background task finishes, activity is cleanly released
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(tokenCoordinator.hasActivity(token, 'longTask'), false);
});

// ══════════════════════════════════════════════════════════════════════════════
// PART B: VOICE STATE SESSION ISOLATION TESTS
// ══════════════════════════════════════════════════════════════════════════════

test('Voice State: Case A - Two sessions sharing same token preserve isolation when one closes', () => {
    const token = 'token-shared-sessions';

    tokenCoordinator.registerVoiceActivity(token, {
        guildId: 'guild-alpha',
        channelId: 'channel-alpha',
        sessionId: 'session-alpha-1'
    });

    tokenCoordinator.registerVoiceActivity(token, {
        guildId: 'guild-beta',
        channelId: 'channel-beta',
        sessionId: 'session-beta-2'
    });

    assert.equal(tokenCoordinator.isVoiceActive(token), true);
    assert.equal(tokenCoordinator.isVoiceActive(token, 'session-alpha-1'), true);
    assert.equal(tokenCoordinator.isVoiceActive(token, 'session-beta-2'), true);

    // Close session Alpha only
    tokenCoordinator.unregisterVoiceActivity(token, { sessionId: 'session-alpha-1' });

    // Session Alpha is gone, but Session Beta MUST still be active
    assert.equal(tokenCoordinator.isVoiceActive(token, 'session-alpha-1'), false);
    assert.equal(tokenCoordinator.isVoiceActive(token, 'session-beta-2'), true);
    assert.equal(tokenCoordinator.isVoiceActive(token), true);

    const activeVoice = tokenCoordinator.getVoiceActivity(token);
    assert.ok(activeVoice);
    assert.equal(activeVoice.sessionId, 'session-beta-2');
    assert.equal(activeVoice.guildId, 'guild-beta');
});

test('Voice State: Case B - Delayed Destroyed event from old session does not wipe new session', () => {
    const token = 'token-delayed-destroy';

    // Step 1: Session A is active
    tokenCoordinator.registerVoiceActivity(token, {
        guildId: 'guild-1',
        channelId: 'channel-1',
        sessionId: 'session-old-A'
    });

    // Step 2: Session B joins (e.g. reconnect or second server)
    tokenCoordinator.registerVoiceActivity(token, {
        guildId: 'guild-2',
        channelId: 'channel-2',
        sessionId: 'session-new-B'
    });

    // Step 3: Delayed Destroyed event for Session A arrives late
    tokenCoordinator.unregisterVoiceActivity(token, { sessionId: 'session-old-A' });

    // Session B must NOT be wiped
    assert.equal(tokenCoordinator.isVoiceActive(token, 'session-new-B'), true);
    assert.equal(tokenCoordinator.isVoiceActive(token), true);
    assert.equal(tokenCoordinator.getVoiceActivity(token)?.sessionId, 'session-new-B');
});

test('Voice State: Case C - Idempotent repeated cleanup has no side effect on other sessions', () => {
    const token = 'token-repeated-cleanup';

    tokenCoordinator.registerVoiceActivity(token, {
        guildId: 'guild-stay',
        channelId: 'channel-stay',
        sessionId: 'session-stay'
    });

    // Repeated unregister calls for non-existent or already dead session
    tokenCoordinator.unregisterVoiceActivity(token, { sessionId: 'session-dead' });
    tokenCoordinator.unregisterVoiceActivity(token, { sessionId: 'session-dead' });
    tokenCoordinator.unregisterVoiceActivity(token, 'session-dead');

    // Remaining session must be completely unharmed
    assert.equal(tokenCoordinator.isVoiceActive(token, 'session-stay'), true);
    assert.equal(tokenCoordinator.getVoiceActivity(token)?.sessionId, 'session-stay');
});

test('Voice State: Case D - Safe Quest Heartbeat matches specific guild or falls back safely when ambiguous', () => {
    const token = 'token-quest-multisession';

    tokenCoordinator.registerVoiceActivity(token, {
        guildId: 'guild-111',
        channelId: 'channel-111',
        sessionId: 'session-111'
    });

    tokenCoordinator.registerVoiceActivity(token, {
        guildId: 'guild-222',
        channelId: 'channel-222',
        sessionId: 'session-222'
    });

    // Subcase 1: Quest specifies guildId matching guild-111 -> should pick guild-111
    const questWithGuild = { id: 'q-specific', guildId: 'guild-111' };
    const payload1 = tokenCoordinator.getSafeQuestHeartbeatPayload(token, questWithGuild);
    assert.equal(payload1.stream_key, 'guild:guild-111:channel-111');

    // Subcase 2: Quest has no guildId and 2 sessions active -> ambiguous, fallback to call stream to prevent voice drop
    const questAmbiguous = { id: 'q-ambig' };
    const payload2 = tokenCoordinator.getSafeQuestHeartbeatPayload(token, questAmbiguous);
    assert.equal(payload2.stream_key, 'call:q-ambig:1');

    // Subcase 3: After one session stops, single remaining session is unambiguously chosen
    tokenCoordinator.unregisterVoiceActivity(token, { sessionId: 'session-111' });
    const payload3 = tokenCoordinator.getSafeQuestHeartbeatPayload(token, questAmbiguous);
    assert.equal(payload3.stream_key, 'guild:guild-222:channel-222');
});

test('Voice State: Case E - Different tokens remain completely isolated', () => {
    const tokenA = 'token-user-A';
    const tokenB = 'token-user-B';

    tokenCoordinator.registerVoiceActivity(tokenA, {
        guildId: 'guild-A',
        channelId: 'channel-A',
        sessionId: 'session-A'
    });

    tokenCoordinator.registerVoiceActivity(tokenB, {
        guildId: 'guild-B',
        channelId: 'channel-B',
        sessionId: 'session-B'
    });

    // Unregister token A
    tokenCoordinator.unregisterVoiceActivity(tokenA, { sessionId: 'session-A' });

    assert.equal(tokenCoordinator.isVoiceActive(tokenA), false);
    assert.equal(tokenCoordinator.isVoiceActive(tokenB), true);
    assert.equal(tokenCoordinator.getVoiceActivity(tokenB)?.sessionId, 'session-B');
});

test('Rate Limiter: queue reservation aborts cleanly when AbortSignal is triggered while queued', async () => {
    const token = 'token-queue-abort-signal';

    // Drain initial capacity
    for (let i = 0; i < 4; i++) {
        await tokenCoordinator.executeWithToken(token, 'drain', async () => 'ok');
    }

    const controller = new AbortController();
    const abortReason = new Error('Custom abort reason');

    const queuedPromise = tokenCoordinator.executeWithToken(token, 'abortedQueuedTask', async () => 'should-not-run', {
        maxWaitMs: 5000,
        signal: controller.signal
    });

    // Abort while waiting in queue
    setTimeout(() => {
        controller.abort(abortReason);
    }, 50);

    await assert.rejects(
        () => queuedPromise,
        (err) => err === abortReason || err.message === 'Custom abort reason'
    );

    // Ensure queue is clean and next request can execute when refilled
    const nextResult = await tokenCoordinator.executeWithToken(token, 'subsequentTask', async () => 'next-ok', {
        maxWaitMs: 3000
    });
    assert.equal(nextResult, 'next-ok');
});

test('Rate Limiter: operation rejection does not break or poison subsequent queue requests', async () => {
    const token = 'token-operation-rejection';

    // Queue operation that fails
    const failingPromise = tokenCoordinator.executeWithToken(token, 'failingTask', async () => {
        throw new Error('INTERNAL_OPERATION_FAILURE');
    });

    await assert.rejects(
        () => failingPromise,
        (err) => err.message === 'INTERNAL_OPERATION_FAILURE'
    );

    // Subsequent operation must still execute cleanly
    const followUp = await tokenCoordinator.executeWithToken(token, 'followUpTask', async () => 'follow-up-success');
    assert.equal(followUp, 'follow-up-success');
});

test('Rate Limiter: repeated 429 after retry throws and keeps coordinator in consistent state', async () => {
    const token = 'token-repeated-429';

    const err429 = new Error('429 Too Many Requests');
    err429.status = 429;
    err429.retryAfter = 100; // 100ms

    let attemptCount = 0;
    const repeated429Promise = tokenCoordinator.executeWithToken(token, 'repeated429Task', async () => {
        attemptCount++;
        throw err429;
    }, { retryOn429: true, maxWaitMs: 5000 });

    await assert.rejects(
        () => repeated429Promise,
        (err) => err.status === 429
    );

    assert.equal(attemptCount, 2, 'Should have attempted initial try and 1 retry');

    // Wait until backoff expires (300ms + buffer)
    await new Promise((r) => setTimeout(r, 400));

    // Next normal request must succeed
    const res = await tokenCoordinator.executeWithToken(token, 'recoveryTask', async () => 'recovered');
    assert.equal(res, 'recovered');
});

test('Voice State: Case F - Reconnect session registration is not wiped by old connection destroyed event', () => {
    const token = 'token-reconnect-lifecycle';

    // Step 1: Initial connection
    tokenCoordinator.registerVoiceActivity(token, {
        guildId: 'guild-reconnect',
        channelId: 'channel-reconnect',
        sessionId: 'session-gen-1'
    });

    assert.equal(tokenCoordinator.isVoiceActive(token, 'session-gen-1'), true);

    // Step 2: Reconnection creates new connection / session
    tokenCoordinator.registerVoiceActivity(token, {
        guildId: 'guild-reconnect',
        channelId: 'channel-reconnect',
        sessionId: 'session-gen-2'
    });

    // Step 3: Old connection emits Destroyed
    tokenCoordinator.unregisterVoiceActivity(token, { sessionId: 'session-gen-1', guildId: 'guild-reconnect' });

    // Session 1 is gone, but Session 2 is preserved
    assert.equal(tokenCoordinator.isVoiceActive(token, 'session-gen-1'), false);
    assert.equal(tokenCoordinator.isVoiceActive(token, 'session-gen-2'), true);
    assert.equal(tokenCoordinator.isVoiceActive(token), true);
    assert.equal(tokenCoordinator.getVoiceActivity(token)?.sessionId, 'session-gen-2');
});

test('Rate Limiter: getTokenBackoffState reports active deadline and clears after expiry', async () => {
    const token = 'token-backoff-state-probe';
    assert.deepEqual(tokenCoordinator.getTokenBackoffState(token), { backoffUntil: 0, remainingMs: 0 });

    tokenCoordinator.applyTokenBackoff(token, 350, { subsystem: 'joinCampaign', reason: '429_rate_limit' });
    const active = tokenCoordinator.getTokenBackoffState(token);
    assert.ok(active.backoffUntil > Date.now());
    assert.ok(active.remainingMs > 100 && active.remainingMs <= 400);

    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(tokenCoordinator.getTokenBackoffState(token), { backoffUntil: 0, remainingMs: 0 });
});

test('DiscordAPI REST Coordination: loops until extended backoff expires and records 429 on final attempt', async () => {
    const https = require('node:https');
    const { EventEmitter } = require('node:events');
    const discordAPI = require('../verification/utils/discordAPI');
    const origHttpsRequest = https.request;
    const origBotToken = process.env.BOT_TOKEN;
    const origTokenManager = process.env.TOKEN_MANAGER;

    const testBotToken = 'bot-rest-coord-test-token';
    process.env.BOT_TOKEN = testBotToken;
    delete process.env.TOKEN_MANAGER;

    let reqSentAt = 0;
    let totalRequests = 0;
    const mockResponses = [];
    https.request = (_opts, cb) => {
        const req = new EventEmitter();
        req.write = () => {};
        req.destroy = () => {};
        req.end = () => {
            totalRequests += 1;
            reqSentAt = Date.now();
            const next = mockResponses.shift() || { statusCode: 204, headers: {}, body: '' };
            const res = new EventEmitter();
            res.statusCode = next.statusCode;
            res.headers = next.headers || {};
            process.nextTick(() => {
                if (typeof next.onDeliver === 'function') next.onDeliver(Date.now());
                cb(res);
                if (next.body) res.emit('data', Buffer.from(next.body));
                res.emit('end');
            });
        };
        return req;
    };

    try {
        // 1. Codex P2 + CodeRabbit #6: Extending backoff during wait forces _awaitCoordinatorBotBackoff to re-check & wait until deadline passes
        let extensionRan = false;
        let extendedBackoffUntil = 0;
        tokenCoordinator.applyTokenBackoff(testBotToken, 60, { subsystem: 'test', reason: 'initial_429' });
        setTimeout(() => {
            tokenCoordinator.applyTokenBackoff(testBotToken, 120, { subsystem: 'test', reason: 'extended_429' });
            extendedBackoffUntil = Number(tokenCoordinator.getTokenBackoffState(testBotToken)?.backoffUntil || 0);
            extensionRan = true;
        }, 25);

        mockResponses.push({ statusCode: 204, headers: {}, body: '' });
        const roleRes = await discordAPI.addRoleToMember('123456789012345678', '234567890123456789', '345678901234567890');
        assert.equal(roleRes.ok, true);
        assert.equal(extensionRan, true, 'Expected extended backoff timer to run before request completed');
        assert.ok(extendedBackoffUntil > 0, 'Expected extended backoffUntil deadline to be captured');
        assert.ok(reqSentAt >= extendedBackoffUntil, `Request sent at ${reqSentAt} before extended backoffUntil ${extendedBackoffUntil}`);

        tokenCoordinator.reset();

        // 2. CodeRabbit #7: Final-attempt 429 (callerManagedRetry => retries=1) still records backoff into TokenCoordinator
        mockResponses.push({
            statusCode: 429,
            headers: { 'retry-after': '0.5', 'x-ratelimit-scope': 'global' },
            body: JSON.stringify({ message: 'Too Many Requests', retry_after: 0.5, global: true })
        });
        const final429Res = await discordAPI.addMemberToGuild('123456789012345678', '234567890123456789', 'user_oauth', {
            callerManagedRetry: true
        });
        assert.equal(final429Res.status, 429);
        const stateAfterFinal429 = tokenCoordinator.getTokenBackoffState(testBotToken);
        assert.ok(stateAfterFinal429.remainingMs >= 300, `Expected final-attempt 429 backoff recorded, got ${stateAfterFinal429.remainingMs}ms`);

        tokenCoordinator.reset();

        // 3. Body-only 429 retry_after (no rate-limit headers) drives both coordinator backoff and HTTP retry delay
        let delivered429At = 0;
        mockResponses.push({
            statusCode: 429,
            headers: {},
            body: JSON.stringify({ message: 'Too Many Requests', retry_after: 0.45, global: true }),
            onDeliver: (ts) => { delivered429At = ts; }
        });
        mockResponses.push({ statusCode: 204, headers: {}, body: '' });
        let bodyRetryBackoffUntil = 0;
        const onRateLimited = (evt) => {
            if (evt.reason === '429_global_rate_limit') {
                bodyRetryBackoffUntil = Number(evt.backoffUntil || 0);
            }
        };
        tokenCoordinator.on('token:rate_limited', onRateLimited);
        try {
            const body429Res = await discordAPI.addRoleToMember('123456789012345678', '234567890123456789', '345678901234567890');
            assert.equal(body429Res.ok, true);
            assert.ok(delivered429At > 0, 'Expected mock 429 delivery timestamp');
            assert.ok(bodyRetryBackoffUntil > 0, 'Expected global body-only 429 backoff to be recorded in coordinator');
            assert.ok(bodyRetryBackoffUntil - delivered429At >= 450, `Expected >=450ms deadline after delivery, got ${bodyRetryBackoffUntil - delivered429At}ms`);
            assert.ok(reqSentAt >= bodyRetryBackoffUntil, `HTTP retry sent at ${reqSentAt} before body-only backoffUntil ${bodyRetryBackoffUntil}`);
        } finally {
            tokenCoordinator.off('token:rate_limited', onRateLimited);
        }

        tokenCoordinator.reset();

        // 4. addRoleToMember stops and rejects as non-retryable when bot token is quarantined before or during backoff sleep,
        //    while Bearer requests continue on their existing path
        totalRequests = 0;
        tokenCoordinator.applyTokenBackoff(testBotToken, 300, { subsystem: 'test', reason: 'pre_quarantine_429' });
        const quarantineTimer = setTimeout(() => {
            tokenCoordinator.quarantineToken(testBotToken, 'revoked_mid_backoff');
        }, 20);
        try {
            await assert.rejects(
                () => discordAPI.addRoleToMember('123456789012345678', '234567890123456789', '345678901234567890'),
                (err) => err?.code === 'bot_token_quarantined' && err?.retryable === false
            );
        } finally {
            clearTimeout(quarantineTimer);
        }
        assert.equal(totalRequests, 0, 'Quarantined bot token must never dispatch REST request');

        mockResponses.push({
            statusCode: 200,
            headers: {},
            body: JSON.stringify({ id: '999', username: 'bearer-ok' })
        });
        const bearerProfile = await discordAPI.getUserProfile('user_bearer_token');
        assert.equal(bearerProfile.id, '999');
        assert.equal(totalRequests, 1, 'Bearer requests must remain unaffected by bot token quarantine');

        tokenCoordinator.reset();

        // 5. parseRetryAfterMs precedence (Retry-After > body.retry_after > X-RateLimit-Reset-After), 5xx ignores X-RateLimit-Reset-After,
        //    and uncapped coordinator deadline (>5m)
        const { parseRetryAfterMs } = discordAPI._test;
        const makeHdrs = (map) => ({ get: (k) => map[String(k).toLowerCase()] || null });
        assert.equal(
            parseRetryAfterMs({ status: 429, headers: makeHdrs({ 'x-ratelimit-reset-after': '2' }) }, { retry_after: 30 }),
            30000,
            'body.retry_after must take precedence over x-ratelimit-reset-after on 429'
        );
        assert.equal(
            parseRetryAfterMs({ status: 429, headers: makeHdrs({ 'retry-after': '12', 'x-ratelimit-reset-after': '2' }) }, { retry_after: 30 }),
            12000,
            'Retry-After header must take precedence over body.retry_after'
        );
        assert.equal(
            parseRetryAfterMs({ status: 429, headers: makeHdrs({ 'x-ratelimit-reset-after': '4' }) }, {}),
            4000,
            'x-ratelimit-reset-after must still act as final fallback on 429'
        );
        assert.equal(
            parseRetryAfterMs({ status: 503, headers: makeHdrs({ 'x-ratelimit-reset-after': '120' }) }, {}),
            null,
            '5xx must ignore x-ratelimit-reset-after bucket reset header'
        );
        assert.equal(
            parseRetryAfterMs({ status: 503, headers: makeHdrs({ 'retry-after': '2', 'x-ratelimit-reset-after': '120' }) }, {}),
            2000,
            '5xx must still honor Retry-After header'
        );

        // 503 with x-ratelimit-reset-after: 120 and no Retry-After uses short retry fallback instead of waiting 120s
        const origSetTimeout = global.setTimeout;
        const origClearTimeout = global.clearTimeout;
        const origDateNow = Date.now;
        let fakeNow = Date.UTC(2026, 0, 1);
        let nextTimerId = 1;
        const pendingTimers = new Map();
        global.setTimeout = (fn, ms = 0, ...args) => {
            const id = nextTimerId++;
            pendingTimers.set(id, {
                id,
                fn,
                args,
                runAt: fakeNow + Math.max(0, Number(ms) || 0)
            });
            return { _id: id, unref() {} };
        };
        global.clearTimeout = (handle) => {
            if (handle && typeof handle === 'object' && handle._id != null) {
                pendingTimers.delete(handle._id);
                return;
            }
            pendingTimers.delete(handle);
        };
        Date.now = () => fakeNow;

        const flushAsync = async (ticks = 3) => {
            if (ticks <= 0) return;
            await new Promise((resolve) => origSetTimeout(resolve, 0));
            return flushAsync(ticks - 1);
        };
        const advanceClock = async (ms) => {
            const targetTime = fakeNow + ms;
            const step = async () => {
                let earliest = null;
                for (const entry of pendingTimers.values()) {
                    if (entry.runAt <= targetTime && (!earliest || entry.runAt < earliest.runAt)) {
                        earliest = entry;
                    }
                }
                if (!earliest) {
                    fakeNow = targetTime;
                    return;
                }
                pendingTimers.delete(earliest.id);
                fakeNow = earliest.runAt;
                earliest.fn(...earliest.args);
                await flushAsync(2);
                return step();
            };
            return step();
        };

        try {
            totalRequests = 0;
            let first503DeliveredAt = 0;
            mockResponses.push({
                statusCode: 503,
                headers: { 'x-ratelimit-reset-after': '120' },
                body: '',
                onDeliver: (ts) => { first503DeliveredAt = ts; }
            });
            mockResponses.push({ statusCode: 204, headers: {}, body: '' });

            const res503Promise = discordAPI.addRoleToMember('123456789012345678', '234567890123456789', '345678901234567890');
            await flushAsync(4);
            assert.equal(totalRequests, 1);
            assert.ok(first503DeliveredAt > 0);

            await advanceClock(249);
            assert.equal(totalRequests, 1, '503 retry must wait for the 250ms short fallback');

            await advanceClock(1);
            assert.equal(totalRequests, 2, '503 retry must dispatch at the 250ms fallback well before 120s reset');

            const res503 = await res503Promise;
            assert.equal(res503.ok, true);
            const elapsedMs = reqSentAt - first503DeliveredAt;
            assert.equal(elapsedMs, 250, `Expected exact 250ms short fallback, got ${elapsedMs}ms`);
            assert.ok(elapsedMs < 120000, '503 retry must occur well before the 120-second reset deadline');
        } finally {
            global.setTimeout = origSetTimeout;
            global.clearTimeout = origClearTimeout;
            Date.now = origDateNow;
            pendingTimers.clear();
        }

        let longDeliveredAt = 0;
        mockResponses.push({
            statusCode: 429,
            headers: { 'retry-after': '1337' },
            body: JSON.stringify({ message: 'Shared resource limit', retry_after: 1337 }),
            onDeliver: (ts) => { longDeliveredAt = ts; }
        });
        const long429Res = await discordAPI.addRoleToMember('123456789012345678', '234567890123456789', '345678901234567890');
        assert.equal(long429Res.ok, false);
        assert.equal(long429Res.status, 429);
        const longState = tokenCoordinator.getTokenBackoffState(testBotToken);
        assert.ok(longDeliveredAt > 0);
        assert.ok(longState.backoffUntil - longDeliveredAt >= 1337000, `Expected full >=1337000ms coordinator deadline, got ${longState.backoffUntil - longDeliveredAt}ms`);
    } finally {
        https.request = origHttpsRequest;
        tokenCoordinator.reset();
        if (origBotToken === undefined) delete process.env.BOT_TOKEN;
        else process.env.BOT_TOKEN = origBotToken;
        if (origTokenManager !== undefined) process.env.TOKEN_MANAGER = origTokenManager;
    }
});

