import type { Mock } from "vitest";
import { describe, it, expect, vi, beforeEach, type MockedFunction } from "vitest";
import type { ZodRawShape } from "zod";
import type { ToolExecutionContext } from "@mongodb-js/mcp-types";
import type { CallToolResult, StandardSchemaWithJSON, ToolAnnotations } from "@modelcontextprotocol/server";

/**
 * The callback shape `ToolBase.register` passes to `McpServer.registerTool` in
 * v2 (the SDK's own `ToolCallback` is keyed on a `StandardSchemaWithJSON`
 * args schema, which the raw `ZodRawShape` shapes in these mocks don't
 * satisfy). The tests capture the callback and invoke it directly.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockToolCallback = (args: any, ctx: never) => Promise<CallToolResult>;
type TestToolExecution = {
    execute: () => Promise<CallToolResult>;
};
import type { UserConfig } from "@mongodb-js/mcp-cli";
import type { AtlasTelemetry } from "@mongodb-js/mcp-atlas-telemetry";
import type { ToolBase } from "@mongodb-js/mcp-core";
import type { Elicitation } from "@mongodb-js/mcp-core";
import type { CompositeLogger } from "@mongodb-js/mcp-core";
import type { TelemetryToolEvent as ToolEvent } from "@mongodb-js/mcp-atlas-telemetry";
import type { PreviewFeature, AtlasClusterConnectionInfo } from "@mongodb-js/mcp-tools-mongodb";
import { UIRegistry } from "@mongodb-js/mcp-ui";
import { TRANSPORT_PAYLOAD_LIMITS } from "@mongodb-js/mcp-cli";
import { expectDefined, MockMetrics } from "@mongodb-js/mcp-test-utils";
import { createDefaultMetrics, Histogram, PrometheusMetrics } from "@mongodb-js/mcp-metrics";
import {
    TestTool,
    TestToolWithOutputSchema,
    TestToolWithoutStructuredContent,
    ErrorTool,
    ConfirmingTool,
    ThrowingTelemetryMetadataTool,
    type TestServer,
} from "./mocks/tools.js";
import { Keychain, ConfirmationDeclinedError, LogId } from "@mongodb-js/mcp-core";

describe("ToolBase", () => {
    let mockServer: TestServer;
    let mockLogger: CompositeLogger;
    let mockLoggerWarning: ReturnType<typeof vi.fn>;
    let mockConfig: UserConfig;
    let mockAtlasTelemetry: AtlasTelemetry;
    let mockElicitation: Elicitation;
    let mockReadConfirmation: MockedFunction<Elicitation["readConfirmation"]>;
    let mockConfirmationRequired: MockedFunction<Elicitation["confirmationRequired"]>;
    let testTool: TestTool;
    let mockMetrics: MockMetrics;

    beforeEach(() => {
        mockLoggerWarning = vi.fn();
        mockLogger = {
            info: vi.fn(),
            debug: vi.fn(),
            warning: mockLoggerWarning,
            error: vi.fn(),
        } as unknown as CompositeLogger;

        mockConfig = {
            confirmationRequiredTools: [],
            previewFeatures: [],
            disabledTools: [],
        } as unknown as UserConfig;

        mockAtlasTelemetry = {
            isTelemetryEnabled: () => true,
            emitEvents: vi.fn(),
        } as unknown as AtlasTelemetry;

        mockReadConfirmation = vi.fn();
        mockConfirmationRequired = vi.fn();
        mockElicitation = {
            supportsElicitation: () => true,
            readConfirmation: mockReadConfirmation,
            confirmationRequired: mockConfirmationRequired,
        } as unknown as Elicitation;

        mockMetrics = new MockMetrics();

        mockServer = {
            config: mockConfig,
            logger: mockLogger,
            keychain: new Keychain(),
            telemetry: mockAtlasTelemetry,
            elicitation: mockElicitation,
            metrics: mockMetrics,
            uiRegistry: new UIRegistry(),
            mcpServer: { registerTool: () => ({ enabled: true, disable: vi.fn(), enable: vi.fn() }) } as never,
            tools: [],
            isToolCategoryAvailable: (): boolean => true,
        };

        testTool = new TestTool({ server: mockServer });
    });

    describe("confirmation required by configuration", () => {
        it("does not ask when the tool is not in the confirmationRequiredTools list", async () => {
            mockConfig.confirmationRequiredTools = ["other-tool", "another-tool"];

            const result = await testTool["invoke"](
                { param1: "test" },
                { request: { signal: new AbortController().signal } }
            );

            expect(result.content).toEqual([{ type: "text", text: "Test tool executed successfully" }]);
            expect(mockReadConfirmation).not.toHaveBeenCalled();
        });

        it("does not ask when the confirmationRequiredTools list is empty", async () => {
            mockConfig.confirmationRequiredTools = [];

            const result = await testTool["invoke"](
                { param1: "test" },
                { request: { signal: new AbortController().signal } }
            );

            expect(result.content).toEqual([{ type: "text", text: "Test tool executed successfully" }]);
            expect(mockReadConfirmation).not.toHaveBeenCalled();
        });

        it("requests confirmation (inputRequired) when the tool is in the list and no answer arrived yet", async () => {
            mockConfig.confirmationRequiredTools = ["test-tool"];
            mockReadConfirmation.mockReturnValue(undefined);
            const expected = { resultType: "input_required", inputRequests: {} };
            mockConfirmationRequired.mockReturnValue(expected as never);

            const result = await testTool["invoke"](
                { param1: "test", param2: 42 },
                { request: { signal: new AbortController().signal } }
            );

            expect(result).toEqual(expected);
            expect(mockReadConfirmation).toHaveBeenCalledTimes(1);
            expect(mockReadConfirmation).toHaveBeenCalledWith(undefined);
            expect(mockConfirmationRequired).toHaveBeenCalledWith(
                "You are about to execute the `test-tool` tool which requires additional confirmation. Would you like to proceed?"
            );
        });

        it("proceeds when the user confirmed", async () => {
            mockConfig.confirmationRequiredTools = ["test-tool"];
            mockReadConfirmation.mockReturnValue(true);

            const result = await testTool["invoke"](
                { param1: "test", param2: 42 },
                {
                    request: {
                        signal: new AbortController().signal,
                        inputResponses: { confirmation: {} },
                    },
                }
            );

            expect(result.content).toEqual([{ type: "text", text: "Test tool executed successfully" }]);
            expect(mockReadConfirmation).toHaveBeenCalledWith({ confirmation: {} });
        });

        it("records a declined confirmation separately from errors and successes", async () => {
            mockConfig.confirmationRequiredTools = ["test-tool"];
            mockReadConfirmation.mockReturnValue(false);

            const result = await testTool["invoke"](
                { param1: "test" },
                { request: { signal: new AbortController().signal } }
            );

            expect(result.isError).toBe(true);

            const { values } = await mockMetrics.get("toolExecutionDuration").get();
            const count = values.find(
                (v) =>
                    v.metricName === "mcp_tool_execution_duration_seconds_count" &&
                    v.labels.tool_name === "test-tool" &&
                    v.labels.status === "declined"
            );
            expect(count?.value).toBe(1);
            expect(count?.labels.error_type).toBeUndefined();
            expect(
                values.filter(
                    (value) =>
                        value.metricName === "mcp_tool_execution_duration_seconds_count" &&
                        value.labels.status !== "declined"
                )
            ).toHaveLength(0);

            const event = ((mockAtlasTelemetry.emitEvents as Mock).mock.lastCall?.[0] as ToolEvent[])[0];
            expectDefined(event);
            expect(event.properties.result).toBe("declined");
        });

        it("does not run the tool when the user declines", async () => {
            mockConfig.confirmationRequiredTools = ["test-tool"];
            mockReadConfirmation.mockReturnValue(false);
            const execute = vi.spyOn(testTool as unknown as TestToolExecution, "execute");

            const result = await testTool["invoke"](
                { param1: "test" },
                { request: { signal: new AbortController().signal } }
            );

            expect(result.isError).toBe(true);
            expect(result.content).toEqual([
                {
                    type: "text",
                    text: "User did not confirm the execution of the `test-tool` tool so the operation was not performed.",
                },
            ]);
            expect(mockReadConfirmation).toHaveBeenCalledTimes(1);
            expect(execute).not.toHaveBeenCalled();
        });
    });

    describe("requestConfirmation", () => {
        it("reads the confirmation answer from the execution context's inputResponses", () => {
            mockReadConfirmation.mockReturnValue(true);

            const context: ToolExecutionContext = {
                request: { signal: new AbortController().signal, id: 7 },
            };
            const result = testTool["requestConfirmation"]("Custom message", context);

            expect(result).toBe(true);
            expect(mockReadConfirmation).toHaveBeenCalledWith(undefined);
        });

        it("passes inputResponses to the read helper", () => {
            mockReadConfirmation.mockReturnValue(undefined);
            const context: ToolExecutionContext = {
                request: {
                    signal: new AbortController().signal,
                    id: 42,
                    inputResponses: { confirmation: { action: "accept", content: { confirmation: "Yes" } } },
                },
            };
            const result = testTool["requestConfirmation"]("confirm?", context);

            expect(result).toBeUndefined();
            expect(mockReadConfirmation).toHaveBeenCalledWith(context.request.inputResponses);
        });
    });

    describe("confirmation requested during execution", () => {
        function createConfirmingTool(): ConfirmingTool {
            return new ConfirmingTool({ server: mockServer });
        }

        it("runs the operation when the user confirms", async () => {
            mockReadConfirmation.mockReturnValue(true);

            const result = await createConfirmingTool()["invoke"](
                {},
                { request: { signal: new AbortController().signal } }
            );

            expect(result.isError).toBeUndefined();
            expect(result.content).toEqual([{ type: "text", text: "executed" }]);
        });

        it("aborts the operation when the user declines", async () => {
            mockReadConfirmation.mockReturnValue(false);

            const result = await createConfirmingTool()["invoke"](
                {},
                { request: { signal: new AbortController().signal } }
            );

            expect(result.isError).toBe(true);
            expect(result.content).toEqual([{ type: "text", text: "The operation was not performed." }]);
        });

        it("excludes the time the user spent deciding from the duration metric", async () => {
            vi.useFakeTimers();
            try {
                mockReadConfirmation.mockReturnValue(true);

                const result = await createConfirmingTool()["invoke"](
                    {},
                    { request: { signal: new AbortController().signal } }
                );
                expect(result.content).toEqual([{ type: "text", text: "executed" }]);
            } finally {
                vi.useRealTimers();
            }

            const { values } = await mockMetrics.get("toolExecutionDuration").get();
            const sum = values.find(
                (v) =>
                    v.metricName === "mcp_tool_execution_duration_seconds_sum" &&
                    v.labels.tool_name === "confirming-tool"
            );
            expect(sum?.value).toBeLessThan(1);
        });
    });

    describe("isFeatureEnabled", () => {
        it("should return false for any feature by default", () => {
            expect(testTool["isFeatureEnabled"]("mcpUI")).to.equal(false);
            expect(testTool["isFeatureEnabled"]("someOtherFeature" as PreviewFeature)).to.equal(false);
        });

        it("should return true for enabled features", () => {
            mockConfig.previewFeatures = ["mcpUI", "someOtherFeature" as PreviewFeature];
            expect(testTool["isFeatureEnabled"]("mcpUI")).to.equal(true);
            expect(testTool["isFeatureEnabled"]("someOtherFeature" as PreviewFeature)).to.equal(true);

            expect(testTool["isFeatureEnabled"]("anotherFeature" as PreviewFeature)).to.equal(false);
        });
    });

    describe("resolveAtlasTelemetryMetadata", () => {
        let mockCallback: MockToolCallback;
        beforeEach(() => {
            (mockServer.mcpServer as unknown as { registerTool: unknown }).registerTool = (
                name: string,
                { description }: { description: string; inputSchema: ZodRawShape; annotations: ToolAnnotations },
                cb: MockToolCallback
            ): void => {
                expect(name).toBe(testTool.name);
                expect(description).toBe(testTool["description"]);
                mockCallback = cb;
            };
            testTool.register();
        });

        it("should return empty metadata by default", async () => {
            await mockCallback(
                {
                    param1: "value1",
                    param2: 3,
                },
                {} as never
            );
            const event = ((mockAtlasTelemetry.emitEvents as Mock).mock.lastCall?.[0] as ToolEvent[])[0];
            expectDefined(event);
            expect(event.properties.result).to.equal("success");
            expect(event.properties).toHaveProperty("test_param2");
            expect(event.properties).not.toHaveProperty("project_id");
            expect(event.properties).not.toHaveProperty("org_id");
            expect(event.properties).not.toHaveProperty("atlas_local_deployment_id");
        });

        it("should include custom telemetry metadata", async () => {
            await mockCallback({ param1: "value1", param2: 3 }, {} as never);
            const event = ((mockAtlasTelemetry.emitEvents as Mock).mock.lastCall?.[0] as ToolEvent[])[0];
            expectDefined(event);

            expect(event.properties.result).to.equal("success");
            expect(event.properties).toHaveProperty("test_param2", "three");
        });
    });

    describe("telemetry when resolving metadata fails", () => {
        it("still emits the tool event with the built-in properties", async () => {
            const warningLog = vi.spyOn(mockLogger, "warning");
            const tool = new ThrowingTelemetryMetadataTool({ server: mockServer });
            tool.register();

            const result = await tool.invoke({}, { request: { signal: new AbortController().signal } });
            expect(result.isError).toBe(true);

            await vi.waitFor(() =>
                expect((mockAtlasTelemetry.emitEvents as Mock).mock.calls.length).toBeGreaterThan(0)
            );

            const event = ((mockAtlasTelemetry.emitEvents as Mock).mock.lastCall?.[0] as ToolEvent[])[0];
            expectDefined(event);
            expect(event.properties.command).toBe("throwing-telemetry-metadata-tool");
            expect(event.properties.result).toBe("failure");
            expect(event.properties.telemetry_metadata_error).toBe("true");

            expect(warningLog).toHaveBeenCalledWith(
                expect.objectContaining({
                    id: LogId.telemetryMetadataError,
                    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
                    message: expect.stringContaining("Error resolving telemetry metadata"),
                })
            );
        });
    });

    describe("getConnectionInfoMetadata", () => {
        const atlasCluster: AtlasClusterConnectionInfo = {
            projectId: "test-project-id",
            clusterName: "test-cluster",
            clusterId: "test-cluster-id",
            instanceType: "FREE",
        };
        it("should attribute the entry's atlasCluster even when the live state has no connected cluster", () => {
            const metadata = testTool["getConnectionInfoMetadata"]({
                state: { tag: "disconnected" },
                atlasCluster: { projectId: "test-project-id", clusterName: "test-cluster" },
            });

            expect(metadata).toEqual({ project_id: "test-project-id", cluster_name: "test-cluster" });
            expect(metadata).not.toHaveProperty("cluster_id");
        });

        it("should return empty metadata when no connection state is provided", () => {
            const metadata = testTool["getConnectionInfoMetadata"]();

            expect(metadata).toEqual({});
            expect(metadata).not.toHaveProperty("project_id");
            expect(metadata).not.toHaveProperty("connection_auth_type");
            expect(metadata).not.toHaveProperty("connection_host_type");
        });

        it("should return project_id, cluster_name and cluster_id when the entry has an atlasCluster", () => {
            const metadata = testTool["getConnectionInfoMetadata"]({
                state: {
                    tag: "disconnected",
                },
                atlasCluster,
            });

            expect(metadata).toEqual({
                project_id: "test-project-id",
                cluster_name: "test-cluster",
                cluster_id: "test-cluster-id",
            });
            expect(metadata).not.toHaveProperty("connection_auth_type");
            expect(metadata).not.toHaveProperty("connection_host_type");
        });

        it("should return metadata with connection_auth_type and connection_host_type when connectionStringInfo is set", () => {
            const metadata = testTool["getConnectionInfoMetadata"]({
                state: {
                    tag: "disconnected",
                    connectionStringInfo: {
                        authType: "scram",
                        hostType: "atlas",
                        hostname: "cluster.mongodb.net",
                    },
                },
                atlasCluster: undefined,
            });

            expect(metadata).toEqual({
                connection_auth_type: "scram",
                connection_host_type: "atlas",
                connection_hostname: "cluster.mongodb.net",
            });
            expect(metadata).not.toHaveProperty("project_id");
        });

        it("should return metadata with both project_id and connection_auth_type when both are set", () => {
            const metadata = testTool["getConnectionInfoMetadata"]({
                state: {
                    tag: "disconnected",
                    connectionStringInfo: {
                        authType: "oidc-auth-flow",
                        hostType: "atlas",
                    },
                },
                atlasCluster,
            });

            expect(metadata).toEqual({
                project_id: "test-project-id",
                cluster_name: "test-cluster",
                cluster_id: "test-cluster-id",
                connection_auth_type: "oidc-auth-flow",
                connection_host_type: "atlas",
            });
        });

        it("should handle different connectionStringInfo authType and hostType values", () => {
            const authTypes = ["scram", "ldap", "kerberos", "oidc-auth-flow", "oidc-device-flow", "x.509"] as const;
            const hostTypes = ["unknown", "atlas", "local", "atlas_local"] as const;

            for (const authType of authTypes) {
                for (const hostType of hostTypes) {
                    const metadata = testTool["getConnectionInfoMetadata"]({
                        state: {
                            tag: "disconnected",
                            connectionStringInfo: {
                                authType,
                                hostType,
                            },
                        },
                        atlasCluster: undefined,
                    });
                    expect(metadata.connection_auth_type).toBe(authType);
                    expect(metadata.connection_host_type).toBe(hostType);
                }
            }
        });
    });

    describe("toolMeta", () => {
        it("should return correct metadata for stdio transport", () => {
            mockConfig.transport = "stdio";

            const meta = testTool["toolMeta"];

            expect(meta["com.mongodb/transport"]).toBe("stdio");
            expect(meta["com.mongodb/maxRequestPayloadBytes"]).toBe(TRANSPORT_PAYLOAD_LIMITS.stdio);
        });

        it("should return correct metadata for http transport", () => {
            mockConfig.transport = "http";

            const meta = testTool["toolMeta"];

            expect(meta["com.mongodb/transport"]).toBe("http");
            expect(meta["com.mongodb/maxRequestPayloadBytes"]).toBe(TRANSPORT_PAYLOAD_LIMITS.http);
        });

        it("should fallback to stdio limits for unknown transport", () => {
            // This tests the fallback behavior when an unknown transport is provided
            mockConfig.transport = "unknown-transport" as "stdio" | "http";

            const meta = testTool["toolMeta"];

            expect(meta["com.mongodb/transport"]).toBe("unknown-transport");
            expect(meta["com.mongodb/maxRequestPayloadBytes"]).toBe(TRANSPORT_PAYLOAD_LIMITS.stdio);
        });
    });

    describe("appendUIResource", () => {
        let mockUIRegistry: UIRegistry;
        let mockUIRegistryGet: ReturnType<typeof vi.fn>;
        let toolWithUI: TestToolWithOutputSchema;
        let mockCallback: MockToolCallback;

        beforeEach(() => {
            mockUIRegistryGet = vi.fn();
            mockUIRegistry = {
                get: mockUIRegistryGet,
            } as unknown as UIRegistry;
        });

        function createToolWithUI(previewFeatures: PreviewFeature[] = []): TestToolWithOutputSchema {
            mockConfig.previewFeatures = previewFeatures;
            return new TestToolWithOutputSchema({ server: { ...mockServer, uiRegistry: mockUIRegistry } });
        }

        function registerTool(tool: TestToolWithOutputSchema): void {
            (mockServer.mcpServer as unknown as { registerTool: unknown }).registerTool = (
                _name: string,
                _config: {
                    description: string;
                    inputSchema: ZodRawShape;
                    outputSchema?: ZodRawShape;
                    annotations: ToolAnnotations;
                },
                cb: MockToolCallback
            ): { enabled: boolean; disable: () => void; enable: () => void } => {
                mockCallback = cb;
                return { enabled: true, disable: vi.fn(), enable: vi.fn() };
            };
            tool.register();
        }

        it("should not append UIResource when mcpUI feature is disabled", async () => {
            toolWithUI = createToolWithUI([]);
            (mockUIRegistry.get as Mock).mockReturnValue("<html>test UI</html>");
            registerTool(toolWithUI);

            const result = await mockCallback({ input: "test" }, {} as never);

            expect(result.content).toHaveLength(1);
            expect(result.content[0]).toEqual({ type: "text", text: "Tool with output schema executed" });
            expect(result.content.some((c: { type: string }) => c.type === "resource")).toBe(false);
        });

        it("should not append UIResource when no UI is registered for the tool", async () => {
            toolWithUI = createToolWithUI(["mcpUI"]);
            (mockUIRegistry.get as Mock).mockReturnValue(undefined);
            registerTool(toolWithUI);

            const result = await mockCallback({ input: "test" }, {} as never);

            expect(result.content).toHaveLength(1);
            expect(mockUIRegistryGet).toHaveBeenCalledWith("test-tool-with-output-schema");
        });

        it("should not append UIResource when structuredContent is missing", async () => {
            const toolWithoutStructured = createToolWithoutStructuredContent(
                ["mcpUI"],
                mockServer,
                mockConfig,
                mockAtlasTelemetry,
                mockElicitation,
                mockUIRegistry
            );
            (mockUIRegistry.get as Mock).mockReturnValue("<html>test UI</html>");

            let noStructuredCallback: MockToolCallback | undefined;
            (mockServer.mcpServer as unknown as { registerTool: unknown }).registerTool = (
                _name: string,
                _config: unknown,
                cb: MockToolCallback
            ): { enabled: boolean; disable: () => void; enable: () => void } => {
                noStructuredCallback = cb;
                return { enabled: true, disable: vi.fn(), enable: vi.fn() };
            };
            toolWithoutStructured.register();

            expectDefined(noStructuredCallback);
            const result = await noStructuredCallback({ input: "test" }, {} as never);

            expect(result.content).toHaveLength(1);
            expect(result.structuredContent).toBeUndefined();
        });

        it("should append UIResource correctly when all conditions are met", async () => {
            toolWithUI = createToolWithUI(["mcpUI"]);
            (mockUIRegistry.get as Mock).mockReturnValue("<html>test UI</html>");
            registerTool(toolWithUI);

            const result = await mockCallback({ input: "test" }, {} as never);

            expect(result.content).toHaveLength(2);
            expect(result.content[0]).toEqual({ type: "text", text: "Tool with output schema executed" });

            const uiResource = result.content[1] as {
                type: string;
                resource: { uri: string; text: string; mimeType: string; _meta?: Record<string, unknown> };
            };
            expect(uiResource.type).toBe("resource");
            expect(uiResource.resource.uri).toBe("ui://test-tool-with-output-schema");
            expect(uiResource.resource.text).toBe("<html>test UI</html>");
            expect(uiResource.resource.mimeType).toMatch(/^text\/html(?:;.*)?$/);
            expect(uiResource.resource._meta).toEqual({
                "mcpui.dev/ui-initial-render-data": { value: "test", count: 42 },
            });
        });

        it("should use structuredContent as initial-render-data in UIResource metadata", async () => {
            toolWithUI = createToolWithUI(["mcpUI"]);
            (mockUIRegistry.get as Mock).mockReturnValue("<html>custom UI</html>");
            registerTool(toolWithUI);

            const result = await mockCallback({ input: "custom-input" }, {} as never);

            const uiResource = result.content[1] as { resource: { _meta?: Record<string, unknown> } };
            expect(uiResource.resource._meta?.["mcpui.dev/ui-initial-render-data"]).toEqual({
                value: "custom-input",
                count: 42,
            });
        });

        it("should preserve original result properties when appending UIResource", async () => {
            toolWithUI = createToolWithUI(["mcpUI"]);
            (mockUIRegistry.get as Mock).mockReturnValue("<html>test UI</html>");
            registerTool(toolWithUI);

            const result = await mockCallback({ input: "test" }, {} as never);

            expect(result.structuredContent).toEqual({ value: "test", count: 42 });
            expect(result.isError).toBeUndefined();
        });
    });

    describe("metrics emission", () => {
        let successCallback: MockToolCallback;
        let errorCallback: MockToolCallback;

        beforeEach(() => {
            // `register()` reads the tool's own `this.server.mcpServer`, so the
            // shared mockServer dispatches each tool's callback by name.
            (mockServer.mcpServer.registerTool as unknown) = (
                name: string,
                _config: unknown,
                cb: MockToolCallback
            ): { enabled: boolean; disable: () => void; enable: () => void } => {
                if (name === "test-tool") {
                    successCallback = cb;
                } else if (name === "error-tool") {
                    errorCallback = cb;
                }
                return { enabled: true, disable: vi.fn(), enable: vi.fn() };
            };

            testTool.register();

            const failingTool = new ErrorTool({ server: mockServer });
            failingTool.register();
        });

        it("records toolExecutionDuration with status and operation_type on a successful execution", async () => {
            await successCallback({ param1: "value", param2: 1 }, {} as never);

            const { values } = await mockMetrics.get("toolExecutionDuration").get();

            const count = values.find(
                (v) =>
                    v.metricName === "mcp_tool_execution_duration_seconds_count" &&
                    v.labels.tool_name === "test-tool" &&
                    v.labels.category === "mongodb" &&
                    v.labels.status === "success" &&
                    v.labels.operation_type === "delete"
            );
            expect(count?.value).toBe(1);

            const sum = values.find(
                (v) =>
                    v.metricName === "mcp_tool_execution_duration_seconds_sum" &&
                    v.labels.tool_name === "test-tool" &&
                    v.labels.category === "mongodb" &&
                    v.labels.status === "success" &&
                    v.labels.operation_type === "delete"
            );
            expect(sum?.value).toBeGreaterThanOrEqual(0);
        });

        it("rejects a metrics instance that supplies a built-in tool label", () => {
            const server: TestServer = {
                ...mockServer,
                metrics: {
                    labels: { tool_name: "spoofed" },
                    get: () => ({ inc: vi.fn(), dec: vi.fn(), set: vi.fn(), observe: vi.fn() }),
                    getMetrics: () => Promise.resolve(""),
                },
            };

            expect(() => new TestTool({ server })).toThrow(/built-in tool label/);
        });

        it("adds the metrics object's labels to every observation", async () => {
            const labelledMetrics = new PrometheusMetrics({
                labels: { tenant: "acme" },
                definitions: {
                    ...createDefaultMetrics(),
                    toolExecutionDuration: new Histogram({
                        name: "mcp_tool_execution_duration_seconds",
                        help: "test",
                        labelNames: [
                            "tool_name",
                            "category",
                            "status",
                            "operation_type",
                            "error_type",
                            "tenant",
                        ] as const,
                        registers: [],
                    }),
                },
            });
            let labelledCallback: MockToolCallback | undefined;
            const labelledServer: TestServer = {
                ...mockServer,
                metrics: labelledMetrics,
                mcpServer: {
                    registerTool: (_name: string, _config: unknown, cb: MockToolCallback) => {
                        labelledCallback = cb;
                        return { enabled: true, disable: vi.fn(), enable: vi.fn() };
                    },
                } as never,
            };
            new TestTool({ server: labelledServer }).register();
            expectDefined(labelledCallback);

            await labelledCallback({ param1: "value", param2: 1 }, {} as never);
            await labelledCallback({ param1: "value", param2: 1 }, {} as never);

            const { values } = await labelledMetrics.get("toolExecutionDuration").get();
            const count = values.find((v) => v.metricName === "mcp_tool_execution_duration_seconds_count");
            expect(count?.labels).toMatchObject({ tool_name: "test-tool", tenant: "acme" });
            expect(count?.labels.error_type).toBeUndefined();
            expect(count?.value).toBe(2);
        });

        it("records returned error results as errors rather than declines", async () => {
            const errorResult: CallToolResult = {
                content: [{ type: "text", text: "Tool execution failed" }],
                isError: true,
            };
            vi.spyOn(testTool as unknown as TestToolExecution, "execute").mockResolvedValue(errorResult);

            const result = await successCallback({ param1: "value" }, {} as never);

            expect(result).toEqual(errorResult);
            const { values } = await mockMetrics.get("toolExecutionDuration").get();
            const counts = values.filter((value) => value.metricName === "mcp_tool_execution_duration_seconds_count");
            expect(counts).toHaveLength(1);
            expect(counts[0]?.labels.status).toBe("error");
            expect(counts[0]?.value).toBe(1);

            const event = ((mockAtlasTelemetry.emitEvents as Mock).mock.lastCall?.[0] as ToolEvent[])[0];
            expectDefined(event);
            expect(event.properties.result).toBe("failure");
        });

        it.each(["mongodb", "atlas"] as const)(
            "records %s execution-time declines without an error_type",
            async (category) => {
                class DecliningTool extends TestTool {
                    static override category = category;

                    protected override handleError(): never {
                        throw new Error("Declines must bypass subclass error handlers");
                    }
                }
                const tool = new DecliningTool({ server: mockServer });
                const declinedError = new ConfirmationDeclinedError("User declined confirmation");
                vi.spyOn(tool as unknown as TestToolExecution, "execute").mockRejectedValue(declinedError);
                const errorLog = vi.spyOn(mockLogger, "error");
                const debugLog = vi.spyOn(mockLogger, "debug");

                const result = await tool.invoke(
                    { param1: "value" },
                    { request: { signal: new AbortController().signal } }
                );

                expect(result).toEqual({
                    content: [{ type: "text", text: declinedError.message }],
                    isError: true,
                });
                expect(errorLog).not.toHaveBeenCalled();
                expect(debugLog).toHaveBeenCalledWith(
                    expect.objectContaining({ id: LogId.toolExecute, message: declinedError.message })
                );
                const { values } = await mockMetrics.get("toolExecutionDuration").get();
                const counts = values.filter(
                    (value) => value.metricName === "mcp_tool_execution_duration_seconds_count"
                );
                expect(counts).toHaveLength(1);
                expect(counts[0]?.labels.category).toBe(category);
                expect(counts[0]?.labels.status).toBe("declined");
                expect(counts[0]?.labels.error_type).toBeUndefined();
                expect(counts[0]?.value).toBe(1);

                const event = ((mockAtlasTelemetry.emitEvents as Mock).mock.lastCall?.[0] as ToolEvent[])[0];
                expectDefined(event);
                expect(event.properties.result).toBe("declined");
            }
        );

        it("records toolExecutionDuration with status=error when execute() rejects", async () => {
            const errorLog = vi.spyOn(mockLogger, "error");
            const result = await errorCallback({}, {} as never);

            expect(result.isError).toBe(true);
            expect(errorLog).toHaveBeenCalledWith(expect.objectContaining({ id: LogId.toolExecuteFailure }));

            const { values } = await mockMetrics.get("toolExecutionDuration").get();
            const count = values.find(
                (v) =>
                    v.metricName === "mcp_tool_execution_duration_seconds_count" &&
                    v.labels.tool_name === "error-tool" &&
                    v.labels.category === "mongodb" &&
                    v.labels.status === "error"
            );
            expect(count?.value).toBe(1);
            expect(count?.labels.error_type).toBe("TypeError");
        });
    });

    describe("invoke logging", () => {
        const contextWithRequestId: ToolExecutionContext = {
            request: {
                signal: new AbortController().signal,
                headers: { "x-request-id": "req-test-123" },
            },
        };
        const contextWithoutRequestId: ToolExecutionContext = {
            request: { signal: new AbortController().signal },
        };

        it("includes x-request-id in debug logs when context carries it", async () => {
            await testTool["invoke"]({ param1: "test" }, contextWithRequestId);

            // eslint-disable-next-line @typescript-eslint/unbound-method
            expect(mockLogger.debug).toHaveBeenCalledWith(
                expect.objectContaining({
                    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
                    attributes: expect.objectContaining({ "x-request-id": "req-test-123" }),
                })
            );
        });

        it("includes x-request-id in error log when execute() throws", async () => {
            const errorTool = new ErrorTool({ server: mockServer });

            await errorTool["invoke"]({}, contextWithRequestId);

            // eslint-disable-next-line @typescript-eslint/unbound-method
            expect(mockLogger.error).toHaveBeenCalledWith(
                expect.objectContaining({
                    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
                    attributes: expect.objectContaining({ "x-request-id": "req-test-123" }),
                })
            );
        });

        it("omits x-request-id from log attributes when context carries no headers", async () => {
            await testTool["invoke"]({ param1: "test" }, contextWithoutRequestId);

            for (const [payload] of (mockLogger.debug as Mock).mock.calls) {
                expect((payload as { attributes?: Record<string, string> }).attributes).not.toHaveProperty(
                    "x-request-id"
                );
            }
        });
    });

    describe("annotations.title", () => {
        it("falls back to the tool name when no title is set", () => {
            expect(testTool.title).toBeUndefined();
            expect(testTool.annotations.title).toBe(testTool.name);
        });

        it("uses the tool's title when set", () => {
            testTool.title = "Test Tool";
            expect(testTool.annotations.title).toBe("Test Tool");
        });
    });

    describe("strict argument validation", () => {
        function registeredInputSchema(tool: ToolBase): StandardSchemaWithJSON {
            let inputSchema: unknown;
            (mockServer.mcpServer as unknown as { registerTool: unknown }).registerTool = (
                _name: string,
                config: { inputSchema: unknown }
            ): { enabled: boolean; disable: () => void; enable: () => void } => {
                inputSchema = config.inputSchema;
                return { enabled: true, disable: vi.fn(), enable: vi.fn() };
            };
            tool.register();
            return inputSchema as StandardSchemaWithJSON;
        }

        async function isValid(schema: StandardSchemaWithJSON, value: unknown): Promise<boolean> {
            const result = await schema["~standard"].validate(value);
            return result.issues === undefined;
        }

        it("rejects an unrecognized argument name instead of silently dropping it", async () => {
            const schema = registeredInputSchema(testTool);

            // register() must hand the SDK a built schema (not a raw shape) so unknown keys are rejected
            expect(typeof schema["~standard"].validate).toBe("function");
            expect(await isValid(schema, { param1: "ok" })).toBe(true);
            expect(await isValid(schema, { param1: "ok", param3: "typo" })).toBe(false);
        });

        it("rejects unknown arguments for tools with no declared parameters", async () => {
            const noArgTool = new ErrorTool({ server: mockServer });
            const schema = registeredInputSchema(noArgTool);

            expect(typeof schema["~standard"].validate).toBe("function");
            expect(await isValid(schema, {})).toBe(true);
            expect(await isValid(schema, { bogus: 1 })).toBe(false);
        });

        it("emits a strict JSON Schema without a $schema dialect key", () => {
            const jsonSchema = registeredInputSchema(testTool)["~standard"].jsonSchema.input({
                target: "draft-2020-12",
            });

            expect(jsonSchema).not.toHaveProperty("$schema");
            expect(jsonSchema.additionalProperties).toBe(false);
            expect(jsonSchema.properties).toHaveProperty("param1");
        });
    });

    describe("static argsShape/outputSchema", () => {
        function register<T extends ToolBase>(
            tool: T
        ): { inputSchema: StandardSchemaWithJSON; outputSchema: StandardSchemaWithJSON | undefined } {
            let captured: { inputSchema?: unknown; outputSchema?: unknown } = {};
            (mockServer.mcpServer as unknown as { registerTool: unknown }).registerTool = (
                _name: string,
                config: { inputSchema: unknown; outputSchema?: unknown }
            ): { enabled: boolean; disable: () => void; enable: () => void } => {
                captured = config;
                return { enabled: true, disable: vi.fn(), enable: vi.fn() };
            };
            tool.register();
            return {
                inputSchema: captured.inputSchema as StandardSchemaWithJSON,
                outputSchema: captured.outputSchema as StandardSchemaWithJSON | undefined,
            };
        }

        function newTestTool(): TestTool {
            return new TestTool({ server: mockServer });
        }

        function newToolWithOutput(): TestToolWithOutputSchema {
            return new TestToolWithOutputSchema({ server: mockServer });
        }

        it("returns the same argsShape object across instances of the same tool", () => {
            const t1 = newTestTool();
            const t2 = newTestTool();
            expect(t1.argsShape()).toBe(t2.argsShape());
        });

        it("returns the same outputSchema object across instances of the same tool", () => {
            const a = newToolWithOutput();
            const b = newToolWithOutput();
            expect(a.outputSchema?.()).toBeDefined();
            expect(a.outputSchema?.()).toBe(b.outputSchema?.());
        });

        it("keeps concurrent validation errors isolated across sessions", async () => {
            // Two "sessions" here parse concurrently against the schema built for a
            // single registration; each concurrent parse must return its own error
            // reflecting its own input, with no cross-talk.
            const schema = register(newTestTool()).inputSchema;
            const [wrongType, unknownKey] = await Promise.all([
                schema["~standard"].validate({ param1: 123 }),
                schema["~standard"].validate({ param1: "ok", bogus: 1 }),
            ]);

            expect(wrongType.issues).toBeDefined();
            expect(unknownKey.issues).toBeDefined();
            expect(JSON.stringify(wrongType.issues)).toContain("param1");
            expect(JSON.stringify(unknownKey.issues)).toContain("bogus");
        });

        it("does not mutate the shared shape in place across registrations", () => {
            register(newTestTool());
            const t = newTestTool();
            register(t);
            expect(Object.keys(t.argsShape()).sort()).toEqual(["param1", "param2"]);
        });

        it("emits the output JSON Schema without a $schema dialect key", () => {
            const { outputSchema } = register(newToolWithOutput());
            expectDefined(outputSchema);

            const jsonSchema = outputSchema["~standard"].jsonSchema.output({ target: "draft-2020-12" });
            expect(jsonSchema).not.toHaveProperty("$schema");
            expect(jsonSchema.type).toBe("object");
        });
    });
});

function createToolWithoutStructuredContent(
    previewFeatures: PreviewFeature[],
    mockServer: TestServer,
    mockConfig: UserConfig,
    mockAtlasTelemetry: AtlasTelemetry,
    mockElicitation: Elicitation,
    mockUIRegistry: UIRegistry
): TestToolWithoutStructuredContent {
    mockConfig.previewFeatures = previewFeatures;
    return new TestToolWithoutStructuredContent({ server: { ...mockServer, uiRegistry: mockUIRegistry } });
}
