import { LogId, requestIdAttr } from "@mongodb-js/mcp-core";
import type {
    ApiClient,
    PerformanceAdvisorIndex,
    PerformanceAdvisorResponse,
    DropIndexSuggestionsIndex,
    DropIndexSuggestionsResponse,
    SchemaAdvisorResponse,
    SchemaAdvisorItemRecommendation,
    PerformanceAdvisorSlowQuery,
} from "@mongodb-js/mcp-atlas-api-client";
import type { ToolRequest } from "@mongodb-js/mcp-types";
import type { IAtlasConfig } from "../atlasTool.js";
import { getProcessIdsFromCluster, inspectCluster } from "./cluster.js";

export type SuggestedIndex = PerformanceAdvisorIndex;
export type DropIndexSuggestion = DropIndexSuggestionsIndex;
export type SlowQueryLog = PerformanceAdvisorSlowQuery;

export const DEFAULT_SLOW_QUERY_LOGS_LIMIT = 50;
export const QUERY_SHAPE_SUMMARIES_LIMIT = 20;
const QUERY_SHAPE_INSIGHTS_MIN_MAJOR_VERSION = 8;

export const SUGGESTED_INDEXES_COPY = `Note: The "Weight" field is measured in bytes, and represents the estimated number of bytes saved in disk reads per executed read query that would be saved by implementing an index suggestion. Please convert this to MB or GB for easier readability.`;
export const SLOW_QUERY_LOGS_COPY = `Please notify the user that the MCP server tool limits slow query logs to the most recent ${DEFAULT_SLOW_QUERY_LOGS_LIMIT} slow query logs. This is a limitation of the MCP server tool only. More slow query logs and performance suggestions can be seen in the Atlas UI. Please give to the user the following docs about the performance advisor: https://www.mongodb.com/docs/atlas/performance-advisor/.`;

interface SuggestedIndexesResponse {
    content: PerformanceAdvisorResponse;
}
interface DropIndexesResponse {
    content: DropIndexSuggestionsResponse;
}
interface SchemaAdviceResponse {
    content: SchemaAdvisorResponse;
}
export type SchemaRecommendation = SchemaAdvisorItemRecommendation;

export async function getSuggestedIndexes({
    apiClient,
    projectId,
    clusterName,
    request,
}: {
    apiClient: ApiClient;
    projectId: string;
    clusterName: string;
    request?: ToolRequest<IAtlasConfig>;
}): Promise<{ suggestedIndexes: Array<SuggestedIndex> }> {
    try {
        const response = await apiClient.listClusterSuggestedIndexes(
            {
                params: {
                    path: {
                        groupId: projectId,
                        clusterName,
                    },
                },
            },
            request
        );
        return {
            suggestedIndexes: (response as SuggestedIndexesResponse).content.suggestedIndexes ?? [],
        };
    } catch (err) {
        apiClient.logger.debug({
            id: LogId.atlasPaSuggestedIndexesFailure,
            context: "performanceAdvisorUtils",
            message: `Failed to list suggested indexes: ${err instanceof Error ? err.message : String(err)}`,
            attributes: { ...requestIdAttr(request?.headers) },
        });
        throw new Error(`Failed to list suggested indexes: ${err instanceof Error ? err.message : String(err)}`, {
            cause: err,
        });
    }
}

export async function getDropIndexSuggestions({
    apiClient,
    projectId,
    clusterName,
    request,
}: {
    apiClient: ApiClient;
    projectId: string;
    clusterName: string;
    request?: ToolRequest<IAtlasConfig>;
}): Promise<{
    hiddenIndexes: Array<DropIndexSuggestion>;
    redundantIndexes: Array<DropIndexSuggestion>;
    unusedIndexes: Array<DropIndexSuggestion>;
}> {
    try {
        const response = await apiClient.listDropIndexSuggestions(
            {
                params: {
                    path: {
                        groupId: projectId,
                        clusterName,
                    },
                },
            },
            request
        );
        return {
            hiddenIndexes: (response as DropIndexesResponse).content.hiddenIndexes ?? [],
            redundantIndexes: (response as DropIndexesResponse).content.redundantIndexes ?? [],
            unusedIndexes: (response as DropIndexesResponse).content.unusedIndexes ?? [],
        };
    } catch (err) {
        apiClient.logger.debug({
            id: LogId.atlasPaDropIndexSuggestionsFailure,
            context: "performanceAdvisorUtils",
            message: `Failed to list drop index suggestions: ${err instanceof Error ? err.message : String(err)}`,
            attributes: { ...requestIdAttr(request?.headers) },
        });
        throw new Error(`Failed to list drop index suggestions: ${err instanceof Error ? err.message : String(err)}`, {
            cause: err,
        });
    }
}

