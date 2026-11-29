'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const tokenCoordinator = require('../tokens/tokenCoordinator');

test.beforeEach(() => {
    tokenCoordinator.reset();
});

test('tokenCoordinator correctly hashes tokens', () => {
    const raw = 'test-token-12345';
    const hash1 = tokenCoordinator.hashToken(raw);
    const hash2 = tokenCoordinator.hashToken(raw);
    assert.equal(hash1, hash2);
    assert.match(hash1, /^[0-9a-f]{64}$/);

    // Recognizes precomputed hash
    assert.equal(tokenCoordinator.hashToken(hash1), hash1);
});

test('voice activity registration, querying, and unregistration lifecycle', () => {
    const token = 'token-voice-test';
    assert.equal(tokenCoordinator.isVoiceActive(token), false);
    assert.equal(tokenCoordinator.getVoiceActivity(token), null);

    tokenCoordinator.registerVoiceActivity(token, {
        guildId: 'guild-100',
        channelId: 'channel-200',
        sessionId: 'sess-300'
    });

    assert.equal(tokenCoordinator.isVoiceActive(token), true);
    const act = tokenCoordinator.getVoiceActivity(token);
    assert.equal(act.guildId, 'guild-100');
    assert.equal(act.channelId, 'channel-200');
    assert.equal(act.sessionId, 'sess-300');

    tokenCoordinator.unregisterVoiceActivity(token);
    assert.equal(tokenCoordinator.isVoiceActive(token), false);
    assert.equal(tokenCoordinator.getVoiceActivity(token), null);
});

test('quest start, end, and active status tracking', () => {
    const token = 'token-quest-test';
    assert.equal(tokenCoordinator.isQuestActive(token), false);
    assert.equal(tokenCoordinator.shouldDebounceVoiceHealthCheck(token), false);

    tokenCoordinator.notifyQuestStart(token, { questId: 'q-456', mode: 'oneshot' });
    assert.equal(tokenCoordinator.isQuestActive(token), true);
    assert.equal(tokenCoordinator.shouldDebounceVoiceHealthCheck(token), true);

    tokenCoordinator.notifyQuestEnd(token);
    assert.equal(tokenCoordinator.isQuestActive(token), false);
    assert.equal(tokenCoordinator.shouldDebounceVoiceHealthCheck(token), false);
});

test('getSafeQuestHeartbeatPayload prioritizes applicationId when present', () => {
    const token = 'token-heartbeat-app';
    const quest = {
        id: 'q-app-1',
        applicationId: 'app-999'
    };
    const payload = tokenCoordinator.getSafeQuestHeartbeatPayload(token, quest, false);
    assert.deepEqual(payload, { application_id: 'app-999', terminal: false });
});

test('getSafeQuestHeartbeatPayload uses guild voice stream key when account is in voice', () => {
    const token = 'token-voice-concurrent';
    tokenCoordinator.registerVoiceActivity(token, {
        guildId: '1530554002708631572',
        channelId: '1530554002708631575',
        sessionId: 'sess-active'
    });

    const questWithoutAppId = {
        id: 'q-game-fallback',
        applicationId: null
    };

    const payload = tokenCoordinator.getSafeQuestHeartbeatPayload(token, questWithoutAppId, false);
    // MUST NOT use call: stream key because that drops the user from guild voice!
    assert.equal(payload.stream_key.startsWith('call:'), false);
    assert.equal(payload.stream_key, 'guild:1530554002708631572:1530554002708631575');
    assert.equal(payload.terminal, false);
});

test('getSafeQuestHeartbeatPayload falls back to call stream only when not in voice', () => {
    const token = 'token-no-voice';
    const questWithoutAppId = {
        id: 'q-game-standalone',
        applicationId: null
    };

    const payload = tokenCoordinator.getSafeQuestHeartbeatPayload(token, questWithoutAppId, true);
    assert.equal(payload.stream_key, 'call:q-game-standalone:1');
    assert.equal(payload.terminal, true);
});

