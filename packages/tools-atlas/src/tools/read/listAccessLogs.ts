import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { z } from "zod";
import { type ToolArgs, type ToolResult, formatUntrustedData } from "@mongodb-js/mcp-core";
import { AtlasToolBase } from "../../atlasTool.js";
import { AtlasArgs } from "../../args.js";
import { inspectCluster } from "../../helpers/cluster.js";
import {
    type AtlasProcess,
    ClusterProcessesUnavailableError,
    listClusterProcesses,
    resolveProcess,
} from "../../helpers/processes.js";

const TOP_N = 10;

export const ListAccessLogsArgs = {
    projectId: AtlasArgs.projectId().describe("Atlas project ID to list access logs for"),
    clusterName: AtlasArgs.clusterName().describe("Atlas cluster name to list access logs for"),
    hostname: z
        .string()
        .optional()
        .describe(
            "Restrict the logs to a single cluster process, identified by its hostname, user alias or process ID (see atlas-list-processes). Defaults to the whole cluster."
        ),
    authResult: z
        .enum(["success", "failure"])
        .optional()
        .describe("Return only successful or only failed authentication attempts. Defaults to both."),
    ipAddress: z.string().optional().describe("Return only attempts coming from this source IP address."),
    start: AtlasArgs.isoTimestamp()
        .optional()
        .describe("Start of the time range as an ISO 8601 timestamp. Must be used together with end."),
    end: AtlasArgs.isoTimestamp()
        .optional()
        .describe("End of the time range as an ISO 8601 timestamp. Must be used together with start."),
    limit: z.number().int().min(1).max(1000).default(100).describe("Maximum number of log entries to return."),
};

const ListAccessLogsOutputSchema = {
    projectId: z.string(),
    clusterName: z.string(),
    summary: z.object({
        total: z.number(),
        successes: z.number(),
        failures: z.number(),
        topFailedUsers: z.array(z.object({ username: z.string(), count: z.number() })),
        topFailedIps: z.array(z.object({ ipAddress: z.string(), count: z.number() })),
    }),
    entries: z.array(
        z.object({
            timestamp: z.string().optional(),
            username: z.string().optional(),
            ipAddress: z.string().optional(),
            authResult: z.boolean().optional(),
            authSource: z.string().optional(),
            failureReason: z.string().optional(),
            hostname: z.string().optional(),
        })
    ),
    message: z.string().optional(),
};

function stripPort(host: string): string {
    return host.replace(/:\d+$/, "");
}

function processHostNames(process: AtlasProcess): Set<string> {
    return new Set([process.hostname, process.userAlias].filter((h): h is string => !!h).map((h) => h.toLowerCase()));
}

