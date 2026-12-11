import { ObjectId } from "bson";
import { AtlasTools } from "@mongodb-js/mcp-tools-atlas";
import {
    defaultTestConfig,
    expectDefined,
    getResponseContent,
    setupIntegrationTest,
} from "../../integrationHelpers.js";
import { describeWithAtlas, withProject, assertApiClientIsAvailable } from "./atlasHelpers.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describeWithAtlas("atlas-list-processes", (integration) => {
    it("should have correct metadata", async () => {
        const { tools } = await integration.mcpClient().listTools();
        const listProcesses = tools.find((tool) => tool.name === "atlas-list-processes");
        expectDefined(listProcesses);
        expect(listProcesses.inputSchema.type).toBe("object");
        expectDefined(listProcesses.inputSchema.properties);
        expect(listProcesses.inputSchema.properties).toHaveProperty("projectId");
        expect(listProcesses.inputSchema.properties).toHaveProperty("clusterName");
        expect(listProcesses.inputSchema.properties).toHaveProperty("includeDetails");
    });

    withProject(integration, ({ getProjectId }) => {
        it("returns an error for a non-existent cluster", async () => {
            const response = await integration.mcpClient().callTool({
                name: "atlas-list-processes",
                arguments: { projectId: getProjectId(), clusterName: "nonexistent-cluster-xyz" },
            });

            expect(response.isError).toBe(true);
        });
    });
});

describe("mocked atlas-list-processes", () => {
    const integration = setupIntegrationTest(
        () => ({
            ...defaultTestConfig,
            apiClientId: process.env.MDB_MCP_API_CLIENT_ID || "test-client",
            apiClientSecret: process.env.MDB_MCP_API_CLIENT_SECRET || "test-secret",
            apiBaseUrl: process.env.MDB_MCP_API_BASE_URL ?? "https://cloud-dev.mongodb.com",
        }),
        { tools: AtlasTools }
    );

    let projectId: string;

    beforeEach(() => {
        projectId = new ObjectId().toString();
        const session = integration.mcpServer();
        assertApiClientIsAvailable(session);
        session.apiClient.getCluster = vi.fn().mockResolvedValue({
            name: "prod",
            paused: false,
            connectionStrings: { standard: "mongodb://prod-shard-00-00.ab1cd.mongodb.net:27017" },
            replicationSpecs: [{ regionConfigs: [{ providerName: "AWS", electableSpecs: { instanceSize: "M10" } }] }],
        });
        session.apiClient.listGroupProcesses = vi.fn().mockResolvedValue({
            results: [
                {
                    id: "ac-prod-shard-00-00.ab1cd.mongodb.net:27017",
                    hostname: "ac-prod-shard-00-00.ab1cd.mongodb.net",
                    userAlias: "prod-shard-00-00.ab1cd.mongodb.net",
                    port: 27017,
                    typeName: "REPLICA_PRIMARY",
                    version: "8.0.4",
                },
            ],
            totalCount: 1,
        });
        session.apiClient.listProcessDisks = vi.fn().mockResolvedValue({ results: [{ partitionName: "data" }] });
        session.apiClient.listDatabases = vi.fn().mockResolvedValue({ results: [{ databaseName: "app" }] });
    });

    afterEach(() => {
        vi.clearAllMocks();
    });

    it("returns mocked process data", async () => {
        const response = await integration.mcpClient().callTool({
            name: "atlas-list-processes",
            arguments: { projectId, clusterName: "prod", includeDetails: true },
        });

        expect(response.isError).toBeUndefined();
        const content = getResponseContent(response.content);
        expect(content).toContain("<untrusted-user-data-");
        expect(content).toContain("REPLICA_PRIMARY");
        expect(content).toContain("app");
    });
});
