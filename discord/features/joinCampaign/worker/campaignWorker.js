"use strict";

const crypto = require("node:crypto");
const discordApi = require("../../../verification/utils/discordAPI");
const oauthTokenManager = require("../../../tokens/oauthTokenManager");
const defaultTokenCoordinator = require("../../../tokens/tokenCoordinator");
const { getJoinCampaignConfig } = require("../config");
const { sendBatchLog, sendFinalSummaryEmbed, sanitizeUserFacingError } = require("./batchLogger");
const { getMode } = require("../modes/modeRegistry");
const { streamCandidates } = require("../services/candidateQueryService");
const { buildPanelPayload } = require("../ui/panelBuilder");
const { countEligibleCandidates } = require("../services/candidateQueryService");
const { getLiveTargetMemberIds } = require("../services/preflightService");
const { sendWebhookEvent, getDiscordAvatarUrl, getDiscordGuildIconUrl } = require("../../../core/webhooks");
const { buildDiscordGuildUrl, buildDiscordChannelUrl, formatBlueLink } = require("../../../core/webhookFormatters");
const { determineFinalStatus, formatFinalStatusSummary } = require("./statusHelpers");
const {
    resolveBotToken,
    acquireCoordinatorActivity,
    releaseCoordinatorActivity,
    reportRateLimitToCoordinator,
    getCoordinatorBackoffUntil,
    isCoordinatorBotQuarantined
} = require("./coordinatorBridge");

function dispatchSystemicAlert({ code, title, description, error, details = {} }) {
    try {
        const { sendWebhookEvent } = require("../../../core/webhooks");
        if (typeof sendWebhookEvent === "function") {
            Promise.resolve(sendWebhookEvent({
                category: "CAMPAIGN",
                severity: "CRITICAL",
                actionRequired: true,
                code: code || "join_campaign.systemic_error",
                title: title || "Join Campaign Systemic Error",
                description: description || error?.message || "Join campaign error",
                fields: Object.entries(details).map(([name, value]) => ({
                    name,
                    value: String(value),
                    inline: true
                }))
            })).catch(() => {});
        }
    } catch (err) {
        // Best-effort alert notification; log warning and swallow errors to prevent cascading failures
        console.warn(`[JoinCampaign] ⚠️ Failed to dispatch systemic alert (${code}): ${err?.message}`);
    }
}

function randomJitter(minMs = 100, maxMs = 500) {
    if (minMs >= maxMs) return minMs;
    return crypto.randomInt(minMs, maxMs + 1);
}

async function resolveTargetGuildFreshReadyCount({ client, job, mode, tokenManager, fallbackCount }) {
    try {
        let targetGuild = client.guilds.cache.get(String(job.targetGuildId));
        if (!targetGuild && client.guilds?.fetch) {
            targetGuild = await client.guilds.fetch(String(job.targetGuildId)).catch(() => null);
        }
        if (!targetGuild) return fallbackCount;

        const liveMemberIds = await getLiveTargetMemberIds(targetGuild);
        return await countEligibleCandidates({
            mode,
            baseConfig: {
                sourceGuildId: job.sourceGuildId,
                targetGuildId: job.targetGuildId
            },
            tokenManager,
            targetMemberIds: liveMemberIds
        });
    } catch (err) {
        // Ignored: If member check failed, retain previous count to avoid presenting inflated numbers
        console.warn(`[JoinCampaign] ⚠️ Failed to resolve fresh ready count for guild ${job.targetGuildId}: ${err?.message}`);
        return fallbackCount;
    }
}

function _startLeaseHeartbeat(repository, jobId, userId, currentlyProcessingUsers) {
    if (typeof repository.renewItemLease !== "function") return null;
    return setInterval(() => {
        try {
            if (!currentlyProcessingUsers.has(userId)) {
                return;
            }
            repository.renewItemLease(jobId, userId, 60000);
        } catch (_) {
            // Ignore lease renewal heartbeat error on transient lock
        }
    }, 15000);
}

function _checkCandidateEligibility(userId, targetMemberIds, ctx, requestedQuota, processedUserIds) {
    if (!processedUserIds.has(userId)) {
        processedUserIds.add(userId);
        ctx.processedCount = processedUserIds.size;
    }

    if (targetMemberIds.has(userId)) {
        return { eligible: false, status: "already_member" };
    }

    if (ctx.joinedCount >= requestedQuota) {
        processedUserIds.delete(userId);
        ctx.processedCount = processedUserIds.size;
        return { eligible: false, status: "requeue_pending" };
    }

    return { eligible: true };
}

async function _resolveCandidateAccessToken(tokenManager, userId, itemTokenField, config, abortSignal, isStoppingFn, forceRefresh = false) {
    if (itemTokenField !== "oauth") {
        return { ok: false, error: "invalid_token_field" };
    }
    let tokenResult;
    try {
        tokenResult = await tokenManager.getAccessToken({
            userId,
            tokenField: itemTokenField,
            forceRefresh,
            marginMs: config.refreshMarginMs,
            env: process.env,
            signal: abortSignal
        });
    } catch (err) {
        const isStopping = typeof isStoppingFn === "function" ? isStoppingFn() : isStoppingFn;
        if (isStopping && (err?.name === "AbortError" || abortSignal?.aborted)) {
            return { aborted: true };
        }
        tokenResult = { ok: false, code: "error", error: err };
    }

    const isStopping = typeof isStoppingFn === "function" ? isStoppingFn() : isStoppingFn;
    if (isStopping && (tokenResult?.code === "aborted" || tokenResult?.error?.name === "AbortError" || abortSignal?.aborted)) {
        return { aborted: true };
    }

    const accessToken = tokenResult?.accessToken;
    if (!accessToken) {
        return { ok: false, error: "token_unavailable" };
    }

    return { ok: true, accessToken };
}