test('withTokenLock serializes operations on the same token in FIFO order', async () => {
    const token = 'token-lock-test';
    const executionOrder = [];

    const p1 = tokenCoordinator.withTokenLock(token, async () => {
        await new Promise((r) => setTimeout(r, 20));
        executionOrder.push(1);
    });

    const p2 = tokenCoordinator.withTokenLock(token, async () => {
        executionOrder.push(2);
    });

    const p3 = tokenCoordinator.withTokenLock(token, async () => {
        executionOrder.push(3);
    });

    await Promise.all([p1, p2, p3]);
    assert.deepEqual(executionOrder, [1, 2, 3]);
});

test('executeWithToken executes successfully and tracks token activity', async () => {
    const token = 'token-exec-success';
    let executed = false;

    const res = await tokenCoordinator.executeWithToken(token, 'testSubsystem', async () => {
        executed = true;
        return { ok: true, data: 42 };
    });

    assert.equal(executed, true);
    assert.deepEqual(res, { ok: true, data: 42 });
    assert.equal(tokenCoordinator.isQuarantined(token), false);
});

test('executeWithToken catches HTTP 401, auto-quarantines token, and triggers subsystem hooks', async () => {
    const token = 'token-exec-401';
    let hookTriggered = false;
    let hookTokenHash = null;
    let hookReason = null;

    tokenCoordinator.registerSubsystem({
        name: 'mockVoice',
        onTokenQuarantined: (hash, reason) => {
            hookTriggered = true;
            hookTokenHash = hash;
            hookReason = reason;
        }
    });

    await assert.rejects(async () => {
        await tokenCoordinator.executeWithToken(token, 'mockVoice', async () => {
            const err = new Error('401 Unauthorized: Invalid Token');
            err.status = 401;
            throw err;
        });
    }, /401/);

    assert.equal(tokenCoordinator.isQuarantined(token), true);
    assert.equal(hookTriggered, true);
    assert.equal(hookTokenHash, tokenCoordinator.hashToken(token));
    assert.match(hookReason, /401/);

    // Subsequent call must be blocked immediately by quarantine guard
    await assert.rejects(async () => {
        await tokenCoordinator.executeWithToken(token, 'anotherSubsystem', async () => {
            return 'should-not-run';
        });
    }, (err) => err.code === 'TOKEN_QUARANTINED');

    // Releasing quarantine allows execution again
    tokenCoordinator.releaseQuarantine(token);
    assert.equal(tokenCoordinator.isQuarantined(token), false);

    const afterRelease = await tokenCoordinator.executeWithToken(token, 'anotherSubsystem', async () => {
        return 'now-it-runs';
    });
    assert.equal(afterRelease, 'now-it-runs');
});

test('token profile cache stores, retrieves, and handles TTL expiration and manual clearing', async () => {
    const token = 'token-profile-cache';
    const profile = { id: '123456789', username: 'TestUser', nitro: 'Nitro Basic' };

    // Initially not cached
    assert.equal(tokenCoordinator.getCachedTokenProfile(token), null);

    // Cache with normal TTL
    tokenCoordinator.cacheTokenProfile(token, profile, 60000);
    assert.deepEqual(tokenCoordinator.getCachedTokenProfile(token), profile);

    // Manual single token clear
    tokenCoordinator.clearTokenProfileCache(token);
    assert.equal(tokenCoordinator.getCachedTokenProfile(token), null);

    // Cache with expired TTL
    tokenCoordinator.cacheTokenProfile(token, profile, -100);
    assert.equal(tokenCoordinator.getCachedTokenProfile(token), null);
});

test('getStatusSummary aggregates active tokens, voice, quest, and quarantine metrics', () => {
    const tokenVoice = 'token-summary-voice';
    const tokenQuest = 'token-summary-quest';
    const tokenDead = 'token-summary-dead';

    tokenCoordinator.registerVoiceActivity(tokenVoice, {
        guildId: 'g1',
        channelId: 'c1',
        sessionId: 's1'
    });

    tokenCoordinator.notifyQuestStart(tokenQuest, { questId: 'quest-99' });
    tokenCoordinator.quarantineToken(tokenDead, 'Expired token');

    const summary = tokenCoordinator.getStatusSummary();
    assert.equal(summary.activeTokens, 3);
    assert.equal(summary.voiceSessionsCount, 1);
    assert.equal(summary.questSessionsCount, 1);
    assert.equal(summary.quarantinedCount, 1);
    assert.equal(summary.quarantinedTokens[0].reason, 'Expired token');
});

