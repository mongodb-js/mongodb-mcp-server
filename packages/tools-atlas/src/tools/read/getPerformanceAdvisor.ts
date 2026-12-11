import { z } from "zod";
import { AtlasToolBase } from "../../atlasTool.js";
import type { CallToolResult } from "@mongodb-js/mcp-types";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { type ToolArgs, type ToolResult, formatUntrustedData } from "@mongodb-js/mcp-core";
import { ApiClientError } from "@mongodb-js/mcp-atlas-api-client";
import {
    getSuggestedIndexes,
    getDropIndexSuggestions,
    getSchemaAdvice,
    getSlowQueries,
    DEFAULT_SLOW_QUERY_LOGS_LIMIT,
    SUGGESTED_INDEXES_COPY,
    SLOW_QUERY_LOGS_COPY,
} from "../../helpers/performanceAdvisorUtils.js";
import { AtlasArgs } from "../../args.js";
import type { PerfAdvisorToolMetadata } from "@mongodb-js/mcp-atlas-telemetry";

const PerformanceAdvisorOperationType = z.enum([
    "suggestedIndexes",
    "dropIndexSuggestions",
    "slowQueryLogs",
    "schemaSuggestions",
]);

const GetPerformanceAdvisorOutputSchema = {
    projectId: z.string(),
    clusterName: z.string(),
    suggestedIndexes: z.array(z.unknown()).optional(),
    dropIndexSuggestions: z
        .object({
            hiddenIndexes: z.array(z.unknown()),
            redundantIndexes: z.array(z.unknown()),
            unusedIndexes: z.array(z.unknown()),
        })
        .optional(),
    slowQueryLogs: z.array(z.unknown()).optional(),
    schemaSuggestions: z.array(z.unknown()).optional(),
};

const GetPerformanceAdvisorArgsShape = {
    projectId: AtlasArgs.projectId().describe(
        "Atlas project ID to get performance advisor recommendations. The project ID is a hexadecimal identifier of 24 characters. If the user has only specified the name, use the `atlas-list-projects` tool to retrieve the user's projects with their ids."
    ),
    clusterName: AtlasArgs.clusterName().describe("Atlas cluster name to get performance advisor recommendations"),
    operations: z
        .array(PerformanceAdvisorOperationType)
        .default(PerformanceAdvisorOperationType.options)
        .describe("Operations to get performance advisor recommendations"),
    since: z
        .string()
        .datetime()
        .describe(
            "Date to get slow query logs since. Must be a string in ISO 8601 format. Only relevant for the slowQueryLogs operation."
        )
        .optional(),
    namespaces: z
        .array(z.string())
        .describe("Namespaces to get slow query logs. Only relevant for the slowQueryLogs operation.")
        .optional(),
};

export class GetPerformanceAdvisorTool extends AtlasToolBase {
    static toolName = "atlas-get-performance-advisor";
    public title = "Get Atlas Performance Advisor Recommendations";
    public description = `Get MongoDB Atlas performance advisor recommendations and suggestions, which includes the operations: suggested indexes, drop index suggestions, schema suggestions, and a sample of the most recent (max ${DEFAULT_SLOW_QUERY_LOGS_LIMIT}) slow query logs`;
    static operationType: OperationType = "read";
    public argsShape(): typeof GetPerformanceAdvisorArgsShape {
        return GetPerformanceAdvisorArgsShape;
    }
    public override outputSchema(): typeof GetPerformanceAdvisorOutputSchema {
        return GetPerformanceAdvisorOutputSchema;
    }

