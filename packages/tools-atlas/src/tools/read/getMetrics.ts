import { z } from "zod";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { type ToolArgs, type ToolResult, formatUntrustedData } from "@mongodb-js/mcp-core";
import { AtlasToolBase } from "../../atlasTool.js";
import { AtlasArgs } from "../../args.js";
import {
    ClusterProcessesUnavailableError,
    isPrimaryProcess,
    listClusterProcesses,
    pickDefaultProcess,
    resolveProcess,
} from "../../helpers/processes.js";
import {
    COLLECTION_METRICS,
    DATABASE_METRICS,
    DISK_METRICS,
    PROCESS_METRICS,
    SEARCH_INDEX_METRICS,
} from "../../helpers/metricNames.js";
import {
    GRANULARITIES,
    resolveTimeWindow,
    summarizeMeasurements,
    type MeasurementSummary,
    type TimeWindow,
} from "../../helpers/measurements.js";

const SCOPES = ["process", "disk", "database", "collection", "searchIndex"] as const;
type Scope = (typeof SCOPES)[number];

const METRIC_ALLOWLISTS = {
    process: PROCESS_METRICS,
    disk: DISK_METRICS,
    database: DATABASE_METRICS,
    collection: COLLECTION_METRICS,
    searchIndex: SEARCH_INDEX_METRICS,
} as const satisfies Record<Scope, readonly string[]>;

type MetricName<S extends Scope> = (typeof METRIC_ALLOWLISTS)[S][number];

function isOneOf<L extends readonly string[]>(list: L, value: string): value is L[number] {
    return (list as readonly string[]).includes(value);
}

const PRIMARY_ONLY_SCOPES: readonly Scope[] = ["disk", "database", "searchIndex"];

const DEFAULT_METRICS: { [S in Scope]: MetricName<S>[] } = {
    process: [
        "PROCESS_CPU_USER",
        "PROCESS_CPU_KERNEL",
        "SYSTEM_NORMALIZED_CPU_USER",
        "CONNECTIONS",
        "OPCOUNTER_QUERY",
        "OPCOUNTER_INSERT",
        "OPCOUNTER_UPDATE",
        "OPCOUNTER_DELETE",
        "OP_EXECUTION_TIME_READS",
        "OP_EXECUTION_TIME_WRITES",
        "SYSTEM_MEMORY_USED",
    ],
    disk: [
        "DISK_PARTITION_IOPS_TOTAL",
        "DISK_PARTITION_LATENCY_READ",
        "DISK_PARTITION_LATENCY_WRITE",
        "DISK_PARTITION_SPACE_PERCENT_USED",
    ],
    database: ["DATABASE_DATA_SIZE", "DATABASE_STORAGE_SIZE", "DATABASE_INDEX_SIZE", "DATABASE_OBJECT_COUNT"],
    collection: [
        "READS_OPS",
        "WRITES_OPS",
        "TOTAL_OPS",
        "AVERAGE_READS_LATENCY",
        "AVERAGE_WRITES_LATENCY",
        "AVERAGE_TOTAL_OPS_LATENCY",
    ],
    searchIndex: [
        "INDEX_SIZE_ON_DISK",
        "NUMBER_OF_ERROR_QUERIES",
        "NUMBER_OF_SUCCESS_QUERIES",
        "TOTAL_NUMBER_OF_QUERIES",
        "REPLICATION_LAG",
    ],
};

const REQUIRED_ARGS: Record<Scope, ("partitionName" | "databaseName" | "collectionName" | "indexName")[]> = {
    process: [],
    disk: ["partitionName"],
    database: ["databaseName"],
    collection: ["databaseName", "collectionName"],
    searchIndex: ["databaseName", "collectionName", "indexName"],
};