test('rate limiter allows burst within capacity without delay', async () => {
    const token = 'token-burst-test';
    const start = Date.now();

    // Fire 3 immediate requests (within capacity of 4)
    await Promise.all([
        tokenCoordinator.executeWithToken(token, 'sub1', async () => 1),
        tokenCoordinator.executeWithToken(token, 'sub2', async () => 2),
        tokenCoordinator.executeWithToken(token, 'sub3', async () => 3)
    ]);

    const elapsed = Date.now() - start;
    // Burst should complete in under 50ms without waiting for refill
    assert.ok(elapsed < 100, `Burst took too long: ${elapsed}ms`);
});

test('Dynamic Activity Registry supports arbitrary subsystems concurrently', () => {
    const token = 'token-dyn-subsystem';
    assert.equal(tokenCoordinator.hasActivity(token, 'customSync'), false);
    assert.equal(tokenCoordinator.hasActivity(token, 'profileSync'), false);

    tokenCoordinator.acquireActivity(token, 'customSync', { syncId: 's-123' });
    tokenCoordinator.acquireActivity(token, 'profileSync', { interval: 60 });

    assert.equal(tokenCoordinator.hasActivity(token, 'customSync'), true);
    assert.equal(tokenCoordinator.hasActivity(token, 'profileSync'), true);

    const acts = tokenCoordinator.getActivities(token);
    assert.equal(acts.length, 2);
    const subNames = acts.map(a => a.subsystem);
    assert.ok(subNames.includes('customSync'));
    assert.ok(subNames.includes('profileSync'));

    tokenCoordinator.releaseActivity(token, 'customSync');
    assert.equal(tokenCoordinator.hasActivity(token, 'customSync'), false);
    assert.equal(tokenCoordinator.hasActivity(token, 'profileSync'), true);

    tokenCoordinator.releaseActivity(token, 'profileSync');
    assert.equal(tokenCoordinator.hasActivity(token, 'profileSync'), false);
});

test('Event Bus emits token lifecycle events', async () => {
    const token = 'token-eventbus-test';
    const eventsCaught = [];

    tokenCoordinator.on('token:activity_start', (e) => eventsCaught.push({ type: 'start', sub: e.subsystem }));
    tokenCoordinator.on('token:activity_end', (e) => eventsCaught.push({ type: 'end', sub: e.subsystem }));
    tokenCoordinator.on('token:quarantined', (e) => eventsCaught.push({ type: 'quarantine', reason: e.reason }));
    tokenCoordinator.on('token:released', () => eventsCaught.push({ type: 'released' }));

    tokenCoordinator.acquireActivity(token, 'customWorker', { foo: 'bar' });
    tokenCoordinator.releaseActivity(token, 'customWorker');
    tokenCoordinator.quarantineToken(token, 'Testing event bus');
    tokenCoordinator.releaseQuarantine(token);

    assert.deepEqual(eventsCaught.map(e => e.type), ['start', 'end', 'quarantine', 'released']);
});

test('429 rate limit backoff pauses token and automatically retries smoothly', async () => {
    const token = 'token-429-test';
    let attempts = 0;

    const result = await tokenCoordinator.executeWithToken(token, 'testSub', async () => {
        attempts++;
        if (attempts === 1) {
            const err = new Error('429 Too Many Requests');
            err.status = 429;
            err.retry_after = 0.1; // 100ms
            throw err;
        }
        return 'success-after-429';
    });

    assert.equal(attempts, 2);
    assert.equal(result, 'success-after-429');
});

