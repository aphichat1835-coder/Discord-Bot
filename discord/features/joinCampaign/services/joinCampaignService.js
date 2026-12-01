"use strict";

const crypto = require("node:crypto");
const { runPreflight, getLiveTargetMemberIds } = require("./preflightService");
const { countEligibleCandidates } = require("./candidateQueryService");
const oauthTokenManager = require("../../../tokens/oauthTokenManager");
const { buildPreflightConfirmationPayload } = require("../ui/confirmationBuilder");
const { buildPanelPayload, hasMessageBannerAttachment } = require("../ui/panelBuilder");
const campaignWorker = require("../worker/campaignWorker");
const { getMode } = require("../modes/modeRegistry");
const { sanitizeUserFacingError } = require("../worker/batchLogger");
const { sendWebhookEvent, getDiscordAvatarUrl, getDiscordGuildIconUrl } = require("../../../core/webhooks");
const { buildDiscordGuildUrl, buildDiscordChannelUrl, formatBlueLink } = require("../../../core/webhookFormatters");

const stagedSessions = new Map();
const confirmingStageIds = new Set();
const startedStageIds = new Set();

function _hasActiveSqlJob(repository) {
    const activeJob = repository?.findActiveRunningJob?.();
    return Boolean(activeJob && ["RUNNING", "STAGE", "INTERRUPTED"].includes(activeJob.status));
}

function calculateJobDurationMs(job) {
    if (!job?.createdAt) return 0;
    const end = job.completedAt || Date.now();
    return Math.max(0, end - job.createdAt);
}

async function refreshLiveTargetAndCount({ client, preflight, mode, tokenManager }) {
    let targetGuild = client.guilds?.cache?.get(preflight.targetGuildId);
    if (!targetGuild && client.guilds?.fetch) {
        targetGuild = await client.guilds.fetch(preflight.targetGuildId).catch(() => null);
    }
    if (!targetGuild) {
        return {
            ok: false,
            error: "ไม่พบเซิร์ฟเวอร์ปลายทาง หรือบอทไม่ได้อยู่ในเซิร์ฟเวอร์เป้าหมายแล้ว กรุณาเชิญบอทเข้าเซิร์ฟเวอร์ก่อนนะครับ"
        };
    }
    const targetMemberIds = await getLiveTargetMemberIds(targetGuild);
    const readyCount = await countEligibleCandidates({
        mode,
        baseConfig: {
            sourceGuildId: preflight.sourceGuildId,
            targetGuildId: preflight.targetGuildId
        },
        tokenManager: tokenManager || oauthTokenManager,
        targetMemberIds
    });
    return { ok: true, targetMemberIds, readyCount };
}

function findCampaignPanel(repository, channelId, jobId) {
    if (!repository) return null;
    if (channelId && repository.findPanelByChannelId) {
        return repository.findPanelByChannelId(channelId);
    }
    if (jobId && repository.findPanelByActiveJobId) {
        return repository.findPanelByActiveJobId(jobId);
    }
    return null;
}

async function renderPanelFailureMessage({ client, panel, updatedPanel, mode, targetGuildName, sourceGuildName = null }) {
    if (!client || !panel.channelId || !panel.messageId) return;
    const channel = await client.channels?.fetch?.(panel.channelId).catch(() => null);
    if (!channel) return;
    const message = await channel.messages?.fetch?.(panel.messageId).catch(() => null);
    if (!message) return;

    const resolvedMode = typeof mode === "string" ? getMode(mode) : mode;
    const resolvedSourceGuildName = sourceGuildName ||
        (panel.sourceGuildId ? client.guilds?.cache?.get?.(panel.sourceGuildId)?.name : null) ||
        null;
    const payload = buildPanelPayload({
        mode: resolvedMode,
        panelState: updatedPanel,
        readyCount: updatedPanel.lastReadyCount,
        liveJob: null,
        sourceGuildName: resolvedSourceGuildName,
        targetGuildName: targetGuildName || "เซิร์ฟเวอร์เป้าหมาย",
        allowAttachmentReference: hasMessageBannerAttachment(message)
    });
    await message.edit(payload).catch(() => {});
}

