import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { z } from "zod";
import { type ToolArgs, type ToolResult, formatUntrustedData } from "@mongodb-js/mcp-core";
import { AtlasToolBase } from "../../atlasTool.js";
import { AtlasArgs } from "../../args.js";
import { ClusterProcessesUnavailableError, listClusterProcesses } from "../../helpers/processes.js";
import type { AtlasProcess } from "../../helpers/processes.js";

export const ListProcessesArgs = {
    projectId: AtlasArgs.projectId().describe("Atlas project ID containing the cluster"),
    clusterName: AtlasArgs.clusterName().describe("Atlas cluster name to list processes for"),
    includeDetails: z
        .boolean()
        .default(false)
        .describe(
            "Also list each process's disk partition names and database names. Requires extra API calls per process; mongos processes are skipped."
        ),
};

const ListProcessesOutputSchema = {
    projectId: z.string(),
    clusterName: z.string(),
    processes: z.array(
        z.object({
            id: z.string(),
            hostname: z.string(),
            userAlias: z.string().optional(),
            port: z.number(),
            typeName: z.string(),
            replicaSetName: z.string().optional(),
            shardName: z.string().optional(),
            version: z.string().optional(),
            partitionNames: z.array(z.string()).optional(),
            databaseNames: z.array(z.string()).optional(),
        })
    ),
    message: z.string().optional(),
};

const DETAILS_PAGE_SIZE = 500;
const MAX_CONCURRENT_DETAIL_CALLS = 5;

function createLimiter(concurrency: number): <T>(fn: () => Promise<T>) => Promise<T> {
    let active = 0;
    const waiting: (() => void)[] = [];
    return async <T>(fn: () => Promise<T>): Promise<T> => {
        while (active >= concurrency) {
            await new Promise<void>((resolve) => waiting.push(resolve));
        }
        active++;
        try {
            return await fn();
        } finally {
            active--;
            waiting.shift()?.();
        }
    };
}

async function fetchAllPages<T>(
    fetchPage: (pageNum: number) => Promise<{ results?: T[]; totalCount?: number }>
): Promise<T[]> {
    const items: T[] = [];
    for (let pageNum = 1; ; pageNum++) {
        const page = await fetchPage(pageNum);
        const results = page.results ?? [];
        items.push(...results);
        const done =
            results.length === 0 ||
            (page.totalCount !== undefined ? items.length >= page.totalCount : results.length < DETAILS_PAGE_SIZE);
        if (done) {
            return items;
        }
    }
}

type ProcessWithDetails = AtlasProcess & { partitionNames?: string[]; databaseNames?: string[] };

export class ListProcessesTool extends AtlasToolBase {
    static toolName = "atlas-list-processes";
    public title = "List Atlas Cluster Processes";
    public description =
        "List the mongod/mongos processes (hosts) of a dedicated Atlas cluster with their role (primary, secondary, mongos, config) and version. Set includeDetails to also list each process's disk partitions and databases, which atlas-get-metrics needs for disk and database metrics.";
    static operationType: OperationType = "read";
    public argsShape(): typeof ListProcessesArgs {
        return ListProcessesArgs;
    }
    public override outputSchema(): typeof ListProcessesOutputSchema {
        return ListProcessesOutputSchema;
    }

    protected async execute(
        { projectId, clusterName, includeDetails }: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        let processes: ProcessWithDetails[];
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
                    structuredContent: { projectId, clusterName, processes: [], message: error.message },
                };
            }
            throw error;
        }

        let note: string | undefined;
        if (includeDetails) {
            const failed: string[] = [];
            const limit = createLimiter(MAX_CONCURRENT_DETAIL_CALLS);
            processes = await Promise.all(
                processes.map(async (process): Promise<ProcessWithDetails> => {
                    if (process.typeName === "SHARD_MONGOS") {
                        return process;
                    }
                    const path = { groupId: projectId, processId: process.id };
                    const [disks, databases] = await Promise.allSettled([
                        fetchAllPages((pageNum) =>
                            limit(() =>
                                this.server.apiClient.listProcessDisks(
                                    {
                                        params: { path, query: { itemsPerPage: DETAILS_PAGE_SIZE, pageNum } },
                                        signal: request.signal,
                                    },
                                    request
                                )
                            )
                        ),
                        fetchAllPages((pageNum) =>
                            limit(() =>
                                this.server.apiClient.listDatabases(
                                    {
                                        params: { path, query: { itemsPerPage: DETAILS_PAGE_SIZE, pageNum } },
                                        signal: request.signal,
                                    },
                                    request
                                )
                            )
                        ),
                    ]);
                    if (disks.status === "rejected" || databases.status === "rejected") {
                        failed.push(process.id);
                        return process;
                    }
                    return {
                        ...process,
                        partitionNames: disks.value
                            .map((disk) => disk.partitionName)
                            .filter((name): name is string => !!name),
                        databaseNames: databases.value
                            .map((database) => database.databaseName)
                            .filter((name): name is string => !!name),
                    };
                })
            );
            request.signal.throwIfAborted();
            if (failed.length > 0) {
                note = `Details (partition and database names) could not be fetched for: ${failed.join(", ")}.`;
            }
        }

        const lines = processes
            .map((p) => `${p.id}${p.userAlias ? ` (${p.userAlias})` : ""} ${p.typeName} ${p.version ?? "unknown"}`)
            .join("\n");
        return {
            content: formatUntrustedData(
                this.server.config,
                `Found ${processes.length} processes for cluster "${clusterName}" in project ${projectId}${note ? `. ${note}` : ""}`,
                includeDetails ? JSON.stringify(processes) : lines
            ),
            structuredContent: { projectId, clusterName, processes, ...(note && { message: note }) },
        };
    }
}
