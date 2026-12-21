import { ObjectId } from "bson";
import type { Mock } from "vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AtlasTools } from "@mongodb-js/mcp-tools-atlas";
import {
    defaultTestConfig,
    expectDefined,
    getResponseContent,
    setupIntegrationTest,
} from "../../integrationHelpers.js";
import { assertApiClientIsAvailable, describeWithAtlas } from "./atlasHelpers.js";

describeWithAtlas("atlas-list-access-logs", (integration) => {
    it("should have correct metadata", async () => {
        const { tools } = await integration.mcpClient().listTools();
        const tool = tools.find((t) => t.name === "atlas-list-access-logs");
        expectDefined(tool);
        expect(tool.inputSchema.type).toBe("object");
        expectDefined(tool.inputSchema.properties);
        for (const prop of [
            "projectId",
            "clusterName",
            "hostname",
            "authResult",
            "ipAddress",
            "start",
            "end",
            "limit",
        ]) {
            expect(tool.inputSchema.properties).toHaveProperty(prop);
        }
    });
});

describe("mocked atlas-list-access-logs", () => {
    const integration = setupIntegrationTest(
        () => ({
            ...defaultTestConfig,
            apiClientId: process.env.MDB_MCP_API_CLIENT_ID || "test-client",
            apiClientSecret: process.env.MDB_MCP_API_CLIENT_SECRET || "test-secret",
            apiBaseUrl: process.env.MDB_MCP_API_BASE_URL ?? "https://cloud-dev.mongodb.com",
        }),
        { tools: AtlasTools }
    );

    let mockAccessHistory: Mock;
    let mockGetCluster: Mock;
    let projectId: string;

    beforeEach(() => {
        projectId = new ObjectId().toString();
        mockAccessHistory = vi.fn().mockResolvedValue({
            accessLogs: [
                {
                    timestamp: "2026-01-01T00:00:00Z",
                    username: "alice",
                    ipAddress: "1.2.3.4",
                    authResult: true,
                    authSource: "admin",
                    hostname: "h1",
                    logLine: "should not appear",
                },
                {
                    timestamp: "2026-01-01T00:01:00Z",
                    username: "mallory",
                    ipAddress: "5.6.7.8",
                    authResult: false,
                    authSource: "admin",
                    failureReason: "AuthenticationFailed",
                    hostname: "h1",
                },
            ],
        });
        const session = integration.mcpServer();
        assertApiClientIsAvailable(session);
        session.apiClient.getAccessHistoryCluster = mockAccessHistory;
        mockGetCluster = vi.fn().mockResolvedValue({
            name: "mockCluster",
            paused: false,
            connectionStrings: { standard: "mongodb://mockcluster-shard-00-00.ab1cd.mongodb.net:27017" },
            replicationSpecs: [{ regionConfigs: [{ providerName: "AWS", electableSpecs: { instanceSize: "M10" } }] }],
        });
        session.apiClient.getCluster = mockGetCluster;
    });

    afterEach(() => {
        vi.clearAllMocks();
    });

    it("returns access logs with a failure summary", async () => {
        const response = await integration.mcpClient().callTool({
            name: "atlas-list-access-logs",
            arguments: { projectId, clusterName: "mockCluster" },
        });

        const content = getResponseContent(response.content);
        expect(content).toContain("<untrusted-user-data-");
        expect(content).toContain("mallory");
        expect(content).toContain("AuthenticationFailed");
        expect(content).not.toContain("should not appear");
        expect(mockAccessHistory).toHaveBeenCalledOnce();
    });

    it("returns a non-error explanation for a free cluster without calling access history", async () => {
        mockGetCluster.mockResolvedValue({
            name: "mockCluster",
            paused: false,
            connectionStrings: { standard: "mongodb://mockcluster-shard-00-00.ab1cd.mongodb.net:27017" },
            replicationSpecs: [{ regionConfigs: [{ providerName: "TENANT", electableSpecs: { instanceSize: "M0" } }] }],
        });

        const response = await integration.mcpClient().callTool({
            name: "atlas-list-access-logs",
            arguments: { projectId, clusterName: "mockCluster" },
        });

        expect(response.isError).toBeUndefined();
        expect(getResponseContent(response.content)).toContain("dedicated");
        expect(mockAccessHistory).not.toHaveBeenCalled();
    });
});