test('runTask executes operation with automatic activity lifecycle and timeout protection', async () => {
    const token = 'token-runtask-test';
    let activitySeenDuringRun = false;

    const result = await tokenCoordinator.runTask(token, { subsystem: 'futurePlugin', timeoutMs: 1000 }, async () => {
        activitySeenDuringRun = tokenCoordinator.hasActivity(token, 'futurePlugin');
        return 'plugin-output';
    });

    assert.equal(result, 'plugin-output');
    assert.equal(activitySeenDuringRun, true);
    assert.equal(tokenCoordinator.hasActivity(token, 'futurePlugin'), false);
});

test('quarantine alert is throttled within cooldown window', () => {
    const token = 'token-throttle-alert';
    const originalCooldown = tokenCoordinator.alertCooldownMs;
    tokenCoordinator.alertCooldownMs = 10000; // 10s cooldown

    try {
        const hash = tokenCoordinator.hashToken(token);
        tokenCoordinator.quarantineToken(token, 'First alert');
        const firstTime = tokenCoordinator.alertHistory.get(hash);
        assert.ok(firstTime > 0);

        // Immediate second quarantine call should be throttled (alertHistory timestamp unchanged)
        tokenCoordinator.quarantineToken(token, 'Second alert');
        const secondTime = tokenCoordinator.alertHistory.get(hash);
        assert.equal(secondTime, firstTime);
    } finally {
        tokenCoordinator.alertCooldownMs = originalCooldown;
    }
});

test('tokenType management and formatAuthHeader support both User and Bot tokens', () => {
    const userToken = 'user-token-example-123';
    const botToken = 'bot-token-example-456';

    // Defaults to 'unknown' before being set
    assert.equal(tokenCoordinator.getTokenType(userToken), 'unknown');
    assert.equal(tokenCoordinator.formatAuthHeader(userToken), userToken);

    // Set as user token
    tokenCoordinator.setTokenType(userToken, 'user');
    assert.equal(tokenCoordinator.getTokenType(userToken), 'user');
    assert.equal(tokenCoordinator.formatAuthHeader(userToken), userToken);

    // Set as bot token
    tokenCoordinator.setTokenType(botToken, 'bot');
    assert.equal(tokenCoordinator.getTokenType(botToken), 'bot');
    assert.equal(tokenCoordinator.formatAuthHeader(botToken), `Bot ${botToken}`);

    // If bot token already has 'Bot ' prefix, formatAuthHeader does not double-prefix
    assert.equal(tokenCoordinator.formatAuthHeader(`Bot ${botToken}`), `Bot ${botToken}`);

    // Explicit override in formatAuthHeader
    assert.equal(tokenCoordinator.formatAuthHeader(userToken, 'bot'), `Bot ${userToken}`);
    assert.equal(tokenCoordinator.formatAuthHeader(botToken, 'user'), botToken);
});

test('cacheTokenProfile sets tokenType to bot when profile.isBot is true', () => {
    const token = 'bot-cache-token-789';
    tokenCoordinator.cacheTokenProfile(token, {
        id: '123456789012345678',
        username: 'CoolBot',
        isBot: true,
        category: 'bot'
    });

    assert.equal(tokenCoordinator.getTokenType(token), 'bot');
    const profile = tokenCoordinator.getCachedTokenProfile(token);
    assert.ok(profile);
    assert.equal(profile.isBot, true);
    assert.equal(profile.tokenType, 'bot');
});

test('executeWithToken allows bypassQuarantine when probing tokens', async () => {
    const token = 'quarantined-token-probe';
    tokenCoordinator.quarantineToken(token, 'Pre-existing 401 error');

    assert.equal(tokenCoordinator.isQuarantined(token), true);

    // Default call throws TOKEN_QUARANTINED
    await assert.rejects(
        () => tokenCoordinator.executeWithToken(token, 'testSub', async () => 'ok'),
        /TOKEN_QUARANTINED/
    );

    // bypassQuarantine: true allows probe to execute
    const probeResult = await tokenCoordinator.executeWithToken(token, 'testSub', async () => 'probe-success', {
        bypassQuarantine: true
    });
    assert.equal(probeResult, 'probe-success');
});