function topCounts(values: string[]): { key: string; count: number }[] {
    const counts = new Map<string, number>();
    for (const value of values) {
        counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return [...counts.entries()]
        .map(([key, count]) => ({ key, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, TOP_N);
}

export class ListAccessLogsTool extends AtlasToolBase {
    static toolName = "atlas-list-access-logs";
    public title = "List Atlas Access Logs";
    public description =
        "List database authentication attempts (access logs) for an Atlas cluster, with a summary of failed logins by user and source IP. Use it to investigate failed connections or unexpected access.";
    static operationType: OperationType = "read";
    public argsShape(): typeof ListAccessLogsArgs {
        return ListAccessLogsArgs;
    }
    public override outputSchema(): typeof ListAccessLogsOutputSchema {
        return ListAccessLogsOutputSchema;
    }

    protected async execute(
        {
            projectId,
            clusterName,
            hostname,
            authResult,
            ipAddress,
            start,
            end,
            limit,
        }: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        if ((start === undefined) !== (end === undefined)) {
            throw new Error("start and end must be provided together.");
        }
        const startMs = start === undefined ? undefined : Date.parse(start);
        const endMs = end === undefined ? undefined : Date.parse(end);
        if (startMs !== undefined && endMs !== undefined && startMs >= endMs) {
            throw new Error("Invalid time range: start must be before end.");
        }

        const unavailable = (message: string): ToolResult<ReturnType<typeof this.outputSchema>> => ({
            content: [{ type: "text", text: message }],
            structuredContent: {
                projectId,
                clusterName,
                summary: { total: 0, successes: 0, failures: 0, topFailedUsers: [], topFailedIps: [] },
                entries: [],
                message,
            },
        });

        let resolvedProcess: AtlasProcess | undefined;
        if (hostname !== undefined) {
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
                    return unavailable(error.message);
                }
                throw error;
            }
            const resolved = resolveProcess(processes, hostname);
            if (!resolved) {
                throw new Error(
                    `Hostname "${hostname}" is not part of cluster "${clusterName}". Valid hostnames: ${processes.map((p) => p.hostname).join(", ")}.`
                );
            }
            resolvedProcess = resolved;
        } else {
            const cluster = await inspectCluster({
                apiClient: this.server.apiClient,
                projectId,
                clusterName,
                request,
            });
            if (cluster.instanceType !== "DEDICATED") {
                return unavailable(
                    `Cluster "${clusterName}" is a ${cluster.instanceType} cluster. Access logs are only available for dedicated clusters (M10 and above).`
                );
            }
            if (cluster.paused) {
                return unavailable(`Cluster "${clusterName}" is paused. Resume it to access its access logs.`);
            }
        }

        const query = {
            ...(authResult !== undefined && { authResult: authResult === "success" }),
            ...(ipAddress !== undefined && { ipAddress }),
            ...(startMs !== undefined && { start: startMs }),
            ...(endMs !== undefined && { end: endMs }),
            nLogs: limit,
        };

        const data = resolvedProcess
            ? await this.server.apiClient.getAccessHistoryProcess(
                  { params: { path: { groupId: projectId, hostname: resolvedProcess.hostname }, query } },
                  request
              )
            : await this.server.apiClient.getAccessHistoryCluster(
                  { params: { path: { groupId: projectId, clusterName }, query } },
                  request
              );

        // The by-hostname endpoint identifies the cluster through one of its hosts and can return
        // attempts made against the other nodes, so keep only the requested process's entries.
        const hostNames = resolvedProcess ? processHostNames(resolvedProcess) : undefined;
        const logs = (data?.accessLogs ?? []).filter(
            (log) => !hostNames || !log.hostname || hostNames.has(stripPort(log.hostname).toLowerCase())
        );
        const entries = logs.map((log) => ({
            timestamp: log.timestamp,
            username: log.username,
            ipAddress: log.ipAddress,
            authResult: log.authResult,
            authSource: log.authSource,
            ...(log.failureReason ? { failureReason: log.failureReason } : {}),
            hostname: log.hostname,
        }));

        const failed = logs.filter((log) => log.authResult === false);
        const summary = {
            total: logs.length,
            successes: logs.filter((log) => log.authResult === true).length,
            failures: failed.length,
            topFailedUsers: topCounts(failed.flatMap((log) => (log.username ? [log.username] : []))).map(
                ({ key, count }) => ({ username: key, count })
            ),
            topFailedIps: topCounts(failed.flatMap((log) => (log.ipAddress ? [log.ipAddress] : []))).map(
                ({ key, count }) => ({ ipAddress: key, count })
            ),
        };

        const capped = (data?.accessLogs?.length ?? 0) >= limit;
        const structuredContent = { projectId, clusterName, summary, entries };

        if (!entries.length) {
            if (capped && resolvedProcess) {
                const message = `None of the newest ${limit} entries Atlas returned were for host "${resolvedProcess.hostname}", so older entries for it may exist. Narrow the time window, filter by authResult or ipAddress, or raise limit to search further back.`;
                return {
                    content: [{ type: "text", text: message }],
                    structuredContent: { ...structuredContent, message },
                };
            }
            return {
                content: [
                    {
                        type: "text",
                        text: `No access log entries found for cluster "${clusterName}" in project ${projectId}.`,
                    },
                ],
                structuredContent,
            };
        }

        const capNote = capped
            ? ` Results are capped at ${limit} entries, so this summary covers only the newest ${limit}. Narrow the time window or use authResult "failure" to see more.`
            : "";
        return {
            content: formatUntrustedData(
                this.server.config,
                `Found ${summary.total} access log entries for cluster "${clusterName}" in project ${projectId}: ${summary.successes} successful, ${summary.failures} failed.${capNote}`,
                JSON.stringify({ summary, entries })
            ),
            structuredContent,
        };
    }
}