class CampaignWorker {
    _activeWorkerPromise = null;
    _currentJobId = null;
    _isStopping = false;
    _wakeUpResolvers = new Set();
    _abortController = null;

    get isRunning() {
        return Boolean(this._activeWorkerPromise);
    }

    get currentJobId() {
        return this._currentJobId;
    }

    stopCurrentWorker() {
        this._isStopping = true;
        if (this._abortController) {
            try { this._abortController.abort(); } catch (_err) { /* ignore controller abort error */ }
        }
        for (const wakeUp of this._wakeUpResolvers) {
            try { wakeUp(); } catch (_err) { /* ignore wakeup callback error */ }
        }
        this._wakeUpResolvers.clear();
    }

    _interruptibleSleep(ms) {
        if (this._isStopping || ms <= 0) return Promise.resolve();
        return new Promise((resolve) => {
            let timer = null;
            const wakeUp = () => {
                if (timer) clearTimeout(timer);
                this._wakeUpResolvers.delete(wakeUp);
                resolve();
            };
            timer = setTimeout(wakeUp, ms);
            this._wakeUpResolvers.add(wakeUp);
        });
    }

    async waitForCompletion() {
        if (this._activeWorkerPromise) {
            await Promise.resolve(this._activeWorkerPromise);
        }
    }

    async startWorker({
        job,
        client,
        repository,
        tokenManager = oauthTokenManager,
        discord = discordApi,
        tokenCoordinator = defaultTokenCoordinator,
        targetMemberIds = null,
        config = getJoinCampaignConfig()
    }) {
        if (this.isRunning) {
            throw new Error("ตอนนี้มีงานดึงสมาชิกกำลังทำงานอยู่ กรุณารอให้งานเดิมเสร็จก่อนนะครับ");
        }

        this._currentJobId = job.id;
        this._isStopping = false;
        this._abortController = new AbortController();
        this._wakeUpResolvers.clear();

        this._activeWorkerPromise = this._executeLoop({
            job,
            client,
            repository,
            tokenManager,
            discord,
            tokenCoordinator,
            targetMemberIds,
            config
        }).finally(() => {
            this._activeWorkerPromise = null;
            this._currentJobId = null;
            this._abortController = null;
        });

        return { ok: true, jobId: job.id, workerPromise: this._activeWorkerPromise };
    }

    async _resolveTargetGuild(client, job, repository) {
        const targetGuildId = String(job.targetGuildId);
        let targetGuild = client.guilds.cache.get(targetGuildId);
        if (!targetGuild && client.guilds?.fetch) {
            targetGuild = await client.guilds.fetch(targetGuildId).catch(() => null);
        }

        if (!targetGuild) {
            const failClosedMsg = "ไม่พบเซิร์ฟเวอร์ปลายทาง หรือบอทไม่ได้อยู่ในเซิร์ฟเวอร์เป้าหมายแล้ว (Fail-Closed)";
            repository.updateJob(job.id, {
                status: "FAILED",
                lastError: failClosedMsg,
                completedAt: Date.now()
            });
            dispatchSystemicAlert({
                code: "join_campaign.target_guild_missing",
                title: "Join Campaign: เซิร์ฟเวอร์ปลายทางไม่พร้อมใช้งาน",
                description: failClosedMsg,
                details: {
                    campaignId: job.id,
                    targetGuildId
                }
            });
            throw new Error(failClosedMsg);
        }
        return targetGuild;
    }

    async _resolveTargetMemberIds(targetGuild, job, passedTargetMemberIds, repository) {
        if (passedTargetMemberIds instanceof Set) {
            return passedTargetMemberIds;
        }
        if (job.targetMemberIds instanceof Set) {
            return job.targetMemberIds;
        }
        try {
            return await getLiveTargetMemberIds(targetGuild);
        } catch (err) {
            const failClosedMsg = "ไม่สามารถตรวจสอบรายชื่อสมาชิกในเซิร์ฟเวอร์เป้าหมายได้ครบถ้วน (Fail-Closed ป้องกันข้อมูลซ้ำซ้อน)";
            repository.updateJob(job.id, {
                status: "FAILED",
                lastError: failClosedMsg,
                completedAt: Date.now()
            });
            throw new Error(failClosedMsg);
        }
    }

    _parseCandidateQueueItem(candidate, seenUsers) {
        if (!candidate) return null;
        const userId = String(candidate.userId || candidate.discord?.userId || "").trim();
        if (!userId || seenUsers.has(userId)) return null;

        const tokenField = String(candidate.tokenField || "").trim();
        if (tokenField !== "oauth") {
            console.warn(`[JoinCampaign] Candidate ${userId} has invalid tokenField "${tokenField}". Skipping.`);
            return null;
        }
        return { userId, tokenField };
    }