test('withTokenLock does not chain-poison or crash subsequent operations when a previous operation rejects', async () => {
    const token = 'token-lock-poison-prevention';

    // First operation fails
    await assert.rejects(
        () => tokenCoordinator.withTokenLock(token, async () => {
            throw new Error('Simulated lock failure');
        }),
        /Simulated lock failure/
    );

    // Second operation should still acquire lock and succeed cleanly
    const result = await tokenCoordinator.withTokenLock(token, async () => {
        return 'recovered-lock';
    });
    assert.equal(result, 'recovered-lock');
});

test('_acquireRateLimitSlot rejects immediately when signal is already aborted', async () => {
    const token = 'token-abort-signal-test';
    const hash = tokenCoordinator.hashToken(token);
    const controller = new AbortController();
    controller.abort(new Error('User aborted slot'));

    await assert.rejects(
        () => tokenCoordinator._acquireRateLimitSlot(hash, { signal: controller.signal }),
        /User aborted slot/
    );
});

test('reset clears remembered rawTokens so resolveRawToken returns only the hash', () => {
    const rawToken = 'MTIzNDU2Nzg5MDEyMzQ1Njc4.Gabcde.fghijklmnopqrstuvwxyz12345';
    const hash = tokenCoordinator.hashToken(rawToken);
    tokenCoordinator.rememberToken(rawToken);
    assert.equal(tokenCoordinator.resolveRawToken(hash), rawToken);

    tokenCoordinator.reset();
    assert.equal(tokenCoordinator.resolveRawToken(hash), hash);
});

test('releaseQuarantine live probe never restores profileCache after re-quarantine', async () => {
    const { fetchTokenProfileLive } = require('../tokens/coordinator/tokenProfileHelper');
    assert.equal(typeof fetchTokenProfileLive, 'function');

    const rawToken = 'MTIzNDU2Nzg5MDEyMzQ1Njc4.Gabcde.reQuarantineRaceToken12345';
    const hash = tokenCoordinator.hashToken(rawToken);
    const originalEnv = process.env.NODE_TEST_CONTEXT;
    const originalFetch = global.fetch;

    let resolveFetch;
    global.fetch = () => new Promise(resolve => {
        resolveFetch = resolve;
    });

    try {
        delete process.env.NODE_TEST_CONTEXT;
        const origNodeEnv = process.env.NODE_ENV;
        process.env.NODE_ENV = 'production';
        try {
            tokenCoordinator.quarantineToken(rawToken, 'Initial 401');
            assert.equal(tokenCoordinator.releaseQuarantine(rawToken), true);
            await Promise.resolve();

            // Re-quarantine before async live probe completes
            tokenCoordinator.quarantineToken(rawToken, 'Re-quarantined during probe');

            resolveFetch({
                ok: true,
                status: 200,
                json: async () => ({ id: '999888777666555444', username: 'RaceUser', premium_type: 0 })
            });
            await new Promise(resolve => setTimeout(resolve, 25));

            assert.equal(tokenCoordinator.isQuarantined(rawToken), true);
            assert.equal(tokenCoordinator.getCachedTokenProfile(rawToken), null);
            assert.equal(tokenCoordinator.getCachedTokenProfile(hash), null);
        } finally {
            if (originalEnv === undefined) delete process.env.NODE_TEST_CONTEXT;
            else process.env.NODE_TEST_CONTEXT = originalEnv;
            if (origNodeEnv === undefined) delete process.env.NODE_ENV;
            else process.env.NODE_ENV = origNodeEnv;
        }
    } finally {
        global.fetch = originalFetch;
    }
});

test('fetchTokenProfileLive keeps abort deadline active while reading response body', async () => {
    const { fetchTokenProfileLive } = require('../tokens/coordinator/tokenProfileHelper');
    const rawToken = 'MTIzNDU2Nzg5MDEyMzQ1Njc4.Gabcde.slowBodyTimeoutToken12345';
    const originalFetch = global.fetch;
    const originalSetTimeout = global.setTimeout;

    global.setTimeout = (fn, ms, ...args) => originalSetTimeout(fn, ms === 5000 ? 30 : ms, ...args);
    global.fetch = async (_url, opts) => ({
        ok: true,
        status: 200,
        json: () => new Promise((_resolve, reject) => {
            if (opts?.signal?.aborted) {
                reject(new Error('Aborted'));
                return;
            }
            opts?.signal?.addEventListener('abort', () => reject(new Error('Body read aborted')), { once: true });
        })
    });

    try {
        const profile = await fetchTokenProfileLive(rawToken);
        assert.equal(profile, null);
    } finally {
        global.setTimeout = originalSetTimeout;
        global.fetch = originalFetch;
    }
});