export const GetMetricsArgs = {
    projectId: AtlasArgs.projectId().describe("Atlas project ID containing the cluster"),
    clusterName: AtlasArgs.clusterName().describe("Atlas cluster name to get metrics for"),
    scope: z
        .enum(SCOPES)
        .default("process")
        .describe(
            "Which metrics to fetch: process (CPU, connections, opcounters, memory), disk (IOPS, latency, space), database (size and object counts), collection (operation counts and latency), or searchIndex (Atlas Search index metrics). Defaults to process."
        ),
    processId: z
        .string()
        .optional()
        .describe(
            "Process to get metrics for: a process ID, hostname or user alias from atlas-list-processes. Defaults to the primary process; on a sharded cluster that is the first shard's primary. Not used for the collection scope."
        ),
    metrics: z
        .array(z.string())
        .optional()
        .describe(
            "Atlas metric names to fetch, e.g. CONNECTIONS or DISK_PARTITION_IOPS_TOTAL. Must be valid for the chosen scope; unknown names return the list of valid ones. Defaults to a useful set for the chosen scope."
        ),
    granularity: z
        .enum(GRANULARITIES)
        .optional()
        .describe(
            "Interval between data points as an ISO 8601 duration. Chosen automatically from the time window when omitted. Ignored by the collection scope, where Atlas picks it."
        ),
    period: z
        .string()
        .optional()
        .describe(
            "Look-back duration ending now, as an ISO 8601 duration in days, hours and minutes, e.g. PT30M, PT6H, P7D or P1DT12H. Defaults to PT1H. Cannot be combined with start."
        ),
    start: AtlasArgs.isoTimestamp().optional().describe("ISO 8601 start timestamp of the time window."),
    end: AtlasArgs.isoTimestamp().optional().describe("ISO 8601 end timestamp of the time window. Defaults to now."),
    partitionName: z.string().optional().describe("Disk partition name (e.g. data). Required for the disk scope."),
    databaseName: z
        .string()
        .optional()
        .describe("Database name. Required for the database, collection and searchIndex scopes."),
    collectionName: z
        .string()
        .optional()
        .describe("Collection name. Required for the collection and searchIndex scopes."),
    indexName: z.string().optional().describe("Atlas Search index name. Required for the searchIndex scope."),
    includeSeries: z
        .boolean()
        .default(false)
        .describe(
            "Include the (downsampled) time series for each metric. Defaults to false, returning only summaries."
        ),
};

const MeasurementSummarySchema = z.object({
    name: z.string(),
    units: z.string(),
    latest: z.number().nullable(),
    min: z.number().nullable(),
    max: z.number().nullable(),
    avg: z.number().nullable(),
    points: z.number(),
    firstTimestamp: z.string().optional(),
    lastTimestamp: z.string().optional(),
    series: z.array(z.object({ timestamp: z.string(), value: z.number().nullable() })).optional(),
});

const GetMetricsOutputSchema = {
    projectId: z.string(),
    clusterName: z.string(),
    scope: z.enum(SCOPES),
    processId: z.string().optional(),
    window: z.object({ start: z.string(), end: z.string(), granularity: z.enum(GRANULARITIES).optional() }).optional(),
    metrics: z.array(MeasurementSummarySchema),
    message: z.string().optional(),
};

type Args = ToolArgs<typeof GetMetricsArgs>;

function formatNumber(value: number | null): string {
    return value === null ? "n/a" : String(Math.round(value * 1000) / 1000);
}

function formatTable(metrics: MeasurementSummary[]): string {
    const rows = metrics.map(
        (m) =>
            `| ${m.name} | ${m.units} | ${formatNumber(m.latest)} | ${formatNumber(m.min)} | ${formatNumber(m.max)} | ${formatNumber(m.avg)} |`
    );
    return ["| Metric | Units | Latest | Min | Max | Avg |", "| --- | --- | --- | --- | --- | --- |", ...rows].join(
        "\n"
    );
}

function formatSeries(metrics: MeasurementSummary[]): string {
    const series = metrics.map(({ name, units, series }) => ({ name, units, series: series ?? [] }));
    return `Series:\n${JSON.stringify(series)}`;
}

