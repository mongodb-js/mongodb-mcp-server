import { z } from "zod";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { type ToolArgs, type ToolResult, formatUntrustedData } from "@mongodb-js/mcp-core";
import { AtlasToolBase } from "../../atlasTool.js";
import { AtlasArgs } from "../../args.js";
import {
    ClusterProcessesUnavailableError,
    listClusterProcesses,
    pickDefaultProcess,
    resolveProcess,
} from "../../helpers/processes.js";
import { gunzipLines, MAX_DECOMPRESSED_BYTES, MAX_RETURNED_CHARS, tailMatchingLines } from "../../helpers/logFilter.js";

const ONE_HOUR_MS = 60 * 60 * 1000;
const LOG_SCAN_TIMEOUT_MS = 120_000;

const LogName = z.enum(["mongodb", "mongos", "mongodb-audit-log", "mongos-audit-log"]);

export const GetClusterLogsArgs = {
    projectId: AtlasArgs.projectId().describe("Atlas project ID containing the cluster"),
    clusterName: AtlasArgs.clusterName().describe("Name of the dedicated Atlas cluster"),
    hostname: z
        .string()
        .optional()
        .describe(
            "Hostname of the cluster process to download logs from. Accepts a process hostname, user alias or process ID of the cluster (see atlas-list-processes). Defaults to the primary for mongodb logs and to the first mongos for mongos logs."
        ),
    logName: LogName.default("mongodb").describe(
        "Log to download: mongodb or mongos for the process logs, mongodb-audit-log or mongos-audit-log for audit logs (requires database auditing to be enabled)."
    ),
    start: AtlasArgs.isoTimestamp()
        .optional()
        .describe("Start of the time window (ISO 8601). Defaults to one hour before end."),
    end: AtlasArgs.isoTimestamp().optional().describe("End of the time window (ISO 8601). Defaults to now."),
    severities: z
        .array(z.enum(["F", "E", "W", "I", "D1", "D2", "D3", "D4", "D5"]))
        .optional()
        .describe(
            "Only return log lines with one of these severities (F fatal, E error, W warning, I info, D1-D5 debug)."
        ),
    components: z
        .array(z.string())
        .optional()
        .describe("Only return log lines from these components, for example COMMAND, NETWORK, REPL or STORAGE."),
    contains: z.string().optional().describe("Only return log lines containing this text (case-insensitive)."),
    limit: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .default(100)
        .describe("Maximum number of lines to return. The most recent matching lines are returned."),
};

const GetClusterLogsOutputSchema = {
    projectId: z.string(),
    clusterName: z.string(),
    hostname: z.string(),
    logName: LogName,
    window: z.object({ start: z.string(), end: z.string() }),
    scanned: z.number(),
    matched: z.number(),
    truncated: z.boolean(),
    droppedForSize: z.number().optional(),
    lines: z.array(z.string()),
    message: z.string().optional(),
};

export class GetClusterLogsTool extends AtlasToolBase {
    static toolName = "atlas-get-cluster-logs";
    public title = "Get Atlas Cluster Logs";
    public description =
        "Download and search a dedicated Atlas cluster's mongod/mongos or audit log for a time window. Returns the most recent matching lines, filtered by severity, component or text. Use it to investigate errors, slow operations or crashes. Doesn't need a database connection; for a quick look at the connected node's latest entries, mongodb-logs is enough.";
    static operationType: OperationType = "read";

    public argsShape(): typeof GetClusterLogsArgs {
        return GetClusterLogsArgs;
    }
    public override outputSchema(): typeof GetClusterLogsOutputSchema {
        return GetClusterLogsOutputSchema;
    }