test('tokenProfileHelper handles bot fallback, Nitro categories, avatar URLs, and account fields', async () => {
    const {
        fetchTokenProfileLive,
        resolveDiscordUserAvatarUrl,
        buildTokenAccountFields
    } = require('../tokens/coordinator/tokenProfileHelper');
    const originalFetch = global.fetch;

    assert.equal(await fetchTokenProfileLive('invalid'), null);
    assert.equal(resolveDiscordUserAvatarUrl(null), null);
    assert.equal(
        resolveDiscordUserAvatarUrl({ id: '123456789012345678', avatar: 'a_animated' }),
        'https://cdn.discordapp.com/avatars/123456789012345678/a_animated.gif?size=256'
    );
    assert.equal(
        resolveDiscordUserAvatarUrl({ id: '123456789012345678', avatar: 'static_hash' }),
        'https://cdn.discordapp.com/avatars/123456789012345678/static_hash.png?size=256'
    );
    assert.equal(
        resolveDiscordUserAvatarUrl({ id: 'not-a-bigint' }),
        'https://cdn.discordapp.com/embed/avatars/0.png'
    );

    const hashOnly = 'a'.repeat(64);
    const hashFields = buildTokenAccountFields(hashOnly, null, [
        { name: 'Note', value: 'kept', inline: true },
        { name: 'Empty', value: '' }
    ]);
    assert.equal(hashFields.length, 2);
    assert.match(hashFields[0].name, /Token Hash/);
    assert.equal(hashFields[1].name, 'Note');

    try {
        // 1. 401 on User endpoint -> falls back to Bot token
        global.fetch = async (_url, opts) => {
            const auth = opts?.headers?.Authorization || '';
            if (auth.startsWith('Bot ')) {
                return { ok: true, status: 200, json: async () => ({ id: '555', username: 'BotAcc', bot: true }) };
            }
            return { ok: false, status: 401 };
        };
        const botProfile = await fetchTokenProfileLive('MTIzNDU2Nzg5MDEyMzQ1Njc4.Gabcde.botFallbackToken1234567');
        assert.equal(botProfile.isBot, true);
        assert.equal(botProfile.nitroPlan, 'Bot Account');
        assert.equal(botProfile.category, 'bot');

        // 2. Nitro Classic (1), Boost (2), Basic (3), and non-401 error
        for (const [premiumType, expectedPlan, expectedCategory] of [
            [1, 'Nitro Classic', 'nitro'],
            [2, 'Nitro (Boost)', 'boost'],
            [3, 'Nitro Basic', 'nitro']
        ]) {
            global.fetch = async () => ({
                ok: true,
                status: 200,
                json: async () => ({ id: '777', username: 'NitroAcc', premium_type: premiumType })
            });
            const p = await fetchTokenProfileLive('MTIzNDU2Nzg5MDEyMzQ1Njc4.Gabcde.nitroCheckToken12345678');
            assert.equal(p.nitroPlan, expectedPlan);
            assert.equal(p.category, expectedCategory);
        }

        global.fetch = async () => ({ ok: false, status: 403 });
        assert.equal(await fetchTokenProfileLive('MTIzNDU2Nzg5MDEyMzQ1Njc4.Gabcde.forbiddenToken123456789'), null);

        global.fetch = async () => { throw new Error('network down'); };
        assert.equal(await fetchTokenProfileLive('MTIzNDU2Nzg5MDEyMzQ1Njc4.Gabcde.networkErrorToken123456'), null);
    } finally {
        global.fetch = originalFetch;
    }
});

