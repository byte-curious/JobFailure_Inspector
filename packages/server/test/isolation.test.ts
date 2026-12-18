import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import fastifyJwt from "@fastify/jwt";
import { prisma } from "../src/database/db.js";
import { authRoutes } from "../src/routes/auth.js";
import { inspectorRoutes } from "../src/routes/inspector.js";
import { failureRoute } from "../src/routes/failures.js";

describe("Multi-Tenant Job Feed Isolation", () => {
    const emailA = "tenant-a-isolation@testcompany.com";
    const sandboxQueue = "isolation-sandbox-queue";
    const server = Fastify();
    let tokenA = "";
    let apiKeyA = "";
    let sandboxJobId = "";

   async function cleanup() {
        try {
            await prisma.user.deleteMany({ where: { email: emailA } });
            await prisma.jobAttempts.deleteMany({ where: { job: { queueName: sandboxQueue } } });
            await prisma.job.deleteMany({ where: { queueName: sandboxQueue } });
        } catch (err: any) {
            console.error("PRISMA ERROR CODE:", err.code);
            console.error("PRISMA ERROR MESSAGE:", err.message);
            console.error("PRISMA META:", err.meta);
            throw err;
        }
    }

   before(async () => {
        server.register(fastifyJwt, { secret: "test-secret" });
        server.register(authRoutes);
        server.register(inspectorRoutes);
        server.register(failureRoute);
        await server.ready();

        // Warm up connection in case Neon compute was sleeping
        for (let i = 0; i < 3; i++) {
            try {
                await prisma.$queryRaw`SELECT 1`;
                break;
            } catch {
                await new Promise((r) => setTimeout(r, 1000));
            }
        }

        await cleanup();

        const sandboxJob = await prisma.job.create({
            data: {
                queueName: sandboxQueue,
                externalJobId: "sandbox_1",
                status: "FAILED",
            },
        });
        sandboxJobId = sandboxJob.id;

        const signupRes = await server.inject({
            method: "POST",
            url: "/v1/auth/signup",
            payload: {
                email: emailA,
                password: "SuperSecurePassword123!",
                projectName: "Tenant A",
            },
        });
        tokenA = signupRes.json().token;
        apiKeyA = signupRes.json().project.apiKey;
    });
    
    after(async () => {
        await cleanup();
        await server.close();
    });

    it("should return 0 jobs for a brand-new workspace and never leak sandbox jobs", async () => {
        const res = await server.inject({
            method: "GET",
            url: "/v1/jobs",
            headers: { authorization: `Bearer ${tokenA}` },
        });
        assert.equal(res.statusCode, 200);
        assert.equal(res.json().pagination.totalCount, 0);
        assert.deepEqual(res.json().data, []);

        const detailRes = await server.inject({
            method: "GET",
            url: `/v1/jobs/${sandboxJobId}`,
            headers: { authorization: `Bearer ${tokenA}` },
        });
        assert.equal(detailRes.statusCode, 404);
    });

    it("should keep tenant sample failures hidden from the public sandbox", async () => {
        const ingestRes = await server.inject({
            method: "POST",
            url: "/v1/events/failure",
            headers: { authorization: `Bearer ${apiKeyA}` },
            payload: {
                queueName: "tenant-a-queue",
                jobId: "sample_1",
                attemptNumber: 1,
                durationMs: 1200,
                error: { name: "TimeoutError", message: "Sample crash" },
            },
        });
        assert.equal(ingestRes.statusCode, 201);
        const tenantJobId = ingestRes.json().jobId;

        const tenantList = await server.inject({
            method: "GET",
            url: "/v1/jobs",
            headers: { authorization: `Bearer ${tokenA}` },
        });
        assert.equal(tenantList.json().pagination.totalCount, 1);

        const sandboxList = await server.inject({
            method: "GET",
            url: "/v1/jobs?limit=100",
        });
        const leaked = sandboxList.json().data.find((j: any) => j.id === tenantJobId);
        assert.equal(leaked, undefined, "Public sandbox must not expose tenant jobs");

        const sandboxDetail = await server.inject({
            method: "GET",
            url: `/v1/jobs/${tenantJobId}`,
        });
        assert.equal(sandboxDetail.statusCode, 404);
    });
});
