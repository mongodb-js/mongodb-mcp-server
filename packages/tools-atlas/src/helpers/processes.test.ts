import { describe, it, expect, vi } from "vitest";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import {
    ClusterProcessesUnavailableError,
    listClusterProcesses,
    pickDefaultProcess,
    resolveProcess,
} from "./processes.js";
import type { AtlasProcess } from "./processes.js";

type ProcessFixture = { id: string; hostname: string; userAlias?: string; port: number; typeName: string };

function process(userAlias: string, port: number, typeName: string): ProcessFixture {
    const hostname = `ac-${userAlias.split(".")[0]}.${userAlias.split(".").slice(1).join(".")}`;
    return { id: `${hostname}:${port}`, hostname, userAlias, port, typeName };
}

function createApiClient({
    connectionString,
    processes,
    instanceSize = "M10",
    paused = false,
}: {
    connectionString: string;
    processes: ProcessFixture[];
    instanceSize?: string;
    paused?: boolean;
}): { apiClient: ApiClient; getCluster: ReturnType<typeof vi.fn>; listGroupProcesses: ReturnType<typeof vi.fn> } {
    const getCluster = vi.fn().mockResolvedValue({
        name: "prod",
        paused,
        connectionStrings: { standard: connectionString },
        replicationSpecs: [{ regionConfigs: [{ providerName: "AWS", electableSpecs: { instanceSize } }] }],
    });
    const listGroupProcesses = vi.fn().mockResolvedValue({ results: processes, totalCount: processes.length });
    const apiClient = {
        getCluster,
        getFlexCluster: vi.fn().mockRejectedValue(new Error("not found")),
        listGroupProcesses,
        logger: { error: vi.fn() },
    } as unknown as ApiClient;
    return { apiClient, getCluster, listGroupProcesses };
}

