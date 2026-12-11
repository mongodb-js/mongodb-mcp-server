import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import type { ToolRequest } from "@mongodb-js/mcp-types";
import type { IAtlasConfig } from "../atlasTool.js";
import { inspectCluster } from "./cluster.js";

export type AtlasProcess = {
    id: string;
    hostname: string;
    userAlias?: string;
    port: number;
    typeName: string;
    replicaSetName?: string;
    shardName?: string;
    version?: string;
};

export class ClusterProcessesUnavailableError extends Error {
    readonly reason: "not-dedicated" | "paused" | "no-processes";

    constructor(reason: "not-dedicated" | "paused" | "no-processes", message: string) {
        super(message);
        this.name = "ClusterProcessesUnavailableError";
        this.reason = reason;
    }
}

const PAGE_SIZE = 500;
const NODE_SUFFIX = /-(shard|config|mongos)-\d+-\d+$/;

function splitHost(host: string): { label: string; domain: string } {
    const dot = host.indexOf(".");
    return dot === -1 ? { label: host, domain: "" } : { label: host.slice(0, dot), domain: host.slice(dot + 1) };
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildMatchers(processIds: string[]): { pattern: RegExp; domain: string }[] {
    const seen = new Set<string>();
    const matchers: { pattern: RegExp; domain: string }[] = [];
    for (const processId of processIds) {
        const host = processId.replace(/:\d+$/, "");
        const { label, domain } = splitHost(host);
        const base = label.replace(NODE_SUFFIX, "");
        const key = `${base}.${domain}`;
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        matchers.push({ pattern: new RegExp(`^${escapeRegExp(base)}-(shard|config|mongos)-\\d+-\\d+$`), domain });
    }
    return matchers;
}

export async function listClusterProcesses({
    apiClient,
    projectId,
    clusterName,
    request,
}: {
    apiClient: ApiClient;
    projectId: string;
    clusterName: string;
    request?: ToolRequest<IAtlasConfig>;
}): Promise<AtlasProcess[]> {
    const cluster = await inspectCluster({ apiClient, projectId, clusterName, request });
    if (cluster.instanceType !== "DEDICATED") {
        throw new ClusterProcessesUnavailableError(
            "not-dedicated",
            `Cluster "${clusterName}" is a ${cluster.instanceType} cluster. Process-level metrics and logs are only available for dedicated clusters (M10 and above).`
        );
    }
    if (cluster.paused) {
        throw new ClusterProcessesUnavailableError(
            "paused",
            `Cluster "${clusterName}" is paused. Resume it to access process-level metrics and logs.`
        );
    }

    const matchers = buildMatchers(cluster.processIds ?? []);
    const matched: AtlasProcess[] = [];
    let pageNum = 1;
    let fetched = 0;
    for (;;) {
        const page = await apiClient.listGroupProcesses(
            { params: { path: { groupId: projectId }, query: { itemsPerPage: PAGE_SIZE, pageNum } } },
            request
        );
        const results = page.results ?? [];
        fetched += results.length;
        for (const process of results) {
            const { label, domain } = splitHost(process.userAlias ?? process.hostname ?? "");
            if (matchers.some((m) => m.domain === domain && m.pattern.test(label))) {
                matched.push({
                    id: process.id ?? `${process.hostname}:${process.port}`,
                    hostname: process.hostname ?? "",
                    userAlias: process.userAlias,
                    port: process.port ?? 0,
                    typeName: process.typeName ?? "",
                    replicaSetName: process.replicaSetName,
                    shardName: process.shardName,
                    version: process.version,
                });
            }
        }
        const done =
            results.length === 0 ||
            (page.totalCount !== undefined ? fetched >= page.totalCount : results.length < PAGE_SIZE);
        if (done) {
            break;
        }
        pageNum++;
    }

    if (matched.length === 0) {
        throw new ClusterProcessesUnavailableError(
            "no-processes",
            `No processes were found for cluster "${clusterName}".`
        );
    }
    return matched;
}

export function isPrimaryProcess(process: AtlasProcess): boolean {
    return process.typeName === "REPLICA_PRIMARY" || process.typeName === "SHARD_PRIMARY";
}

export function pickDefaultProcess(processes: AtlasProcess[]): AtlasProcess {
    const chosen =
        processes.find(isPrimaryProcess) ?? processes.find((p) => p.typeName === "SHARD_MONGOS") ?? processes[0];
    if (!chosen) {
        throw new Error("No processes available to choose from.");
    }
    return chosen;
}

export function resolveProcess(processes: AtlasProcess[], hostOrId: string): AtlasProcess | undefined {
    return processes.find(
        (p) =>
            p.id === hostOrId ||
            p.hostname === hostOrId ||
            p.userAlias === hostOrId ||
            (p.userAlias !== undefined && `${p.userAlias}:${p.port}` === hostOrId)
    );
}