    protected async execute(
        {
            projectId,
            clusterName,
            hostname,
            logName,
            start,
            end,
            severities,
            components,
            contains,
            limit,
        }: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const endMs = end ? Date.parse(end) : Date.now();
        const startMs = start ? Date.parse(start) : endMs - ONE_HOUR_MS;
        if (startMs >= endMs) {
            throw new Error("Invalid time window: start must be before end.");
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
                    structuredContent: {
                        projectId,
                        clusterName,
                        hostname: hostname ?? "",
                        logName,
                        window: { start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString() },
                        scanned: 0,
                        matched: 0,
                        truncated: false,
                        lines: [],
                        message: error.message,
                    },
                };
            }
            throw error;
        }

        let host: string;
        if (hostname !== undefined) {
            const resolved = resolveProcess(processes, hostname);
            if (!resolved) {
                throw new Error(
                    `Hostname "${hostname}" is not part of cluster "${clusterName}". Valid hostnames: ${processes.map((p) => p.hostname).join(", ")}.`
                );
            }
            host = resolved.hostname;
        } else if (logName.startsWith("mongos")) {
            const mongos = processes.find((p) => p.typeName === "SHARD_MONGOS");
            if (!mongos) {
                throw new Error(
                    `Cluster "${clusterName}" has no mongos processes. Use logName "mongodb" or "mongodb-audit-log" instead.`
                );
            }
            host = mongos.hostname;
        } else {
            const mongod = processes.some((p) => p.typeName !== "SHARD_MONGOS")
                ? pickDefaultProcess(processes, { excludeMongos: true })
                : undefined;
            if (!mongod) {
                throw new Error(
                    `Cluster "${clusterName}" has no mongod processes. Use logName "mongos" or "mongos-audit-log" instead.`
                );
            }
            host = mongod.hostname;
        }

        const window = { start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString() };
        const maxBytes = this.server.config.atlasClusterLogMaxScanBytes ?? MAX_DECOMPRESSED_BYTES;
        const timeoutSignal = AbortSignal.timeout(LOG_SCAN_TIMEOUT_MS);
        const signal = AbortSignal.any([request.signal, timeoutSignal]);
        const timeoutMessage = `The scan timed out after ${Math.round(LOG_SCAN_TIMEOUT_MS / 1000)} s, so the log was not fully examined. Narrow the time window or add filters to see more.`;
        const timedOutResult = (
            partial: { lines: string[]; scanned: number; matched: number; droppedForSize?: number } = {
                lines: [],
                scanned: 0,
                matched: 0,
            }
        ): ToolResult<ReturnType<typeof this.outputSchema>> => ({
            content: formatUntrustedData(
                this.server.config,
                `Scanned ${partial.scanned} lines of ${logName} from ${host} between ${window.start} and ${window.end}; ${partial.matched} matched, returning the last ${partial.lines.length}. ${timeoutMessage}`,
                partial.lines.join("\n")
            ),
            structuredContent: {
                projectId,
                clusterName,
                hostname: host,
                logName,
                window,
                scanned: partial.scanned,
                matched: partial.matched,
                truncated: true,
                ...(partial.droppedForSize ? { droppedForSize: partial.droppedForSize } : {}),
                lines: partial.lines,
                message: timeoutMessage,
            },
        });

        let body: ReadableStream<Uint8Array>;
        try {
            body = await this.server.apiClient.downloadClusterLog(
                {
                    params: {
                        path: { groupId: projectId, hostName: host, logName },
                        query: { startDate: Math.floor(startMs / 1000), endDate: Math.ceil(endMs / 1000) },
                    },
                    signal,
                },
                request
            );
        } catch (error) {
            if (timeoutSignal.aborted && !request.signal.aborted) {
                return timedOutResult();
            }
            throw error;
        }

        const gunzipped = gunzipLines(body, { maxBytes, signal });
        const result = await tailMatchingLines(
            gunzipped.lines,
            { severities, components, contains, startMs, endMs },
            limit
        );
        request.signal.throwIfAborted();
        if (gunzipped.wasAborted()) {
            return timedOutResult(result);
        }
        const truncated = gunzipped.wasTruncated();

        const summary =
            `Scanned ${result.scanned} lines of ${logName} from ${host} between ${window.start} and ${window.end}; ` +
            `${result.matched} matched, returning the last ${result.lines.length}.` +
            (result.droppedForSize > 0
                ? ` ${result.droppedForSize} older matching lines were dropped to keep the output within ${MAX_RETURNED_CHARS} characters; narrow the filters or time window to see them.`
                : "") +
            (truncated
                ? ` The scan was truncated after ${maxBytes} decompressed bytes, so later lines in the window were not examined. Narrow the time window to see them.`
                : "");

        return {
            content: formatUntrustedData(this.server.config, summary, result.lines.join("\n")),
            structuredContent: {
                projectId,
                clusterName,
                hostname: host,
                logName,
                window,
                scanned: result.scanned,
                matched: result.matched,
                truncated,
                droppedForSize: result.droppedForSize,
                lines: result.lines,
            },
        };
    }
}
