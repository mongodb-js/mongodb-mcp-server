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
import { assertApiClientIsAvailable, describeWithAtlas, withProject } from "./atlasHelpers.js";

describeWithAtlas("atlas-list-events", (integration) => {
    it("should have correct metadata", async () => {
        const { tools } = await integration.mcpClient().listTools();
        const tool = tools.find((t) => t.name === "atlas-list-events");
        expectDefined(tool);
        expect(tool.inputSchema.type).toBe("object");
        expectDefined(tool.inputSchema.properties);
        for (const prop of ["projectId", "eventTypes", "clusterNames", "minDate", "maxDate", "limit", "pageNum"]) {
            expect(tool.inputSchema.properties).toHaveProperty(prop);
        }
    });

    withProject(integration, ({ getProjectId }) => {
        it("returns at least the project creation event", async () => {
            const response = await integration.mcpClient().callTool({
                name: "atlas-list-events",
                arguments: { projectId: getProjectId() },
            });

            const content = getResponseContent(response.content);
            expect(content).toContain("Found");
            expect(content).toContain("<untrusted-user-data-");
            expect(content).toContain(getProjectId());
        });
    });
});

describe("mocked atlas-list-events", () => {
    const integration = setupIntegrationTest(
        () => ({
            ...defaultTestConfig,
            apiClientId: process.env.MDB_MCP_API_CLIENT_ID || "test-client",
            apiClientSecret: process.env.MDB_MCP_API_CLIENT_SECRET || "test-secret",
            apiBaseUrl: process.env.MDB_MCP_API_BASE_URL ?? "https://cloud-dev.mongodb.com",
        }),
        { tools: AtlasTools }
    );

    let mockListEvents: Mock;
    let projectId: string;

    beforeEach(() => {
        projectId = new ObjectId().toString();
        mockListEvents = vi.fn().mockResolvedValue({
            results: [
                {
                    id: "e1",
                    created: "2026-01-01T00:00:00Z",
                    eventTypeName: "CLUSTER_CREATED",
                    clusterName: "mockCluster",
                    username: "alice",
                    raw: { shouldNot: "appear" },
                },
            ],
        });
        const session = integration.mcpServer();
        assertApiClientIsAvailable(session);
        session.apiClient.listGroupEvents = mockListEvents;
    });

    afterEach(() => {
        vi.clearAllMocks();
    });

    it("returns events without raw payloads", async () => {
        const response = await integration.mcpClient().callTool({
            name: "atlas-list-events",
            arguments: { projectId, eventTypes: ["CLUSTER_CREATED"] },
        });

        const content = getResponseContent(response.content);
        expect(content).toContain("CLUSTER_CREATED");
        expect(content).not.toContain("shouldNot");
        expect(mockListEvents).toHaveBeenCalledOnce();
    });
});
