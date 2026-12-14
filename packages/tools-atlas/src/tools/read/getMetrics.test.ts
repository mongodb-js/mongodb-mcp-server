import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { IAtlasConfig, AtlasToolServer } from "../../atlasTool.js";
import { z } from "zod";
import { GetMetricsArgs, GetMetricsTool } from "./getMetrics.js";
import type { AtlasTelemetry } from "@mongodb-js/mcp-atlas-telemetry";
import type { Elicitation, CompositeLogger } from "@mongodb-js/mcp-core";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { UIRegistry } from "@mongodb-js/mcp-ui";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";

const PRIMARY_ID = "ac-prod-shard-00-00.ab1cd.mongodb.net:27017";
const SECONDARY_ID = "ac-prod-shard-00-01.ab1cd.mongodb.net:27017";

function processFixture(id: string, typeName: string): Record<string, unknown> {
    const hostname = id.replace(/:\d+$/, "");
    return { id, hostname, userAlias: hostname.replace(/^ac-/, ""), port: 27017, typeName };
}

function measurement(name: string, values: number[]): Record<string, unknown> {
    return {
        name,
        units: "SCALAR",
        dataPoints: values.map((value, i) => ({ timestamp: `2026-01-01T00:0${i}:00Z`, value })),
    };
}