    async _refillCandidateQueue({ candidateStream, repository, jobId, seenUsers, ctx }) {
        if (ctx.streamExhausted) return;
        const pendingCount = repository.countPendingItems ? repository.countPendingItems(jobId) : 0;
        if (pendingCount >= 40) return;

        const itemsToInsert = [];
        let lastConsumedCursor = ctx.candidateCursor;

        while (itemsToInsert.length < 100) {
            const nextItem = await candidateStream.next();
            if (nextItem.done) {
                ctx.streamExhausted = true;
                break;
            }

            const { candidate, cursor } = nextItem.value || {};
            if (cursor) {
                lastConsumedCursor = cursor;
            }

            const validItem = this._parseCandidateQueueItem(candidate, seenUsers);
            if (!validItem) continue;

            seenUsers.add(validItem.userId);
            itemsToInsert.push(validItem);
        }

        if (itemsToInsert.length > 0) {
            repository.createItems(jobId, itemsToInsert);
        }

        // Checkpoint cursor only up to the last safely consumed candidate
        if (lastConsumedCursor && lastConsumedCursor !== ctx.candidateCursor) {
            ctx.candidateCursor = lastConsumedCursor;
            try {
                repository.updateJob(jobId, { candidateCursor: lastConsumedCursor });
            } catch (_err) {
                // Best-effort checkpoint cursor update
            }
        }
    }

    async _handleRateLimitResponse({ res, userId, ctx, config, minConcurrency, rateLimitRetries, recordItemOutcome, tokenCoordinator, botToken }) {
        ctx.consecutiveSuccesses = 0;
        ctx.currentConcurrency = Math.max(minConcurrency, Math.floor(ctx.currentConcurrency / 2));

        const maxRateLimitRetries = Number(config.maxRateLimitRetries || 3);
        const currentRlRetries = (rateLimitRetries.get(userId) || 0) + 1;
        rateLimitRetries.set(userId, currentRlRetries);

        if (currentRlRetries <= maxRateLimitRetries) {
            const explicitRetry = Number(res?.retryAfter);
            const bodyRetrySeconds = Number(res?.error?.retry_after);
            let retryAfterMs = 2500;
            if (Number.isFinite(explicitRetry) && explicitRetry > 0) {
                retryAfterMs = explicitRetry;
            } else if (Number.isFinite(bodyRetrySeconds) && bodyRetrySeconds > 0) {
                retryAfterMs = Math.min(Math.round(bodyRetrySeconds * 1000), 5 * 60 * 1000);
            }
            const backoffDelay = retryAfterMs + randomJitter(50, 150);
            ctx.backoffUntil = Math.max(ctx.backoffUntil || 0, Date.now() + backoffDelay);
            reportRateLimitToCoordinator(tokenCoordinator, botToken, backoffDelay, res);
            await recordItemOutcome({ userId, status: "retry", error: "rate_limited", retryDelayMs: backoffDelay });
        } else {
            await recordItemOutcome({ userId, status: "failed", error: "rate_limit_retries_exceeded" });
        }
    }

    async _handleServerErrorResponse({ userId, ctx, minConcurrency, networkRetries, recordItemOutcome }) {
        ctx.consecutiveSuccesses = 0;
        ctx.currentConcurrency = Math.max(minConcurrency, ctx.currentConcurrency - 1);

        const currentNetRetries = (networkRetries.get(userId) || 0) + 1;
        networkRetries.set(userId, currentNetRetries);

        if (currentNetRetries <= 2) {
            const delay = Math.min(1000 * Math.pow(2, currentNetRetries), 12000) + randomJitter(50, 200);
            await recordItemOutcome({ userId, status: "retry", error: "network_error", retryDelayMs: delay });
        } else {
            await recordItemOutcome({ userId, status: "failed", error: "network_retries_exceeded" });
        }
    }

    async _handleMemberAddResponse({
        res,
        userId,
        ctx,
        config,
        minConcurrency,
        maxConcurrency,
        rateLimitRetries,
        networkRetries,
        recordItemOutcome,
        tokenCoordinator,
        botToken
    }) {
        const status = res?.status;
        const discordCode = res?.error?.code ?? res?.code;

        if (status === 204) {
            await recordItemOutcome({ userId, status: "already_member" });
            return;
        }

        if (res?.ok || status === 201) {
            await recordItemOutcome({ userId, status: "joined" });
            ctx.consecutiveSuccesses++;
            if (ctx.consecutiveSuccesses >= 4 && ctx.currentConcurrency < maxConcurrency) {
                ctx.currentConcurrency = Math.min(maxConcurrency, ctx.currentConcurrency + 1);
                ctx.consecutiveSuccesses = 0;
            }
            return;
        }

        if (status === 429) {
            await this._handleRateLimitResponse({ res, userId, ctx, config, minConcurrency, rateLimitRetries, recordItemOutcome, tokenCoordinator, botToken });
            return;
        }

        if (status >= 500 || status === 0) {
            await this._handleServerErrorResponse({ userId, ctx, minConcurrency, networkRetries, recordItemOutcome });
            return;
        }

        ctx.consecutiveSuccesses = 0;
        if (discordCode === 30019) {
            ctx.isGuildFull = true;
            await recordItemOutcome({ userId, status: "guild_full", error: "guild_full" });
            return;
        }

        const errReason = res?.error?.message || (discordCode ? `error_${discordCode}` : `http_${status}`);
        await recordItemOutcome({ userId, status: "failed", error: errReason });
    }

    async _performGuildAdd(discord, targetGuildId, userId, accessToken) {
        try {
            return await discord.addMemberToGuild(targetGuildId, userId, accessToken, {
                callerManagedRetry: true,
                signal: this._abortController?.signal
            });
        } catch (err) {
            return { ok: false, status: 500, error: err };
        }
    }

