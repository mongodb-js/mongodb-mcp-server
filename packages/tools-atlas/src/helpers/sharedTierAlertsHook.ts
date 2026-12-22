import { z } from "zod";
import type { ApiClient, ApiClientRequestContext } from "@mongodb-js/mcp-atlas-api-client";
import { LogId, requestIdAttr } from "@mongodb-js/mcp-core";
import {
    SHARED_TIER_METRIC_NAMES,
    type ILogger,
    type SharedTierMetricName,
    type SharedTierTier,
} from "@mongodb-js/mcp-types";

/** One page of OPEN alerts (same defaults as atlas-list-alerts); sufficient for shared-tier MVP. */
const LIST_ALERTS_PAGE_SIZE = 10;

const SharedTierAlertSchema = z.object({
    id: z.string(),
    eventTypeName: z.enum(["OUTSIDE_METRIC_THRESHOLD", "OUTSIDE_FLEX_METRIC_THRESHOLD"]),
    metricName: z.enum(SHARED_TIER_METRIC_NAMES),
    clusterName: z.string(),
    status: z.string(),
    created: z.string().optional(),
    updated: z.string().optional(),
});

export type FindSharedTierAlertsParams = {
    projectId: string;
    clusterName: string;
    instanceType: "FREE" | "FLEX" | "DEDICATED";
    apiClient: ApiClient;
    context?: ApiClientRequestContext;
    /** Cancels the alerts request when aborted. */
    signal?: AbortSignal;
};

export type RunSharedTierAlertsHookParams = FindSharedTierAlertsParams & {
    logger: ILogger;
};

export type SharedTierAlertsResult = {
    recommendationText: string;
    tier: SharedTierTier;
    alertTypes: SharedTierMetricName[];
};

function buildRecommendationParagraph({
    clusterName,
    tier,
    metricNames,
}: {
    clusterName: string;
    tier: SharedTierTier;
    metricNames: SharedTierMetricName[];
}): string {
    const metricsList = [...metricNames].sort().join(", ");
    return (
        `Note: Atlas reports open shared-tier threshold alerts for cluster "${clusterName}" affecting: ${metricsList}. ` +
        `You may be near connection or storage limits on this ${tier} tier deployment. ` +
        `Consider upgrading to a paid tier for more headroom — use the atlas-upgrade-cluster tool to upgrade "${clusterName}".`
    );
}

/**
 * For Free/Flex clusters only, fetches OPEN alerts and returns upgrade guidance when filters match.
 * Returns undefined when there is nothing to report and rejects when the alerts cannot be listed.
 */
export async function findSharedTierAlerts({
    projectId,
    clusterName,
    instanceType,
    apiClient,
    context,
    signal,
}: FindSharedTierAlertsParams): Promise<SharedTierAlertsResult | undefined> {
    if (!["FREE", "FLEX"].includes(instanceType)) {
        return undefined;
    }

    const data = await apiClient.listAlerts(
        {
            params: {
                path: { groupId: projectId },
                query: {
                    status: "OPEN",
                    itemsPerPage: LIST_ALERTS_PAGE_SIZE,
                    pageNum: 1,
                    includeCount: false,
                },
            },
            signal,
        },
        context
    );

    const alertTypes = [
        ...new Set(
            (data?.results ?? []).flatMap((alert) => {
                const parsed = SharedTierAlertSchema.safeParse(alert);
                return parsed.success && parsed.data.clusterName === clusterName ? [parsed.data.metricName] : [];
            })
        ),
    ];

    if (!alertTypes.length) {
        return undefined;
    }

    const tier = instanceType === "FREE" ? "Free" : "Flex";

    return {
        recommendationText: buildRecommendationParagraph({ clusterName, tier, metricNames: alertTypes }),
        tier,
        alertTypes,
    };
}

/**
 * Post-connect: best-effort {@link findSharedTierAlerts}, which logs a warning and returns undefined on failure.
 * Returns tier, alert type names, and recommendation text for the caller to surface and attach to telemetry.
 */
export async function runSharedTierAlertsHook({
    logger,
    ...params
}: RunSharedTierAlertsHookParams): Promise<SharedTierAlertsResult | undefined> {
    try {
        return await findSharedTierAlerts(params);
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        logger.warning({
            id: LogId.atlasSharedTierAlertsHookWarning,
            context: "shared-tier-alerts-hook",
            message: `Failed to list Atlas alerts for shared-tier hook: ${message}`,
            attributes: { ...requestIdAttr(params.context?.headers) },
        });
        return undefined;
    }
}
