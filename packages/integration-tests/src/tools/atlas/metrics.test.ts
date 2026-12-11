import { ObjectId } from "bson";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import { AtlasTools } from "@mongodb-js/mcp-tools-atlas";
import {
    defaultTestConfig,
    expectDefined,
    getResponseContent,
    setupIntegrationTest,
} from "../../integrationHelpers.js";
import { assertApiClientIsAvailable, describeWithAtlas } from "./atlasHelpers.js";

describeWithAtlas("atlas-get-metrics", (integration) => {
    it("should have correct metadata", async () => {
        const { tools } = await integration.mcpClient().listTools();
        const getMetrics = tools.find((tool) => tool.name === "atlas-get-metrics");
        expectDefined(getMetrics);
        expect(getMetrics.inputSchema.type).toBe("object");
        expectDefined(getMetrics.inputSchema.properties);
        expect(getMetrics.inputSchema.properties).toHaveProperty("projectId");
        expect(getMetrics.inputSchema.properties).toHaveProperty("clusterName");
        expect(getMetrics.inputSchema.properties).toHaveProperty("scope");
        expect(getMetrics.inputSchema.properties).toHaveProperty("processId");
        expect(getMetrics.inputSchema.properties).toHaveProperty("metrics");
        expect(getMetrics.inputSchema.properties).toHaveProperty("granularity");
        expect(getMetrics.inputSchema.properties).toHaveProperty("includeSeries");
    });

    it("returns an error for a non-existent cluster", async () => {
        const response = await integration.mcpClient().callTool({
            name: "atlas-get-metrics",
            arguments: { projectId: new ObjectId().toString(), clusterName: "does-not-exist" },
        });

        expect(response.isError).toBe(true);
    });
});

describe("mocked atlas-get-metrics", () => {
    const integration = setupIntegrationTest(
        () => ({
            ...defaultTestConfig,
            apiClientId: process.env.MDB_MCP_API_CLIENT_ID || "test-client",
            apiClientSecret: process.env.MDB_MCP_API_CLIENT_SECRET || "test-secret",
            apiBaseUrl: process.env.MDB_MCP_API_BASE_URL ?? "https://cloud-dev.mongodb.com",
        }),
        { tools: AtlasTools }
    );

    const processId = "ac-prod-shard-00-00.ab1cd.mongodb.net:27017";
    let mockGetCluster: Mock;
    let mockListGroupProcesses: Mock;
    let mockGetProcessMeasurements: Mock;

    beforeEach(() => {
        mockGetCluster = vi.fn().mockResolvedValue({
            name: "prod",
            paused: false,
            connectionStrings: { standard: "mongodb://prod-shard-00-00.ab1cd.mongodb.net:27017" },
            replicationSpecs: [{ regionConfigs: [{ providerName: "AWS", electableSpecs: { instanceSize: "M10" } }] }],
        });
        mockListGroupProcesses = vi.fn().mockResolvedValue({
            results: [
                {
                    id: processId,
                    hostname: "ac-prod-shard-00-00.ab1cd.mongodb.net",
                    userAlias: "prod-shard-00-00.ab1cd.mongodb.net",
                    port: 27017,
                    typeName: "REPLICA_PRIMARY",
                },
            ],
            totalCount: 1,
        });
        mockGetProcessMeasurements = vi.fn().mockResolvedValue({
            measurements: [
                {
                    name: "CONNECTIONS",
                    units: "SCALAR",
                    dataPoints: [
                        { timestamp: "2026-01-01T00:00:00Z", value: 10 },
                        { timestamp: "2026-01-01T00:01:00Z", value: 30 },
                        { timestamp: "2026-01-01T00:02:00Z", value: 20 },
                    ],
                },
            ],
        });

        const session = integration.mcpServer();
        assertApiClientIsAvailable(session);
        session.apiClient.getCluster = mockGetCluster;
        session.apiClient.listGroupProcesses = mockListGroupProcesses;
        session.apiClient.getProcessMeasurements = mockGetProcessMeasurements;
    });

    afterEach(() => {
        vi.clearAllMocks();
    });

    it("returns a summary table of process metrics", async () => {
        const response = await integration.mcpClient().callTool({
            name: "atlas-get-metrics",
            arguments: { projectId: new ObjectId().toString(), clusterName: "prod" },
        });

        expect(response.isError).toBeUndefined();
        const content = getResponseContent(response.content);
        expect(content).toContain("<untrusted-user-data-");
        expect(content).toContain("| CONNECTIONS | SCALAR | 20 | 10 | 30 | 20 |");
        expect(mockGetProcessMeasurements).toHaveBeenCalledTimes(1);
    });
});