    async _executeCandidateJoinWorkflow({
        item,
        tokenManager,
        discord,
        tokenCoordinator,
        botToken,
        config,
        targetGuildId,
        requestedQuota,
        minConcurrency,
        maxConcurrency,
        ctx,
        targetMemberIds,
        processedUserIds,
        rateLimitRetries,
        networkRetries,
        recordItemOutcome
    }) {
        const userId = item.userId;
        const eligibility = _checkCandidateEligibility(userId, targetMemberIds, ctx, requestedQuota, processedUserIds);
        if (!eligibility.eligible) {
            await recordItemOutcome({ userId, status: eligibility.status });
            return;
        }

        const itemTokenField = String(item.tokenField || "").trim();
        const tokenRes = await _resolveCandidateAccessToken(tokenManager, userId, itemTokenField, config, this._abortController?.signal, () => this._isStopping);
        if (tokenRes.aborted) return;
        if (!tokenRes.ok) {
            await recordItemOutcome({ userId, status: "failed", error: tokenRes.error });
            return;
        }

        if (ctx.joinedCount >= requestedQuota) {
            processedUserIds.delete(userId);
            ctx.processedCount = processedUserIds.size;
            await recordItemOutcome({ userId, status: "requeue_pending" });
            return;
        }

        let res = await this._performGuildAdd(discord, targetGuildId, userId, tokenRes.accessToken);
        if (this._isStopping && (res?.error?.name === "AbortError" || this._abortController?.signal?.aborted)) {
            return;
        }

        const resCode = res?.error?.code ?? res?.code;
        if (!res?.ok && (res?.status === 401 || resCode === 50025)) {
            const refreshed = await _resolveCandidateAccessToken(tokenManager, userId, itemTokenField, config, this._abortController?.signal, () => this._isStopping, true);
            if (refreshed.aborted) return;
            if (refreshed.ok) {
                res = await this._performGuildAdd(discord, targetGuildId, userId, refreshed.accessToken);
                if (this._isStopping && (res?.error?.name === "AbortError" || this._abortController?.signal?.aborted)) {
                    return;
                }
            }
        }

        await this._handleMemberAddResponse({
            res,
            userId,
            ctx,
            config,
            minConcurrency,
            maxConcurrency,
            rateLimitRetries,
            networkRetries,
            recordItemOutcome,
            tokenCoordinator,
            botToken
        });
    }

    async _handleCandidateTaskError(taskErr, userId, recordItemOutcome) {
        if (this._isStopping && (taskErr?.name === "AbortError" || this._abortController?.signal?.aborted)) {
            return;
        }
        console.error(`[JoinCampaign] Task execution error for user ${userId}:`, taskErr?.message);
        try {
            await recordItemOutcome({ userId, status: "failed", error: taskErr?.message || "task_error" });
        } catch (_err) {
            // Best-effort outcome recording on unexpected failure
        }
    }

    async _processCandidateItem({
        item,
        job,
        repository,
        tokenManager,
        discord,
        tokenCoordinator,
        botToken,
        config,
        targetGuildId,
        requestedQuota,
        minConcurrency,
        maxConcurrency,
        ctx,
        targetMemberIds,
        processedUserIds,
        currentlyProcessingUsers,
        rateLimitRetries,
        networkRetries,
        recordItemOutcome,
        checkpointJobCounters
    }) {
        const heartbeatTimer = _startLeaseHeartbeat(repository, job.id, item.userId, currentlyProcessingUsers);

        try {
            await this._executeCandidateJoinWorkflow({
                item,
                tokenManager,
                discord,
                tokenCoordinator,
                botToken,
                config,
                targetGuildId,
                requestedQuota,
                minConcurrency,
                maxConcurrency,
                ctx,
                targetMemberIds,
                processedUserIds,
                rateLimitRetries,
                networkRetries,
                recordItemOutcome
            });
        } catch (taskErr) {
            await this._handleCandidateTaskError(taskErr, item.userId, recordItemOutcome);
        } finally {
            if (heartbeatTimer) clearInterval(heartbeatTimer);
            currentlyProcessingUsers.delete(item.userId);
            ctx.inFlightJoins--;
            checkpointJobCounters();
        }
    }

    _spawnCandidateTask(params) {
        const { item, ctx, currentlyProcessingUsers, activeTasks } = params;
        ctx.inFlightJoins++;
        currentlyProcessingUsers.add(item.userId);

        const taskPromise = this._processCandidateItem(params);
        activeTasks.add(taskPromise);
        taskPromise.then(
            () => activeTasks.delete(taskPromise),
            () => activeTasks.delete(taskPromise)
        );
    }

    _handleExecutionCrash({ err, ctx, startTime, repository, job, requestedQuota }) {
        ctx.finalStatus = "FAILED";
        ctx.statusReason = sanitizeUserFacingError(err.message || "เกิดข้อผิดพลาดในการประมวลผล");
        const elapsedSeconds = Math.max(1, (Date.now() - startTime) / 1000);
        repository.updateJob(job.id, {
            status: "FAILED",
            lastError: ctx.statusReason,
            joinedCount: ctx.joinedCount,
            alreadyCount: ctx.alreadyCount,
            failedCount: ctx.failedCount,
            processedCount: ctx.processedCount,
            retryCount: ctx.retryCount,
            currentThroughput: Number((ctx.joinedCount / elapsedSeconds).toFixed(2)),
            completedAt: Date.now()
        });
        dispatchSystemicAlert({
            code: "join_campaign.worker_crash",
            title: "Join Campaign: การประมวลผลล้มเหลว",
            description: err.message || ctx.statusReason,
            details: {
                campaignId: job.id,
                joinedCount: ctx.joinedCount,
                requestedQuota
            }
        });
    }

