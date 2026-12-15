/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { IAtlasConfig } from "@mongodb-js/mcp-tools-atlas";
import { StreamsManageTool } from "@mongodb-js/mcp-tools-atlas";
import type { AtlasTelemetry } from "@mongodb-js/mcp-atlas-telemetry";
import type { Elicitation } from "@mongodb-js/mcp-core";
import type { CompositeLogger } from "@mongodb-js/mcp-core";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { ApiClientError } from "@mongodb-js/mcp-atlas-api-client";
import { UIRegistry } from "@mongodb-js/mcp-ui";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";
import type { AtlasToolServer } from "../../atlasTool.js";

/** A promise the test can settle manually, for holding a mock mid-flight. */
const deferred = (): {
    promise: Promise<unknown>;
    resolve: (value: unknown) => void;
    reject: (reason?: unknown) => void;
} => {
    let resolve!: (value: unknown) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<unknown>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
};

describe("StreamsManageTool", () => {
    let mockApiClient: Record<string, ReturnType<typeof vi.fn>>;
    let mockLogger: Record<string, ReturnType<typeof vi.fn>>;
    let tool: StreamsManageTool;

    beforeEach(() => {
        mockApiClient = {
            getStreamProcessor: vi.fn(),
            startStreamProcessor: vi.fn().mockResolvedValue({}),
            startStreamProcessorWith: vi.fn().mockResolvedValue({}),
            stopStreamProcessor: vi.fn().mockResolvedValue({}),
            updateStreamProcessor: vi.fn().mockResolvedValue({}),
            getStreamWorkspace: vi.fn().mockResolvedValue({
                streamConfig: { maxTierSize: "SP50" },
                dataProcessRegion: { cloudProvider: "AWS", region: "VIRGINIA_USA" },
            }),
            updateStreamWorkspace: vi.fn().mockResolvedValue({}),
            getStreamConnection: vi.fn().mockResolvedValue({ name: "conn1", type: "Kafka", state: "READY" }),
            updateStreamConnection: vi.fn().mockResolvedValue({}),
            acceptVpcPeeringConnection: vi.fn().mockResolvedValue({}),
            rejectVpcPeeringConnection: vi.fn().mockResolvedValue({}),
        };

        mockLogger = {
            info: vi.fn(),
            debug: vi.fn(),
            warning: vi.fn(),
            error: vi.fn(),
        };
        const typedLogger = mockLogger as unknown as CompositeLogger;

        const mockSession = {
            logger: typedLogger,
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

        tool = new StreamsManageTool({ server });
    });

    const baseArgs = { projectId: "proj1", workspaceName: "ws1" };
    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    const exec = (args: Record<string, unknown>) =>
        tool["execute"](args as never, {
            request: {
                signal: new AbortController().signal,
            },
        });

    describe("start-processor", () => {
        it("should start a STOPPED processor", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STOPPED", name: "proc1" });

            const result = await exec({
                ...baseArgs,
                action: "start-processor",
                resourceName: "proc1",
            });

            expect(mockApiClient.startStreamProcessor).toHaveBeenCalledOnce();
            const text = (result.content[0] as { text: string }).text;
            expect(text).toContain("started");
            expect(text).toContain("Billing");
            expect(text).toContain("stop-processor");
            expect(result.structuredContent).toEqual({ processorState: "STARTED" });
        });

        it("should return already-running message for STARTED processor", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STARTED", name: "proc1" });

            const result = await exec({
                ...baseArgs,
                action: "start-processor",
                resourceName: "proc1",
            });

            expect(result.isError).toBe(true);
            expect((result.content[0] as { text: string }).text).toContain("already running");
            expect(result.structuredContent).toBeUndefined();
            expect(mockApiClient.startStreamProcessor).not.toHaveBeenCalled();
        });

        it("should use startStreamProcessorWith when tier override is provided", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STOPPED", name: "proc1" });

            await exec({
                ...baseArgs,
                action: "start-processor",
                resourceName: "proc1",
                tier: "SP30",
            });

            expect(mockApiClient.startStreamProcessorWith).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({ tier: "SP30" }),
                }),
                expect.anything()
            );
            expect(mockApiClient.startStreamProcessor).not.toHaveBeenCalled();
        });

        it("should start a processor with autoscaling at the top level", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STOPPED", name: "proc1" });

            await exec({
                ...baseArgs,
                action: "start-processor",
                resourceName: "proc1",
                autoscaling: { enabled: true, minTier: "SP5", maxTier: "SP30" },
            });

            expect(mockApiClient.startStreamProcessorWith).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: { autoscaling: { enabled: true, minTier: "SP5", maxTier: "SP30" } },
                }),
                expect.anything()
            );
            expect(mockApiClient.startStreamProcessor).not.toHaveBeenCalled();
        });

        it("should use startStreamProcessorWith when resumeFromCheckpoint is set", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STOPPED", name: "proc1" });

            await exec({
                ...baseArgs,
                action: "start-processor",
                resourceName: "proc1",
                resumeFromCheckpoint: false,
            });

            expect(mockApiClient.startStreamProcessorWith).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({ resumeFromCheckpoint: false }),
                }),
                expect.anything()
            );
        });

        it("should throw when resourceName is missing", async () => {
            await expect(
                exec({
                    ...baseArgs,
                    action: "start-processor",
                })
            ).rejects.toThrow("resourceName is required");
        });

        it("should return error when tier exceeds workspace max tier", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STOPPED", name: "proc1" });
            mockApiClient.getStreamWorkspace!.mockResolvedValue({ streamConfig: { maxTierSize: "SP10" } });

            const result = await exec({
                ...baseArgs,
                action: "start-processor",
                resourceName: "proc1",
                tier: "SP50",
            });

            expect(result.isError).toBe(true);
            const text = (result.content[0] as { text: string }).text;
            expect(text).toContain("Cannot start processor");
            expect(text).toContain("SP50");
            expect(text).toContain("SP10");
            expect(result.structuredContent).toBeUndefined();
            expect(mockApiClient.startStreamProcessor).not.toHaveBeenCalled();
            expect(mockApiClient.startStreamProcessorWith).not.toHaveBeenCalled();
        });

        it("should proceed when tier is within workspace max", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STOPPED", name: "proc1" });
            mockApiClient.getStreamWorkspace!.mockResolvedValue({ streamConfig: { maxTierSize: "SP50" } });

            await exec({
                ...baseArgs,
                action: "start-processor",
                resourceName: "proc1",
                tier: "SP30",
            });

            expect(mockApiClient.startStreamProcessorWith).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({ tier: "SP30" }),
                }),
                expect.anything()
            );
        });

        it("should proceed with tier when workspace fetch fails (soft check)", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STOPPED", name: "proc1" });
            mockApiClient.getStreamWorkspace!.mockRejectedValue(new Error("API error"));

            await exec({
                ...baseArgs,
                action: "start-processor",
                resourceName: "proc1",
                tier: "SP50",
            });

            expect(mockApiClient.startStreamProcessorWith).toHaveBeenCalled();
        });

        it("should use startStreamProcessorWith when startAtOperationTime is set", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STOPPED", name: "proc1" });

            await exec({
                ...baseArgs,
                action: "start-processor",
                resourceName: "proc1",
                startAtOperationTime: "2026-01-01T00:00:00Z",
            });

            expect(mockApiClient.startStreamProcessorWith).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({ startAtOperationTime: "2026-01-01T00:00:00Z" }),
                }),
                expect.anything()
            );
        });

        it("should include no-checkpoint note when resumeFromCheckpoint is false", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STOPPED", name: "proc1" });

            const result = await exec({
                ...baseArgs,
                action: "start-processor",
                resourceName: "proc1",
                resumeFromCheckpoint: false,
            });

            expect((result.content[0] as { text: string }).text).toContain("from the beginning");
        });
    });

    describe("stop-processor", () => {
        it("should stop a STARTED processor", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STARTED", name: "proc1" });

            const result = await exec({
                ...baseArgs,
                action: "stop-processor",
                resourceName: "proc1",
            });

            expect(mockApiClient.stopStreamProcessor).toHaveBeenCalledOnce();
            expect((result.content[0] as { text: string }).text).toContain("stopped");
            expect(result.structuredContent).toEqual({ processorState: "STOPPED" });
        });

        it("should proceed with stop when getStreamProcessor throws (error state)", async () => {
            mockApiClient.getStreamProcessor!.mockRejectedValue(new Error("400 Bad Request"));

            const result = await exec({
                ...baseArgs,
                action: "stop-processor",
                resourceName: "proc1",
            });

            expect(mockApiClient.stopStreamProcessor).toHaveBeenCalledOnce();
            expect((result.content[0] as { text: string }).text).toContain("stopped");
            expect(result.structuredContent).toEqual({ processorState: "STOPPED" });
        });

        it("should return not-running message for STOPPED processor", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STOPPED", name: "proc1" });

            const result = await exec({
                ...baseArgs,
                action: "stop-processor",
                resourceName: "proc1",
            });

            expect((result.content[0] as { text: string }).text).toContain("not running");
            expect((result.content[0] as { text: string }).text).toContain("STOPPED");
            expect(result.structuredContent).toEqual({ processorState: "STOPPED" });
            expect(mockApiClient.stopStreamProcessor).not.toHaveBeenCalled();
        });

        it("should return not-running message for CREATED processor", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "CREATED", name: "proc1" });

            const result = await exec({
                ...baseArgs,
                action: "stop-processor",
                resourceName: "proc1",
            });

            expect((result.content[0] as { text: string }).text).toContain("not running");
            expect((result.content[0] as { text: string }).text).toContain("CREATED");
            expect(result.structuredContent).toEqual({ processorState: "CREATED" });
            expect(mockApiClient.stopStreamProcessor).not.toHaveBeenCalled();
        });

        it("should log debug message when getStreamProcessor throws during stop", async () => {
            mockApiClient.getStreamProcessor!.mockRejectedValue(new Error("500 Internal Server Error"));

            await exec({
                ...baseArgs,
                action: "stop-processor",
                resourceName: "proc1",
            });

            expect(mockLogger.debug).toHaveBeenCalledWith(
                expect.objectContaining({
                    context: "streams-manage",
                    message: expect.stringContaining("500 Internal Server Error"),
                })
            );
        });

        it("includes x-request-id in debug log when getStreamProcessor throws during stop", async () => {
            mockApiClient.getStreamProcessor!.mockRejectedValue(new Error("lookup failed"));

            await tool["execute"]({ ...baseArgs, action: "stop-processor", resourceName: "proc1" } as never, {
                request: {
                    signal: new AbortController().signal,
                    headers: { "x-request-id": "req-stop-1" },
                },
            });

            expect(mockLogger.debug).toHaveBeenCalledWith(
                expect.objectContaining({
                    context: "streams-manage",
                    attributes: expect.objectContaining({ "x-request-id": "req-stop-1" }),
                })
            );
        });
    });

    describe("modify-processor", () => {
        it("should return error when processor is STARTED", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STARTED", name: "proc1" });

            const result = await exec({
                ...baseArgs,
                action: "modify-processor",
                resourceName: "proc1",
                pipeline: [{ $source: { connectionName: "src" } }],
            });

            expect(result.isError).toBe(true);
            expect((result.content[0] as { text: string }).text).toContain("must be stopped");
            expect(result.structuredContent).toBeUndefined();
            expect(mockApiClient.updateStreamProcessor).not.toHaveBeenCalled();
        });

        it("should update processor with new pipeline when STOPPED", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STOPPED", name: "proc1" });
            const newPipeline = [{ $source: { connectionName: "new-src" } }];

            const result = await exec({
                ...baseArgs,
                action: "modify-processor",
                resourceName: "proc1",
                pipeline: newPipeline,
            });

            expect(mockApiClient.updateStreamProcessor).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({ pipeline: newPipeline }),
                }),
                expect.anything()
            );
            expect((result.content[0] as { text: string }).text).toContain("modified");
            expect(result.structuredContent).toEqual({ processorState: "STOPPED" });
        });

        it("should update processor tier and autoscaling together", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STOPPED", name: "proc1" });
            mockApiClient.updateStreamProcessor!.mockResolvedValue({
                state: "STOPPED",
                tier: "SP10",
                effectiveTier: "SP10",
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
            });

            const result = await exec({
                ...baseArgs,
                action: "modify-processor",
                resourceName: "proc1",
                tier: "SP10",
                autoscaling: { enabled: true, minTier: "SP5", maxTier: "SP30" },
            });

            expect(mockApiClient.updateStreamProcessor).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: {
                        tier: "SP10",
                        options: { autoscaling: { enabled: true, minTier: "SP5", maxTier: "SP30" } },
                    },
                }),
                expect.anything()
            );
            expect(result.structuredContent).toEqual({
                processorState: "STOPPED",
                tier: "SP10",
                effectiveTier: "SP10",
                autoscaling: { enabled: true, minTier: "SP5", maxTier: "SP30" },
            });
        });

        it("should return effective tier when only autoscaling changes", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STOPPED", name: "proc1" });
            mockApiClient.updateStreamProcessor!.mockResolvedValue({
                state: "STOPPED",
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
            });

            const result = await exec({
                ...baseArgs,
                action: "modify-processor",
                resourceName: "proc1",
                autoscaling: { enabled: true, minTier: "SP5", maxTier: "SP30" },
            });

            expect(result.structuredContent).toEqual({
                processorState: "STOPPED",
                effectiveTier: "SP30",
                autoscaling: { enabled: true, minTier: "SP5", maxTier: "SP30" },
            });
        });

        it("should disable autoscaling with enabled false", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STOPPED", name: "proc1" });
            mockApiClient.updateStreamProcessor!.mockResolvedValue({
                state: "STOPPED",
                tier: "SP10",
                effectiveTier: "SP10",
                options: {},
            });

            const result = await exec({
                ...baseArgs,
                action: "modify-processor",
                resourceName: "proc1",
                autoscaling: { enabled: false },
            });

            expect(mockApiClient.updateStreamProcessor).toHaveBeenCalledWith(
                expect.objectContaining({ body: { options: { autoscaling: { enabled: false } } } }),
                expect.anything()
            );
            expect(result.structuredContent).toEqual({
                processorState: "STOPPED",
                effectiveTier: "SP10",
            });
        });

        it("should return error when no modifications specified", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STOPPED", name: "proc1" });

            const result = await exec({
                ...baseArgs,
                action: "modify-processor",
                resourceName: "proc1",
            });

            expect(result.isError).toBe(true);
            expect((result.content[0] as { text: string }).text).toContain("No modifications");
            expect(result.structuredContent).toBeUndefined();
        });

        it("should rename processor via newName", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STOPPED", name: "proc1" });

            const result = await exec({
                ...baseArgs,
                action: "modify-processor",
                resourceName: "proc1",
                newName: "proc1-renamed",
            });

            expect(mockApiClient.updateStreamProcessor).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({ name: "proc1-renamed" }),
                }),
                expect.anything()
            );
            expect((result.content[0] as { text: string }).text).toContain("modified");
            expect((result.content[0] as { text: string }).text).toContain("name");
            expect(result.structuredContent).toEqual({ processorState: "STOPPED" });
        });

        it("should update only DLQ config", async () => {
            mockApiClient.getStreamProcessor!.mockResolvedValue({ state: "STOPPED", name: "proc1" });
            const dlq = { connectionName: "cluster", db: "mydb", coll: "dlq" };

            const result = await exec({
                ...baseArgs,
                action: "modify-processor",
                resourceName: "proc1",
                dlq,
            });

            expect(mockApiClient.updateStreamProcessor).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({ options: { dlq } }),
                }),
                expect.anything()
            );
            expect((result.content[0] as { text: string }).text).toContain("modified");
            expect((result.content[0] as { text: string }).text).toContain("options");
            expect(result.structuredContent).toEqual({ processorState: "STOPPED" });
        });
    });

    describe("update-workspace", () => {
        it("should update workspace with region and tier, including cloudProvider from current workspace", async () => {
            mockApiClient.updateStreamWorkspace!.mockResolvedValue({
                dataProcessRegion: { cloudProvider: "AWS", region: "OREGON_USA" },
                streamConfig: { tier: "SP30" },
            });

            const result = await exec({
                ...baseArgs,
                action: "update-workspace",
                newRegion: "OREGON_USA",
                newTier: "SP30",
            });

            expect(mockApiClient.getStreamWorkspace).toHaveBeenCalled();
            expect(mockApiClient.updateStreamWorkspace).toHaveBeenCalledWith(
                {
                    params: { path: { groupId: "proj1", tenantName: "ws1" } },
                    body: {
                        cloudProvider: "AWS",
                        region: "OREGON_USA",
                        streamConfig: { tier: "SP30", maxTierSize: "SP50" },
                    },
                },
                expect.anything()
            );
            expect((result.content[0] as { text: string }).text).toContain("updated");
            expect(result.structuredContent).toEqual({
                region: "AWS/OREGON_USA",
                tier: "SP30",
                maxTier: "SP50",
            });
        });

        it("should update workspace with region only, including cloudProvider from current workspace", async () => {
            mockApiClient.updateStreamWorkspace!.mockResolvedValue({
                dataProcessRegion: { cloudProvider: "AWS", region: "DUBLIN_IRL" },
            });

            const result = await exec({
                ...baseArgs,
                action: "update-workspace",
                newRegion: "DUBLIN_IRL",
            });

            expect(mockApiClient.getStreamWorkspace).toHaveBeenCalled();
            expect(mockApiClient.updateStreamWorkspace).toHaveBeenCalledWith(
                {
                    params: { path: { groupId: "proj1", tenantName: "ws1" } },
                    body: {
                        cloudProvider: "AWS",
                        region: "DUBLIN_IRL",
                        streamConfig: { maxTierSize: "SP50" },
                    },
                },
                expect.anything()
            );
            expect((result.content[0] as { text: string }).text).toContain("updated");
            // The update re-sends the stored cap, so the echoed structured
            // content confirms it even when the response omits streamConfig.
            expect(result.structuredContent).toEqual({ region: "AWS/DUBLIN_IRL", maxTier: "SP50" });
        });

        it("should update workspace with tier only, preserving the stored max tier", async () => {
            mockApiClient.updateStreamWorkspace!.mockResolvedValue({
                dataProcessRegion: { cloudProvider: "AWS", region: "VIRGINIA_USA" },
                streamConfig: { tier: "SP30" },
            });

            const result = await exec({
                ...baseArgs,
                action: "update-workspace",
                newTier: "SP30",
            });

            // The tier update must carry the stored cap back, because the endpoint
            // reads an omitted maxTierSize as "clear it".
            expect(mockApiClient.getStreamWorkspace).toHaveBeenCalled();
            expect(mockApiClient.updateStreamWorkspace).toHaveBeenCalledWith(
                {
                    params: { path: { groupId: "proj1", tenantName: "ws1" } },
                    body: { streamConfig: { tier: "SP30", maxTierSize: "SP50" } },
                },
                expect.anything()
            );
            expect((result.content[0] as { text: string }).text).toContain("updated");
            expect(result.structuredContent).toEqual({ tier: "SP30", maxTier: "SP50" });
        });

        it("should include maxTier in structuredContent when API returns maxTierSize", async () => {
            mockApiClient.updateStreamWorkspace!.mockResolvedValue({
                streamConfig: { tier: "SP30", maxTierSize: "SP50" },
            });

            const result = await exec({
                ...baseArgs,
                action: "update-workspace",
                newTier: "SP30",
            });

            expect(result.structuredContent).toEqual({ tier: "SP30", maxTier: "SP50" });
        });

        it("should preserve the stored max tier when the API response omits maxTierSize", async () => {
            // The cap the admin set must survive a tier-only update even when the
            // update response no longer reports it.
            mockApiClient.updateStreamWorkspace!.mockResolvedValue({
                streamConfig: { tier: "SP30" },
            });

            await exec({
                ...baseArgs,
                action: "update-workspace",
                newTier: "SP30",
            });

            expect(mockApiClient.updateStreamWorkspace).toHaveBeenCalledWith(
                {
                    params: { path: { groupId: "proj1", tenantName: "ws1" } },
                    body: { streamConfig: { tier: "SP30", maxTierSize: "SP50" } },
                },
                expect.anything()
            );
        });

        it("should let newMaxTierSize override the stored max tier without fetching it", async () => {
            mockApiClient.updateStreamWorkspace!.mockResolvedValue({
                streamConfig: { maxTierSize: "SP50" },
            });

            const result = await exec({
                ...baseArgs,
                action: "update-workspace",
                newMaxTierSize: "SP50",
            });

            expect(mockApiClient.getStreamWorkspace).not.toHaveBeenCalled();
            expect(mockApiClient.updateStreamWorkspace).toHaveBeenCalledWith(
                {
                    params: { path: { groupId: "proj1", tenantName: "ws1" } },
                    body: { streamConfig: { maxTierSize: "SP50" } },
                },
                expect.anything()
            );
            // The confirmed cap is echoed back even on a cap-only update.
            expect(result.structuredContent).toEqual({ maxTier: "SP50" });
        });

        it("should reject a tier above the stored max tier with an actionable error", async () => {
            mockApiClient.getStreamWorkspace!.mockResolvedValue({
                streamConfig: { tier: "SP30", maxTierSize: "SP30" },
            });

            const result = await exec({
                ...baseArgs,
                action: "update-workspace",
                newTier: "SP50",
            });

            expect(result.isError).toBe(true);
            const text = (result.content[0] as { text: string }).text;
            expect(text).toContain("maximum tier of 'SP30'");
            expect(text).toContain("newMaxTierSize");
            expect(mockApiClient.updateStreamWorkspace).not.toHaveBeenCalled();
        });

        it("should clear the max tier when the deployment supports clearing", async () => {
            // First GET reads the stored tier for the PATCH body; the
            // verification GET reads back after the write and finds no cap.
            mockApiClient
                .getStreamWorkspace!.mockResolvedValueOnce({
                    streamConfig: { tier: "SP30", maxTierSize: "SP50" },
                    dataProcessRegion: { cloudProvider: "AWS", region: "VIRGINIA_USA" },
                })
                .mockResolvedValueOnce({
                    streamConfig: { tier: "SP30" },
                    dataProcessRegion: { cloudProvider: "AWS", region: "VIRGINIA_USA" },
                });
            mockApiClient.updateStreamWorkspace!.mockResolvedValue({});

            const result = await exec({
                ...baseArgs,
                action: "update-workspace",
                newMaxTierSize: null,
            });

            expect(mockApiClient.updateStreamWorkspace).toHaveBeenCalledWith(
                {
                    params: { path: { groupId: "proj1", tenantName: "ws1" } },
                    // The clear attempt sends an explicit null on the wire.
                    body: { streamConfig: { tier: "SP30", maxTierSize: null } },
                },
                expect.anything()
            );
            expect((result.content[0] as { text: string }).text).toContain("Maximum tier cap removed");
            expect(result.structuredContent).toEqual({});
        });

        it("should report a clear attempt the deployment did not honor", async () => {
            // The verification GET still sees the cap: this deployment
            // preserves an omitted maxTierSize (the backend fix).
            mockApiClient.getStreamWorkspace!.mockResolvedValue({
                streamConfig: { tier: "SP30", maxTierSize: "SP50" },
                dataProcessRegion: { cloudProvider: "AWS", region: "VIRGINIA_USA" },
            });
            mockApiClient.updateStreamWorkspace!.mockResolvedValue({});

            const result = await exec({
                ...baseArgs,
                action: "update-workspace",
                newMaxTierSize: null,
            });

            expect(result.isError).toBe(true);
            expect((result.content[0] as { text: string }).text).toContain("does not support removing the cap");
            expect((result.content[0] as { text: string }).text).toContain("SP50");
        });

        it("should not claim success when the post-clear read-back fails", async () => {
            // The write goes through but the verification read resolves with
            // nothing: the cap state is unknown, so the tool must not report
            // the removal as confirmed.
            mockApiClient
                .getStreamWorkspace!.mockResolvedValueOnce({
                    streamConfig: { tier: "SP30", maxTierSize: "SP50" },
                    dataProcessRegion: { cloudProvider: "AWS", region: "VIRGINIA_USA" },
                })
                .mockResolvedValueOnce(undefined);
            mockApiClient.updateStreamWorkspace!.mockResolvedValue({});

            const result = await exec({
                ...baseArgs,
                action: "update-workspace",
                newMaxTierSize: null,
            });

            expect(result.isError).toBe(true);
            expect((result.content[0] as { text: string }).text).toContain("Could not confirm");
            expect((result.content[0] as { text: string }).text).not.toContain("Maximum tier cap removed");
        });

        it("should return error when workspace has no cloudProvider", async () => {
            mockApiClient.getStreamWorkspace!.mockResolvedValue({
                dataProcessRegion: { region: "VIRGINIA_USA" },
            });

            const result = await exec({
                ...baseArgs,
                action: "update-workspace",
                newRegion: "OREGON_USA",
            });

            expect(result.isError).toBe(true);
            expect((result.content[0] as { text: string }).text).toContain("cloud provider");
            expect(result.structuredContent).toBeUndefined();
            expect(mockApiClient.updateStreamWorkspace).not.toHaveBeenCalled();
        });

        it("should succeed when update response omits dataProcessRegion", async () => {
            mockApiClient.updateStreamWorkspace!.mockResolvedValue({});

            const result = await exec({
                ...baseArgs,
                action: "update-workspace",
                newRegion: "OREGON_USA",
            });

            expect(result.isError).toBeUndefined();
            expect((result.content[0] as { text: string }).text).toContain("updated");
            expect(result.structuredContent).toEqual({ maxTier: "SP50" });
        });

        it("should return error when API response shows region did not change", async () => {
            mockApiClient.updateStreamWorkspace!.mockResolvedValue({
                dataProcessRegion: { cloudProvider: "AWS", region: "VIRGINIA_USA" },
            });

            const result = await exec({
                ...baseArgs,
                action: "update-workspace",
                newRegion: "INVALID_REGION",
            });

            expect(result.isError).toBe(true);
            expect((result.content[0] as { text: string }).text).toContain("Failed to update workspace region");
            expect((result.content[0] as { text: string }).text).toContain("INVALID_REGION");
            expect(result.structuredContent).toBeUndefined();
        });

        it("should return error when no updates specified", async () => {
            const result = await exec({
                ...baseArgs,
                action: "update-workspace",
            });

            expect(result.isError).toBe(true);
            expect((result.content[0] as { text: string }).text).toContain("No updates specified");
            expect(result.structuredContent).toBeUndefined();
            expect(mockApiClient.getStreamWorkspace).not.toHaveBeenCalled();
            expect(mockApiClient.updateStreamWorkspace).not.toHaveBeenCalled();
        });

        it("should serialize overlapping updates to the same workspace", async () => {
            // A tier-only update reads the stored cap and
            // re-sends it. If a concurrent update lowers the cap in between,
            // the tier-only PATCH would resurrect the stale cap. The updates
            // must not interleave.
            const firstGet = deferred();
            const firstPatch = deferred();
            // The first read and the first write are held until the test
            // releases them; any later call resolves immediately.
            mockApiClient.getStreamWorkspace!.mockResolvedValueOnce(firstGet.promise).mockResolvedValue({
                streamConfig: { tier: "SP30", maxTierSize: "SP50" },
            });
            mockApiClient.updateStreamWorkspace!.mockResolvedValueOnce(firstPatch.promise).mockResolvedValue({
                streamConfig: { tier: "SP30", maxTierSize: "SP10" },
            });
            const patchBodies = mockApiClient.updateStreamWorkspace!.mock.calls as unknown as [{ body: unknown }][];
            // Fire a tier-only update and a cap-lowering update concurrently.
            const tierUpdate = exec({ ...baseArgs, action: "update-workspace", newTier: "SP30" });
            const capUpdate = exec({ ...baseArgs, action: "update-workspace", newMaxTierSize: "SP10" });
            // The lock defers each update onto a promise chain, so wait for
            // the tier-only update's GET to fire before resolving it.
            await vi.waitFor(() => expect(mockApiClient.getStreamWorkspace).toHaveBeenCalledTimes(1));
            expect(mockApiClient.updateStreamWorkspace).not.toHaveBeenCalled();
            firstGet.resolve({ streamConfig: { tier: "SP30", maxTierSize: "SP50" } });
            await vi.waitFor(() => expect(mockApiClient.updateStreamWorkspace).toHaveBeenCalledTimes(1));
            expect(patchBodies[0]?.[0]?.body).toEqual({
                streamConfig: { tier: "SP30", maxTierSize: "SP50" },
            });
            // While the tier-only update's PATCH is mid-flight, the cap
            // update has not written yet.
            expect(mockApiClient.updateStreamWorkspace).toHaveBeenCalledTimes(1);
            // Only after the first PATCH completes does the cap update run,
            // so the final write is the explicit cap change, not the stale
            // value the tier-only update read.
            firstPatch.resolve({ streamConfig: { tier: "SP30", maxTierSize: "SP50" } });
            await Promise.all([tierUpdate, capUpdate]);
            expect(mockApiClient.updateStreamWorkspace).toHaveBeenCalledTimes(2);
            expect(patchBodies[1]?.[0]?.body).toEqual({
                streamConfig: { maxTierSize: "SP10" },
            });
        });

        it("should serialize overlapping updates across separate tool instances", async () => {
            // HTTP servers construct a fresh tool per request, so the lock
            // must live at module scope: two instances updating the same
            // workspace still must not interleave.
            const secondTool = new StreamsManageTool({
                server: {
                    ...tool["server"],
                },
            });
            // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
            const exec2 = (args: Record<string, unknown>) =>
                secondTool["execute"](args as never, {
                    request: {
                        signal: new AbortController().signal,
                    },
                });
            const firstGet = deferred();
            mockApiClient.getStreamWorkspace!.mockResolvedValueOnce(firstGet.promise).mockResolvedValue({
                streamConfig: { tier: "SP30", maxTierSize: "SP50" },
            });
            mockApiClient.updateStreamWorkspace!.mockResolvedValue({});
            const tierUpdate = exec({ ...baseArgs, action: "update-workspace", newTier: "SP30" });
            const capUpdate = exec2({ ...baseArgs, action: "update-workspace", newMaxTierSize: "SP10" });
            await vi.waitFor(() => expect(mockApiClient.getStreamWorkspace).toHaveBeenCalledTimes(1));
            // The second instance's update waits for the first instance's
            // whole read-write cycle: no PATCH until the held GET resolves.
            firstGet.resolve({ streamConfig: { tier: "SP30", maxTierSize: "SP50" } });
            await Promise.all([tierUpdate, capUpdate]);
            expect(mockApiClient.updateStreamWorkspace).toHaveBeenCalledTimes(2);
        });
    });

    describe("update-connection", () => {
        describe.each([
            {
                provider: "DATABRICKS_UNITY",
                settingsKey: "databricks",
                url: "https://old.cloud.databricks.com",
                newUrl: "https://new.cloud.databricks.com",
                metadata: { clientId: "service-principal" },
                secretField: "clientSecret",
                secret: "unity-rotation-secret",
            },
            {
                provider: "SNOWFLAKE_HORIZON",
                settingsKey: "snowflake",
                url: "https://old.snowflakecomputing.com",
                newUrl: "https://new.snowflakecomputing.com",
                metadata: { account: "account", user: "service-user", role: "iceberg-role" },
                secretField: "privateKey",
                secret: "-----BEGIN PRIVATE KEY-----\ntest-rotation-key\n-----END PRIVATE KEY-----",
            },
        ])("DataCatalog $provider", ({ provider, settingsKey, url, newUrl, metadata, secretField, secret }) => {
            beforeEach(() => {
                mockApiClient.getStreamConnection!.mockResolvedValue({
                    type: "DataCatalog",
                    state: "PENDING",
                    catalogProvider: provider,
                    catalogUrl: url,
                    [settingsKey]: { authentication: metadata },
                });
            });

            it.each([false, true])("sends the supplied credential (URL changes: %s)", async (changeUrl) => {
                mockApiClient.updateStreamConnection!.mockResolvedValue({ state: "READY" });
                const result = await exec({
                    ...baseArgs,
                    action: "update-connection",
                    resourceName: "catalog",
                    connectionConfig: {
                        ...(changeUrl && { catalogUrl: newUrl }),
                        [settingsKey]: { authentication: { [secretField]: secret } },
                    },
                });

                expect(mockApiClient.updateStreamConnection).toHaveBeenCalledExactlyOnceWith(
                    {
                        params: { path: { groupId: "proj1", tenantName: "ws1", connectionName: "catalog" } },
                        body: {
                            name: "catalog",
                            type: "DataCatalog",
                            catalogProvider: provider,
                            catalogUrl: changeUrl ? newUrl : url,
                            [settingsKey]: { authentication: { ...metadata, [secretField]: secret } },
                        },
                    },
                    expect.anything()
                );
                expect(result.isError).toBeFalsy();
                expect(result.structuredContent).toEqual({ connectionState: "READY" });
                expect(JSON.stringify(result)).not.toContain(JSON.stringify(secret).slice(1, -1));
            });

            it("redacts raw and escaped credentials before logging an Atlas rejection", async () => {
                const escaped = JSON.stringify(secret).slice(1, -1);
                mockApiClient.updateStreamConnection!.mockRejectedValue(
                    ApiClientError.fromError({
                        response: new Response(null, { status: 400 }),
                        error: {
                            reason: `Invalid credentials: ${secret}; JSON: ${escaped}`,
                            error: 400,
                            errorCode: "INVALID_ARGUMENT",
                        },
                    })
                );

                const result = await tool.invoke(
                    {
                        ...baseArgs,
                        action: "update-connection",
                        resourceName: "catalog",
                        connectionConfig: { [settingsKey]: { authentication: { [secretField]: secret } } },
                    },
                    { request: { signal: new AbortController().signal } }
                );

                expect(mockApiClient.updateStreamConnection).toHaveBeenCalledOnce();
                expect(result).toMatchObject({
                    isError: true,
                    content: [{ text: expect.stringContaining("Bad Request") }],
                });
                for (const output of [JSON.stringify(result), JSON.stringify(mockLogger.error!.mock.calls)]) {
                    expect(output).toContain("<password>");
                    expect(output).not.toContain(escaped);
                    expect(output).not.toContain(JSON.stringify(escaped).slice(1, -1));
                }
            });
        });

        it("should serialize overlapping updates to the same connection", async () => {
            // The update merges fields read from the stored
            // connection into the PATCH body. If a secret rotation and a
            // metadata change overlap and interleave, the metadata change
            // would merge values read before the rotation and overwrite the
            // rotation's write. The updates must run one after the other.
            const storedConnection = {
                type: "DataCatalog",
                state: "PENDING",
                catalogProvider: "DATABRICKS_UNITY",
                catalogUrl: "https://old.cloud.databricks.com",
                databricks: { authentication: { clientId: "service-principal" } },
            };
            const firstGet = deferred();
            const firstPatch = deferred();
            // The first read and the first write are held until the test
            // releases them; any later call resolves immediately — with reads
            // after the first write seeing the rotated secret.
            mockApiClient.getStreamConnection!.mockResolvedValueOnce(firstGet.promise).mockResolvedValue({
                ...storedConnection,
                databricks: { authentication: { clientId: "service-principal", clientSecret: "rotated-secret" } },
            });
            mockApiClient.updateStreamConnection!.mockResolvedValueOnce(firstPatch.promise).mockResolvedValue({
                state: "READY",
            });
            const patchBodies = mockApiClient.updateStreamConnection!.mock.calls as unknown as [{ body: unknown }][];
            const secretRotation = exec({
                ...baseArgs,
                action: "update-connection",
                resourceName: "catalog",
                connectionConfig: { databricks: { authentication: { clientSecret: "rotated-secret" } } },
            });
            const principalChange = exec({
                ...baseArgs,
                action: "update-connection",
                resourceName: "catalog",
                connectionConfig: { databricks: { authentication: { clientId: "new-principal" } } },
            });
            // The lock defers each update onto a promise chain, so wait for
            // the rotation's GET to fire before resolving it.
            await vi.waitFor(() => expect(mockApiClient.getStreamConnection).toHaveBeenCalledTimes(1));
            firstGet.resolve(storedConnection);
            await vi.waitFor(() => expect(mockApiClient.updateStreamConnection).toHaveBeenCalledTimes(1));
            // The rotation sends the incoming secret; the stored secret is
            // never re-sent.
            expect(patchBodies[0]?.[0]?.body).toEqual(
                expect.objectContaining({
                    databricks: { authentication: { clientId: "service-principal", clientSecret: "rotated-secret" } },
                })
            );
            // While the rotation's PATCH is mid-flight, the metadata change
            // has not read yet.
            expect(mockApiClient.getStreamConnection).toHaveBeenCalledTimes(1);
            firstPatch.resolve({ state: "READY" });
            await Promise.all([secretRotation, principalChange]);
            // The metadata change read only after the rotation's write
            // completed.
            expect(mockApiClient.getStreamConnection).toHaveBeenCalledTimes(2);
            expect(mockApiClient.updateStreamConnection).toHaveBeenCalledTimes(2);
            // The metadata change merged the post-rotation state (its own
            // secret field stays empty: stored secrets are never re-sent).
            expect(patchBodies[1]?.[0]?.body).toEqual(
                expect.objectContaining({
                    databricks: { authentication: { clientId: "new-principal", clientSecret: "" } },
                })
            );
        });

        it("should update connection with new config", async () => {
            const result = await exec({
                ...baseArgs,
                action: "update-connection",
                resourceName: "conn1",
                connectionConfig: { bootstrapServers: "new-broker:9092" },
            });

            expect(mockApiClient.updateStreamConnection).toHaveBeenCalledOnce();
            expect((result.content[0] as { text: string }).text).toContain("conn1");
            expect((result.content[0] as { text: string }).text).toContain("updated");
            expect(result.structuredContent).toEqual({ connectionState: "READY" });
        });

        it("should prefer connection state from update response", async () => {
            mockApiClient.updateStreamConnection = vi.fn().mockResolvedValue({ state: "PENDING" });

            const result = await exec({
                ...baseArgs,
                action: "update-connection",
                resourceName: "conn1",
                connectionConfig: { bootstrapServers: "new-broker:9092" },
            });

            expect(result.structuredContent).toEqual({ connectionState: "PENDING" });
        });

        it("should return empty structuredContent when connection state is unavailable", async () => {
            mockApiClient.getStreamConnection = vi.fn().mockResolvedValue({ name: "conn1", type: "Kafka" });
            mockApiClient.updateStreamConnection = vi.fn().mockResolvedValue({});

            const result = await exec({
                ...baseArgs,
                action: "update-connection",
                resourceName: "conn1",
                connectionConfig: { bootstrapServers: "new-broker:9092" },
            });

            expect(result.structuredContent).toEqual({});
        });

        it.each([
            {
                provider: "DATABRICKS_UNITY",
                url: "https://workspace.cloud.databricks.com",
                settings: { databricks: { authentication: { clientId: "unity-client" } } },
                secretField: "clientSecret",
                settingsKey: "databricks",
            },
            {
                provider: "SNOWFLAKE_HORIZON",
                url: "https://myorg-myaccount.snowflakecomputing.com",
                settings: {
                    snowflake: { authentication: { account: "myorg-myaccount", user: "svc", role: "ICEBERG_ROLE" } },
                },
                secretField: "privateKey",
                settingsKey: "snowflake",
            },
        ])("preserves stored $provider credentials without returning secrets", async (testCase) => {
            mockApiClient.getStreamConnection = vi.fn().mockResolvedValue({
                name: "catalog",
                type: "DataCatalog",
                state: "READY",
                catalogProvider: testCase.provider,
                catalogUrl: testCase.url,
                ...testCase.settings,
            });

            const result = await exec({
                ...baseArgs,
                action: "update-connection",
                resourceName: "catalog",
                connectionConfig: { catalogUrl: testCase.url },
            });

            const updateCall = mockApiClient.updateStreamConnection!.mock.calls[0]?.[0] as {
                body: Record<string, unknown>;
            };
            const providerSettings = updateCall.body[testCase.settingsKey] as {
                authentication: Record<string, unknown>;
            };
            expect(updateCall.body).toMatchObject({
                type: "DataCatalog",
                catalogProvider: testCase.provider,
                catalogUrl: testCase.url,
            });
            expect(providerSettings.authentication[testCase.secretField]).toBe("");
            expect((result.content[0] as { text: string }).text).not.toContain("-----BEGIN PRIVATE KEY-----");
            expect((result.content[0] as { text: string }).text).not.toContain("clientSecret");
        });

        it("requires fresh credentials when a DataCatalog URL changes", async () => {
            mockApiClient.getStreamConnection = vi.fn().mockResolvedValue({
                name: "catalog",
                type: "DataCatalog",
                catalogProvider: "DATABRICKS_UNITY",
                catalogUrl: "https://old-workspace.cloud.databricks.com",
                databricks: { authentication: { clientId: "unity-client" } },
            });

            await expect(
                exec({
                    ...baseArgs,
                    action: "update-connection",
                    resourceName: "catalog",
                    connectionConfig: { catalogUrl: "https://new-workspace.cloud.databricks.com" },
                })
            ).rejects.toThrow("Changing catalogUrl requires a new databricks.authentication.clientSecret");
            expect(mockApiClient.updateStreamConnection).not.toHaveBeenCalled();
        });

        it("rejects an invalid DataCatalog host when updating the URL", async () => {
            mockApiClient.getStreamConnection = vi.fn().mockResolvedValue({
                name: "catalog",
                type: "DataCatalog",
                catalogProvider: "SNOWFLAKE_HORIZON",
                catalogUrl: "https://myorg-myaccount.snowflakecomputing.com",
                snowflake: { authentication: { account: "acct", user: "svc", role: "ICEBERG_ROLE" } },
            });

            await expect(
                exec({
                    ...baseArgs,
                    action: "update-connection",
                    resourceName: "catalog",
                    connectionConfig: {
                        catalogUrl: "https://example.com",
                        snowflake: {
                            authentication: {
                                privateKey: "-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----",
                            },
                        },
                    },
                })
            ).rejects.toThrow("catalogUrl host for 'SNOWFLAKE_HORIZON' must end in *.snowflakecomputing.com");
            expect(mockApiClient.updateStreamConnection).not.toHaveBeenCalled();
        });

        it("rejects changing the provider of an existing DataCatalog connection", async () => {
            mockApiClient.getStreamConnection = vi.fn().mockResolvedValue({
                name: "catalog",
                type: "DataCatalog",
                catalogProvider: "DATABRICKS_UNITY",
            });

            await expect(
                exec({
                    ...baseArgs,
                    action: "update-connection",
                    resourceName: "catalog",
                    connectionConfig: { catalogProvider: "SNOWFLAKE_HORIZON" },
                })
            ).rejects.toThrow("Catalog provider is immutable");
            expect(mockApiClient.updateStreamConnection).not.toHaveBeenCalled();
        });

        it("should normalize bootstrapServers array to comma-separated string", async () => {
            await exec({
                ...baseArgs,
                action: "update-connection",
                resourceName: "conn1",
                connectionConfig: { bootstrapServers: ["broker1:9092", "broker2:9092"] },
            });

            expect(mockApiClient.updateStreamConnection).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({
                        bootstrapServers: "broker1:9092,broker2:9092",
                    }),
                }),
                expect.anything()
            );
        });

        it("should lowercase the Azure storageAccountName when updating an AzureBlobStorage connection", async () => {
            mockApiClient.getStreamConnection = vi
                .fn()
                .mockResolvedValue({ name: "conn1", type: "AzureBlobStorage", state: "READY" });
            const connectionConfig = {
                azure: {
                    servicePrincipalId: "11111111-2222-3333-4444-555555555555",
                    storageAccountName: "AcmeStorage",
                },
            };

            await exec({
                ...baseArgs,
                action: "update-connection",
                resourceName: "conn1",
                connectionConfig,
            });

            expect(mockApiClient.updateStreamConnection).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({
                        type: "AzureBlobStorage",
                        azure: {
                            servicePrincipalId: "11111111-2222-3333-4444-555555555555",
                            storageAccountName: "acmestorage",
                        },
                    }),
                }),
                expect.anything()
            );
            expect(connectionConfig.azure.storageAccountName).toBe("AcmeStorage");
        });

        it("should normalize schemaRegistryUrls string to array", async () => {
            await exec({
                ...baseArgs,
                action: "update-connection",
                resourceName: "conn1",
                connectionConfig: { schemaRegistryUrls: "https://sr.example.com" },
            });

            expect(mockApiClient.updateStreamConnection).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({
                        schemaRegistryUrls: ["https://sr.example.com"],
                    }),
                }),
                expect.anything()
            );
        });

        it("should omit type from update body when getStreamConnection returns no type", async () => {
            mockApiClient.getStreamConnection = vi.fn().mockResolvedValue({
                name: "conn1",
                state: "READY",
            });

            await exec({
                ...baseArgs,
                action: "update-connection",
                resourceName: "conn1",
                connectionConfig: { bootstrapServers: "broker:9092" },
            });

            expect(mockApiClient.updateStreamConnection).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.not.objectContaining({ type: expect.anything() }),
                }),
                expect.anything()
            );
            expect(mockApiClient.updateStreamConnection).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({ name: "conn1" }),
                }),
                expect.anything()
            );
        });

        it("should throw when connectionConfig is missing", async () => {
            await expect(
                exec({
                    ...baseArgs,
                    action: "update-connection",
                    resourceName: "conn1",
                })
            ).rejects.toThrow("connectionConfig is required");
        });

        it("should throw when resourceName is missing", async () => {
            await expect(
                exec({
                    ...baseArgs,
                    action: "update-connection",
                    connectionConfig: { bootstrapServers: "broker:9092" },
                })
            ).rejects.toThrow("resourceName is required");
        });

        it("should include connection type from existing connection in the update body", async () => {
            mockApiClient.getStreamConnection = vi.fn().mockResolvedValue({
                name: "conn1",
                type: "Kafka",
                state: "READY",
            });

            await exec({
                ...baseArgs,
                action: "update-connection",
                resourceName: "conn1",
                connectionConfig: {
                    authentication: { mechanism: "PLAIN", username: "new-user", password: "new-pass" },
                },
            });

            expect(mockApiClient.updateStreamConnection).toHaveBeenCalledWith(
                {
                    params: { path: { groupId: "proj1", tenantName: "ws1", connectionName: "conn1" } },
                    body: expect.objectContaining({ type: "Kafka" }),
                },
                expect.anything()
            );
        });
    });

    describe("accept-peering", () => {
        it("should call correct API with peering params", async () => {
            const result = await exec({
                ...baseArgs,
                action: "accept-peering",
                peeringId: "peer-1",
                requesterAccountId: "123456789",
                requesterVpcId: "vpc-abc",
            });

            expect(mockApiClient.acceptVpcPeeringConnection).toHaveBeenCalledWith(
                {
                    params: { path: { groupId: "proj1", id: "peer-1" } },
                    body: { requesterAccountId: "123456789", requesterVpcId: "vpc-abc" },
                },
                expect.anything()
            );
            expect((result.content[0] as { text: string }).text).toContain("accepted");
            expect(result.structuredContent).toEqual({ peeringState: "ACCEPTED" });
        });

        it("should throw when peeringId is missing", async () => {
            await expect(
                exec({
                    ...baseArgs,
                    action: "accept-peering",
                    requesterAccountId: "123",
                    requesterVpcId: "vpc-1",
                })
            ).rejects.toThrow("peeringId is required");
        });

        it("should throw when requesterAccountId is missing", async () => {
            await expect(
                exec({
                    ...baseArgs,
                    action: "accept-peering",
                    peeringId: "peer-1",
                    requesterVpcId: "vpc-1",
                })
            ).rejects.toThrow("requesterAccountId is required");
        });

        it("should throw when requesterVpcId is missing", async () => {
            await expect(
                exec({
                    ...baseArgs,
                    action: "accept-peering",
                    peeringId: "peer-1",
                    requesterAccountId: "123",
                })
            ).rejects.toThrow("requesterVpcId is required");
        });
    });

    describe("getConfirmationMessage", () => {
        // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
        const confirmMsg = (args: Record<string, unknown>) => tool["getConfirmationMessage"](args as never);

        it("should include billing warning for start-processor", () => {
            const msg = confirmMsg({
                ...baseArgs,
                action: "start-processor",
                resourceName: "proc1",
            });
            expect(msg).toContain("billing");
            expect(msg).toContain("proc1");
        });

        it("should include checkpoint loss warning when resumeFromCheckpoint is false", () => {
            const msg = confirmMsg({
                ...baseArgs,
                action: "start-processor",
                resourceName: "proc1",
                resumeFromCheckpoint: false,
            });
            expect(msg).toContain("resumeFromCheckpoint is false");
            expect(msg).toContain("window state will be permanently lost");
        });

        it("should not include checkpoint warning when resumeFromCheckpoint is true or unset", () => {
            const msgTrue = confirmMsg({
                ...baseArgs,
                action: "start-processor",
                resourceName: "proc1",
                resumeFromCheckpoint: true,
            });
            expect(msgTrue).not.toContain("window state will be permanently lost");

            const msgUnset = confirmMsg({
                ...baseArgs,
                action: "start-processor",
                resourceName: "proc1",
            });
            expect(msgUnset).not.toContain("window state will be permanently lost");
        });

        it("should mention in-flight data for stop-processor", () => {
            const msg = confirmMsg({
                ...baseArgs,
                action: "stop-processor",
                resourceName: "proc1",
            });
            expect(msg).toContain("In-flight data");
            expect(msg).toContain("proc1");
        });

        it("should warn about pipeline changes for modify-processor", () => {
            const msg = confirmMsg({
                ...baseArgs,
                action: "modify-processor",
                resourceName: "proc1",
            });
            expect(msg).toContain("modify");
            expect(msg).toContain("proc1");
        });

        it("should mention workspace update for update-workspace", () => {
            const msg = confirmMsg({
                ...baseArgs,
                action: "update-workspace",
            });
            expect(msg).toContain("update workspace");
            expect(msg).toContain("ws1");
        });

        it("should mention connection update for update-connection", () => {
            const msg = confirmMsg({
                ...baseArgs,
                action: "update-connection",
                resourceName: "conn1",
            });
            expect(msg).toContain("update connection");
            expect(msg).toContain("conn1");
        });

        it("should mention peering ID for accept-peering", () => {
            const msg = confirmMsg({
                ...baseArgs,
                action: "accept-peering",
                peeringId: "peer-1",
            });
            expect(msg).toContain("accept");
            expect(msg).toContain("peer-1");
        });

        it("should warn about irreversibility for reject-peering", () => {
            const msg = confirmMsg({
                ...baseArgs,
                action: "reject-peering",
                peeringId: "peer-1",
            });
            expect(msg).toContain("reject");
            expect(msg).toContain("cannot be undone");
            expect(msg).toContain("peer-1");
        });

        it("should throw when resourceName is missing for processor actions", () => {
            for (const action of ["start-processor", "stop-processor", "modify-processor", "update-connection"]) {
                expect(() => confirmMsg({ ...baseArgs, action })).toThrow("resourceName is required");
            }
        });

        it("should throw when peeringId is missing for peering actions", () => {
            expect(() => confirmMsg({ ...baseArgs, action: "accept-peering" })).toThrow("peeringId is required");
            expect(() => confirmMsg({ ...baseArgs, action: "reject-peering" })).toThrow("peeringId is required");
        });
    });

    describe("reject-peering", () => {
        it("should call correct API", async () => {
            const result = await exec({
                ...baseArgs,
                action: "reject-peering",
                peeringId: "peer-1",
            });

            expect(mockApiClient.rejectVpcPeeringConnection).toHaveBeenCalledWith(
                {
                    params: { path: { groupId: "proj1", id: "peer-1" } },
                },
                expect.anything()
            );
            expect((result.content[0] as { text: string }).text).toContain("rejected");
            expect(result.structuredContent).toEqual({ peeringState: "REJECTED" });
        });

        it("should throw when peeringId is missing", async () => {
            await expect(
                exec({
                    ...baseArgs,
                    action: "reject-peering",
                })
            ).rejects.toThrow("peeringId is required");
        });
    });

    describe("unknown action", () => {
        it("should return error for unknown action", async () => {
            const result = await exec({
                ...baseArgs,
                action: "unknown-action",
            });

            expect(result.isError).toBe(true);
            expect((result.content[0] as { text: string }).text).toContain("Unknown action");
            expect(result.structuredContent).toBeUndefined();
        });
    });
});
