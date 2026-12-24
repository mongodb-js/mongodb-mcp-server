import { describe, it, expect, vi, beforeEach } from "vitest";
import type { IAtlasConfig } from "@mongodb-js/mcp-tools-atlas";
import { StreamsDiscoverTool } from "@mongodb-js/mcp-tools-atlas";
import type { AtlasTelemetry } from "@mongodb-js/mcp-atlas-telemetry";
import type { Elicitation } from "@mongodb-js/mcp-core";
import type { CompositeLogger } from "@mongodb-js/mcp-core";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { UIRegistry } from "@mongodb-js/mcp-ui";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";
import type { AtlasToolServer } from "../../atlasTool.js";

describe("StreamsDiscoverTool", () => {
    let mockApiClient: Record<string, ReturnType<typeof vi.fn>>;
    let tool: StreamsDiscoverTool;

    beforeEach(() => {
        mockApiClient = {
            listStreamWorkspaces: vi.fn(),
            getStreamWorkspace: vi.fn(),
            listStreamConnections: vi.fn(),
            getStreamConnection: vi.fn(),
            getStreamProcessors: vi.fn(),
            getStreamProcessor: vi.fn(),
            listPrivateLinkConnections: vi.fn(),
            getAccountDetails: vi.fn(),
        };

        const mockLogger = {
            info: vi.fn(),
            debug: vi.fn(),
            warning: vi.fn(),
            error: vi.fn(),
        } as unknown as CompositeLogger;

        const mockSession = {
            logger: mockLogger,
            apiClient: mockApiClient as unknown as ApiClient,
            config: {
                confirmationRequiredTools: [],
                previewFeatures: [],
                disabledTools: [],
                apiClientId: "test-id",
                apiClientSecret: "test-secret",
                atlasTemporaryDatabaseUserLifetimeMs: 3600000,
            } as unknown as IAtlasConfig,
        } as unknown as AtlasToolServer;

        const mockTelemetry = {
            isTelemetryEnabled: () => true,
            emitEvents: vi.fn(),
        } as unknown as AtlasTelemetry;

        const mockElicitation = createMockElicitation() as unknown as Elicitation;

        const server: AtlasToolServer = {
            ...mockSession,
            telemetry: mockTelemetry,
            elicitation: mockElicitation,
            metrics: new MockMetrics(),
            uiRegistry: new UIRegistry(),
        };

        tool = new StreamsDiscoverTool({ server });
    });

    const baseArgs = { projectId: "proj1" };
    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    const exec = (args: Record<string, unknown>) =>
        tool["execute"](args as never, {
            request: {
                signal: new AbortController().signal,
            },
        });

    describe("list-workspaces", () => {
        it("should return workspace list when workspaces exist", async () => {
            mockApiClient.listStreamWorkspaces!.mockResolvedValue({
                results: [
                    {
                        name: "ws1",
                        dataProcessRegion: { cloudProvider: "AWS", region: "VIRGINIA_USA" },
                        streamConfig: { tier: "SP10", maxTierSize: "SP50" },
                    },
                ],
                totalCount: 1,
            });

            const result = await exec({ ...baseArgs, action: "list-workspaces" });

            expect(result.content).toBeDefined();
            const text = (result.content[0] as { text: string }).text;
            expect(text).toContain("1 workspace(s)");
            expect(result.structuredContent).toEqual({
                workspaces: [
                    {
                        name: "ws1",
                        region: "AWS/VIRGINIA_USA",
                        tier: "SP10",
                        maxTier: "SP50",
                    },
                ],
            });
        });

        it("should return empty message when no workspaces", async () => {
            mockApiClient.listStreamWorkspaces!.mockResolvedValue({ results: [] });

            const result = await exec({ ...baseArgs, action: "list-workspaces" });

            expect((result.content[0] as { text: string }).text).toContain("No Stream Processing workspaces");
            expect(result.structuredContent).toEqual({ workspaces: [] });
        });

        it("should pass limit and pageNum to API", async () => {
            mockApiClient.listStreamWorkspaces!.mockResolvedValue({ results: [], totalCount: 0 });

            await exec({ ...baseArgs, action: "list-workspaces", limit: 5, pageNum: 2 });

            expect(mockApiClient.listStreamWorkspaces).toHaveBeenCalledWith(
                {
                    params: { path: { groupId: "proj1" }, query: { itemsPerPage: 5, pageNum: 2 } },
                },
                expect.anything()
            );
        });

        it("should return concise workspaces in structuredContent when responseFormat is detailed", async () => {
            mockApiClient.listStreamWorkspaces!.mockResolvedValue({
                results: [
                    {
                        name: "ws1",
                        dataProcessRegion: { cloudProvider: "AWS", region: "VIRGINIA_USA" },
                        streamConfig: { tier: "SP10", maxTierSize: "SP50" },
                    },
                ],
                totalCount: 1,
            });

            const result = await exec({ ...baseArgs, action: "list-workspaces", responseFormat: "detailed" });

            expect(result.structuredContent).toEqual({
                workspaces: [
                    {
                        name: "ws1",
                        region: "AWS/VIRGINIA_USA",
                        tier: "SP10",
                        maxTier: "SP50",
                    },
                ],
            });
        });
    });

    describe("inspect-workspace", () => {
        it("should throw when workspaceName is not provided", async () => {
            await expect(exec({ ...baseArgs, action: "inspect-workspace" })).rejects.toThrow(
                "workspaceName is required"
            );
        });

        it("should return workspace details", async () => {
            mockApiClient.getStreamWorkspace!.mockResolvedValue({
                name: "ws1",
                dataProcessRegion: { cloudProvider: "AWS", region: "VIRGINIA_USA" },
                streamConfig: { tier: "SP10" },
                connections: [{ name: "c1" }],
            });

            const result = await exec({
                ...baseArgs,
                action: "inspect-workspace",
                workspaceName: "ws1",
            });

            const [description, untrusted] = result.content.map((c) => (c as { text: string }).text);
            expect(description).not.toContain("ws1");
            expect(untrusted).toContain("ws1");
            expect(result.structuredContent).toEqual({
                workspace: {
                    name: "ws1",
                    region: "AWS/VIRGINIA_USA",
                    tier: "SP10",
                    maxTier: "unknown",
                    connectionCount: 1,
                },
            });
        });

        it("should return the same concise workspace in structuredContent when responseFormat is concise", async () => {
            mockApiClient.getStreamWorkspace!.mockResolvedValue({
                name: "ws1",
                dataProcessRegion: { cloudProvider: "AWS", region: "VIRGINIA_USA" },
                streamConfig: { tier: "SP10", maxTierSize: "SP50" },
                connections: [{ name: "c1" }, { name: "c2" }],
            });

            const result = await exec({
                ...baseArgs,
                action: "inspect-workspace",
                workspaceName: "ws1",
                responseFormat: "concise",
            });

            expect(result.structuredContent).toEqual({
                workspace: {
                    name: "ws1",
                    region: "AWS/VIRGINIA_USA",
                    tier: "SP10",
                    maxTier: "SP50",
                    connectionCount: 2,
                },
            });
        });

        it("should redact secret-valued fields from the detailed workspace output", async () => {
            mockApiClient.getStreamWorkspace!.mockResolvedValue({
                name: "ws1",
                dataProcessRegion: { cloudProvider: "AWS", region: "VIRGINIA_USA" },
                streamConfig: { tier: "SP10" },
                connections: [
                    { name: "c1", type: "Kafka", authentication: { mechanism: "SCRAM", password: "LeakyWsP4ss" } },
                ],
            });

            const result = await exec({
                ...baseArgs,
                action: "inspect-workspace",
                workspaceName: "ws1",
            });

            const untrusted = result.content.map((c) => (c as { text: string }).text).join("\n");
            expect(untrusted).not.toContain("LeakyWsP4ss");
            expect(untrusted).toContain("<redacted>");
        });
    });

    describe("diagnose-processor", () => {
        it("should combine processor state, stats, and connection health in report", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({
                name: "proc1",
                state: "STARTED",
                tier: "SP10",
                stats: { inputMessageCount: 100, outputMessageCount: 90, dlqMessageCount: 10 },
                pipeline: [{ $source: { connectionName: "kafka-in" } }],
                options: { dlq: { connectionName: "cluster", db: "mydb", coll: "dlq" } },
            });
            mockApiClient.listStreamConnections!.mockResolvedValue({
                results: [
                    { name: "kafka-in", type: "Kafka", state: "ACTIVE" },
                    { name: "cluster", type: "Cluster", state: "ACTIVE" },
                ],
            });

            const result = await exec({
                ...baseArgs,
                action: "diagnose-processor",
                workspaceName: "ws1",
                resourceName: "proc1",
            });

            const text = result.content.map((c) => (c as { text: string }).text).join("\n");
            expect(text).toContain("Processor State");
            expect(text).toContain("proc1");
            expect(text).toContain("STARTED");
            expect(text).toContain("Connection Health");
            expect(text).toContain("Dead Letter Queue");
            expect(result.structuredContent).toEqual({
                processorState: "STARTED",
                tier: "SP10",
                stats: { inputMessageCount: 100, outputMessageCount: 90, dlqMessageCount: 10 },
                dlq: { connectionName: "cluster", db: "mydb", coll: "dlq" },
                connectionHealth: [
                    { name: "kafka-in", type: "Kafka", state: "ACTIVE" },
                    { name: "cluster", type: "Cluster", state: "ACTIVE" },
                ],
            });
        });

        it("should throw when resourceName is not provided", async () => {
            await expect(
                exec({
                    ...baseArgs,
                    action: "diagnose-processor",
                    workspaceName: "ws1",
                })
            ).rejects.toThrow("resourceName is required");
        });

        it("should advise the modify with resumeFromCheckpoint=false for a FAILED processor", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({
                name: "proc1",
                state: "FAILED",
                tier: "SP10",
                stats: { inputMessageCount: 10, outputMessageCount: 0, dlqMessageCount: 0 },
                pipeline: [{ $source: { connectionName: "kafka-in" } }],
            });
            mockApiClient.listStreamConnections!.mockResolvedValue({
                results: [{ name: "kafka-in", type: "Kafka", state: "ACTIVE" }],
            });

            const result = await exec({
                ...baseArgs,
                action: "diagnose-processor",
                workspaceName: "ws1",
                resourceName: "proc1",
            });

            const text = result.content.map((c) => (c as { text: string }).text).join("\n");
            expect(text).toContain("action 'modify-processor' and resumeFromCheckpoint=false");
            expect(text).toContain("committed offsets");
            // The flag goes on the modify; a start with it drops window state
            // without applying the pipeline change.
            expect(text).not.toContain("action 'start-processor' and resumeFromCheckpoint=false");
            expect(text).not.toContain("from the beginning");
        });

        it("should show DLQ warning when all messages go to DLQ", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({
                name: "proc1",
                state: "STARTED",
                tier: "SP10",
                stats: { inputMessageCount: 100, outputMessageCount: 0, dlqMessageCount: 100 },
                pipeline: [{ $source: { connectionName: "src" } }],
            });
            mockApiClient.listStreamConnections!.mockResolvedValue({ results: [] });

            const result = await exec({
                ...baseArgs,
                action: "diagnose-processor",
                workspaceName: "ws1",
                resourceName: "proc1",
            });

            const text = result.content.map((c) => (c as { text: string }).text).join("\n");
            expect(text).toContain("All 100 input messages went to DLQ");
            expect(text).toContain("Health Warning");
            expect(result.structuredContent).toEqual({
                processorState: "STARTED",
                tier: "SP10",
                stats: { inputMessageCount: 100, outputMessageCount: 0, dlqMessageCount: 100 },
            });
        });

        it("should show high-DLQ-ratio warning when over 50% fail", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({
                name: "proc1",
                state: "STARTED",
                tier: "SP10",
                stats: { inputMessageCount: 100, outputMessageCount: 30, dlqMessageCount: 70 },
                pipeline: [{ $source: { connectionName: "src" } }],
            });
            mockApiClient.listStreamConnections!.mockResolvedValue({ results: [] });

            const result = await exec({
                ...baseArgs,
                action: "diagnose-processor",
                workspaceName: "ws1",
                resourceName: "proc1",
            });

            const text = result.content.map((c) => (c as { text: string }).text).join("\n");
            expect(text).toContain("70% of messages going to DLQ");
            expect(text).toContain("Health Warning");
            expect(result.structuredContent).toEqual({
                processorState: "STARTED",
                tier: "SP10",
                stats: { inputMessageCount: 100, outputMessageCount: 30, dlqMessageCount: 70 },
            });
        });

        it("should skip health analysis when stats are empty", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({
                name: "proc1",
                state: "STARTED",
                tier: "SP10",
                stats: {},
                pipeline: [{ $source: { connectionName: "src" } }],
            });
            mockApiClient.listStreamConnections!.mockResolvedValue({ results: [] });

            const result = await exec({
                ...baseArgs,
                action: "diagnose-processor",
                workspaceName: "ws1",
                resourceName: "proc1",
            });

            const text = result.content.map((c) => (c as { text: string }).text).join("\n");
            expect(text).toContain("Processor State");
            expect(text).not.toContain("Processor Stats");
            expect(result.structuredContent).toEqual({
                processorState: "STARTED",
                tier: "SP10",
            });
        });

        it("should handle processor fetch failure gracefully", async () => {
            mockApiClient.getStreamProcessor!.mockRejectedValue(new Error("API timeout"));
            mockApiClient.listStreamConnections!.mockResolvedValue({ results: [] });

            const result = await exec({
                ...baseArgs,
                action: "diagnose-processor",
                workspaceName: "ws1",
                resourceName: "proc1",
            });

            const text = result.content.map((c) => (c as { text: string }).text).join("\n");
            expect(text).toContain("Error fetching processor");
            expect(result.structuredContent).toBeUndefined();
        });
    });

    describe("list-connections", () => {
        it("should return connection list when connections exist", async () => {
            mockApiClient.listStreamConnections!.mockResolvedValue({
                results: [
                    { name: "kafka-in", type: "Kafka", state: "ACTIVE" },
                    { name: "cluster-out", type: "Cluster", state: "ACTIVE" },
                ],
            });

            const result = await exec({
                ...baseArgs,
                action: "list-connections",
                workspaceName: "ws1",
            });

            const text = (result.content[0] as { text: string }).text;
            expect(text).toContain("2 connection(s)");
            expect(result.structuredContent).toEqual({
                connections: [
                    { name: "kafka-in", type: "Kafka", state: "ACTIVE" },
                    { name: "cluster-out", type: "Cluster", state: "ACTIVE" },
                ],
            });
        });

        it("should return empty message when no connections", async () => {
            mockApiClient.listStreamConnections!.mockResolvedValue({ results: [] });

            const result = await exec({
                ...baseArgs,
                action: "list-connections",
                workspaceName: "ws1",
            });

            expect((result.content[0] as { text: string }).text).toContain("No connections found");
            expect(result.structuredContent).toEqual({ connections: [] });
        });

        it("should pass limit and pageNum to API", async () => {
            mockApiClient.listStreamConnections!.mockResolvedValue({ results: [] });

            await exec({
                ...baseArgs,
                action: "list-connections",
                workspaceName: "ws1",
                limit: 10,
                pageNum: 3,
            });

            expect(mockApiClient.listStreamConnections).toHaveBeenCalledWith(
                {
                    params: {
                        path: { groupId: "proj1", tenantName: "ws1" },
                        query: { itemsPerPage: 10, pageNum: 3 },
                    },
                },
                expect.anything()
            );
        });

        it("should throw when workspaceName is missing", async () => {
            await expect(exec({ ...baseArgs, action: "list-connections" })).rejects.toThrow(
                "workspaceName is required"
            );
        });
    });

    describe("inspect-connection", () => {
        it("should return connection details", async () => {
            mockApiClient.getStreamConnection!.mockResolvedValue({
                name: "kafka-in",
                type: "Kafka",
                bootstrapServers: "broker:9092",
            });

            const result = await exec({
                ...baseArgs,
                action: "inspect-connection",
                workspaceName: "ws1",
                resourceName: "kafka-in",
            });

            const [description, untrusted] = result.content.map((c) => (c as { text: string }).text);
            expect(description).not.toContain("kafka-in");
            expect(untrusted).toContain("kafka-in");
            expect(result.structuredContent).toEqual({
                connection: { type: "Kafka", bootstrapServers: "broker:9092" },
            });
        });

        it("should add a generic note when Cluster connection name differs from clusterName", async () => {
            mockApiClient.getStreamConnection!.mockResolvedValue({
                name: "my-conn",
                type: "Cluster",
                clusterName: "actual-cluster",
            });

            const result = await exec({
                ...baseArgs,
                action: "inspect-connection",
                workspaceName: "ws1",
                resourceName: "my-conn",
            });

            const [description, untrusted] = result.content.map((c) => (c as { text: string }).text);
            expect(description).toContain("Note");
            expect(description).not.toContain("actual-cluster");
            expect(untrusted).toContain("actual-cluster");
            expect(result.structuredContent).toEqual({
                connection: { type: "Cluster", clusterName: "actual-cluster" },
            });
        });

        it("should report the executed db role in the structured summary", async () => {
            mockApiClient.getStreamConnection!.mockResolvedValue({
                name: "cluster-conn",
                type: "Cluster",
                clusterName: "Cluster0",
                dbRoleToExecute: { role: "readAnyDatabase", type: "BUILT_IN" },
            });

            const result = await exec({
                ...baseArgs,
                action: "inspect-connection",
                workspaceName: "ws1",
                resourceName: "cluster-conn",
            });

            expect(result.structuredContent).toEqual({
                connection: {
                    type: "Cluster",
                    clusterName: "Cluster0",
                    dbRoleToExecute: { role: "readAnyDatabase", type: "BUILT_IN" },
                },
            });
        });

        it("should omit dbRoleToExecute when the response has none or a malformed one", async () => {
            mockApiClient.getStreamConnection!.mockResolvedValue({
                name: "cluster-conn",
                type: "Cluster",
                clusterName: "Cluster0",
                dbRoleToExecute: { type: "BUILT_IN" },
            });

            const result = await exec({
                ...baseArgs,
                action: "inspect-connection",
                workspaceName: "ws1",
                resourceName: "cluster-conn",
            });

            expect(result.structuredContent).toEqual({
                connection: { type: "Cluster", clusterName: "Cluster0" },
            });
        });

        it("should expose GCP Pub/Sub config and PrivateLink access in the structured summary", async () => {
            mockApiClient.getStreamConnection!.mockResolvedValue({
                name: "pubsub-out",
                type: "GCPPubSub",
                gcp: { serviceAccountId: "atlas-streams@my-project.iam.gserviceaccount.com" },
                publicPrivateNetworking: {
                    access: { type: "PRIVATE_LINK", connectionId: "64b7e9f1a2c3d4e5f6a7b8c9" },
                },
            });

            const result = await exec({
                ...baseArgs,
                action: "inspect-connection",
                workspaceName: "ws1",
                resourceName: "pubsub-out",
            });

            expect(result.structuredContent).toEqual({
                connection: {
                    type: "GCPPubSub",
                    gcp: { serviceAccountId: "atlas-streams@my-project.iam.gserviceaccount.com" },
                    publicPrivateNetworking: {
                        access: { type: "PRIVATE_LINK", connectionId: "64b7e9f1a2c3d4e5f6a7b8c9" },
                    },
                },
            });
        });

        it("should expose Azure Blob Storage config and PrivateLink access in the structured summary", async () => {
            mockApiClient.getStreamConnection!.mockResolvedValue({
                name: "blob-out",
                type: "AzureBlobStorage",
                azure: {
                    servicePrincipalId: "11111111-2222-3333-4444-555555555555",
                    storageAccountName: "acmestorage",
                },
                publicPrivateNetworking: {
                    access: { type: "PRIVATE_LINK", connectionId: "64b7e9f1a2c3d4e5f6a7b8c9" },
                },
            });

            const result = await exec({
                ...baseArgs,
                action: "inspect-connection",
                workspaceName: "ws1",
                resourceName: "blob-out",
            });

            expect(result.structuredContent).toEqual({
                connection: {
                    type: "AzureBlobStorage",
                    azure: {
                        servicePrincipalId: "11111111-2222-3333-4444-555555555555",
                        storageAccountName: "acmestorage",
                    },
                    publicPrivateNetworking: {
                        access: { type: "PRIVATE_LINK", connectionId: "64b7e9f1a2c3d4e5f6a7b8c9" },
                    },
                },
            });
        });

        it("masks secret-valued authentication fields from the returned content", async () => {
            mockApiClient.getStreamConnection!.mockResolvedValue({
                name: "kafka-in",
                type: "Kafka",
                bootstrapServers: "broker:9092",
                authentication: {
                    mechanism: "SCRAM",
                    username: "svc-user",
                    password: "LeakyP4ssw0rd",
                },
            });

            const result = await exec({
                ...baseArgs,
                action: "inspect-connection",
                workspaceName: "ws1",
                resourceName: "kafka-in",
            });

            const untrusted = result.content.map((c) => (c as { text: string }).text).join("\n");
            // The secret value never surfaces; the useful auth metadata does.
            expect(untrusted).not.toContain("LeakyP4ssw0rd");
            expect(untrusted).toContain("<redacted>");
            expect(untrusted).toContain("svc-user");
            expect(untrusted).toContain("SCRAM");
            expect(result.structuredContent).toEqual({
                connection: { type: "Kafka", bootstrapServers: "broker:9092" },
            });
        });

        it("exposes DataCatalog metadata while redacting provider credentials", async () => {
            mockApiClient.getStreamConnection!.mockResolvedValue({
                name: "unity-catalog",
                type: "DataCatalog",
                catalogProvider: "DATABRICKS_UNITY",
                catalogUrl: "https://workspace.cloud.databricks.com",
                databricks: {
                    authentication: { clientId: "unity-client", clientSecret: "unity-secret-value" },
                },
            });

            const result = await exec({
                ...baseArgs,
                action: "inspect-connection",
                workspaceName: "ws1",
                resourceName: "unity-catalog",
            });

            const output = result.content.map((item) => (item as { text: string }).text).join("\n");
            expect(output).toContain("DATABRICKS_UNITY");
            expect(output).toContain("<redacted>");
            expect(output).not.toContain("unity-secret-value");
            expect(result.structuredContent).toEqual({
                connection: {
                    type: "DataCatalog",
                    catalogProvider: "DATABRICKS_UNITY",
                    catalogUrl: "https://workspace.cloud.databricks.com",
                },
            });
        });

        it("should throw when resourceName is missing", async () => {
            await expect(exec({ ...baseArgs, action: "inspect-connection", workspaceName: "ws1" })).rejects.toThrow(
                "resourceName is required"
            );
        });
    });

    describe("list-processors", () => {
        it("should return processor list when processors exist", async () => {
            mockApiClient.getStreamProcessors!.mockResolvedValue({
                results: [
                    {
                        name: "proc1",
                        state: "STARTED",
                        tier: "SP10",
                        effectiveTier: "SP30",
                        // Atlas responses echo a read-only HAL `links` inside StreamsAutoscaling;
                        // assert toStreamsAutoscaling strips it before structured output.
                        options: {
                            autoscaling: {
                                enabled: true,
                                minTier: "SP5",
                                maxTier: "SP30",
                                links: [{ href: "https://example.com", rel: "self" }],
                            },
                        },
                    },
                    { name: "proc2", state: "STOPPED", tier: "SP30", effectiveTier: "SP30" },
                ],
            });

            const result = await exec({
                ...baseArgs,
                action: "list-processors",
                workspaceName: "ws1",
            });

            const text = (result.content[0] as { text: string }).text;
            expect(text).toContain("2 processor(s)");
            expect(result.structuredContent).toEqual({
                processors: [
                    {
                        name: "proc1",
                        state: "STARTED",
                        tier: "SP10",
                        effectiveTier: "SP30",
                        autoscaling: { enabled: true, minTier: "SP5", maxTier: "SP30" },
                    },
                    { name: "proc2", state: "STOPPED", tier: "SP30", effectiveTier: "SP30" },
                ],
            });
        });

        it("should return empty message when no processors", async () => {
            mockApiClient.getStreamProcessors!.mockResolvedValue({ results: [] });

            const result = await exec({
                ...baseArgs,
                action: "list-processors",
                workspaceName: "ws1",
            });

            expect((result.content[0] as { text: string }).text).toContain("No processors found");
            expect(result.structuredContent).toEqual({ processors: [] });
        });

        it("should throw when workspaceName is missing", async () => {
            await expect(exec({ ...baseArgs, action: "list-processors" })).rejects.toThrow("workspaceName is required");
        });
    });

    describe("inspect-processor", () => {
        it("should return processor details", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({
                name: "proc1",
                state: "STARTED",
                tier: "SP10",
                effectiveTier: "SP30",
                // Atlas responses echo a read-only HAL `links` inside StreamsAutoscaling;
                // assert toStreamsAutoscaling strips it before structured output.
                options: {
                    autoscaling: {
                        enabled: true,
                        minTier: "SP5",
                        maxTier: "SP30",
                        links: [{ href: "https://example.com", rel: "self" }],
                    },
                },
                pipeline: [{ $source: { connectionName: "kafka-in" } }],
            });

            const result = await exec({
                ...baseArgs,
                action: "inspect-processor",
                workspaceName: "ws1",
                resourceName: "proc1",
            });

            const [description, untrusted] = result.content.map((c) => (c as { text: string }).text);
            expect(description).not.toContain("proc1");
            expect(untrusted).toContain("proc1");
            expect(result.structuredContent).toEqual({
                processorState: "STARTED",
                tier: "SP10",
                effectiveTier: "SP30",
                autoscaling: { enabled: true, minTier: "SP5", maxTier: "SP30" },
                pipeline: [{ $source: { connectionName: "kafka-in" } }],
            });
        });

        it("should throw when resourceName is missing", async () => {
            await expect(exec({ ...baseArgs, action: "inspect-processor", workspaceName: "ws1" })).rejects.toThrow(
                "resourceName is required"
            );
        });
    });

    describe("get-networking", () => {
        it("should return PrivateLink details", async () => {
            mockApiClient.listPrivateLinkConnections!.mockResolvedValue({
                results: [{ _id: "pl-1", provider: "AWS", region: "us-east-1", state: "AVAILABLE", vendor: "AWS" }],
            });

            const result = await exec({
                ...baseArgs,
                action: "get-networking",
            });

            const text = result.content.map((c) => (c as { text: string }).text).join("\n");
            expect(text).toContain("PrivateLink");
            expect(text).toContain("pl-1");
            expect(result.structuredContent).toEqual({
                privateLinks: [{ id: "pl-1", provider: "AWS", region: "us-east-1", state: "AVAILABLE", vendor: "AWS" }],
            });
        });

        it("should include the GCP PUBSUB endpoint DNS domain", async () => {
            mockApiClient.listPrivateLinkConnections!.mockResolvedValue({
                results: [
                    {
                        _id: "pl-pubsub",
                        provider: "GCP",
                        region: "us-central1",
                        state: "AVAILABLE",
                        vendor: "PUBSUB",
                        dnsDomain: "pubsub-abc123.us-central1.p.iam.gserviceaccount.com",
                        interfaceEndpointId: "iface-1",
                        interfaceEndpointName: "atlas-pl-pubsub",
                        providerAccountId: "my-project",
                    },
                ],
            });

            const result = await exec({
                ...baseArgs,
                action: "get-networking",
            });

            expect(result.structuredContent).toEqual({
                privateLinks: [
                    {
                        id: "pl-pubsub",
                        provider: "GCP",
                        region: "us-central1",
                        state: "AVAILABLE",
                        vendor: "PUBSUB",
                        dnsDomain: "pubsub-abc123.us-central1.p.iam.gserviceaccount.com",
                        interfaceEndpointId: "iface-1",
                        interfaceEndpointName: "atlas-pl-pubsub",
                        providerAccountId: "my-project",
                    },
                ],
            });
            const text = result.content.map((c) => (c as { text: string }).text).join("\n");
            expect(text).toContain("pubsub-abc123.us-central1.p.iam.gserviceaccount.com");
        });

        it("should include errorMessage when present", async () => {
            mockApiClient.listPrivateLinkConnections!.mockResolvedValue({
                results: [
                    {
                        _id: "pl-fail",
                        provider: "AWS",
                        region: "us-east-1",
                        state: "FAILED",
                        vendor: "CONFLUENT",
                        errorMessage: "VPC endpoint rejected",
                    },
                ],
            });

            const result = await exec({
                ...baseArgs,
                action: "get-networking",
            });

            const text = result.content.map((c) => (c as { text: string }).text).join("\n");
            expect(text).toContain("FAILED");
            expect(text).toContain("VPC endpoint rejected");
            expect(result.structuredContent).toEqual({
                privateLinks: [
                    { id: "pl-fail", provider: "AWS", region: "us-east-1", state: "FAILED", vendor: "CONFLUENT" },
                ],
            });
        });

        it("should include account details when cloudProvider and region are provided", async () => {
            mockApiClient.listPrivateLinkConnections!.mockResolvedValue({ results: [] });
            mockApiClient.getAccountDetails!.mockResolvedValue({ awsAccountId: "123456789" });

            const result = await exec({
                ...baseArgs,
                action: "get-networking",
                cloudProvider: "AWS",
                region: "VIRGINIA_USA",
            });

            const text = result.content.map((c) => (c as { text: string }).text).join("\n");
            expect(text).toContain("Account Details");
            expect(text).toContain("123456789");
            expect(result.structuredContent).toEqual({
                privateLinks: [],
                accountDetails: { awsAccountId: "123456789" },
            });
        });

        it("should handle empty networking results", async () => {
            mockApiClient.listPrivateLinkConnections!.mockResolvedValue({ results: [] });

            const result = await exec({
                ...baseArgs,
                action: "get-networking",
            });

            const text = result.content.map((c) => (c as { text: string }).text).join("\n");
            expect(text).toContain("No PrivateLink connections found");
            expect(result.structuredContent).toEqual({ privateLinks: [] });
        });
    });

    describe("unknown action", () => {
        it("should return error for unknown action", async () => {
            const result = await exec({
                ...baseArgs,
                action: "nonexistent",
            });

            expect(result.isError).toBe(true);
            expect((result.content[0] as { text: string }).text).toContain("Unknown action");
            expect(result.structuredContent).toBeUndefined();
        });
    });

    describe("review regressions", () => {
        it("projects only known fields from nested connection config", async () => {
            mockApiClient.getStreamConnection!.mockResolvedValue({
                name: "pubsub-out",
                type: "GCPPubSub",
                gcp: {
                    serviceAccountId: "atlas-streams@my-project.iam.gserviceaccount.com",
                    links: [{ href: "https://example.com" }],
                },
                publicPrivateNetworking: {
                    access: {
                        type: "PRIVATE_LINK",
                        connectionId: "64b7e9f1a2c3d4e5f6a7b8c9",
                        links: [{ href: "https://example.com" }],
                    },
                    links: [{ href: "https://example.com" }],
                },
            });

            const result = await exec({
                ...baseArgs,
                action: "inspect-connection",
                workspaceName: "ws1",
                resourceName: "pubsub-out",
            });

            expect(result.structuredContent).toEqual({
                connection: {
                    type: "GCPPubSub",
                    gcp: { serviceAccountId: "atlas-streams@my-project.iam.gserviceaccount.com" },
                    publicPrivateNetworking: {
                        access: { type: "PRIVATE_LINK", connectionId: "64b7e9f1a2c3d4e5f6a7b8c9" },
                    },
                },
            });
        });

        it("projects only known fields from the Azure connection config", async () => {
            mockApiClient.getStreamConnection!.mockResolvedValue({
                name: "blob-out",
                type: "AzureBlobStorage",
                azure: {
                    servicePrincipalId: "11111111-2222-3333-4444-555555555555",
                    storageAccountName: "acmestorage",
                    region: null,
                    links: [{ href: "https://example.com" }],
                },
                publicPrivateNetworking: {
                    access: {
                        type: "PRIVATE_LINK",
                        connectionId: "64b7e9f1a2c3d4e5f6a7b8c9",
                        links: [{ href: "https://example.com" }],
                    },
                    links: [{ href: "https://example.com" }],
                },
            });

            const result = await exec({
                ...baseArgs,
                action: "inspect-connection",
                workspaceName: "ws1",
                resourceName: "blob-out",
            });

            expect(result.structuredContent).toEqual({
                connection: {
                    type: "AzureBlobStorage",
                    azure: {
                        servicePrincipalId: "11111111-2222-3333-4444-555555555555",
                        storageAccountName: "acmestorage",
                    },
                    publicPrivateNetworking: {
                        access: { type: "PRIVATE_LINK", connectionId: "64b7e9f1a2c3d4e5f6a7b8c9" },
                    },
                },
            });
        });

        it("should omit null PrivateLink fields instead of failing the output schema", async () => {
            mockApiClient.listPrivateLinkConnections!.mockResolvedValue({
                results: [
                    {
                        _id: "pl-null",
                        provider: null,
                        region: null,
                        state: "AVAILABLE",
                        vendor: null,
                        dnsDomain: null,
                    },
                ],
            });

            const result = await exec({
                ...baseArgs,
                action: "get-networking",
            });

            expect(result.structuredContent).toEqual({
                privateLinks: [{ id: "pl-null", state: "AVAILABLE" }],
            });
        });

        it("should include the Azure Blob Storage service endpoint ID", async () => {
            mockApiClient.listPrivateLinkConnections!.mockResolvedValue({
                results: [
                    {
                        _id: "pl-blob",
                        provider: "AZURE",
                        region: "eastus2",
                        state: "AVAILABLE",
                        vendor: "AZURE_BLOB_STORAGE",
                        dnsDomain: "acmestorage.blob.core.windows.net",
                        serviceEndpointId:
                            "/subscriptions/sub1/resourceGroups/rg1/providers/Microsoft.Storage/storageAccounts/acmestorage",
                        interfaceEndpointId: "iface-1",
                        interfaceEndpointName: "atlas-pl-acmestorage",
                        providerAccountId: "sub1",
                    },
                ],
            });

            const result = await exec({
                ...baseArgs,
                action: "get-networking",
            });

            expect(result.structuredContent).toEqual({
                privateLinks: [
                    {
                        id: "pl-blob",
                        provider: "AZURE",
                        region: "eastus2",
                        state: "AVAILABLE",
                        vendor: "AZURE_BLOB_STORAGE",
                        dnsDomain: "acmestorage.blob.core.windows.net",
                        serviceEndpointId:
                            "/subscriptions/sub1/resourceGroups/rg1/providers/Microsoft.Storage/storageAccounts/acmestorage",
                        interfaceEndpointId: "iface-1",
                        interfaceEndpointName: "atlas-pl-acmestorage",
                        providerAccountId: "sub1",
                    },
                ],
            });
        });
    });
});