    _dispatchCampaignFinishedWebhook({ ctx, job, targetGuildName, targetGuildId, requestedQuota, client, repository }) {
        try {
            const targetGuild = client?.guilds?.cache?.get?.(targetGuildId) || null;
            const targetUrl = buildDiscordGuildUrl(targetGuildId);
            const targetLink = formatBlueLink(targetGuildName || targetGuildId, targetUrl, targetGuildName || targetGuildId);
            const panelRecord = job.startedByChannelId ? repository?.findPanelByChannelId?.(job.startedByChannelId) : null;
            const panelGuildId = job.guildId ||
                panelRecord?.guildId ||
                (job.startedByChannelId ? client?.channels?.cache?.get?.(job.startedByChannelId)?.guildId : null) ||
                targetGuildId;
            const panelUrl = job.startedByChannelId ? buildDiscordChannelUrl(panelGuildId, job.startedByChannelId) : null;
            const actorUser = job.startedByUserId ? client?.users?.cache?.get?.(job.startedByUserId) : null;

            sendWebhookEvent({
                target: "LOG",
                severity: ctx.finalStatus === "COMPLETED" ? "SUCCESS" : "WARNING",
                category: "CAMPAIGN",
                code: "join_campaign.finished",
                title: `แคมเปญดึงสมาชิกจบลง (${ctx.finalStatus})`,
                description: `ดึงสมาชิกเข้า ${targetLink} สำเร็จ **${ctx.joinedCount}/${requestedQuota}** คน`,
                fields: [
                    { name: "เซิร์ฟเวอร์ปลายทาง", value: `${targetLink} (\`${targetGuildId}\`)`, inline: true, raw: true },
                    { name: "สถานะสุดท้าย", value: String(ctx.finalStatus), inline: true, raw: true },
                    { name: "สรุปผล", value: `สำเร็จ ${ctx.joinedCount} · อยู่แล้ว ${ctx.alreadyCount} · พลาด ${ctx.failedCount}`, inline: true, raw: true },
                    ...(panelUrl ? [{ name: "ตำแหน่งแผง", value: formatBlueLink("เปิดห้องแผง /join-panel", panelUrl), inline: true, raw: true }] : [])
                ],
                sourceIconUrl: getDiscordGuildIconUrl(targetGuild),
                thumbnailUrl: getDiscordAvatarUrl(actorUser)
            }).catch(() => {});
        } catch {}
    }

    async _finalizeExecution({
        ctx,
        startTime,
        repository,
        job,
        mode,
        targetGuildName,
        targetGuildId,
        requestedQuota,
        client,
        tokenManager
    }) {
        const completedAt = Date.now();
        const durationMs = completedAt - startTime;
        const elapsedSeconds = Math.max(1, durationMs / 1000);
        const currentThroughput = Number((ctx.joinedCount / elapsedSeconds).toFixed(2));
        const isInterrupted = ctx.finalStatus === "INTERRUPTED";
        const completedTimestamp = isInterrupted ? null : completedAt;

        if (repository.releaseExpiredLeases) {
            repository.releaseExpiredLeases(job.id);
        }

        repository.updateJob(job.id, {
            status: ctx.finalStatus,
            lastError: ctx.statusReason ? sanitizeUserFacingError(ctx.statusReason) : null,
            joinedCount: ctx.joinedCount,
            alreadyCount: ctx.alreadyCount,
            failedCount: ctx.failedCount,
            processedCount: ctx.processedCount,
            retryCount: ctx.retryCount,
            currentConcurrency: ctx.currentConcurrency,
            currentThroughput,
            candidateCursor: ctx.candidateCursor,
            completedAt: completedTimestamp
        });

        try {
            await sendFinalSummaryEmbed({
                webhookUrl: job.webhookUrl,
                mode,
                targetGuildName,
                targetGuildId,
                sourceGuildName: job.sourceGuildName,
                sourceGuildId: job.sourceGuildId,
                requestedQuota,
                joinedCount: ctx.joinedCount,
                alreadyCount: ctx.alreadyCount,
                failedCount: ctx.failedCount,
                processedCount: ctx.processedCount,
                retryCount: ctx.retryCount,
                durationMs,
                finalStatus: ctx.finalStatus,
                statusReason: ctx.statusReason,
                timeoutMs: isInterrupted ? 1500 : 10000
            });
        } catch (_err) {
            // Best-effort summary embed delivery
        }

        this._dispatchCampaignFinishedWebhook({ ctx, job, targetGuildName, targetGuildId, requestedQuota, client, repository });

        try {
            await this._finishPanelUpdate({
                job,
                client,
                repository,
                mode,
                joinedCount: ctx.joinedCount,
                alreadyCount: ctx.alreadyCount,
                failedCount: ctx.failedCount,
                finalStatus: ctx.finalStatus,
                targetGuildName,
                tokenManager
            });
        } catch (_err) {
            // Best-effort final panel update
        }
    }

