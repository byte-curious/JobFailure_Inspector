import type { FastifyPluginAsync } from "fastify";
import { classifyAttempt } from "../services/classifier.js";
import { eventBus } from "../utils/event-bus.js";
import { prisma } from "../database/db.js";
import type { JobStatus } from "../generated/prisma/enums.js";
import { computeExecutionDiff } from "../services/diff.js";
import { Prisma } from "../generated/prisma/client.js";

type JobsQuery = {
    queue?: string;
    status?: JobStatus;
    page?: number;
    limit?: number;
};

function parseValidWebhookUrl(raw?: string | null): URL | null {
    if (!raw || typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
            return null;
        }
        if (!parsed.hostname) return null;
        return parsed;
    } catch {
        return null;
    }
}

// Helper: Extract Project from API Key (Multi-Tenant Isolation)
async function resolveProject(request: any, fastify: any) {
    // 1. Check API Key first (for Worker SDK and CLI)
    const authHeader = request.headers.authorization;
    const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;

    if (bearerToken?.startsWith("insp_live_")) {
        const project = await prisma.project.findUnique({
            where: { apiKey: bearerToken },
            select: { id: true, name: true, webhookUrl: true },
        });
        if (project) return project;
    }

    // 2. Check JWT User Session (for Logged-in Web Users!)
    if (bearerToken) {
        try {
            const decoded = fastify.jwt.verify(bearerToken) as { userId: string };
            if (decoded?.userId) {
                const userProject = await prisma.project.findFirst({
                    where: { userId: decoded.userId },
                    orderBy: { createdAt: "asc" },
                    select: { id: true, name: true, webhookUrl: true },
                });
                if (userProject) return userProject;
            }
        } catch {
            // Invalid JWT token -> Fallback to sandbox
        }
    }

    return null; // Guest user in Public Sandbox!
}

