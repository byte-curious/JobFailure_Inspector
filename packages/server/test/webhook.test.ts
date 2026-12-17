import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import fastifyJwt from "@fastify/jwt";
import { prisma } from "../src/database/db.js";
import { authRoutes } from "../src/routes/auth.js";
import { inspectorRoutes } from "../src/routes/inspector.js";

describe("Project Webhook Validation & Persistence", () => {
    const testEmail = "webhook-tester@testcompany.com";
    const server = Fastify();
    let jwtToken = "";
    let projectId = "";

    before(async () => {
        server.register(fastifyJwt, { secret: "test-secret" });
        server.register(authRoutes);
        server.register(inspectorRoutes);
        await server.ready();

        await prisma.user.deleteMany({ where: { email: testEmail } });

        const signup = await server.inject({
            method: "POST",
            url: "/v1/auth/signup",
            payload: {
                email: testEmail,
                password: "SuperSecurePassword123!",
                projectName: "Webhook Test Project",
            },
        });
        const body = signup.json();
        jwtToken = body.token;
        projectId = body.project.id;
    });

    after(async () => {
        await prisma.user.deleteMany({ where: { email: testEmail } });
        await server.close();
    });

    it("should reject unauthenticated webhook updates with 401", async () => {
        const res = await server.inject({
            method: "POST",
            url: "/v1/projects/webhook",
            payload: { webhookUrl: "https://discord.com/api/webhooks/test/mock" },
        });
        assert.equal(res.statusCode, 401);
    });

    it("should reject malformed webhook URLs like 'not a url' with 400", async () => {
        const res = await server.inject({
            method: "POST",
            url: "/v1/projects/webhook",
            headers: { authorization: `Bearer ${jwtToken}` },
            payload: { webhookUrl: "not a url", projectId },
        });
        assert.equal(res.statusCode, 400);
        assert.equal(res.json().error, "INVALID_URL");
    });

    it("should save a valid webhook URL to the authenticated user's project and persist on reload", async () => {
        const validWebhookUrl = "https://discord.com/api/webhooks/mock-channel/mock-token";
        const saveRes = await server.inject({
            method: "POST",
            url: "/v1/projects/webhook",
            headers: { authorization: `Bearer ${jwtToken}` },
            payload: { webhookUrl: validWebhookUrl, projectId },
        });

        assert.equal(saveRes.statusCode, 200);
        assert.equal(saveRes.json().webhookUrl, validWebhookUrl);
        assert.equal(saveRes.json().host, "discord.com");

        // Simulate page reload via diagnostics + auth/me
        const diagRes = await server.inject({
            method: "GET",
            url: "/v1/system/diagnostics",
            headers: { authorization: `Bearer ${jwtToken}` },
        });
        assert.equal(diagRes.statusCode, 200);
        assert.equal(diagRes.json().webhook.isConfigured, true);
        assert.equal(diagRes.json().webhook.host, "discord.com");
        assert.equal(diagRes.json().webhook.url, validWebhookUrl);

        const meRes = await server.inject({
            method: "GET",
            url: "/v1/auth/me",
            headers: { authorization: `Bearer ${jwtToken}` },
        });
        assert.equal(meRes.statusCode, 200);
        assert.equal(meRes.json().projects[0].webhookUrl, validWebhookUrl);
    });
});