export async function getSchemaAdvice({
    apiClient,
    projectId,
    clusterName,
    request,
}: {
    apiClient: ApiClient;
    projectId: string;
    clusterName: string;
    request?: ToolRequest<IAtlasConfig>;
}): Promise<{ recommendations: Array<SchemaRecommendation> }> {
    try {
        const response = await apiClient.listSchemaAdvice(
            {
                params: {
                    path: {
                        groupId: projectId,
                        clusterName,
                    },
                },
            },
            request
        );
        return { recommendations: (response as SchemaAdviceResponse).content.recommendations ?? [] };
    } catch (err) {
        apiClient.logger.debug({
            id: LogId.atlasPaSchemaAdviceFailure,
            context: "performanceAdvisorUtils",
            message: `Failed to list schema advice: ${err instanceof Error ? err.message : String(err)}`,
            attributes: { ...requestIdAttr(request?.headers) },
        });
        throw new Error(`Failed to list schema advice: ${err instanceof Error ? err.message : String(err)}`, {
            cause: err,
        });
    }
}

export async function getSlowQueries({
    apiClient,
    projectId,
    clusterName,
    since,
    namespaces,
    request,
}: {
    apiClient: ApiClient;
    projectId: string;
    clusterName: string;
    since?: Date;
    namespaces?: Array<string>;
    request?: ToolRequest<IAtlasConfig>;
}): Promise<{ slowQueryLogs: Array<SlowQueryLog> }> {
    try {
        const processIds = await getProcessIdsFromCluster({ apiClient, projectId, clusterName, request });

        if (processIds.length === 0) {
            return { slowQueryLogs: [] };
        }

        const slowQueryPromises = processIds.map((processId) =>
            apiClient.listSlowQueryLogs(
                {
                    params: {
                        path: {
                            groupId: projectId,
                            processId,
                        },
                        query: {
                            ...(since && { since: since.getTime() }),
                            ...(namespaces && { namespaces: namespaces }),
                            nLogs: DEFAULT_SLOW_QUERY_LOGS_LIMIT,
                        },
                    },
                },
                request
            )
        );

        const responses = await Promise.allSettled(slowQueryPromises);

        const allSlowQueryLogs = responses.reduce((acc, response) => {
            return acc.concat(response.status === "fulfilled" ? (response.value.slowQueries ?? []) : []);
        }, [] as Array<SlowQueryLog>);

        return { slowQueryLogs: allSlowQueryLogs };
    } catch (err) {
        apiClient.logger.debug({
            id: LogId.atlasPaSlowQueryLogsFailure,
            context: "performanceAdvisorUtils",
            message: `Failed to list slow query logs: ${err instanceof Error ? err.message : String(err)}`,
            attributes: { ...requestIdAttr(request?.headers) },
        });
        throw new Error(`Failed to list slow query logs: ${err instanceof Error ? err.message : String(err)}`, {
            cause: err,
        });
    }
}

export class QueryShapeInsightsUnsupportedError extends Error {
    constructor(reason: "unsupported" | "paused" = "unsupported") {
        super(
            reason === "paused"
                ? "Cluster is paused. Resume it to get query shape insights."
                : "Query shape insights require a dedicated (M10+) cluster running MongoDB 8.0 or later."
        );
        this.name = "QueryShapeInsightsUnsupportedError";
    }
}

function parseMajorVersion(version: string | undefined): number | undefined {
    const major = Number.parseInt(version?.split(".")[0] ?? "", 10);
    return Number.isNaN(major) ? undefined : major;
}

export async function getQueryShapeInsights({
    apiClient,
    projectId,
    clusterName,
    since,
    namespaces,
    request,
}: {
    apiClient: ApiClient;
    projectId: string;
    clusterName: string;
    since?: Date;
    namespaces?: Array<string>;
    request?: ToolRequest<IAtlasConfig>;
}): Promise<{ queryShapes: Array<unknown>; message?: string }> {
    try {
        const cluster = await inspectCluster({ apiClient, projectId, clusterName, request });
        const majorVersion = parseMajorVersion(cluster.mongoDBVersion);
        if (cluster.instanceType === "DEDICATED" && cluster.paused) {
            throw new QueryShapeInsightsUnsupportedError("paused");
        }
        if (
            cluster.instanceType !== "DEDICATED" ||
            majorVersion === undefined ||
            majorVersion < QUERY_SHAPE_INSIGHTS_MIN_MAJOR_VERSION
        ) {
            throw new QueryShapeInsightsUnsupportedError();
        }

        const response = await apiClient.listQueryShapeSummaries(
            {
                params: {
                    path: {
                        groupId: projectId,
                        clusterName,
                    },
                    query: {
                        ...(since && { since: since.getTime() }),
                        ...(namespaces && { namespaces }),
                        nSummaries: QUERY_SHAPE_SUMMARIES_LIMIT,
                    },
                },
            },
            request
        );
        return { queryShapes: response.summaries ?? [], ...(response.message && { message: response.message }) };
    } catch (err) {
        if (err instanceof QueryShapeInsightsUnsupportedError) {
            throw err;
        }
        apiClient.logger.debug({
            id: LogId.atlasPaQueryShapeInsightsFailure,
            context: "performanceAdvisorUtils",
            message: `Failed to list query shape insights: ${err instanceof Error ? err.message : String(err)}`,
            attributes: { ...requestIdAttr(request?.headers) },
        });
        throw new Error(`Failed to list query shape insights: ${err instanceof Error ? err.message : String(err)}`, {
            cause: err,
        });
    }
}
