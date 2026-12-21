/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/unbound-method */
import { describe, it, expect, vi } from "vitest";
import {
    getSuggestedIndexes,
    getDropIndexSuggestions,
    getSchemaAdvice,
    getSlowQueries,
    getQueryShapeInsights,
    QueryShapeInsightsUnsupportedError,
} from "./performanceAdvisorUtils.js";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import type { ToolRequest } from "@mongodb-js/mcp-types";
import type { IAtlasConfig } from "../atlasTool.js";

const context = {
    server: {} as never,
    signal: new AbortController().signal,
    headers: { "x-request-id": "req-pa-1" },
} as unknown as ToolRequest<IAtlasConfig>;

function makeApiClient(overrides: Partial<Record<string, ReturnType<typeof vi.fn>>>): ApiClient & {
    logger: { debug: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
} {
    const debug = vi.fn();
    const error = vi.fn();
    return {
        listClusterSuggestedIndexes: vi.fn().mockRejectedValue(new Error("fail")),
        listDropIndexSuggestions: vi.fn().mockRejectedValue(new Error("fail")),
        listSchemaAdvice: vi.fn().mockRejectedValue(new Error("fail")),
        listSlowQueryLogs: vi.fn().mockRejectedValue(new Error("fail")),
        listQueryShapeSummaries: vi.fn().mockRejectedValue(new Error("fail")),
        getCluster: vi.fn().mockRejectedValue(new Error("fail")),
        getFlexCluster: vi.fn().mockRejectedValue(new Error("fail")),
        logger: { debug, error },
        ...overrides,
    } as unknown as ApiClient & { logger: { debug: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> } };
}

describe("performanceAdvisorUtils debug logging", () => {
    it("getSuggestedIndexes logs a debug message with x-request-id on failure", async () => {
        const apiClient = makeApiClient({});
        const { debug } = apiClient.logger;
        await expect(
            getSuggestedIndexes({ apiClient, projectId: "proj1", clusterName: "cluster1", request: context })
        ).rejects.toThrow();
        expect(debug).toHaveBeenCalledWith(
            expect.objectContaining({
                message: expect.stringContaining("Failed to list suggested indexes"),
                attributes: expect.objectContaining({ "x-request-id": "req-pa-1" }),
            })
        );
    });

    it("getDropIndexSuggestions logs a debug message with x-request-id on failure", async () => {
        const apiClient = makeApiClient({});
        const { debug } = apiClient.logger;
        await expect(
            getDropIndexSuggestions({ apiClient, projectId: "proj1", clusterName: "cluster1", request: context })
        ).rejects.toThrow();
        expect(debug).toHaveBeenCalledWith(
            expect.objectContaining({
                message: expect.stringContaining("Failed to list drop index suggestions"),
                attributes: expect.objectContaining({ "x-request-id": "req-pa-1" }),
            })
        );
    });

    it("getSchemaAdvice logs a debug message with x-request-id on failure", async () => {
        const apiClient = makeApiClient({});
        const { debug } = apiClient.logger;
        await expect(
            getSchemaAdvice({ apiClient, projectId: "proj1", clusterName: "cluster1", request: context })
        ).rejects.toThrow();
        expect(debug).toHaveBeenCalledWith(
            expect.objectContaining({
                message: expect.stringContaining("Failed to list schema advice"),
                attributes: expect.objectContaining({ "x-request-id": "req-pa-1" }),
            })
        );
    });

    it("getSlowQueries logs a debug message with x-request-id on failure", async () => {
        // getProcessIdsFromCluster calls getCluster then getFlexCluster; when both fail the catch
        // block in getSlowQueries fires and logs.
        const apiClient = makeApiClient({});
        const { debug } = apiClient.logger;
        await expect(
            getSlowQueries({
                apiClient,
                projectId: "proj1",
                clusterName: "cluster1",
                since: undefined,
                namespaces: undefined,
                request: context,
            })
        ).rejects.toThrow();
        expect(debug).toHaveBeenCalledWith(
            expect.objectContaining({
                message: expect.stringContaining("Failed to list slow query logs"),
                attributes: expect.objectContaining({ "x-request-id": "req-pa-1" }),
            })
        );
    });
});

describe("getQueryShapeInsights", () => {
    const dedicatedCluster = (mongoDBVersion: string | undefined, paused = false): Record<string, unknown> => ({
        name: "cluster1",
        paused,
        mongoDBVersion,
        replicationSpecs: [{ regionConfigs: [{ providerName: "AWS", electableSpecs: { instanceSize: "M10" } }] }],
        connectionStrings: { standard: "" },
    });

    it("rejects FLEX clusters", async () => {
        const listQueryShapeSummaries = vi.fn();
        const apiClient = makeApiClient({
            getCluster: vi.fn().mockRejectedValue(new Error("not found")),
            getFlexCluster: vi.fn().mockResolvedValue({ name: "cluster1", mongoDBVersion: "8.0.4" }),
            listQueryShapeSummaries,
        });
        await expect(
            getQueryShapeInsights({ apiClient, projectId: "proj1", clusterName: "cluster1", request: context })
        ).rejects.toBeInstanceOf(QueryShapeInsightsUnsupportedError);
        expect(listQueryShapeSummaries).not.toHaveBeenCalled();
    });

    it("rejects MongoDB 7.0", async () => {
        const listQueryShapeSummaries = vi.fn();
        const apiClient = makeApiClient({
            getCluster: vi.fn().mockResolvedValue(dedicatedCluster("7.0.12")),
            listQueryShapeSummaries,
        });
        await expect(
            getQueryShapeInsights({ apiClient, projectId: "proj1", clusterName: "cluster1", request: context })
        ).rejects.toThrow("Query shape insights require a dedicated (M10+) cluster running MongoDB 8.0 or later.");
        expect(listQueryShapeSummaries).not.toHaveBeenCalled();
    });

    it("explains that a paused cluster must be resumed", async () => {
        const listQueryShapeSummaries = vi.fn();
        const apiClient = makeApiClient({
            getCluster: vi.fn().mockResolvedValue(dedicatedCluster("8.0.4", true)),
            listQueryShapeSummaries,
        });

        const error = await getQueryShapeInsights({
            apiClient,
            projectId: "proj1",
            clusterName: "cluster1",
            request: context,
        }).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(QueryShapeInsightsUnsupportedError);
        expect((error as Error).message).toBe("Cluster is paused. Resume it to get query shape insights.");
        expect(listQueryShapeSummaries).not.toHaveBeenCalled();
    });

    it("rejects paused clusters and missing versions", async () => {
        for (const cluster of [dedicatedCluster("8.0.4", true), dedicatedCluster(undefined)]) {
            const apiClient = makeApiClient({ getCluster: vi.fn().mockResolvedValue(cluster) });
            await expect(
                getQueryShapeInsights({ apiClient, projectId: "proj1", clusterName: "cluster1", request: context })
            ).rejects.toBeInstanceOf(QueryShapeInsightsUnsupportedError);
        }
    });

    it("calls listQueryShapeSummaries with nSummaries 20 and since in ms", async () => {
        const listQueryShapeSummaries = vi.fn().mockResolvedValue({ summaries: [{ id: "shape1" }] });
        const apiClient = makeApiClient({
            getCluster: vi.fn().mockResolvedValue(dedicatedCluster("8.0.4")),
            listQueryShapeSummaries,
        });
        const since = new Date("2024-01-15T10:30:00Z");

        const result = await getQueryShapeInsights({
            apiClient,
            projectId: "proj1",
            clusterName: "cluster1",
            since,
            namespaces: ["db.coll"],
            request: context,
        });

        expect(result).toEqual({ queryShapes: [{ id: "shape1" }] });
        expect(listQueryShapeSummaries).toHaveBeenCalledWith(
            {
                params: {
                    path: { groupId: "proj1", clusterName: "cluster1" },
                    query: { since: since.getTime(), namespaces: ["db.coll"], nSummaries: 20 },
                },
            },
            context
        );
    });
});
