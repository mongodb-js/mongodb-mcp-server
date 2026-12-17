import { z } from "zod";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { GetPerformanceAdvisorTool } from "./getPerformanceAdvisor.js";
import type { ITelemetry } from "@mongodb-js/mcp-types";
import type { Elicitation, ToolArgs } from "@mongodb-js/mcp-core";
import type { CompositeLogger } from "@mongodb-js/mcp-core";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { ApiClientError } from "@mongodb-js/mcp-atlas-api-client";
import { UIRegistry } from "@mongodb-js/mcp-ui";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";
import type { AtlasToolServer } from "../../atlasTool.js";

const emptyDropSuggestions = {
    hiddenIndexes: [],
    redundantIndexes: [],
    unusedIndexes: [],
};

describe("GetPerformanceAdvisorTool", () => {
    let mockApiClient: Record<string, ReturnType<typeof vi.fn>>;
    let tool: GetPerformanceAdvisorTool;

    beforeEach(() => {
        mockApiClient = {
            listClusterSuggestedIndexes: vi.fn().mockResolvedValue({ content: { suggestedIndexes: [] } }),
            listDropIndexSuggestions: vi.fn().mockResolvedValue({ content: emptyDropSuggestions }),
            listSchemaAdvice: vi.fn().mockResolvedValue({ content: { recommendations: [] } }),
            getCluster: vi.fn().mockResolvedValue({ connectionStrings: { standard: "" } }),
            listSlowQueryLogs: vi.fn().mockResolvedValue({ slowQueries: [] }),
            listQueryShapeSummaries: vi.fn().mockResolvedValue({ summaries: [] }),
        };

        const mockLogger = {
            info: vi.fn(),
            debug: vi.fn(),
            warning: vi.fn(),
            error: vi.fn(),
        } as unknown as CompositeLogger;

        const mockSession = {
            config: {},
            logger: mockLogger,
            apiClient: { ...mockApiClient, logger: mockLogger } as unknown as ApiClient,
        } as unknown as AtlasToolServer;

        const mockTelemetry = {
            isTelemetryEnabled: () => false,
            emitEvents: vi.fn(),
        } as unknown as ITelemetry;

        const mockElicitation = createMockElicitation() as unknown as Elicitation;

        const server: AtlasToolServer = {
            ...mockSession,
            telemetry: mockTelemetry,
            elicitation: mockElicitation,
            metrics: new MockMetrics(),
            uiRegistry: new UIRegistry(),
        };

        tool = new GetPerformanceAdvisorTool({ server });
    });

    const baseArgs = {
        projectId: "507f1f77bcf86cd799439011",
        clusterName: "my-cluster",
        operations: ["suggestedIndexes", "dropIndexSuggestions", "slowQueryLogs", "schemaSuggestions"] as const,
    };
    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    const exec = (args: Record<string, unknown>) =>
        tool["execute"](args as never, {
            request: {
                signal: new AbortController().signal,
            },
        });

    const text = (result: { content: unknown[] }): string =>
        result.content.map((c) => (c as { text: string }).text).join("\n");

    it("returns empty message when all requested operations have no data", async () => {
        const result = await exec({ ...baseArgs });

        expect(text(result)).toBe("No performance advisor recommendations found.");
        expect(result.structuredContent).toMatchObject({
            projectId: baseArgs.projectId,
            clusterName: baseArgs.clusterName,
            suggestedIndexes: [],
            dropIndexSuggestions: emptyDropSuggestions,
            slowQueryLogs: [],
            schemaSuggestions: [],
        });
    });

    it("returns sectioned content and structuredContent when data exists", async () => {
        mockApiClient.listClusterSuggestedIndexes!.mockResolvedValue({
            content: { suggestedIndexes: [{ namespace: "db.coll", weight: 42 }] },
        });

        const result = await exec({ ...baseArgs });

        expect(text(result)).toContain("Performance advisor data");
        expect(text(result)).toContain("## Suggested Indexes");
        expect(text(result)).toContain("db.coll");
        expect(result.structuredContent).toMatchObject({
            suggestedIndexes: [{ namespace: "db.coll", weight: 42 }],
        });
    });

    it("only calls API methods for requested operations", async () => {
        await exec({ ...baseArgs, operations: ["suggestedIndexes"] });

        expect(mockApiClient.listClusterSuggestedIndexes).toHaveBeenCalledOnce();
        expect(mockApiClient.listDropIndexSuggestions).not.toHaveBeenCalled();
        expect(mockApiClient.getCluster).not.toHaveBeenCalled();
        expect(mockApiClient.listSchemaAdvice).not.toHaveBeenCalled();
    });

    it("tolerates rejected operations via Promise.allSettled and still returns other data", async () => {
        mockApiClient.listClusterSuggestedIndexes!.mockRejectedValue(new Error("indexes failed"));
        mockApiClient.listSchemaAdvice!.mockResolvedValue({
            content: { recommendations: [{ namespace: "db.coll", sampleDocuments: [] }] },
        });

        const result = await exec({ ...baseArgs, operations: ["suggestedIndexes", "schemaSuggestions"] });

        expect(text(result)).toContain("## Schema Suggestions");
        expect(result.structuredContent).toMatchObject({
            suggestedIndexes: [],
            schemaSuggestions: [{ namespace: "db.coll", sampleDocuments: [] }],
        });
    });

    it("accepts since as an ISO 8601 timestamp with Z or an offset", () => {
        const schema = z.object(tool.argsShape());
        const base = { projectId: baseArgs.projectId, clusterName: baseArgs.clusterName };

        expect(schema.safeParse({ ...base, since: "2026-01-01T00:00:00Z" }).success).toBe(true);
        expect(schema.safeParse({ ...base, since: "2026-01-01T00:00:00+02:00" }).success).toBe(true);
        expect(schema.safeParse({ ...base, since: "2026-01-01" }).success).toBe(false);
    });

    describe("queryShapeInsights", () => {
        const dedicated80Cluster = {
            paused: false,
            mongoDBVersion: "8.0.4",
            replicationSpecs: [{ regionConfigs: [{ providerName: "AWS", electableSpecs: { instanceSize: "M10" } }] }],
            connectionStrings: { standard: "" },
        };

        it("does not request query shapes by default", async () => {
            const args = z
                .object(tool.argsShape())
                .parse({ projectId: baseArgs.projectId, clusterName: baseArgs.clusterName });

            expect(args.operations).toEqual([
                "suggestedIndexes",
                "dropIndexSuggestions",
                "slowQueryLogs",
                "schemaSuggestions",
            ]);

            const result = await tool["execute"](args as ToolArgs<ReturnType<typeof tool.argsShape>>, {
                request: { signal: new AbortController().signal },
            });

            expect(mockApiClient.listQueryShapeSummaries).not.toHaveBeenCalled();
            expect(text(result)).not.toContain("## Query Shape Insights");
            expect(result.structuredContent).not.toHaveProperty("queryShapeInsights");
        });

        it("includes the Query Shape Insights section when requested", async () => {
            mockApiClient.getCluster!.mockResolvedValue(dedicated80Cluster);
            mockApiClient.listQueryShapeSummaries!.mockResolvedValue({ summaries: [{ id: "shape1" }] });

            const result = await exec({ ...baseArgs, operations: ["queryShapeInsights"] });

            expect(text(result)).toContain("## Query Shape Insights");
            expect(text(result)).toContain("shape1");
            expect(result.structuredContent).toMatchObject({ queryShapeInsights: [{ id: "shape1" }] });
        });

        it("returns the error message when a requested query shape insights call is rejected", async () => {
            mockApiClient.getCluster!.mockResolvedValue(dedicated80Cluster);
            mockApiClient.listQueryShapeSummaries!.mockRejectedValue(new Error("403 Forbidden: missing role"));

            const result = await exec({ ...baseArgs, operations: ["queryShapeInsights"] });

            expect(text(result)).toContain("403 Forbidden: missing role");
            expect(text(result)).not.toContain("No performance advisor recommendations found.");
            expect(result.structuredContent).toMatchObject({ queryShapeInsights: [] });
            expect(result.structuredContent.queryShapeInsightsMessage).toContain("403 Forbidden: missing role");
        });

        it("reports the Atlas message when no query shapes are returned", async () => {
            mockApiClient.getCluster!.mockResolvedValue(dedicated80Cluster);
            mockApiClient.listQueryShapeSummaries!.mockResolvedValue({
                summaries: [],
                message: "Query shape data is still being collected.",
            });

            const result = await exec({ ...baseArgs, operations: ["queryShapeInsights"] });

            expect(text(result)).toContain("Query shape data is still being collected.");
            expect(text(result)).not.toContain("No query shape insights found.");
            expect(result.structuredContent).toMatchObject({
                queryShapeInsights: [],
                queryShapeInsightsMessage: "Query shape data is still being collected.",
            });
        });

        it("says when the query shape list hits its cap", async () => {
            mockApiClient.getCluster!.mockResolvedValue(dedicated80Cluster);
            mockApiClient.listQueryShapeSummaries!.mockResolvedValue({
                summaries: Array.from({ length: 20 }, (_, i) => ({ id: `shape${i}` })),
            });

            const result = await exec({ ...baseArgs, operations: ["queryShapeInsights"] });

            expect(text(result)).toContain("Showing the top 20 query shapes; more may exist.");
        });

        it("shows the unsupported message without failing other operations", async () => {
            mockApiClient.getCluster!.mockResolvedValue({ ...dedicated80Cluster, mongoDBVersion: "7.0.12" });
            mockApiClient.listClusterSuggestedIndexes!.mockResolvedValue({
                content: { suggestedIndexes: [{ namespace: "db.coll", weight: 42 }] },
            });

            const result = await exec({ ...baseArgs, operations: ["suggestedIndexes", "queryShapeInsights"] });

            expect(result.isError).toBeUndefined();
            expect(text(result)).toContain("db.coll");
            expect(text(result)).toContain("## Query Shape Insights");
            expect(text(result)).toContain(
                "Query shape insights require a dedicated (M10+) cluster running MongoDB 8.0 or later."
            );
            expect(mockApiClient.listQueryShapeSummaries).not.toHaveBeenCalled();
            expect(result.structuredContent).toMatchObject({ queryShapeInsights: [] });
        });
    });

    describe("handleError", () => {
        it("returns custom message for non-API errors", () => {
            const result = tool["handleError"](new Error("boom"), baseArgs as never) as {
                content: { text: string }[];
                isError?: boolean;
            };

            expect(result.isError).toBe(true);
            expect(result.content[0]?.text).toBe("Error retrieving performance advisor data: boom");
        });

        it("delegates ApiClientError to AtlasToolBase", () => {
            const apiError = ApiClientError.fromError({
                response: new Response(null, { status: 403, statusText: "Forbidden" }),
                error: "forbidden",
            });
            const result = tool["handleError"](apiError, baseArgs as never) as { content: { text: string }[] };

            expect(result.content[0]?.text).toContain("Forbidden API Error");
        });
    });
});