describe("GetMetricsTool", () => {
    let mockApiClient: Record<string, ReturnType<typeof vi.fn>>;
    let tool: GetMetricsTool;

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));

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
            listGroupProcesses: vi.fn().mockResolvedValue({
                results: [
                    processFixture(SECONDARY_ID, "REPLICA_SECONDARY"),
                    processFixture(PRIMARY_ID, "REPLICA_PRIMARY"),
                ],
                totalCount: 2,
            }),
            getProcessMeasurements: vi
                .fn()
                .mockResolvedValue({ measurements: [measurement("CONNECTIONS", [10, 30, 20])] }),
            getProcessDiskMeasurements: vi.fn().mockResolvedValue({ measurements: [] }),
            getDatabaseMeasurements: vi.fn().mockResolvedValue({ measurements: [] }),
            listCollStatMeasurements: vi.fn().mockResolvedValue({ measurements: [] }),
            getIndexMeasurements: vi.fn().mockResolvedValue({ indexStatsMeasurements: [] }),
        };

        const mockLogger = {
            info: vi.fn(),
            debug: vi.fn(),
            warning: vi.fn(),
            error: vi.fn(),
        } as unknown as CompositeLogger;

        const server: AtlasToolServer = {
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
            telemetry: {
                isTelemetryEnabled: () => true,
                emitEvents: vi.fn(),
            } as unknown as AtlasTelemetry,
            elicitation: createMockElicitation() as unknown as Elicitation,
            metrics: new MockMetrics(),
            uiRegistry: new UIRegistry(),
        } as unknown as AtlasToolServer;

        tool = new GetMetricsTool({ server });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    const baseArgs = { projectId: "proj1", clusterName: "prod", scope: "process" as const, includeSeries: false };
    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    const exec = (args: Record<string, unknown>) =>
        tool["execute"]({ ...baseArgs, ...args } as never, {
            request: { signal: new AbortController().signal },
        });
    const textOf = (result: { content: { type: string; text?: string }[] }): string =>
        result.content.map((c) => c.text ?? "").join("\n");

    it("defaults to the primary process and default process metrics", async () => {
        const result = await exec({});

        expect(result.isError).toBeUndefined();
        expect(mockApiClient.getProcessMeasurements).toHaveBeenCalledWith(
            {
                params: {
                    path: { groupId: "proj1", processId: PRIMARY_ID },
                    query: {
                        m: [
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
                        granularity: "PT1M",
                        start: "2026-01-01T11:00:00.000Z",
                        end: "2026-01-01T12:00:00.000Z",
                    },
                },
            },
            expect.anything()
        );
        expect(result.structuredContent.processId).toBe(PRIMARY_ID);
        expect(result.structuredContent.window).toEqual({
            start: "2026-01-01T11:00:00.000Z",
            end: "2026-01-01T12:00:00.000Z",
            granularity: "PT1M",
        });
        const text = textOf(result);
        expect(text).toContain("<untrusted-user-data-");
        expect(text).toContain("| CONNECTIONS | SCALAR | 20 | 10 | 30 | 20 |");
    });

    describe("routes each scope to its endpoint", () => {
        const time = {
            granularity: "PT1M",
            start: "2026-01-01T11:00:00.000Z",
            end: "2026-01-01T12:00:00.000Z",
        };

        it("disk", async () => {
            await exec({ scope: "disk", partitionName: "data" });
            expect(mockApiClient.getProcessDiskMeasurements).toHaveBeenCalledWith(
                {
                    params: {
                        path: { groupId: "proj1", processId: PRIMARY_ID, partitionName: "data" },
                        query: {
                            m: [
                                "DISK_PARTITION_IOPS_TOTAL",
                                "DISK_PARTITION_LATENCY_READ",
                                "DISK_PARTITION_LATENCY_WRITE",
                                "DISK_PARTITION_SPACE_PERCENT_USED",
                            ],
                            ...time,
                        },
                    },
                },
                expect.anything()
            );
        });

        it("database", async () => {
            await exec({ scope: "database", databaseName: "app", metrics: ["DATABASE_DATA_SIZE"] });
            expect(mockApiClient.getDatabaseMeasurements).toHaveBeenCalledWith(
                {
                    params: {
                        path: { groupId: "proj1", processId: PRIMARY_ID, databaseName: "app" },
                        query: { m: ["DATABASE_DATA_SIZE"], ...time },
                    },
                },
                expect.anything()
            );
        });

        it("collection", async () => {
            await exec({ scope: "collection", databaseName: "app", collectionName: "users" });
            const call = mockApiClient.listCollStatMeasurements!.mock.calls[0]![0] as {
                params: { path: unknown; query: { start: string; end: string } };
            };
            expect(call.params.path).toEqual({
                groupId: "proj1",
                clusterName: "prod",
                clusterView: "PRIMARY",
                databaseName: "app",
                collectionName: "users",
            });
            expect(call.params.query.start).toBe(time.start);
            expect(call.params.query.end).toBe(time.end);
        });

        it("searchIndex", async () => {
            await exec({
                scope: "searchIndex",
                databaseName: "app",
                collectionName: "users",
                indexName: "default",
                processId: SECONDARY_ID,
            });
            expect(mockApiClient.getIndexMeasurements).toHaveBeenCalledWith(
                {
                    params: {
                        path: {
                            groupId: "proj1",
                            processId: SECONDARY_ID,
                            databaseName: "app",
                            collectionName: "users",
                            indexName: "default",
                        },
                        query: {
                            metrics: [
                                "INDEX_SIZE_ON_DISK",
                                "NUMBER_OF_ERROR_QUERIES",
                                "NUMBER_OF_SUCCESS_QUERIES",
                                "TOTAL_NUMBER_OF_QUERIES",
                                "REPLICATION_LAG",
                            ],
                            ...time,
                        },
                    },
                },
                expect.anything()
            );
        });
    });

    it("returns a validation error naming the missing argument", async () => {
        const result = await exec({ scope: "disk" });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("partitionName");
        expect(mockApiClient.getCluster).not.toHaveBeenCalled();
        expect(mockApiClient.getProcessDiskMeasurements).not.toHaveBeenCalled();
    });

    it("rejects a processId that is not part of the cluster", async () => {
        const result = await exec({ processId: "other-host:27017" });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain(PRIMARY_ID);
        expect(textOf(result)).toContain(SECONDARY_ID);
        expect(mockApiClient.getProcessMeasurements).not.toHaveBeenCalled();
    });

    it("omits series unless includeSeries is true", async () => {
        const without = await exec({});
        expect(without.structuredContent.metrics[0]?.series).toBeUndefined();

        const withSeries = await exec({ includeSeries: true });
        expect(withSeries.structuredContent.metrics[0]?.series).toHaveLength(3);
    });

    it("includes the series in the text content only when includeSeries is true", async () => {
        const without = await exec({});
        expect(textOf(without)).not.toContain("Series:");

        const withSeries = await exec({ includeSeries: true });
        const series = withSeries.structuredContent.metrics[0]?.series ?? [];
        expect(textOf(withSeries)).toContain("Series:");
        expect(textOf(withSeries)).toContain(JSON.stringify(series));
    });

    it("explains when the cluster is not dedicated", async () => {
        mockApiClient.getCluster!.mockResolvedValue({
            name: "prod",
            paused: false,
            connectionStrings: { standard: "mongodb://prod-shard-00-00.ab1cd.mongodb.net:27017" },
            replicationSpecs: [{ regionConfigs: [{ providerName: "TENANT", electableSpecs: { instanceSize: "M0" } }] }],
        });

        const result = await exec({});

        expect(result.isError).toBeUndefined();
        expect(textOf(result)).toContain("dedicated");
        expect(mockApiClient.getProcessMeasurements).not.toHaveBeenCalled();
    });

    it("surfaces resolveTimeWindow validation errors as tool errors", async () => {
        const result = await exec({ period: "PT1H", start: "2026-01-01T00:00:00Z" });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("period");
        expect(mockApiClient.getCluster).not.toHaveBeenCalled();
        expect(mockApiClient.getProcessMeasurements).not.toHaveBeenCalled();
    });

    describe("sharded clusters", () => {
        const MONGOS_ID = "ac-prod-mongos-00-00.ab1cd.mongodb.net:27016";
        const SHARD_PRIMARY_ID = "ac-prod-shard-00-00.ab1cd.mongodb.net:27017";

        beforeEach(() => {
            mockApiClient.listGroupProcesses!.mockResolvedValue({
                results: [
                    processFixture(MONGOS_ID, "SHARD_MONGOS"),
                    processFixture(SHARD_PRIMARY_ID, "SHARD_PRIMARY"),
                    processFixture("ac-prod-shard-00-01.ab1cd.mongodb.net:27017", "SHARD_SECONDARY"),
                ],
                totalCount: 3,
            });
        });

        it("defaults the database scope to the shard primary, not the mongos", async () => {
            await exec({ scope: "database", databaseName: "app", metrics: ["DATABASE_DATA_SIZE"] });

            const call = mockApiClient.getDatabaseMeasurements!.mock.calls[0]![0] as {
                params: { path: { processId: string } };
            };
            expect(call.params.path.processId).toBe(SHARD_PRIMARY_ID);
        });

        it("defaults the process scope to the shard primary", async () => {
            const result = await exec({});

            expect(result.structuredContent.processId).toBe(SHARD_PRIMARY_ID);
        });

        it.each([
            ["disk", { partitionName: "data" }],
            ["database", { databaseName: "app" }],
            ["searchIndex", { databaseName: "app", collectionName: "c", indexName: "i" }],
        ])("returns an error listing process IDs for %s when there is no primary", async (scope, extra) => {
            mockApiClient.listGroupProcesses!.mockResolvedValue({
                results: [
                    processFixture(MONGOS_ID, "SHARD_MONGOS"),
                    processFixture("ac-prod-shard-00-01.ab1cd.mongodb.net:27017", "SHARD_SECONDARY"),
                ],
                totalCount: 2,
            });

            const result = await exec({ scope, ...extra });

            expect(result.isError).toBe(true);
            expect(textOf(result)).toContain(MONGOS_ID);
            expect(textOf(result)).toContain("ac-prod-shard-00-01.ab1cd.mongodb.net:27017");
            expect(mockApiClient.getDatabaseMeasurements).not.toHaveBeenCalled();
            expect(mockApiClient.getProcessDiskMeasurements).not.toHaveBeenCalled();
            expect(mockApiClient.getIndexMeasurements).not.toHaveBeenCalled();
        });
    });

    it("accepts a userAlias, with or without port, and queries by the process ID", async () => {
        for (const processId of ["prod-shard-00-01.ab1cd.mongodb.net", "prod-shard-00-01.ab1cd.mongodb.net:27017"]) {
            await exec({ processId });
        }

        const ids = mockApiClient.getProcessMeasurements!.mock.calls.map(
            (call) => (call[0] as { params: { path: { processId: string } } }).params.path.processId
        );
        expect(ids).toEqual([SECONDARY_ID, SECONDARY_ID]);
    });

    describe("metric validation", () => {
        it("rejects an unknown metric for the scope without calling the API", async () => {
            const result = await exec({ metrics: ["CONNECTIONS", "NOT_A_METRIC"] });

            expect(result.isError).toBe(true);
            expect(textOf(result)).toContain("NOT_A_METRIC");
            expect(textOf(result)).toContain("PROCESS_CPU_USER");
            expect(mockApiClient.getCluster).not.toHaveBeenCalled();
            expect(mockApiClient.getProcessMeasurements).not.toHaveBeenCalled();
        });

        it("rejects a metric that is valid for another scope", async () => {
            const result = await exec({ scope: "database", databaseName: "app", metrics: ["CONNECTIONS"] });

            expect(result.isError).toBe(true);
            expect(textOf(result)).toContain("DATABASE_DATA_SIZE");
            expect(mockApiClient.getDatabaseMeasurements).not.toHaveBeenCalled();
        });

        it("passes a valid non-default metric through", async () => {
            await exec({ metrics: ["CACHE_USED_BYTES"] });

            const call = mockApiClient.getProcessMeasurements!.mock.calls[0]![0] as {
                params: { query: { m: string[] } };
            };
            expect(call.params.query.m).toEqual(["CACHE_USED_BYTES"]);
        });
    });

    it("validates start and end as ISO 8601 timestamps with an offset", () => {
        const schema = z.object(GetMetricsArgs);
        const base = { projectId: "507f1f77bcf86cd799439011", clusterName: "prod" };

        expect(schema.safeParse({ ...base, start: "yesterday" }).success).toBe(false);
        expect(schema.safeParse({ ...base, end: "2026-01-01" }).success).toBe(false);
        expect(schema.safeParse({ ...base, start: "2026-01-01T00:00:00Z" }).success).toBe(true);
    });

    it("ignores granularity for the collection scope", async () => {
        const result = await exec({
            scope: "collection",
            databaseName: "app",
            collectionName: "users",
            period: "P2D",
            granularity: "PT1M",
        });

        expect(result.isError).toBeUndefined();
        expect(mockApiClient.listCollStatMeasurements).toHaveBeenCalledOnce();
    });

    it("reports the Atlas message and warning when measurements are empty", async () => {
        mockApiClient.getProcessMeasurements!.mockResolvedValue({
            measurements: [],
            message: "Measurements are not yet available.",
            warningMessage: "Some data points were dropped.",
        });

        const result = await exec({});

        expect(textOf(result)).toContain("No measurements were returned.");
        expect(textOf(result)).toContain(
            "Atlas reported: Measurements are not yet available. Some data points were dropped."
        );
        expect(result.structuredContent.message).toBe(
            "Measurements are not yet available. Some data points were dropped."
        );
    });

    it("says the collection scope granularity is chosen by Atlas", async () => {
        const result = await exec({ scope: "collection", databaseName: "app", collectionName: "users" });

        expect(textOf(result)).toContain("granularity chosen by Atlas");
        expect(textOf(result)).not.toContain("PT1M");
        expect(result.structuredContent.window).toEqual({
            start: "2026-01-01T11:00:00.000Z",
            end: "2026-01-01T12:00:00.000Z",
        });
    });
});