async function updatePanelFailureState({ client, repository, channelId, jobId, errorMsg, mode, targetGuildName, sourceGuildName = null, readyCount }) {
    try {
        const panel = findCampaignPanel(repository, channelId, jobId);
        if (!panel) return;

        const sanitizedMsg = sanitizeUserFacingError(errorMsg);
        const summaryText = sanitizedMsg.startsWith("เกิดข้อผิดพลาด") ? sanitizedMsg : `เกิดข้อผิดพลาด: ${sanitizedMsg}`;
        const updatedPanel = {
            ...panel,
            activeJobId: null,
            lastStatusSummary: summaryText,
            lastReadyCount: readyCount ?? panel.lastReadyCount
        };

        if (repository.savePanel) {
            repository.savePanel(updatedPanel);
        }

        await renderPanelFailureMessage({ client, panel, updatedPanel, mode, targetGuildName, sourceGuildName });
    } catch (_err) {
        // Non-critical background failure panel update
    }
}

class JoinCampaignService {
    get isRunning() {
        return campaignWorker.isRunning;
    }

    isStageStarted(stageId) {
        return Boolean(stageId && startedStageIds.has(stageId));
    }

    async stageCampaign({
        client,
        repository,
        mode,
        baseConfig,
        requestedAmount = null,
        webhookUrl = null,
        startedByUserId = null,
        guildId = null,
        channelId = null,
        tokenManager = null
    }) {
        if (this.isRunning || _hasActiveSqlJob(repository)) {
            return {
                ok: false,
                error: "ตอนนี้มีงานดึงสมาชิกกำลังทำงานอยู่ กรุณารอให้งานเดิมเสร็จก่อนนะครับ"
            };
        }

        const preflight = await runPreflight({
            client,
            mode,
            baseConfig,
            webhookUrl,
            requestedAmount,
            tokenManager
        });

        if (!preflight.ok) {
            return preflight;
        }

        const stageId = `stage_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
        const panelGuildId = guildId || (channelId ? client?.channels?.cache?.get?.(channelId)?.guildId : null) || null;
        const session = {
            stageId,
            modeId: mode.id,
            baseConfig,
            preflight,
            webhookUrl: webhookUrl ? String(webhookUrl).trim() : null,
            startedByUserId,
            guildId: panelGuildId,
            channelId,
            createdAt: Date.now()
        };

        stagedSessions.set(stageId, session);

        // Auto-cleanup staged session after 15 minutes
        setTimeout(() => {
            stagedSessions.delete(stageId);
        }, 15 * 60 * 1000).unref();

        const payload = buildPreflightConfirmationPayload({
            stageId,
            mode,
            sourceGuildName: preflight.sourceGuildName,
            sourceGuildId: preflight.sourceGuildId,
            targetGuildName: preflight.targetGuildName,
            targetGuildId: preflight.targetGuildId,
            readyCount: preflight.readyCount,
            requestedQuota: preflight.requestedQuota,
            hasWebhook: Boolean(webhookUrl)
        });

        return {
            ok: true,
            stageId,
            payload
        };
    }

    _createCampaignJobRecord(repository, { jobId, mode, preflight, freshReadyCount, session }) {
        try {
            return repository.createJob({
                id: jobId,
                mode: mode.id,
                sourceGuildId: preflight.sourceGuildId,
                sourceGuildName: preflight.sourceGuildName,
                targetGuildId: preflight.targetGuildId,
                targetGuildName: preflight.targetGuildName,
                status: "RUNNING",
                requestedAmount: preflight.requestedQuota,
                selectedAmount: freshReadyCount,
                joinedCount: 0,
                alreadyCount: 0,
                failedCount: 0,
                processedCount: 0,
                retryCount: 0,
                currentConcurrency: 8,
                currentThroughput: 0.0,
                recoveryCount: 0,
                candidateCursor: null,
                lastError: null,
                startedByUserId: session.startedByUserId,
                startedByChannelId: session.channelId,
                createdAt: Date.now(),
                updatedAt: Date.now()
            });
        } catch (err) {
            if (err?.code === "ACTIVE_CAMPAIGN_EXISTS" || String(err?.message || "").includes("UNIQUE constraint failed")) {
                return null;
            }
            throw err;
        }
    }

    async _refreshCampaignStartSnapshot({ client, preflight, mode, tokenManager }) {
        try {
            const refreshRes = await refreshLiveTargetAndCount({ client, preflight, mode, tokenManager });
            if (!refreshRes.ok) {
                return {
                    ...refreshRes,
                    retryable: refreshRes.retryable ?? true
                };
            }
            if (refreshRes.readyCount === 0) {
                return {
                    ok: false,
                    retryable: false,
                    error: "ไม่พบสมาชิกที่พร้อมดึงเข้าเซิร์ฟเวอร์ในขณะนี้ (หรือทุกคนอยู่ในเซิร์ฟเวอร์เรียบร้อยแล้ว)"
                };
            }
            return refreshRes;
        } catch (err) {
            const sanitizedMsg = sanitizeUserFacingError(err?.message || "เกิดข้อผิดพลาดในการเชื่อมต่อ");
            return {
                ok: false,
                retryable: true,
                error: `ไม่สามารถตรวจสอบรายชื่อสมาชิกปัจจุบันของเซิร์ฟเวอร์ปลายทางได้: ${sanitizedMsg}`
            };
        }
    }

    _associateCampaignPanel({ repository, session, preflight, jobId, freshReadyCount, client }) {
        let panelGuildId = session.guildId || (session.channelId ? client?.channels?.cache?.get?.(session.channelId)?.guildId : null) || null;
        try {
            const panel = repository.findPanelByChannelId(session.channelId);
            if (panel) {
                panelGuildId = panelGuildId || panel.guildId || null;
                repository.savePanel({
                    ...panel,
                    activeJobId: jobId,
                    requestedAmount: preflight.requestedQuota,
                    lastReadyCount: freshReadyCount
                });
            }
        } catch (err) {
            // Best-effort panel association; log warning and continue
            console.warn(`[JoinCampaign] ⚠️ Best-effort panel association skipped for channel ${session.channelId}: ${err?.message}`);
        }
        return panelGuildId;
    }

    async _markCampaignJobFailed({ repository, client, session, preflight, jobId, mode, freshReadyCount, error }) {
        const rawErrorMsg = error?.message || "ไม่สามารถเริ่มต้น Worker ได้";
        const errorMsg = sanitizeUserFacingError(rawErrorMsg);
        try {
            repository.updateJob(jobId, {
                status: "FAILED",
                lastError: errorMsg,
                completedAt: Date.now()
            });
            await updatePanelFailureState({
                client,
                repository,
                channelId: session.channelId,
                jobId,
                errorMsg,
                mode,
                targetGuildName: preflight.targetGuildName,
                sourceGuildName: preflight.sourceGuildName,
                readyCount: freshReadyCount
            });
        } catch {
            // Best-effort cleanup of failure state; ignore secondary errors during rollback
        }
        return errorMsg;
    }

    _dispatchCampaignStartedWebhook({ client, session, preflight, mode, panelGuildId, freshReadyCount }) {
        try {
            const targetGuild = client?.guilds?.cache?.get?.(preflight.targetGuildId) || null;
            const targetUrl = buildDiscordGuildUrl(preflight.targetGuildId);
            const targetLink = formatBlueLink(preflight.targetGuildName, targetUrl, preflight.targetGuildName);
            const sourceUrl = preflight.sourceGuildId ? buildDiscordGuildUrl(preflight.sourceGuildId) : null;
            const sourceLink = preflight.sourceGuildId
                ? formatBlueLink(preflight.sourceGuildName || preflight.sourceGuildId, sourceUrl, preflight.sourceGuildName)
                : null;
            const resolvedPanelGuildId = panelGuildId || targetGuild?.id || preflight.targetGuildId;
            const panelUrl = session.channelId ? buildDiscordChannelUrl(resolvedPanelGuildId, session.channelId) : null;
            const actorUser = session.startedByUserId ? client?.users?.cache?.get?.(session.startedByUserId) : null;
            const actorText = session.startedByUserId
                ? `<@${session.startedByUserId}> · \`${actorUser?.tag || session.startedByUserId}\` (\`${session.startedByUserId}\`)`
                : "Owner Dashboard";

            sendWebhookEvent({
                target: "LOG",
                severity: "INFO",
                category: "CAMPAIGN",
                code: "join_campaign.started",
                title: "เริ่มแคมเปญดึงสมาชิก (/join-panel)",
                description: `เริ่มดึงสมาชิกเข้า ${targetLink} (เป้าหมาย ${preflight.requestedQuota} คน)`,
                fields: [
                    { name: "ผู้สั่ง", value: actorText, inline: false, raw: true },
                    { name: "เซิร์ฟเวอร์ปลายทาง", value: `${targetLink} (\`${preflight.targetGuildId}\`)`, inline: true, raw: true },
                    ...(sourceLink ? [{ name: "เซิร์ฟเวอร์ต้นทาง", value: `${sourceLink} (\`${preflight.sourceGuildId}\`)`, inline: true, raw: true }] : []),
                    { name: "โหมด / โควตา", value: `${mode.id} · ${preflight.requestedQuota} คน (พร้อมดึง ${freshReadyCount} คน)`, inline: true, raw: true },
                    ...(panelUrl ? [{ name: "ตำแหน่งแผง", value: formatBlueLink("เปิดห้องแผง /join-panel", panelUrl), inline: true, raw: true }] : [])
                ],
                sourceIconUrl: getDiscordGuildIconUrl(targetGuild),
                thumbnailUrl: getDiscordAvatarUrl(actorUser)
            }).catch(() => {});
        } catch {}
    }

    async confirmAndStartCampaign({ stageId, client, repository, tokenManager = oauthTokenManager, discord = null }) {
        if (confirmingStageIds.has(stageId)) {
            return {
                ok: false,
                retryable: true,
                error: "กำลังตรวจสอบและเริ่มงานชุดนี้ กรุณารอสักครู่ครับ"
            };
        }

        const session = stagedSessions.get(stageId);
        if (!session) {
            return {
                ok: false,
                retryable: false,
                error: "ข้อมูลการเตรียมงานหมดอายุแล้ว กรุณากดเริ่มงานใหม่อีกครั้งนะครับ"
            };
        }

        confirmingStageIds.add(stageId);
        try {
            if (this.isRunning || _hasActiveSqlJob(repository)) {
                return {
                    ok: false,
                    retryable: true,
                    error: "ตอนนี้มีงานดึงสมาชิกกำลังทำงานอยู่ กรุณารอให้งานเดิมเสร็จก่อนนะครับ"
                };
            }

            const jobId = `camp_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
            const mode = getMode(session.modeId);
            const { preflight } = session;

            const refreshRes = await this._refreshCampaignStartSnapshot({ client, preflight, mode, tokenManager });
            if (!refreshRes.ok) return refreshRes;

            const { targetMemberIds: freshTargetMemberIds, readyCount: freshReadyCount } = refreshRes;
            const job = this._createCampaignJobRecord(repository, { jobId, mode, preflight, freshReadyCount, session });
            if (!job) {
                return {
                    ok: false,
                    retryable: true,
                    error: "ตอนนี้มีงานดึงสมาชิกกำลังทำงานอยู่ กรุณารอให้งานเดิมเสร็จก่อนนะครับ"
                };
            }

            stagedSessions.delete(stageId);

            const panelGuildId = this._associateCampaignPanel({ repository, session, preflight, jobId, freshReadyCount, client });

            try {
                const startResult = await campaignWorker.startWorker({
                    job: {
                        ...job,
                        guildId: panelGuildId || preflight.targetGuildId,
                        startedByChannelId: session.channelId,
                        webhookUrl: session.webhookUrl,
                        targetMemberIds: freshTargetMemberIds
                    },
                    client,
                    repository,
                    ...(tokenManager ? { tokenManager } : {}),
                    ...(discord ? { discord } : {})
                });

                if (startResult?.workerPromise) {
                    startResult.workerPromise.catch((loopErr) => this._markCampaignJobFailed({
                        repository, client, session, preflight, jobId, mode, freshReadyCount,
                        error: loopErr?.message ? loopErr : new Error("Worker loop terminated unexpectedly")
                    }));
                }
            } catch (err) {
                const errorMsg = await this._markCampaignJobFailed({ repository, client, session, preflight, jobId, mode, freshReadyCount, error: err });
                return {
                    ok: false,
                    error: `ไม่สามารถเริ่มงานได้: ${errorMsg}`
                };
            }

            startedStageIds.add(stageId);
            setTimeout(() => {
                startedStageIds.delete(stageId);
            }, 15 * 60 * 1000).unref();

            this._dispatchCampaignStartedWebhook({ client, session, preflight, mode, panelGuildId, freshReadyCount });

            return {
                ok: true,
                jobId,
                requestedAmount: preflight.requestedQuota,
                message: `เริ่มดึงสมาชิกเข้าสู่ **${preflight.targetGuildName}** เรียบร้อยแล้ว ระบบจะอัปเดตความคืบหน้าให้ทราบอย่างต่อเนื่องครับ`
            };
        } finally {
            confirmingStageIds.delete(stageId);
        }
    }

    getStatus(repository) {
        if (!repository) {
            return {
                isRunning: false,
                active: null,
                last: null,
                activeJob: null,
                lastCompletedJob: null
            };
        }

        const activeJob = repository.findActiveRunningJob();
        const recentJobs = repository.listRecentJobs({ limit: 1 });
        const lastJob = recentJobs.length > 0 ? recentJobs[0] : null;

        const formatForDashboard = (job) => {
            if (!job) return null;
            return {
                id: job.id,
                mode: job.mode,
                targetGuildId: job.targetGuildId,
                target_guild_id: job.targetGuildId,
                targetGuildName: job.targetGuildName,
                target_guild_name: job.targetGuildName,
                sourceGuildId: job.sourceGuildId,
                source_guild_id: job.sourceGuildId,
                sourceGuildName: job.sourceGuildName,
                source_guild_name: job.sourceGuildName,
                status: (job.status || "").toLowerCase(),
                requestedAmount: job.requestedAmount,
                requested_amount: job.requestedAmount,
                maxUsers: job.requestedAmount,
                joinedCount: job.joinedCount,
                joined_count: job.joinedCount,
                joined: job.joinedCount,
                alreadyCount: job.alreadyCount,
                already_count: job.alreadyCount,
                already_member_count: job.alreadyCount,
                alreadyMember: job.alreadyCount,
                failedCount: job.failedCount,
                failed_count: job.failedCount,
                failed: job.failedCount,
                processedCount: job.processedCount,
                processed_count: job.processedCount,
                retryCount: job.retryCount,
                retry_count: job.retryCount,
                currentConcurrency: job.currentConcurrency,
                current_concurrency: job.currentConcurrency,
                currentThroughput: job.currentThroughput || 0,
                current_throughput: job.currentThroughput || 0,
                createdAt: job.createdAt,
                created_at: job.createdAt,
                started_at: job.createdAt,
                completedAt: job.completedAt,
                completed_at: job.completedAt,
                durationMs: calculateJobDurationMs(job),
                duration_ms: calculateJobDurationMs(job)
            };
        };

        const isActiveJobStatus = Boolean(lastJob && ["RUNNING", "STAGE", "INTERRUPTED"].includes(String(lastJob.status || "").toUpperCase()));
        const completedCandidate = lastJob && !isActiveJobStatus ? lastJob : null;
        const activeFormatted = formatForDashboard(activeJob);
        const lastFormatted = formatForDashboard(completedCandidate);

        return {
            isRunning: this.isRunning || Boolean(activeJob),
            active: activeFormatted,
            last: lastFormatted,
            activeJob,
            lastCompletedJob: completedCandidate
        };
    }

    getHistory(repository, { limit = 20, offset = 0 } = {}) {
        if (!repository) return [];
        const raw = repository.listRecentJobs({ limit, offset });
        return raw.map(job => {
            const durationMs = calculateJobDurationMs(job);
            return {
                id: job.id,
                mode: job.mode,
                targetGuildId: job.targetGuildId,
                target_guild_id: job.targetGuildId,
                targetGuildName: job.targetGuildName,
                target_guild_name: job.targetGuildName,
                sourceGuildId: job.sourceGuildId,
                source_guild_id: job.sourceGuildId,
                sourceGuildName: job.sourceGuildName,
                source_guild_name: job.sourceGuildName,
                status: (job.status || "").toLowerCase(),
                requestedAmount: job.requestedAmount,
                requested_amount: job.requestedAmount,
                joinedCount: job.joinedCount,
                joined_count: job.joinedCount,
                alreadyCount: job.alreadyCount,
                already_count: job.alreadyCount,
                already_member_count: job.alreadyCount,
                failedCount: job.failedCount,
                failed_count: job.failedCount,
                processedCount: job.processedCount,
                processed_count: job.processedCount,
                retryCount: job.retryCount,
                retry_count: job.retryCount,
                currentConcurrency: job.currentConcurrency,
                current_concurrency: job.currentConcurrency,
                currentThroughput: job.currentThroughput || 0,
                current_throughput: job.currentThroughput || 0,
                createdAt: job.createdAt,
                created_at: job.createdAt,
                started_at: job.createdAt,
                completedAt: job.completedAt,
                completed_at: job.completedAt,
                durationMs,
                duration_ms: durationMs
            };
        });
    }

    getMetrics(repository) {
        if (!repository) return { totalJobs: 0, totalCampaigns: 0, totalJoined: 0, totalProcessed: 0, totalFailed: 0, successRatePercent: 0 };
        return repository.getMetrics();
    }
}

module.exports = new JoinCampaignService();