    async _runWorkerLoop(params) {
        const {
            candidateStream,
            repository,
            job,
            seenUsers,
            ctx,
            activeTasks,
            currentlyProcessingUsers,
            requestedQuota,
            tokenManager,
            discord,
            tokenCoordinator,
            botToken,
            config,
            targetGuildId,
            minConcurrency,
            maxConcurrency,
            targetMemberIds,
            processedUserIds,
            rateLimitRetries,
            networkRetries,
            recordItemOutcome,
            checkpointJobCounters
        } = params;

        const shouldStopWorker = () => {
            if (this._isStopping || ctx.joinedCount >= requestedQuota) {
                return true;
            }
            if (ctx.isGuildFull) {
                ctx.finalStatus = "SERVER_FULL";
                ctx.statusReason = "เซิร์ฟเวอร์ปลายทางมีสมาชิกเต็มแล้ว";
                return true;
            }
            if (isCoordinatorBotQuarantined(tokenCoordinator, botToken)) {
                ctx.isBotQuarantined = true;
                ctx.finalStatus = "FAILED";
                ctx.statusReason = "โทเคนบอทถูกกักกันชั่วคราว (Quarantined) เนื่องจากสิทธิ์ไม่ถูกต้องหรือหมดอายุ";
                return true;
            }
            return false;
        };

        while (!shouldStopWorker()) {
            const effectiveBackoffUntil = Math.max(
                ctx.backoffUntil || 0,
                getCoordinatorBackoffUntil(tokenCoordinator, botToken)
            );
            const now = Date.now();
            if (now < effectiveBackoffUntil) {
                await this._interruptibleSleep(effectiveBackoffUntil - now);
                continue;
            }

            await this._refillCandidateQueue({
                candidateStream,
                repository,
                jobId: job.id,
                seenUsers,
                ctx
            });

            const remainingSlots = requestedQuota - (ctx.joinedCount + ctx.inFlightJoins);
            if (remainingSlots <= 0 || activeTasks.size >= ctx.currentConcurrency) {
                await Promise.race(activeTasks);
                continue;
            }

            const item = repository.claimNextPendingItem(job.id, 120000);
            if (!item) {
                if (activeTasks.size > 0) {
                    await Promise.race(activeTasks);
                    continue;
                }
                const hasPendingItems = repository.countPendingItems ? repository.countPendingItems(job.id, "all") > 0 : false;
                if (ctx.streamExhausted && !hasPendingItems) {
                    ctx.finalStatus = ctx.joinedCount > 0 ? "PARTIAL" : "FAILED";
                    if (ctx.joinedCount === 0 && !ctx.statusReason) {
                        ctx.statusReason = "ไม่สามารถดึงสมาชิกเข้าเซิร์ฟเวอร์ได้ตามเป้าหมาย (ไม่มีสมาชิกที่พร้อมดึงหรือเกิดข้อผิดพลาด)";
                    }
                    return;
                }
                await this._interruptibleSleep(200);
                continue;
            }

            if (currentlyProcessingUsers.has(item.userId)) {
                if (typeof repository.renewItemLease === "function") {
                    repository.renewItemLease(job.id, item.userId, 60000);
                }
                await this._interruptibleSleep(50);
                continue;
            }

            this._spawnCandidateTask({
                item,
                job,
                repository,
                tokenManager,
                discord,
                tokenCoordinator,
                botToken,
                config,
                targetGuildId,
                requestedQuota,
                minConcurrency,
                maxConcurrency,
                ctx,
                targetMemberIds,
                processedUserIds,
                currentlyProcessingUsers,
                rateLimitRetries,
                networkRetries,
                recordItemOutcome,
                checkpointJobCounters,
                activeTasks
            });

            await new Promise(resolve => setImmediate(resolve));
        }
    }

    _initExecutionContext({ job, repository, config }) {
        const startTime = job.createdAt || Date.now();
        const mode = getMode(job.mode);
        const targetGuildId = String(job.targetGuildId);
        const requestedQuota = Number(job.requestedAmount) || 0;

        const processedUserIds = repository.getProcessedUserIds
            ? repository.getProcessedUserIds(job.id)
            : new Set();

        const minConcurrency = 1;
        const maxConcurrency = Math.min(32, Math.max(1, Number(config.maxConcurrency || 32)));

        const ctx = {
            joinedCount: Number(job.joinedCount) || 0,
            alreadyCount: Number(job.alreadyCount) || 0,
            failedCount: Number(job.failedCount) || 0,
            processedCount: Math.max(Number(job.processedCount) || 0, processedUserIds.size),
            retryCount: Number(job.retryCount) || 0,
            currentConcurrency: Math.min(maxConcurrency, Math.max(minConcurrency, Number(job.currentConcurrency || 8))),
            candidateCursor: job.candidateCursor || null,
            backoffUntil: 0,
            consecutiveSuccesses: 0,
            isGuildFull: false,
            streamExhausted: false,
            inFlightJoins: 0,
            finalStatus: "COMPLETED",
            statusReason: null
        };

        return {
            startTime,
            mode,
            targetGuildId,
            requestedQuota,
            processedUserIds,
            minConcurrency,
            maxConcurrency,
            ctx
        };
    }