export const inspectorRoutes: FastifyPluginAsync = async (fastify) => {

    //   GET /v1/jobs (Paginated List with Multi-Tenant Scoping)
    fastify.get<{ Querystring: JobsQuery }>(
        "/v1/jobs",
        {
            schema: {
                querystring: {
                    type: "object",
                    properties: {
                        queue: { type: "string" },
                        status: { type: "string", enum: ["FAILED", "DEAD_LETTER", "RESOLVED"] },
                        page: { type: "integer", minimum: 1, default: 1 },
                        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
                    },
                },
            },
        },
        async (request, reply) => {
            const project = await resolveProject(request, fastify);
            const page = request.query.page ?? 1;
            const limit = request.query.limit ?? 20;
            const skip = (page - 1) * limit;

            // Strict Tenant Isolation: If API key provided, only show that project's jobs!
            const where: any = {
                ...(project ? { projectId: project.id } : {}),
                ...(request.query.queue ? { queueName: request.query.queue } : {}),
                ...(request.query.status ? { status: request.query.status } : {}),
            };

            const [jobs, totalCnt, queues] = await Promise.all([
                prisma.job.findMany({
                    where,
                    skip,
                    take: limit,
                    orderBy: { updatedAt: "desc" },
                    include: {
                        attempts: {
                            orderBy: { attemptNumber: "desc" },
                            take: 1,
                            select: {
                                attemptNumber: true,
                                errorMessage: true,
                                errorName: true,
                                failedAt: true,
                                duration: true,
                            },
                        },
                    },
                }),
                prisma.job.count({ where }),
                prisma.job.findMany({
                    where: project ? { projectId: project.id } : {},
                    select: { queueName: true },
                    distinct: ["queueName"],
                }),
            ]);

            return reply.send({
                data: jobs.map((j) => ({
                    id: j.id,
                    externalJobId: j.externalJobId,
                    queueName: j.queueName,
                    status: j.status,
                    totalAttempts: j.totalAttempts,
                    updatedAt: j.updatedAt,
                    latestAttempt: j.attempts[0] ?? null,
                })),
                pagination: {
                    totalCount: totalCnt,
                    page,
                    limit,
                    totalPages: Math.ceil(totalCnt / limit),
                },
                availableQueues: queues.map((q) => q.queueName),
            });
        }
    );

    //  GET /v1/jobs/:id (Full Details + Tenant Isolation)
    fastify.get<{ Params: { id: string } }>("/v1/jobs/:id", async (request, reply) => {
        const project = await resolveProject(request, fastify);

        const job = await prisma.job.findFirst({
            where: {
                id: request.params.id,
                ...(project ? { projectId: project.id } : {}), // Strictly scoped!
            },
            include: {
                attempts: {
                    orderBy: { attemptNumber: "asc" },
                },
            },
        });

        if (!job) {
            return reply.code(404).send({
                error: "NOT_FOUND",
                message: `Job not found.`,
            });
        }

        const latestAttempt = job.attempts[job.attempts.length - 1];
        const previousStoredAttempt = job.attempts.length > 1 ? job.attempts[job.attempts.length - 2] : null;

        const diff = latestAttempt ? computeExecutionDiff(latestAttempt, previousStoredAttempt) : null;
        const classification = latestAttempt
            ? await classifyAttempt(
                {
                    jobId: job.id,
                    attemptNumber: latestAttempt.attemptNumber,
                    errorFingerprint: latestAttempt.errorFingerprint,
                    failedAt: latestAttempt.failedAt,
                },
                job.queueName
            )
            : null;

        return reply.send({
            job: {
                id: job.id,
                externalJobId: job.externalJobId,
                queueName: job.queueName,
                status: job.status,
                totalAttempts: job.totalAttempts,
                createdAt: job.createdAt,
                updatedAt: job.updatedAt,
            },
            attempts: job.attempts,
            diff,
            classification,
        });
    });

    //  PATCH /v1/jobs/:id/status (REAL DATABASE MUTATION FOR RESOLVE / IGNORE)
    fastify.patch<{
        Params: { id: string };
        Body: { status: JobStatus; muteMinutes?: number };
    }>("/v1/jobs/:id/status", async (request, reply) => {
        const { status, muteMinutes } = request.body;

        const job = await prisma.job.findUnique({
            where: { id: request.params.id },
            include: { attempts: { orderBy: { attemptNumber: "desc" }, take: 1 } },
        });

        if (!job) {
            return reply.code(404).send({ error: "NOT_FOUND", message: "Job not found." });
        }

        // 1. Update Job status in PostgreSQL
        const updatedJob = await prisma.job.update({
            where: { id: job.id },
            data: { status },
        });

        // 2. If an incident exists, update its status or snooze it
        if (job.lastErrorFingerprint) {
            const mutedUntil = muteMinutes ? new Date(Date.now() + muteMinutes * 60 * 1000) : null;

            await prisma.incident.updateMany({
                where: {
                    queueName: job.queueName,
                    errorFingerprint: job.lastErrorFingerprint,
                },
                data: {
                    status: status === "RESOLVED" ? "RESOLVED" : "OPEN",
                    ...(mutedUntil ? { mutedUntil } : {}),
                },
            });
        }

        return reply.send({ success: true, status: updatedJob.status });
    });

    //  GET /v1/jobs/:id/replay-bundle (Export Sanitized Replay Bundle)
    fastify.get<{ Params: { id: string } }>("/v1/jobs/:id/replay-bundle", async (request, reply) => {
        const job = await prisma.job.findUnique({
            where: { id: request.params.id },
            include: {
                attempts: {
                    orderBy: { attemptNumber: "desc" },
                    take: 1,
                },
            },
        });

        if (!job || job.attempts.length === 0) {
            return reply.code(404).send({ error: "NOT_FOUND", message: "Job not found or has no attempts." });
        }

        const latestAttempt = job.attempts[0];

        const httpFixtures = Array.isArray(latestAttempt.breadcrumbs)
            ? (latestAttempt.breadcrumbs as any[])
                .filter((b) => b.category === "http" && b.data?.url)
                .map((b) => ({
                    url: b.data.url,
                    method: b.data.method || "GET",
                    statusCode: b.data.statusCode || 200,
                    durationMs: b.data.durationMs || 0,
                }))
            : [];

        const replayBundle = {
            version: "1.0.0",
            exportedAt: new Date().toISOString(),
            job: {
                id: job.id,
                externalJobId: job.externalJobId,
                queueName: job.queueName,
                status: job.status,
                attemptNumber: latestAttempt.attemptNumber,
                totalAttempts: job.totalAttempts,
            },
            error: {
                name: latestAttempt.errorName,
                message: latestAttempt.errorMessage,
                stack: latestAttempt.errorStack,
                fingerprint: latestAttempt.errorFingerprint,
            },
            payload: latestAttempt.payload,
            httpFixtures,
            breadcrumbs: latestAttempt.breadcrumbs,
        };

        return reply.send(replayBundle);
    });

    //   GET /v1/events/stream (Live SSE Stream)
    fastify.get("/v1/events/stream", (request, reply) => {
        reply.hijack();

        const origin = process.env.CORS_ORIGIN || "*";
        reply.raw.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "Access-Control-Allow-Origin": origin,
        });

        reply.raw.write(`data: ${JSON.stringify({ type: "CONNECTED" })}\n\n`);

        const heartbeat = setInterval(() => {
            if (!reply.raw.writableEnded && reply.raw.writable) {
                try {
                    reply.raw.write(":ping\n\n");
                } catch {
                    clearInterval(heartbeat);
                }
            }
        }, 20000);

        const listener = (eventData: unknown) => {
            if (!reply.raw.writableEnded && reply.raw.writable) {
                try {
                    reply.raw.write(`data: ${JSON.stringify({ type: "NEW_FAILURE", data: eventData })}\n\n`);
                } catch {
                    cleanup();
                }
            }
        };

        eventBus.on("new_failure", listener);

        function cleanup() {
            clearInterval(heartbeat);
            eventBus.off("new_failure", listener);
        }

        request.raw.on("close", cleanup);
    });

    //  GET /v1/system/health (Per-Queue Stats & 3-Tier Storage Breakdown)
    fastify.get("/v1/system/health", async (request, reply) => {
        const project = await resolveProject(request, fastify);
        const projectFilter = project ? { projectId: project.id } : { projectId: null };

        const now = Date.now();
        const sevenDaysAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);
        const thirtyDaysAgo = new Date(now - 30 * 24 * 60 * 60 * 1000);
        const twentyFourHoursAgo = new Date(now - 24 * 60 * 60 * 1000);

        const [queues, totalJobs, hotCount, warmCount, hourlyBuckets] = await Promise.all([
            prisma.job.groupBy({
                by: ["queueName"],
                where: projectFilter,
                _count: { id: true },
            }),
            prisma.job.count({ where: projectFilter }),
            prisma.jobAttempts.count({
                where: {
                    failedAt: { gte: sevenDaysAgo },
                    job: projectFilter,
                },
            }),
            prisma.jobAttempts.count({
                where: {
                    failedAt: { lt: sevenDaysAgo, gte: thirtyDaysAgo },
                    payload: { equals: Prisma.DbNull },
                    job: projectFilter, // <── Isolated to tenant!
                },
            }),
            prisma.$queryRaw<Array<{ hour: string; count: bigint }>>`
                SELECT to_char(date_trunc('hour', a.failed_at), 'HH24:00') as hour, count(*)::int as count
                FROM job_attempts a
                JOIN jobs j ON a.job_id = j.id
                WHERE a.failed_at >= ${twentyFourHoursAgo}
                  AND (${project?.id || null}::text IS NULL AND j.project_id IS NULL OR j.project_id = ${project?.id || null})
                GROUP BY 1
                ORDER BY 1 ASC
            `,
        ]);

        return reply.send({
            totalQueues: queues.length,
            totalJobs,
            storageTiers: {
                hotTierCount: hotCount,
                warmTierCount: warmCount,
            },
            queues: queues.map((q) => ({
                name: q.queueName,
                failedJobsCount: q._count.id,
            })),
            hourlySpikes: hourlyBuckets.map((b) => ({
                hour: b.hour,
                count: Number(b.count),
            })),
        });
    });

    //   POST /v1/system/retention-sweep (Trigger Manual Storage Sweep)
    fastify.post("/v1/system/retention-sweep", async (request, reply) => {
        const { runRetentionSweep } = await import("../services/retention.js");
        const result = await runRetentionSweep(7, 30, 500);
        return reply.send({ success: true, result });
    });

    //  POST /v1/system/alerts/test (Send Live Test Webhook Notification)
    fastify.post<{ Body: { webhookUrl?: string } }>("/v1/system/alerts/test", async (request, reply) => {
        const project = await resolveProject(request, fastify);
        const rawInputUrl = request.body?.webhookUrl?.trim();

        if (rawInputUrl && !parseValidWebhookUrl(rawInputUrl)) {
            return reply.code(400).send({
                error: "INVALID_URL",
                message: "Please provide a valid HTTP or HTTPS webhook URL.",
            });
        }

        const targetUrl = rawInputUrl || project?.webhookUrl || process.env.WEBHOOK_URL;

        if (!targetUrl) {
            return reply.code(400).send({
                error: "NO_WEBHOOK_CONFIGURED",
                message: "No webhook URL configured. Save a webhook URL or pass 'webhookUrl' in the request.",
            });
        }

        const parsedTarget = parseValidWebhookUrl(targetUrl);
        if (!parsedTarget) {
            return reply.code(400).send({ error: "INVALID_URL", message: "Invalid webhook URL." });
        }

        const { formatSlackMessage, formatDiscordMessage } = await import("../services/outbox.js");
        const host = parsedTarget.hostname.toLowerCase();

        const testPayload = {
            event: "TEST_NOTIFICATION",
            queueName: "inspector-system",
            errorName: "VerificationSuccess",
            errorMessage: "Webhook delivery verified. Your JobInspector alert pipeline is operating normally.",
            reason: "Manual verification triggered from JobInspector Admin Console",
            timestamp: new Date().toISOString(),
            dashboardUrl: process.env.PUBLIC_URL || "http://localhost:3000",
        };

        const isSlack = host === "hooks.slack.com";
        const isDiscord =
            host === "discord.com" ||
            host === "discordapp.com" ||
            host === "ptb.discord.com" ||
            host === "canary.discord.com";
        const bodyPayload = isSlack
            ? formatSlackMessage(testPayload)
            : isDiscord
                ? formatDiscordMessage(testPayload)
                : testPayload;

        try {
            const res = await fetch(targetUrl, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(bodyPayload),
                signal: AbortSignal.timeout(3000),
            });

            if (!res.ok) {
                const text = await res.text();
                return reply.code(res.status).send({
                    success: false,
                    message: `Rejected by ${host} (${res.status}): ${text.slice(0, 100)}`,
                });
            }

            return reply.send({ success: true, host, status: res.status });
        } catch (err) {
            return reply.code(500).send({ success: false, message: (err as Error).message });
        }
    });

    //  GET /v1/system/diagnostics (Live Memory, DB Ping, & Architecture Health)
    fastify.get("/v1/system/diagnostics", async (request, reply) => {
        const project = await resolveProject(request, fastify);
        const mem = process.memoryUsage();

        let dbLatencyMs: number | null = null;
        let dbStatus = "HEALTHY";
        let queueGroups: any[] = [];
        let openIncidents: any[] = [];
        let pendingAlerts = 0;
        let deadAlerts = 0;

        // Strict Tenant Scoping:
        // If logged in -> show that project's queues!
        // If unauthenticated guest -> show Public Sandbox queues (projectId: null)!
        const projectFilter = project ? { projectId: project.id } : { projectId: null };
        const effectiveWebhook = project?.webhookUrl || process.env.WEBHOOK_URL || null;
        const parsedWebhook = parseValidWebhookUrl(effectiveWebhook);
        try {
            const startDb = Date.now();
            await prisma.$queryRaw`SELECT 1`;
            dbLatencyMs = Date.now() - startDb;

            [queueGroups, openIncidents, pendingAlerts, deadAlerts] = await Promise.all([
                prisma.job.groupBy({
                    by: ["queueName"],
                    where: projectFilter, //  
                    _count: { id: true },
                }),
                prisma.incident.findMany({
                    where: {
                        status: "OPEN",
                        ...projectFilter,  
                    },
                    select: { queueName: true, lastAlertKind: true },
                }),
                prisma.alertDelivery.count({
                    where: {
                        status: "PENDING",
                        ...(project ? { incident: { projectId: project.id } } : {}),
                    },
                }),
                prisma.alertDelivery.count({
                    where: {
                        status: "DEAD",
                        ...(project ? { incident: { projectId: project.id } } : {}),
                    },
                }),
            ]);
        } catch (dbErr) {
            dbStatus = "DEGRADED";
            fastify.log.warn({ err: dbErr }, "Database latency ping failed");
        }

        const openQueueSet = new Set(openIncidents.map((i) => i.queueName));

        // Format dynamic queue nodes
        const queuesTopology = queueGroups.map((q) => {
            const hasIncident = openQueueSet.has(q.queueName);
            return {
                name: q.queueName,
                failuresCount: q._count.id,
                status: hasIncident ? "DEGRADED" : "HEALTHY",
            };
        });

        return reply.send({
            server: {
                uptimeSeconds: Math.floor(process.uptime()),
                nodeVersion: process.version,
                port: Number(process.env.PORT) || 3000,
                memory: {
                    rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
                    heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
                    heapTotalMb: Math.round((mem.heapTotal / 1024 / 1024) * 10) / 10,
                },
            },
            database: {
                status: dbStatus,
                latencyMs: dbLatencyMs,
            },
            outbox: {
                status: "ACTIVE",
                pendingCount: pendingAlerts,
                deadCount: deadAlerts,
            },
            webhook: {
                isConfigured: Boolean(parsedWebhook),
                host: parsedWebhook ? parsedWebhook.hostname : null,
                url: project?.webhookUrl || null,
            },
            topology: {
                queues: queuesTopology,
            },
        });
    });

    //  POST /v1/projects/webhook (Save Custom Project Webhook URL)
    //  POST /v1/projects/webhook (Save Custom Project Webhook URL)
    fastify.post<{ Body: { webhookUrl: string; projectId?: string } }>("/v1/projects/webhook", async (request, reply) => {
        const project = await resolveProject(request, fastify);
        if (!project) {
            return reply.code(401).send({
                error: "UNAUTHORIZED",
                message: "Sign in or provide a valid project API key to save a webhook URL.",
            });
        }

        const parsed = parseValidWebhookUrl(request.body?.webhookUrl);
        if (!parsed) {
            return reply.code(400).send({
                error: "INVALID_URL",
                message: "Please provide a valid HTTP/HTTPS webhook URL (e.g. https://hooks.slack.com/services/...).",
            });
        }

        const requestedProjectId = request.body?.projectId;
        if (requestedProjectId && requestedProjectId !== project.id) {
            return reply.code(403).send({
                error: "FORBIDDEN",
                message: "You do not have permission to update this project's webhook.",
            });
        }

        const updated = await prisma.project.update({
            where: { id: project.id },
            data: { webhookUrl: parsed.toString() },
        });

        return reply.send({
            success: true,
            projectId: updated.id,
            webhookUrl: updated.webhookUrl,
            host: parsed.hostname,
        });
    });
};