export class GetMetricsTool extends AtlasToolBase {
    static toolName = "atlas-get-metrics";
    public title = "Get Atlas Cluster Metrics";
    public description =
        "Get time-series metrics for a dedicated Atlas cluster: process (CPU, connections, opcounters, memory), disk (IOPS, latency, space), database size, collection stats, or Atlas Search index metrics. Returns min/max/avg/latest per metric by default. Use atlas-list-processes with includeDetails to find process IDs, partition names and database names.";
    static operationType: OperationType = "read";
    public argsShape(): typeof GetMetricsArgs {
        return GetMetricsArgs;
    }
    public override outputSchema(): typeof GetMetricsOutputSchema {
        return GetMetricsOutputSchema;
    }

    protected async execute(
        args: Args,
        { request }: ToolExecutionContext
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const { projectId, clusterName, scope, includeSeries } = args;
        const base = { projectId, clusterName, scope, metrics: [] };
        const fail = (message: string): ToolResult<ReturnType<typeof this.outputSchema>> => ({
            content: [{ type: "text", text: message }],
            isError: true,
            structuredContent: { ...base, message },
        });

        const missing = REQUIRED_ARGS[scope].filter((name) => !args[name]);
        if (missing.length > 0) {
            return fail(`scope "${scope}" requires ${missing.join(", ")}.`);
        }

        const requestedMetrics = args.metrics?.length ? args.metrics : undefined;
        if (requestedMetrics) {
            const allowed = METRIC_ALLOWLISTS[scope];
            const invalid = requestedMetrics.filter((name) => !isOneOf(allowed, name));
            if (invalid.length > 0) {
                return fail(
                    `Unknown metric(s) for scope "${scope}": ${invalid.join(", ")}. Valid metrics: ${allowed.join(", ")}.`
                );
            }
        }
        const metricNames: string[] = requestedMetrics ?? DEFAULT_METRICS[scope];

        let window: TimeWindow;
        try {
            window = resolveTimeWindow({
                start: args.start,
                end: args.end,
                period: args.period,
                granularity: scope === "collection" ? undefined : args.granularity,
            });
        } catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
        }

        let processes;
        try {
            processes = await listClusterProcesses({
                apiClient: this.server.apiClient,
                projectId,
                clusterName,
                request,
            });
        } catch (error) {
            if (error instanceof ClusterProcessesUnavailableError) {
                return {
                    content: [{ type: "text", text: error.message }],
                    structuredContent: { ...base, window, message: error.message },
                };
            }
            throw error;
        }

        let processId: string | undefined;
        if (scope !== "collection") {
            const validIds = processes.map((p) => p.id).join(", ");
            if (args.processId !== undefined) {
                const resolved = resolveProcess(processes, args.processId);
                if (!resolved) {
                    return fail(
                        `processId "${args.processId}" does not belong to cluster "${clusterName}". Valid process IDs: ${validIds}.`
                    );
                }
                processId = resolved.id;
            } else {
                const chosen = pickDefaultProcess(processes);
                if (PRIMARY_ONLY_SCOPES.includes(scope) && !isPrimaryProcess(chosen)) {
                    return fail(
                        `Cluster "${clusterName}" has no primary process to default to for scope "${scope}". Specify processId; valid process IDs: ${validIds}.`
                    );
                }
                processId = chosen.id;
            }
        }

        const { measurements, atlasMessages } = await this.fetchMeasurements({
            args,
            processId,
            metricNames,
            window,
            request,
        });
        const summaries = summarizeMeasurements(measurements, { includeSeries });
        const atlasMessage = atlasMessages.length > 0 ? atlasMessages.join(" ") : undefined;