    _applyItemStatus({ status, ctx, targetMemberIds, repository, jobId, userId, batchBuffer, error, retryDelayMs }) {
        if (status === "joined") {
            ctx.joinedCount++;
            targetMemberIds.add(userId);
            repository.updateItemStatus(jobId, userId, "joined");
            batchBuffer.push({ userId, status: "joined" });
        } else if (status === "already_member") {
            ctx.alreadyCount++;
            targetMemberIds.add(userId);
            repository.updateItemStatus(jobId, userId, "already_member");
            batchBuffer.push({ userId, status: "already_member" });
        } else if (status === "failed" || status === "guild_full") {
            ctx.failedCount++;
            repository.updateItemStatus(jobId, userId, "failed", error || status);
            batchBuffer.push({ userId, status: status === "guild_full" ? "guild_full" : "failed" });
        } else if (status === "retry") {
            ctx.retryCount++;
            repository.incrementItemAttempt(jobId, userId, error, retryDelayMs);
        } else if (status === "requeue_pending") {
            repository.updateItemStatus(jobId, userId, "pending");
        }
    }

    async _updateLivePanel({ client, repository, job, ctx, mode, targetGuildName, requestedQuota }) {
        let panel = null;
        if (job.startedByChannelId) {
            panel = repository.findPanelByChannelId?.(job.startedByChannelId);
        }
        if (!panel) {
            panel = repository.findPanelByActiveJobId?.(job.id);
        }
        if (!panel?.messageId) return;

        const channel = await client.channels.fetch(panel.channelId).catch(() => null);
        if (!channel) return;
        const message = await channel.messages.fetch(panel.messageId).catch(() => null);
        if (!message) return;

        const liveJobPayload = {
            status: "RUNNING",
            joinedCount: ctx.joinedCount,
            requestedAmount: requestedQuota,
            currentConcurrency: ctx.currentConcurrency
        };

        const sourceGuildName = job.sourceGuildName ||
            (panel.sourceGuildId ? client.guilds?.cache?.get?.(panel.sourceGuildId)?.name : null) ||
            null;
        const panelPayload = buildPanelPayload({
            mode,
            panelState: panel,
            readyCount: panel.lastReadyCount,
            liveJob: liveJobPayload,
            sourceGuildName,
            targetGuildName
        });

        await message.edit(panelPayload);
    }

    async _flushFinalBatch({ batchBuffer, job, mode, targetGuildName, batchIndex }) {
        if (batchBuffer.length === 0) return;
        const bJoined = batchBuffer.filter(i => i.status === "joined").length;
        const bAlready = batchBuffer.filter(i => i.status === "already_member").length;
        const bFailed = batchBuffer.filter(i => i.status === "failed" || i.status === "guild_full").length;

        await sendBatchLog({
            webhookUrl: job.webhookUrl,
            mode,
            batchNumber: batchIndex,
            items: batchBuffer,
            joinedCount: bJoined,
            alreadyCount: bAlready,
            failedCount: bFailed,
            targetGuildName
        });
    }

