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
// Node labels look like `<cluster>-shard-00-01`, optionally followed by a legacy project suffix
// (`<cluster>-shard-00-01-ab123.mongodb.net`) or a private endpoint marker (`<cluster>-shard-00-01-pri`).
const NODE_LABEL = /^(.+?)-(?:shard|config|mongos)-\d+-\d+((?:-[a-z0-9]+)?)$/i;
const PRIVATE_ENDPOINT_SUFFIX = /-pri$/i;

type HostMatcher = { base: string; suffix: string; domain: string };

function splitHost(host: string): { label: string; domain: string } {
    const dot = host.indexOf(".");
    return dot === -1 ? { label: host, domain: "" } : { label: host.slice(0, dot), domain: host.slice(dot + 1) };
}

function parseNodeHost(host: string): HostMatcher | undefined {
    const { label, domain } = splitHost(host.replace(/:\d+$/, ""));
    const match = NODE_LABEL.exec(label.replace(PRIVATE_ENDPOINT_SUFFIX, ""));
    if (!match) {
        return undefined;
    }
    const [, base = "", suffix = ""] = match;
    return { base: base.toLowerCase(), suffix: suffix.toLowerCase(), domain: domain.toLowerCase() };
}

function buildMatchers(processIds: string[]): HostMatcher[] {
    const matchers = new Map<string, HostMatcher>();
    for (const processId of processIds) {
        const parsed = parseNodeHost(processId);
        if (parsed) {
            matchers.set(`${parsed.base}|${parsed.suffix}|${parsed.domain}`, parsed);
        }
    }
    return [...matchers.values()];
}

function belongsToCluster(host: string | undefined, matchers: HostMatcher[]): boolean {
    const parsed = host ? parseNodeHost(host) : undefined;
    return (
        parsed !== undefined &&
        matchers.some((m) => m.base === parsed.base && m.suffix === parsed.suffix && m.domain === parsed.domain)
    );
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
            {
                params: { path: { groupId: projectId }, query: { itemsPerPage: PAGE_SIZE, pageNum } },
                signal: request?.signal,
            },
            request
        );
        const results = page.results ?? [];
        fetched += results.length;
        for (const process of results) {
            if (belongsToCluster(process.userAlias, matchers) || belongsToCluster(process.hostname, matchers)) {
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

export function pickDefaultProcess(
    processes: AtlasProcess[],
    { excludeMongos = false }: { excludeMongos?: boolean } = {}
): AtlasProcess {
    const candidates = excludeMongos ? processes.filter((p) => p.typeName !== "SHARD_MONGOS") : processes;
    const chosen =
        candidates.find(isPrimaryProcess) ??
        (excludeMongos ? undefined : candidates.find((p) => p.typeName === "SHARD_MONGOS")) ??
        candidates[0];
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