        const granularityText =
            scope === "collection" ? "granularity chosen by Atlas" : `${window.granularity} granularity`;
        const header = `Metrics for cluster "${clusterName}" (scope: ${scope}${processId ? `, process: ${processId}` : ""}) from ${window.start} to ${window.end} at ${granularityText}`;
        return {
            content: formatUntrustedData(
                this.server.config,
                header,
                [
                    summaries.length > 0 ? formatTable(summaries) : "No measurements were returned.",
                    ...(includeSeries && summaries.length > 0 ? [formatSeries(summaries)] : []),
                    ...(atlasMessage ? [`Atlas reported: ${atlasMessage}`] : []),
                ].join("\n")
            ),
            structuredContent: {
                ...base,
                processId,
                window: scope === "collection" ? { start: window.start, end: window.end } : window,
                metrics: summaries,
                ...(atlasMessage && { message: atlasMessage }),
            },
        };
    }

    private async fetchMeasurements({
        args,
        processId,
        metricNames,
        window,
        request,
    }: {
        args: Args;
        processId: string | undefined;
        metricNames: string[];
        window: TimeWindow;
        request: ToolExecutionContext["request"];
    }): Promise<{ measurements: Parameters<typeof summarizeMeasurements>[0]; atlasMessages: string[] }> {
        const { projectId, clusterName, scope } = args;
        const apiClient = this.server.apiClient;
        const groupId = projectId;
        const timeQuery = { granularity: window.granularity, start: window.start, end: window.end };
        const withMessages = (data: {
            measurements?: Parameters<typeof summarizeMeasurements>[0];
            message?: string;
            warningMessage?: string;
        }): { measurements: Parameters<typeof summarizeMeasurements>[0]; atlasMessages: string[] } => ({
            measurements: data.measurements ?? [],
            atlasMessages: [data.message, data.warningMessage].filter((m): m is string => !!m),
        });

        switch (scope) {
            case "process": {
                const m = metricNames.filter((name) => isOneOf(PROCESS_METRICS, name));
                const data = await apiClient.getProcessMeasurements(
                    { params: { path: { groupId, processId: processId as string }, query: { m, ...timeQuery } } },
                    request
                );
                return withMessages(data);
            }
            case "disk": {
                const m = metricNames.filter((name) => isOneOf(DISK_METRICS, name));
                const data = await apiClient.getProcessDiskMeasurements(
                    {
                        params: {
                            path: {
                                groupId,
                                processId: processId as string,
                                partitionName: args.partitionName as string,
                            },
                            query: { m, ...timeQuery },
                        },
                    },
                    request
                );
                return withMessages(data);
            }
            case "database": {
                const m = metricNames.filter((name) => isOneOf(DATABASE_METRICS, name));
                const data = await apiClient.getDatabaseMeasurements(
                    {
                        params: {
                            path: {
                                groupId,
                                processId: processId as string,
                                databaseName: args.databaseName as string,
                            },
                            query: { m, ...timeQuery },
                        },
                    },
                    request
                );
                return withMessages(data);
            }
            case "collection": {
                const metrics = metricNames.filter((name) => isOneOf(COLLECTION_METRICS, name));
                const data = await apiClient.listCollStatMeasurements(
                    {
                        params: {
                            path: {
                                groupId,
                                clusterName,
                                clusterView: "PRIMARY",
                                databaseName: args.databaseName as string,
                                collectionName: args.collectionName as string,
                            },
                            query: { metrics, start: window.start, end: window.end },
                        },
                    },
                    request
                );
                return { measurements: data.measurements ?? [], atlasMessages: [] };
            }
            case "searchIndex": {
                const metrics = metricNames.filter((name) => isOneOf(SEARCH_INDEX_METRICS, name));
                const data = await apiClient.getIndexMeasurements(
                    {
                        params: {
                            path: {
                                groupId,
                                processId: processId as string,
                                databaseName: args.databaseName as string,
                                collectionName: args.collectionName as string,
                                indexName: args.indexName as string,
                            },
                            query: { metrics, ...timeQuery },
                        },
                    },
                    request
                );
                return { measurements: data.indexStatsMeasurements ?? [], atlasMessages: [] };
            }
        }
    }
}
