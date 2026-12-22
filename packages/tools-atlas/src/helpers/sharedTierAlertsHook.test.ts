import { describe, it, expect, vi, beforeEach } from "vitest";
import type { MockedFunction } from "vitest";
import { findSharedTierAlerts, runSharedTierAlertsHook } from "./sharedTierAlertsHook.js";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { LogId } from "@mongodb-js/mcp-core";
import type { ILogger, LogPayload } from "@mongodb-js/mcp-types";

type ListAlertsResult = Awaited<ReturnType<ApiClient["listAlerts"]>>;

describe("runSharedTierAlertsHook", () => {
    let listAlerts: MockedFunction<ApiClient["listAlerts"]>;
    let warning: MockedFunction<(payload: LogPayload) => void>;
    let logger: ILogger;

    const baseParams: {
        projectId: string;
        clusterName: string;
        instanceType: "FREE" | "FLEX" | "DEDICATED";
        apiClient: ApiClient;
        logger: ILogger;
    } = {
        projectId: "group-1",
        clusterName: "my-cluster",
        instanceType: "DEDICATED",
        apiClient: {} as ApiClient,
        logger: {} as ILogger,
    };

    beforeEach(() => {
        listAlerts = vi.fn();
        warning = vi.fn();
        logger = {
            warning,
        } as unknown as ILogger;
        baseParams.apiClient = { listAlerts } as unknown as ApiClient;
        baseParams.logger = logger;
    });

    it("returns undefined and does not call listAlerts for dedicated tier", async () => {
        const result = await runSharedTierAlertsHook({
            ...baseParams,
            instanceType: "DEDICATED",
        });
        expect(result).toBeUndefined();
        expect(listAlerts).not.toHaveBeenCalled();
    });

    it("filters alerts by event type, metric, and cluster name", async () => {
        listAlerts.mockResolvedValue({
            results: [
                {
                    id: "a1",
                    status: "OPEN",
                    eventTypeName: "OUTSIDE_METRIC_THRESHOLD",
                    metricName: "CONNECTIONS_PERCENT",
                    clusterName: "my-cluster",
                    created: "2025-01-01T00:00:00Z",
                },
                {
                    id: "a2",
                    status: "OPEN",
                    eventTypeName: "HOST_DOWN",
                    metricName: "CONNECTIONS_PERCENT",
                    clusterName: "my-cluster",
                },
                {
                    id: "a3",
                    status: "OPEN",
                    eventTypeName: "OUTSIDE_METRIC_THRESHOLD",
                    metricName: "CONNECTIONS_PERCENT",
                    clusterName: "other-cluster",
                },
                {
                    id: "a4",
                    status: "OPEN",
                    eventTypeName: "OUTSIDE_FLEX_METRIC_THRESHOLD",
                    metricName: "FLEX_DATA_SIZE_TOTAL",
                    clusterName: "my-cluster",
                },
            ],
            totalCount: 4,
        } as unknown as ListAlertsResult);

        const result = await runSharedTierAlertsHook({
            ...baseParams,
            instanceType: "FLEX",
        });

        expect(result).toBeDefined();
        expect(result!.recommendationText).toContain("CONNECTIONS_PERCENT");
        expect(result!.recommendationText).toContain("FLEX_DATA_SIZE_TOTAL");
        expect(result!.tier).toBe("Flex");
        expect(result!.alertTypes).toEqual(["CONNECTIONS_PERCENT", "FLEX_DATA_SIZE_TOTAL"]);
    });

    it("returns undefined when no alerts match", async () => {
        listAlerts.mockResolvedValue({
            results: [
                {
                    id: "a1",
                    status: "OPEN",
                    eventTypeName: "HOST_DOWN",
                    metricName: "CONNECTIONS_PERCENT",
                    clusterName: "my-cluster",
                },
            ],
            totalCount: 1,
        } as unknown as ListAlertsResult);

        const result = await runSharedTierAlertsHook({
            ...baseParams,
            instanceType: "FREE",
        });

        expect(result).toBeUndefined();
    });

    it("logs a warning and returns undefined when listAlerts rejects", async () => {
        listAlerts.mockRejectedValue(new Error("network down"));

        const result = await runSharedTierAlertsHook({
            ...baseParams,
            instanceType: "FREE",
        });

        expect(result).toBeUndefined();
        expect(warning).toHaveBeenCalledTimes(1);
        const listAlertsFailPayload = warning.mock.calls[0]?.[0];
        expect(listAlertsFailPayload?.id).toBe(LogId.atlasSharedTierAlertsHookWarning);
        expect(listAlertsFailPayload?.context).toBe("shared-tier-alerts-hook");
        expect(listAlertsFailPayload?.message).toContain("network down");
    });

    it("includes x-request-id in warning log when listAlerts rejects", async () => {
        listAlerts.mockRejectedValue(new Error("timeout"));

        await runSharedTierAlertsHook({
            ...baseParams,
            instanceType: "FREE",
            context: { headers: { "x-request-id": "req-hook-1" } },
        });

        const payload = warning.mock.calls[0]?.[0];
        expect(payload?.attributes).toEqual(expect.objectContaining({ "x-request-id": "req-hook-1" }));
    });

    it("matches LOGICAL_SIZE among mixed OPEN alerts on one page", async () => {
        listAlerts.mockResolvedValue({
            results: [
                {
                    id: "n1",
                    status: "OPEN",
                    eventTypeName: "HOST_DOWN",
                    clusterName: "my-cluster",
                },
                {
                    id: "hit",
                    status: "OPEN",
                    eventTypeName: "OUTSIDE_METRIC_THRESHOLD",
                    metricName: "LOGICAL_SIZE",
                    clusterName: "my-cluster",
                },
            ],
        } as unknown as ListAlertsResult);

        const result = await runSharedTierAlertsHook({
            ...baseParams,
            instanceType: "FREE",
        });

        expect(listAlerts).toHaveBeenCalledTimes(1);
        expect(result).toBeDefined();
        expect(result!.recommendationText).toContain("LOGICAL_SIZE");
        expect(result!.tier).toBe("Free");
        expect(result!.alertTypes).toEqual(["LOGICAL_SIZE"]);
    });
});

describe("findSharedTierAlerts", () => {
    const listAlerts: MockedFunction<ApiClient["listAlerts"]> = vi.fn();
    const params = {
        projectId: "group-1",
        clusterName: "my-cluster",
        instanceType: "FREE" as const,
        apiClient: { listAlerts } as unknown as ApiClient,
    };

    beforeEach(() => {
        listAlerts.mockReset();
    });

    it("returns the matching alerts and forwards the signal and context", async () => {
        listAlerts.mockResolvedValue({
            results: [
                {
                    id: "a1",
                    status: "OPEN",
                    eventTypeName: "OUTSIDE_METRIC_THRESHOLD",
                    metricName: "LOGICAL_SIZE",
                    clusterName: "my-cluster",
                },
            ],
        } as unknown as ListAlertsResult);
        const { signal } = new AbortController();
        const context = { headers: { "x-request-id": "req-1" } };

        const result = await findSharedTierAlerts({ ...params, signal, context });

        expect(result).toMatchObject({ tier: "Free", alertTypes: ["LOGICAL_SIZE"] });
        expect(listAlerts).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ signal }), context);
    });

    it("rejects when listAlerts rejects", async () => {
        const error = new Error("network down");
        listAlerts.mockRejectedValue(error);

        await expect(findSharedTierAlerts(params)).rejects.toBe(error);
    });
});