describe("listClusterProcesses", () => {
    it("returns only processes belonging to the named cluster", async () => {
        const { apiClient } = createApiClient({
            connectionString:
                "mongodb://prod-shard-00-00.ab1cd.mongodb.net:27017,prod-shard-00-01.ab1cd.mongodb.net:27017",
            processes: [
                process("prod-shard-00-00.ab1cd.mongodb.net", 27017, "REPLICA_PRIMARY"),
                process("prod-shard-00-01.ab1cd.mongodb.net", 27017, "REPLICA_SECONDARY"),
                process("prod-analytics-shard-00-00.ab1cd.mongodb.net", 27017, "REPLICA_SECONDARY"),
            ],
        });

        const result = await listClusterProcesses({ apiClient, projectId: "p1", clusterName: "prod" });

        expect(result).toHaveLength(2);
        expect(result.map((p) => p.id)).toEqual([
            "ac-prod-shard-00-00.ab1cd.mongodb.net:27017",
            "ac-prod-shard-00-01.ab1cd.mongodb.net:27017",
        ]);
    });

    it("does not pick up processes of a cluster whose name extends this cluster's name", async () => {
        const { apiClient } = createApiClient({
            connectionString: "mongodb://my-shard-00-00.ab1cd.mongodb.net:27017",
            processes: [
                process("my-shard-00-00.ab1cd.mongodb.net", 27017, "REPLICA_PRIMARY"),
                process("my-shard-x-shard-00-00.ab1cd.mongodb.net", 27017, "REPLICA_PRIMARY"),
            ],
        });

        const result = await listClusterProcesses({ apiClient, projectId: "p1", clusterName: "my" });

        expect(result.map((p) => p.userAlias)).toEqual(["my-shard-00-00.ab1cd.mongodb.net"]);
    });

    it("matches legacy hostnames that carry the project suffix in the node label", async () => {
        const { apiClient } = createApiClient({
            connectionString:
                "mongodb://foo-shard-00-00-ab123.mongodb.net:27017,foo-shard-00-01-ab123.mongodb.net:27017",
            processes: [
                { ...process("foo-shard-00-00-ab123.mongodb.net", 27017, "REPLICA_PRIMARY") },
                { ...process("foo-shard-00-01-ab123.mongodb.net", 27017, "REPLICA_SECONDARY") },
                { ...process("foo-shard-00-00-zz999.mongodb.net", 27017, "REPLICA_PRIMARY") },
            ],
        });

        const result = await listClusterProcesses({ apiClient, projectId: "p1", clusterName: "foo" });

        expect(result.map((p) => p.userAlias)).toEqual([
            "foo-shard-00-00-ab123.mongodb.net",
            "foo-shard-00-01-ab123.mongodb.net",
        ]);
    });

    it("matches private endpoint hostnames to the public process aliases", async () => {
        const { apiClient } = createApiClient({
            connectionString: "mongodb://foo-shard-00-00-pri.ab123.mongodb.net:27017",
            processes: [
                process("foo-shard-00-00.ab123.mongodb.net", 27017, "REPLICA_PRIMARY"),
                process("foo-shard-00-01.ab123.mongodb.net", 27017, "REPLICA_SECONDARY"),
            ],
        });

        const result = await listClusterProcesses({ apiClient, projectId: "p1", clusterName: "foo" });

        expect(result).toHaveLength(2);
    });

    it("forwards the request's abort signal to each page request", async () => {
        const { apiClient, listGroupProcesses } = createApiClient({
            connectionString: "mongodb://prod-shard-00-00.ab1cd.mongodb.net:27017",
            processes: [process("prod-shard-00-00.ab1cd.mongodb.net", 27017, "REPLICA_PRIMARY")],
        });
        const controller = new AbortController();

        await listClusterProcesses({
            apiClient,
            projectId: "p1",
            clusterName: "prod",
            request: { signal: controller.signal },
        });

        const options = listGroupProcesses.mock.calls[0]![0] as { signal?: AbortSignal };
        expect(options.signal).toBe(controller.signal);
    });

    it("includes config servers and shards of a sharded cluster", async () => {
        const { apiClient } = createApiClient({
            connectionString: "mongodb://prod-mongos-00-00.ab1cd.mongodb.net:27016",
            processes: [
                process("prod-shard-00-00.ab1cd.mongodb.net", 27017, "SHARD_PRIMARY"),
                process("prod-config-00-00.ab1cd.mongodb.net", 27017, "SHARD_CONFIG_PRIMARY"),
                process("prod-mongos-00-00.ab1cd.mongodb.net", 27016, "SHARD_MONGOS"),
            ],
        });

        const result = await listClusterProcesses({ apiClient, projectId: "p1", clusterName: "prod" });

        expect(result).toHaveLength(3);
    });

    it("pages through all processes", async () => {
        const { apiClient, listGroupProcesses } = createApiClient({
            connectionString: "mongodb://prod-shard-00-00.ab1cd.mongodb.net:27017",
            processes: [],
        });
        listGroupProcesses
            .mockResolvedValueOnce({
                results: [process("other-shard-00-00.ab1cd.mongodb.net", 27017, "REPLICA_PRIMARY")],
                totalCount: 2,
            })
            .mockResolvedValueOnce({
                results: [process("prod-shard-00-00.ab1cd.mongodb.net", 27017, "REPLICA_PRIMARY")],
                totalCount: 2,
            });

        const result = await listClusterProcesses({ apiClient, projectId: "p1", clusterName: "prod" });

        expect(result).toHaveLength(1);
        expect(listGroupProcesses).toHaveBeenCalledTimes(2);
        expect(listGroupProcesses).toHaveBeenCalledWith(
            expect.objectContaining({
                params: expect.objectContaining({ query: { itemsPerPage: 500, pageNum: 1 } }) as unknown,
            }),
            undefined
        );
    });

    it.each(["M0", "FLEX"])("throws not-dedicated for non-dedicated clusters (%s)", async (kind) => {
        const { apiClient, listGroupProcesses } = createApiClient({
            connectionString: "mongodb://prod-shard-00-00.ab1cd.mongodb.net:27017",
            processes: [],
            instanceSize: kind === "FLEX" ? "M10" : kind,
        });
        if (kind === "FLEX") {
            (apiClient.getCluster as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("nope"));
            (apiClient.getFlexCluster as ReturnType<typeof vi.fn>).mockResolvedValue({
                name: "prod",
                connectionStrings: { standard: "mongodb://prod-shard-00-00.ab1cd.mongodb.net:27017" },
            });
        }

        await expect(listClusterProcesses({ apiClient, projectId: "p1", clusterName: "prod" })).rejects.toMatchObject({
            name: "ClusterProcessesUnavailableError",
            reason: "not-dedicated",
        });
        expect(listGroupProcesses).not.toHaveBeenCalled();
    });

    it("throws paused for paused clusters", async () => {
        const { apiClient } = createApiClient({
            connectionString: "mongodb://prod-shard-00-00.ab1cd.mongodb.net:27017",
            processes: [],
            paused: true,
        });

        const error = await listClusterProcesses({ apiClient, projectId: "p1", clusterName: "prod" }).catch(
            (e: unknown) => e
        );

        expect(error).toBeInstanceOf(ClusterProcessesUnavailableError);
        expect((error as ClusterProcessesUnavailableError).reason).toBe("paused");
    });

    it("throws no-processes when nothing matches", async () => {
        const { apiClient } = createApiClient({
            connectionString: "mongodb://prod-shard-00-00.ab1cd.mongodb.net:27017",
            processes: [process("other-shard-00-00.ab1cd.mongodb.net", 27017, "REPLICA_PRIMARY")],
        });

        await expect(listClusterProcesses({ apiClient, projectId: "p1", clusterName: "prod" })).rejects.toMatchObject({
            reason: "no-processes",
        });
    });
});

