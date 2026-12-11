import { describe, it, expect, vi, beforeEach } from "vitest";
import type { IAtlasConfig } from "../../atlasTool.js";
import { ListProcessesTool } from "./listProcesses.js";
import type { AtlasTelemetry } from "@mongodb-js/mcp-atlas-telemetry";
import type { CompositeLogger } from "@mongodb-js/mcp-core";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { UIRegistry } from "@mongodb-js/mcp-ui";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";

import type { AtlasToolServer } from "../../atlasTool.js";

describe("ListProcessesTool", () => {
    let mockApiClient: Record<string, ReturnType<typeof vi.fn>>;
    let tool: ListProcessesTool;

    const primary = {
        id: "ac-prod-shard-00-00.ab1cd.mongodb.net:27017",
        hostname: "ac-prod-shard-00-00.ab1cd.mongodb.net",
        userAlias: "prod-shard-00-00.ab1cd.mongodb.net",
        port: 27017,
        typeName: "REPLICA_PRIMARY",
        version: "8.0.4",
    };
    const secondary = {
        id: "ac-prod-shard-00-01.ab1cd.mongodb.net:27017",
        hostname: "ac-prod-shard-00-01.ab1cd.mongodb.net",
        userAlias: "prod-shard-00-01.ab1cd.mongodb.net",
        port: 27017,
        typeName: "REPLICA_SECONDARY",
        version: "8.0.4",
    };

    beforeEach(() => {
        mockApiClient = {
            getCluster: vi.fn().mockResolvedValue({
                name: "prod",
                paused: false,
                connectionStrings: {
                    standard:
                        "mongodb://prod-shard-00-00.ab1cd.mongodb.net:27017,prod-shard-00-01.ab1cd.mongodb.net:27017",
                },
                replicationSpecs: [
                    { regionConfigs: [{ providerName: "AWS", electableSpecs: { instanceSize: "M10" } }] },
                ],
            }),
            getFlexCluster: vi.fn().mockRejectedValue(new Error("not found")),
            listGroupProcesses: vi.fn().mockResolvedValue({ results: [primary, secondary], totalCount: 2 }),
            listProcessDisks: vi.fn().mockResolvedValue({ results: [{ partitionName: "data" }], totalCount: 1 }),
            listDatabases: vi.fn().mockResolvedValue({ results: [{ databaseName: "app" }], totalCount: 1 }),
        };

        const mockLogger = {
            info: vi.fn(),
            debug: vi.fn(),
            warning: vi.fn(),
            error: vi.fn(),
        } as unknown as CompositeLogger;

        const mockSession = {
            logger: mockLogger,
            apiClient: mockApiClient as unknown as ApiClient,
            config: {
                confirmationRequiredTools: [],
                previewFeatures: [],
                disabledTools: [],
                apiClientId: "test-id",
                apiClientSecret: "test-secret",
                atlasTemporaryDatabaseUserLifetimeMs: 3600000,
            } as unknown as IAtlasConfig,
        } as unknown as AtlasToolServer;

        const server: AtlasToolServer = {
            ...mockSession,
            telemetry: {
                isTelemetryEnabled: () => true,
                emitEvents: vi.fn(),
            } as unknown as AtlasTelemetry,
            elicitation: createMockElicitation(),
            metrics: new MockMetrics(),
            uiRegistry: new UIRegistry(),
        };

        tool = new ListProcessesTool({ server });
    });

    const baseArgs = { projectId: "proj1", clusterName: "prod", includeDetails: false };
    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    const exec = (args: Record<string, unknown>) =>
        tool["execute"](args as never, { request: { signal: new AbortController().signal } });
    const textOf = (result: { content: unknown[] }): string =>
        result.content.map((c) => (c as { text: string }).text).join("\n");

    it("lists processes with roles", async () => {
        const result = await exec(baseArgs);

        const text = textOf(result);
        expect(text).toContain("Found 2 processes");
        expect(text).toContain(`${primary.id} (${primary.userAlias}) REPLICA_PRIMARY 8.0.4`);
        expect(text).toContain(`${secondary.id} (${secondary.userAlias}) REPLICA_SECONDARY 8.0.4`);
        expect(result.structuredContent?.processes.map((p) => p.typeName)).toEqual([
            "REPLICA_PRIMARY",
            "REPLICA_SECONDARY",
        ]);
    });

    it("fetches every page of database names", async () => {
        const firstPage = Array.from({ length: 500 }, (_, i) => ({ databaseName: `db${i}` }));
        mockApiClient.listDatabases!.mockImplementation((options: { params: { query: { pageNum: number } } }) =>
            options.params.query.pageNum === 1
                ? { results: firstPage, totalCount: 501 }
                : { results: [{ databaseName: "db500" }], totalCount: 501 }
        );

        const result = await exec({ ...baseArgs, includeDetails: true });

        expect(result.structuredContent?.processes[0]?.databaseNames).toHaveLength(501);
        expect(result.structuredContent?.processes[0]?.databaseNames?.at(-1)).toBe("db500");
    });

    it("includes the unavailability message in structured content", async () => {
        mockApiClient.getCluster!.mockResolvedValue({
            name: "prod",
            paused: true,
            connectionStrings: { standard: "mongodb://prod-shard-00-00.ab1cd.mongodb.net:27017" },
            replicationSpecs: [{ regionConfigs: [{ providerName: "AWS", electableSpecs: { instanceSize: "M10" } }] }],
        });

        const result = await exec(baseArgs);

        expect(result.structuredContent?.processes).toEqual([]);
        expect(result.structuredContent?.message).toContain("paused");
    });

    it("includes partition and database names when includeDetails is true", async () => {
        const result = await exec({ ...baseArgs, includeDetails: true });

        expect(mockApiClient.listProcessDisks).toHaveBeenCalledTimes(2);
        expect(mockApiClient.listDatabases).toHaveBeenCalledTimes(2);
        for (const process of [primary, secondary]) {
            for (const method of ["listProcessDisks", "listDatabases"]) {
                expect(mockApiClient[method]).toHaveBeenCalledWith(
                    {
                        params: {
                            path: { groupId: "proj1", processId: process.id },
                            query: { itemsPerPage: 500, pageNum: 1 },
                        },
                        signal: expect.any(AbortSignal) as AbortSignal,
                    },
                    expect.anything()
                );
            }
        }
        expect(result.structuredContent?.processes[0]).toMatchObject({
            partitionNames: ["data"],
            databaseNames: ["app"],
        });
        expect(textOf(result)).toContain("app");
    });

    describe("includeDetails fan-out", () => {
        const manyProcesses = Array.from({ length: 8 }, (_, i) => ({
            id: `ac-prod-shard-00-0${i}.ab1cd.mongodb.net:27017`,
            hostname: `ac-prod-shard-00-0${i}.ab1cd.mongodb.net`,
            userAlias: `prod-shard-00-0${i}.ab1cd.mongodb.net`,
            port: 27017,
            typeName: i === 0 ? "REPLICA_PRIMARY" : "REPLICA_SECONDARY",
            version: "8.0.4",
        }));

        it("makes no more than 5 concurrent detail calls", async () => {
            mockApiClient.listGroupProcesses!.mockResolvedValue({
                results: manyProcesses,
                totalCount: manyProcesses.length,
            });
            let inFlight = 0;
            let maxInFlight = 0;
            const tracked = (): Promise<{ results: unknown[] }> => {
                inFlight++;
                maxInFlight = Math.max(maxInFlight, inFlight);
                return new Promise((resolve) =>
                    setTimeout(() => {
                        inFlight--;
                        resolve({ results: [] });
                    }, 5)
                );
            };
            mockApiClient.listProcessDisks = vi.fn(tracked);
            mockApiClient.listDatabases = vi.fn(tracked);

            const result = await exec({ ...baseArgs, includeDetails: true });

            expect(mockApiClient.listProcessDisks).toHaveBeenCalledTimes(8);
            expect(maxInFlight).toBeGreaterThan(0);
            expect(maxInFlight).toBeLessThanOrEqual(5);
            expect(result.structuredContent?.processes).toHaveLength(8);
        });

        it("returns the other processes when one process's details fail and notes it", async () => {
            mockApiClient.listDatabases = vi.fn((options: { params: { path: { processId: string } } }) =>
                options.params.path.processId === secondary.id
                    ? Promise.reject(new Error("boom"))
                    : Promise.resolve({ results: [{ databaseName: "app" }] })
            );

            const result = await exec({ ...baseArgs, includeDetails: true });

            const [first, second] = result.structuredContent.processes;
            expect(first).toMatchObject({ partitionNames: ["data"], databaseNames: ["app"] });
            expect(second).not.toHaveProperty("partitionNames");
            expect(second).not.toHaveProperty("databaseNames");
            expect(result.isError).toBeUndefined();
            expect(textOf(result)).toContain(secondary.id);
            expect(textOf(result)).toContain("could not be fetched");
            expect(result.structuredContent?.message).toContain(secondary.id);
        });

        it("skips detail calls for mongos processes", async () => {
            const mongos = {
                id: "ac-prod-mongos-00-00.ab1cd.mongodb.net:27016",
                hostname: "ac-prod-mongos-00-00.ab1cd.mongodb.net",
                userAlias: "prod-mongos-00-00.ab1cd.mongodb.net",
                port: 27016,
                typeName: "SHARD_MONGOS",
            };
            mockApiClient.listGroupProcesses!.mockResolvedValue({ results: [primary, mongos], totalCount: 2 });

            const result = await exec({ ...baseArgs, includeDetails: true });

            expect(mockApiClient.listProcessDisks).toHaveBeenCalledTimes(1);
            expect(mockApiClient.listDatabases).toHaveBeenCalledTimes(1);
            expect(result.structuredContent.processes[1]).not.toHaveProperty("partitionNames");
            expect(result.structuredContent?.message).toBeUndefined();
        });
    });

    it("does not call detail endpoints by default", async () => {
        const result = await exec(baseArgs);

        expect(mockApiClient.listProcessDisks).not.toHaveBeenCalled();
        expect(mockApiClient.listDatabases).not.toHaveBeenCalled();
        expect(result.structuredContent?.processes[0]).not.toHaveProperty("partitionNames");
    });

    it("returns a non-error explanation for a FLEX cluster", async () => {
        mockApiClient.getCluster!.mockRejectedValue(new Error("not found"));
        mockApiClient.getFlexCluster!.mockResolvedValue({
            name: "prod",
            connectionStrings: { standard: "mongodb://prod-shard-00-00.ab1cd.mongodb.net:27017" },
        });

        const result = await exec(baseArgs);

        expect(result.isError).toBeUndefined();
        expect(textOf(result)).toContain("dedicated");
        expect(mockApiClient.listGroupProcesses).not.toHaveBeenCalled();
    });

    it("returns a non-error explanation for a paused cluster", async () => {
        mockApiClient.getCluster!.mockResolvedValue({
            name: "prod",
            paused: true,
            connectionStrings: { standard: "mongodb://prod-shard-00-00.ab1cd.mongodb.net:27017" },
            replicationSpecs: [{ regionConfigs: [{ providerName: "AWS", electableSpecs: { instanceSize: "M10" } }] }],
        });

        const result = await exec(baseArgs);

        expect(result.isError).toBeUndefined();
        expect(textOf(result)).toContain("paused");
    });
});