    async _executeLoop({
        job,
        client,
        repository,
        tokenManager,
        discord,
        tokenCoordinator = defaultTokenCoordinator,
        targetMemberIds: passedTargetMemberIds = null,
        config
    }) {
        const exec = this._initExecutionContext({ job, repository, config });
        const { startTime, mode, targetGuildId, requestedQuota, processedUserIds, minConcurrency, maxConcurrency, ctx } = exec;
        const botToken = resolveBotToken(discord);

        const targetGuild = await this._resolveTargetGuild(client, job, repository);
        const targetGuildName = targetGuild.name || job.targetGuildName || targetGuildId;
        const targetMemberIds = await this._resolveTargetMemberIds(targetGuild, job, passedTargetMemberIds, repository);
        const completedUserIds = repository.getCompletedUserIds ? repository.getCompletedUserIds(job.id) : new Set();
        const seenUsers = new Set(completedUserIds);

        const rateLimitRetries = new Map();
        const networkRetries = new Map();
        const batchBuffer = [];
        let batchIndex = 1;
        let lastPanelUpdateAt = Date.now();

        const updatePanelDebounced = async (force = false) => {
            const now = Date.now();
            if (!force && now - lastPanelUpdateAt < 2500) return;
            lastPanelUpdateAt = now;
            await this._updateLivePanel({ client, repository, job, ctx, mode, targetGuildName, requestedQuota }).catch(() => null);
        };

        const candidateStream = streamCandidates({
            mode,
            baseConfig: {
                sourceGuildId: job.sourceGuildId,
                targetGuildId: job.targetGuildId
            },
            tokenManager,
            batchSize: Math.max(50, Number(config.batchSize || 200)),
            startCursor: ctx.candidateCursor,
            seenUsers
        });

        const checkpointJobCounters = () => {
            const elapsedSeconds = Math.max(1, (Date.now() - startTime) / 1000);
            const currentThroughput = Number((ctx.joinedCount / elapsedSeconds).toFixed(2));
            try {
                repository.updateJob(job.id, {
                    joinedCount: ctx.joinedCount,
                    alreadyCount: ctx.alreadyCount,
                    failedCount: ctx.failedCount,
                    processedCount: ctx.processedCount,
                    retryCount: ctx.retryCount,
                    currentConcurrency: ctx.currentConcurrency,
                    currentThroughput,
                    candidateCursor: ctx.candidateCursor
                });
            } catch (err) {
                console.error(`[JoinCampaign] Checkpoint failed for job ${job.id}:`, err?.message);
            }
        };

        const flushBatchBuffer = async () => {
            if (batchBuffer.length >= config.progressEvery) {
                const batchItems = batchBuffer.splice(0, config.progressEvery);
                const bJoined = batchItems.filter(i => i.status === "joined").length;
                const bAlready = batchItems.filter(i => i.status === "already_member").length;
                const bFailed = batchItems.filter(i => i.status === "failed" || i.status === "guild_full").length;
                await sendBatchLog({
                    webhookUrl: job.webhookUrl,
                    mode,
                    batchNumber: batchIndex++,
                    items: batchItems,
                    joinedCount: bJoined,
                    alreadyCount: bAlready,
                    failedCount: bFailed,
                    targetGuildName
                });
            }
        };

        const recordItemOutcome = async ({ userId, status, error = null, retryDelayMs = 0 }) => {
            this._applyItemStatus({ status, ctx, targetMemberIds, repository, jobId: job.id, userId, batchBuffer, error, retryDelayMs });
            if (status !== "requeue_pending" && status !== "retry") {
                await flushBatchBuffer();
            }
            checkpointJobCounters();
            await updatePanelDebounced(false);
        };

        try {
            acquireCoordinatorActivity(tokenCoordinator, botToken, {
                campaignId: job.id,
                targetGuildId
            });

            await this._refillCandidateQueue({
                candidateStream,
                repository,
                jobId: job.id,
                seenUsers,
                ctx
            });

            const activeTasks = new Set();
            const currentlyProcessingUsers = new Set();

            await this._runWorkerLoop({
                candidateStream,
                repository,
                job,
                seenUsers,
                ctx,
                activeTasks,
                currentlyProcessingUsers,
                requestedQuota,
                tokenManager,
                discord,
                tokenCoordinator,
                botToken,
                config,
                targetGuildId,
                minConcurrency,
                maxConcurrency,
                targetMemberIds,
                processedUserIds,
                rateLimitRetries,
                networkRetries,
                recordItemOutcome,
                checkpointJobCounters
            });

            if (activeTasks.size > 0) {
                await Promise.allSettled(Array.from(activeTasks));
            }

            await this._flushFinalBatch({ batchBuffer, job, mode, targetGuildName, batchIndex });

            const statusOutcome = determineFinalStatus({
                isStopping: this._isStopping,
                joinedCount: ctx.joinedCount,
                requestedQuota,
                isGuildFull: ctx.isGuildFull,
                isBotQuarantined: ctx.isBotQuarantined,
                statusReason: ctx.statusReason
            });
            ctx.finalStatus = statusOutcome.finalStatus;
            ctx.statusReason = statusOutcome.statusReason;
        } catch (err) {
            this._handleExecutionCrash({ err, ctx, startTime, repository, job, requestedQuota });
            throw err;
        } finally {
            releaseCoordinatorActivity(tokenCoordinator, botToken);
            await this._finalizeExecution({
                ctx,
                startTime,
                repository,
                job,
                mode,
                targetGuildName,
                targetGuildId,
                requestedQuota,
                client,
                tokenManager
            });
        }
    }

    async _finishPanelUpdate({
        job,
        client,
        repository,
        mode,
        joinedCount,
        alreadyCount,
        failedCount,
        finalStatus,
        targetGuildName,
        tokenManager
    }) {
        try {
            const summaryText = formatFinalStatusSummary({ finalStatus, joinedCount, alreadyCount, failedCount });
            const isInterrupted = finalStatus === "INTERRUPTED";
            const targetChannelId = job.startedByChannelId || "";
            let panel = (targetChannelId && repository.findPanelByChannelId) ? repository.findPanelByChannelId(targetChannelId) : null;
            if (!panel && repository.findPanelByActiveJobId) {
                panel = repository.findPanelByActiveJobId(job.id);
            }
            if (!panel) return;

            const freshReadyCount = isInterrupted
                ? (panel?.lastReadyCount ?? null)
                : await resolveTargetGuildFreshReadyCount({
                    client,
                    job,
                    mode,
                    tokenManager,
                    fallbackCount: panel?.lastReadyCount ?? null
                });

            const nextActiveJobId = isInterrupted ? job.id : null;
            const nextLiveJob = isInterrupted ? {
                status: "INTERRUPTED",
                joinedCount,
                requestedAmount: job.requestedAmount || 0,
                currentConcurrency: job.currentConcurrency || 8
            } : null;

            repository.savePanel({
                ...panel,
                activeJobId: nextActiveJobId,
                lastReadyCount: freshReadyCount,
                lastStatusSummary: summaryText
            });

            const channel = await client.channels.fetch(panel.channelId).catch(() => null);
            if (channel) {
                const message = await channel.messages.fetch(panel.messageId).catch(() => null);
                if (message) {
                    const sourceGuildName = job.sourceGuildName ||
                        (panel.sourceGuildId ? client.guilds?.cache?.get?.(panel.sourceGuildId)?.name : null) ||
                        null;
                    const payload = buildPanelPayload({
                        mode,
                        panelState: {
                            ...panel,
                            activeJobId: nextActiveJobId,
                            lastReadyCount: freshReadyCount,
                            lastStatusSummary: summaryText
                        },
                        readyCount: freshReadyCount,
                        liveJob: nextLiveJob,
                        sourceGuildName,
                        targetGuildName
                    });
                    await message.edit(payload).catch(() => {});
                }
            }
        } catch (err) {
            // Ignore failure during finish panel update
        }
    }
}

module.exports = new CampaignWorker();