    protected async execute(
        { projectId, clusterName, operations, since, namespaces }: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const [suggestedIndexesResult, dropIndexSuggestionsResult, slowQueryLogsResult, schemaSuggestionsResult] =
            await Promise.allSettled([
                operations.includes("suggestedIndexes")
                    ? getSuggestedIndexes({
                          apiClient: this.server.apiClient,
                          projectId,
                          clusterName,
                          request,
                      })
                    : Promise.resolve(undefined),
                operations.includes("dropIndexSuggestions")
                    ? getDropIndexSuggestions({
                          apiClient: this.server.apiClient,
                          projectId,
                          clusterName,
                          request,
                      })
                    : Promise.resolve(undefined),
                operations.includes("slowQueryLogs")
                    ? getSlowQueries({
                          apiClient: this.server.apiClient,
                          projectId,
                          clusterName,
                          since: since ? new Date(since) : undefined,
                          namespaces,
                          request,
                      })
                    : Promise.resolve(undefined),
                operations.includes("schemaSuggestions")
                    ? getSchemaAdvice({
                          apiClient: this.server.apiClient,
                          projectId,
                          clusterName,
                          request,
                      })
                    : Promise.resolve(undefined),
            ]);

        const hasSuggestedIndexes =
            suggestedIndexesResult.status === "fulfilled" &&
            suggestedIndexesResult.value?.suggestedIndexes &&
            suggestedIndexesResult.value.suggestedIndexes.length > 0;
        const hasDropIndexSuggestions =
            dropIndexSuggestionsResult.status === "fulfilled" &&
            dropIndexSuggestionsResult.value?.hiddenIndexes &&
            dropIndexSuggestionsResult.value?.redundantIndexes &&
            dropIndexSuggestionsResult.value?.unusedIndexes &&
            (dropIndexSuggestionsResult.value.hiddenIndexes.length > 0 ||
                dropIndexSuggestionsResult.value.redundantIndexes.length > 0 ||
                dropIndexSuggestionsResult.value.unusedIndexes.length > 0);
        const hasSlowQueryLogs =
            slowQueryLogsResult.status === "fulfilled" &&
            slowQueryLogsResult.value?.slowQueryLogs &&
            slowQueryLogsResult.value.slowQueryLogs.length > 0;
        const hasSchemaSuggestions =
            schemaSuggestionsResult.status === "fulfilled" &&
            schemaSuggestionsResult.value?.recommendations &&
            schemaSuggestionsResult.value.recommendations.length > 0;

        const structuredContent = {
            projectId,
            clusterName,
            ...(operations.includes("suggestedIndexes") && {
                suggestedIndexes:
                    suggestedIndexesResult.status === "fulfilled"
                        ? (suggestedIndexesResult.value?.suggestedIndexes ?? [])
                        : [],
            }),
            ...(operations.includes("dropIndexSuggestions") && {
                dropIndexSuggestions:
                    dropIndexSuggestionsResult.status === "fulfilled"
                        ? {
                              hiddenIndexes: dropIndexSuggestionsResult.value?.hiddenIndexes ?? [],
                              redundantIndexes: dropIndexSuggestionsResult.value?.redundantIndexes ?? [],
                              unusedIndexes: dropIndexSuggestionsResult.value?.unusedIndexes ?? [],
                          }
                        : { hiddenIndexes: [], redundantIndexes: [], unusedIndexes: [] },
            }),
            ...(operations.includes("slowQueryLogs") && {
                slowQueryLogs:
                    slowQueryLogsResult.status === "fulfilled" ? (slowQueryLogsResult.value?.slowQueryLogs ?? []) : [],
            }),
            ...(operations.includes("schemaSuggestions") && {
                schemaSuggestions:
                    schemaSuggestionsResult.status === "fulfilled"
                        ? (schemaSuggestionsResult.value?.recommendations ?? [])
                        : [],
            }),
        };

        // Inserts the performance advisor data with the relevant section header if it exists
        const performanceAdvisorData = [
            `## Suggested Indexes\n${
                hasSuggestedIndexes
                    ? `${SUGGESTED_INDEXES_COPY}\n${JSON.stringify(suggestedIndexesResult.value?.suggestedIndexes)}`
                    : "No suggested indexes found."
            }`,
            `## Drop Index Suggestions\n${hasDropIndexSuggestions ? JSON.stringify(dropIndexSuggestionsResult.value) : "No drop index suggestions found."}`,
            `## Slow Query Logs\n${hasSlowQueryLogs ? `${SLOW_QUERY_LOGS_COPY}\n${JSON.stringify(slowQueryLogsResult.value?.slowQueryLogs)}` : "No slow query logs found."}`,
            `## Schema Suggestions\n${hasSchemaSuggestions ? JSON.stringify(schemaSuggestionsResult.value?.recommendations) : "No schema suggestions found."}`,
        ];

        const hasAnyRecommendations =
            (operations.includes("suggestedIndexes") && hasSuggestedIndexes) ||
            (operations.includes("dropIndexSuggestions") && hasDropIndexSuggestions) ||
            (operations.includes("slowQueryLogs") && hasSlowQueryLogs) ||
            (operations.includes("schemaSuggestions") && hasSchemaSuggestions);

        if (!hasAnyRecommendations) {
            return {
                content: [{ type: "text", text: "No performance advisor recommendations found." }],
                structuredContent,
            };
        }

        return {
            content: formatUntrustedData(
                this.server.config,
                "Performance advisor data",
                performanceAdvisorData.join("\n\n")
            ),
            structuredContent,
        };
    }

    protected override handleError(
        error: unknown,
        args: ToolArgs<ReturnType<typeof this.argsShape>>
    ): Promise<CallToolResult> | CallToolResult {
        if (error instanceof ApiClientError) {
            return super.handleError(error, args);
        }

        return {
            content: [
                {
                    type: "text",
                    text: `Error retrieving performance advisor data: ${error instanceof Error ? error.message : String(error)}`,
                },
            ],
            isError: true,
        };
    }

    protected override async resolveTelemetryMetadata(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        { result }: { result: CallToolResult }
    ): Promise<PerfAdvisorToolMetadata> {
        return {
            ...(await super.resolveTelemetryMetadata(args, { result })),
            operations: args.operations,
        };
    }
}