describe("pickDefaultProcess", () => {
    const make = (id: string, typeName: string): AtlasProcess => ({ id, hostname: id, port: 27017, typeName });

    it("picks a SHARD_PRIMARY over a mongos on a sharded cluster", () => {
        const mongos = make("m", "SHARD_MONGOS");
        const config = make("c", "SHARD_CONFIG_PRIMARY");
        const shardPrimary = make("s", "SHARD_PRIMARY");

        expect(pickDefaultProcess([mongos, config, shardPrimary])).toBe(shardPrimary);
    });

    it("prefers REPLICA_PRIMARY, then SHARD_MONGOS, then the first process", () => {
        const secondary = make("a", "REPLICA_SECONDARY");
        const mongos = make("b", "SHARD_MONGOS");
        const primary = make("c", "REPLICA_PRIMARY");

        expect(pickDefaultProcess([secondary, mongos, primary])).toBe(primary);
        expect(pickDefaultProcess([secondary, mongos])).toBe(mongos);
        expect(pickDefaultProcess([secondary, make("d", "REPLICA_SECONDARY")])).toBe(secondary);
    });

    it("skips mongos processes when excludeMongos is set", () => {
        const mongos = make("m", "SHARD_MONGOS");
        const config = make("c", "SHARD_CONFIG_SECONDARY");
        const shardSecondary = make("s", "SHARD_SECONDARY");

        expect(pickDefaultProcess([mongos, shardSecondary, config], { excludeMongos: true })).toBe(shardSecondary);
        expect(() => pickDefaultProcess([mongos], { excludeMongos: true })).toThrow();
    });
});

describe("resolveProcess", () => {
    const processes: AtlasProcess[] = [
        {
            id: "ac-prod-shard-00-00.ab1cd.mongodb.net:27017",
            hostname: "ac-prod-shard-00-00.ab1cd.mongodb.net",
            userAlias: "prod-shard-00-00.ab1cd.mongodb.net",
            port: 27017,
            typeName: "REPLICA_PRIMARY",
        },
        {
            id: "ac-prod-shard-00-01.ab1cd.mongodb.net:27017",
            hostname: "ac-prod-shard-00-01.ab1cd.mongodb.net",
            userAlias: "prod-shard-00-01.ab1cd.mongodb.net",
            port: 27017,
            typeName: "REPLICA_SECONDARY",
        },
    ];

    it.each([
        ["id", "ac-prod-shard-00-01.ab1cd.mongodb.net:27017"],
        ["hostname", "ac-prod-shard-00-01.ab1cd.mongodb.net"],
        ["userAlias", "prod-shard-00-01.ab1cd.mongodb.net"],
        ["userAlias:port", "prod-shard-00-01.ab1cd.mongodb.net:27017"],
    ])("matches on %s", (_form, value) => {
        expect(resolveProcess(processes, value)).toBe(processes[1]);
    });

    it("returns undefined for an unknown host", () => {
        expect(resolveProcess(processes, "other.example.com")).toBeUndefined();
    });
});
