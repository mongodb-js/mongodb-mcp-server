import { describe, it, expect, vi, beforeEach } from "vitest";
import { gzipSync } from "node:zlib";
import type { IAtlasConfig } from "../../atlasTool.js";
import { GetClusterLogsTool } from "./getClusterLogs.js";
import type { AtlasTelemetry } from "@mongodb-js/mcp-atlas-telemetry";
import type { Elicitation } from "@mongodb-js/mcp-core";
import type { CompositeLogger } from "@mongodb-js/mcp-core";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { UIRegistry } from "@mongodb-js/mcp-ui";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";

import type { AtlasToolServer } from "../../atlasTool.js";

describe("GetClusterLogsTool", () => {
    let mockApiClient: Record<string, ReturnType<typeof vi.fn>>;
    let tool: GetClusterLogsTool;

    beforeEach(() => {
        mockApiClient = {
            getCluster: vi.fn(),
            getFlexCluster: vi.fn(),
            listGroupProcesses: vi.fn(),
            downloadClusterLog: vi.fn(),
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

        const mockTelemetry = {
            isTelemetryEnabled: () => true,
            emitEvents: vi.fn(),
        } as unknown as AtlasTelemetry;

        const mockElicitation = createMockElicitation() as unknown as Elicitation;

        const server: AtlasToolServer = {
            ...mockSession,
            telemetry: mockTelemetry,
            elicitation: mockElicitation,
            metrics: new MockMetrics(),
            uiRegistry: new UIRegistry(),
        };

        tool = new GetClusterLogsTool({ server });
    });

    const connectionString =
        "mongodb://prod-shard-00-00.ab1cd.mongodb.net:27017,prod-shard-00-01.ab1cd.mongodb.net:27017";
    const host = (name: string): { id: string; hostname: string; userAlias: string; port: number } => ({
        id: `ac-${name}.ab1cd.mongodb.net:27017`,
        hostname: `ac-${name}.ab1cd.mongodb.net`,
        userAlias: `${name}.ab1cd.mongodb.net`,
        port: 27017,
    });
    const processes = [
        { ...host("prod-shard-00-00"), typeName: "REPLICA_SECONDARY" },
        { ...host("prod-shard-00-01"), typeName: "REPLICA_PRIMARY" },
        { ...host("prod-mongos-00-00"), typeName: "SHARD_MONGOS" },
    ];

    const logLine = (s: string, c: string, msg: string): string => JSON.stringify({ s, c, msg });

    const gzipStream = (text: string): ReadableStream<Uint8Array> => {
        const buffer = gzipSync(Buffer.from(text));
        return new ReadableStream<Uint8Array>({
            start(controller): void {
                controller.enqueue(new Uint8Array(buffer));
                controller.close();
            },
        });
    };

    const setup = ({
        instanceSize = "M10",
        paused = false,
    }: { instanceSize?: string; paused?: boolean } = {}): void => {
        mockApiClient.getCluster!.mockResolvedValue({
            name: "prod",
            paused,
            connectionStrings: { standard: connectionString },
            replicationSpecs: [{ regionConfigs: [{ providerName: "AWS", electableSpecs: { instanceSize } }] }],
        });
        mockApiClient.getFlexCluster!.mockRejectedValue(new Error("not found"));
        mockApiClient.listGroupProcesses!.mockResolvedValue({ results: processes, totalCount: processes.length });
    };

    const baseArgs = { projectId: "proj1", clusterName: "prod", logName: "mongodb" as const, limit: 100 };
    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    const exec = (args: Record<string, unknown>) =>
        tool["execute"]({ ...baseArgs, ...args } as never, {
            request: { signal: new AbortController().signal },
        });

    it("defaults to the primary host and the mongodb log over the last hour", async () => {
        setup();
        mockApiClient.downloadClusterLog!.mockResolvedValue(gzipStream(logLine("I", "NETWORK", "hi") + "\n"));
        const before = Math.floor(Date.now() / 1000);

        const result = await exec({});
        const after = Math.ceil(Date.now() / 1000);

        const options = mockApiClient.downloadClusterLog!.mock.calls[0]![0] as {
            params: { path: unknown; query: { startDate: number; endDate: number } };
        };
        expect(options.params.path).toEqual({
            groupId: "proj1",
            hostName: "ac-prod-shard-00-01.ab1cd.mongodb.net",
            logName: "mongodb",
        });
        expect(options.params.query.endDate).toBeGreaterThanOrEqual(before);
        expect(options.params.query.endDate).toBeLessThanOrEqual(after);
        const windowSeconds = options.params.query.endDate - options.params.query.startDate;
        expect(windowSeconds).toBeGreaterThanOrEqual(3600);
        expect(windowSeconds).toBeLessThanOrEqual(3601);
        expect(result.structuredContent.hostname).toBe("ac-prod-shard-00-01.ab1cd.mongodb.net");
    });

    it("defaults mongodb logs to a mongod, not a mongos, when there is no primary", async () => {
        setup();
        mockApiClient.listGroupProcesses!.mockResolvedValue({
            results: [
                { ...host("prod-mongos-00-00"), typeName: "SHARD_MONGOS" },
                { ...host("prod-shard-00-00"), typeName: "SHARD_SECONDARY" },
            ],
            totalCount: 2,
        });
        mockApiClient.downloadClusterLog!.mockResolvedValue(gzipStream(logLine("I", "NETWORK", "hi") + "\n"));

        await exec({});

        const options = mockApiClient.downloadClusterLog!.mock.calls[0]![0] as {
            params: { path: { hostName: string } };
        };
        expect(options.params.path.hostName).toBe("ac-prod-shard-00-00.ab1cd.mongodb.net");
    });

    it("rounds the download outward and filters lines to the exact window", async () => {
        setup();
        const at = (date: string, msg: string): string => JSON.stringify({ t: { $date: date }, s: "I", c: "A", msg });
        mockApiClient.downloadClusterLog!.mockResolvedValue(
            gzipStream(
                [
                    at("2026-01-01T00:00:00.200Z", "too early"),
                    at("2026-01-01T00:00:00.700Z", "inside"),
                    at("2026-01-01T00:00:02.800Z", "inside too"),
                    at("2026-01-01T00:00:02.900Z", "too late"),
                ].join("\n") + "\n"
            )
        );

        const result = await exec({ start: "2026-01-01T00:00:00.500Z", end: "2026-01-01T00:00:02.800Z" });

        const options = mockApiClient.downloadClusterLog!.mock.calls[0]![0] as {
            params: { query: { startDate: number; endDate: number } };
        };
        expect(options.params.query.startDate).toBe(Date.parse("2026-01-01T00:00:00Z") / 1000);
        expect(options.params.query.endDate).toBe(Date.parse("2026-01-01T00:00:03Z") / 1000);
        expect(result.structuredContent.lines.map((l) => (JSON.parse(l) as { msg: string }).msg)).toEqual([
            "inside",
            "inside too",
        ]);
    });

    it("uses a mongos host for mongos logs", async () => {
        setup();
        mockApiClient.downloadClusterLog!.mockResolvedValue(gzipStream("x\n"));

        await exec({ logName: "mongos" });

        const options = mockApiClient.downloadClusterLog!.mock.calls[0]![0] as { params: { path: unknown } };
        expect(options.params.path).toEqual({
            groupId: "proj1",
            hostName: "ac-prod-mongos-00-00.ab1cd.mongodb.net",
            logName: "mongos",
        });
    });

    it("passes explicit start and end as epoch seconds", async () => {
        setup();
        mockApiClient.downloadClusterLog!.mockResolvedValue(gzipStream("x\n"));

        await exec({ start: "2025-01-01T00:00:00Z", end: "2025-01-01T00:10:00Z" });

        const options = mockApiClient.downloadClusterLog!.mock.calls[0]![0] as {
            params: { query: unknown };
        };
        expect(options.params.query).toEqual({ startDate: 1735689600, endDate: 1735690200 });
    });

    it("rejects a hostname not in the cluster", async () => {
        setup();

        await expect(exec({ hostname: "other.mongodb.net" })).rejects.toThrow(
            /not part of cluster "prod".*ac-prod-shard-00-00\.ab1cd\.mongodb\.net/
        );
        expect(mockApiClient.downloadClusterLog).not.toHaveBeenCalled();
    });

    it("accepts a userAlias, a process ID or a hostname and downloads from the resolved hostname", async () => {
        setup();
        const hostNames: string[] = [];
        mockApiClient.downloadClusterLog = vi.fn((options: { params: { path: { hostName: string } } }) => {
            hostNames.push(options.params.path.hostName);
            return Promise.resolve(gzipStream("x\n"));
        });

        for (const value of [
            "prod-shard-00-00.ab1cd.mongodb.net",
            "prod-shard-00-00.ab1cd.mongodb.net:27017",
            "ac-prod-shard-00-00.ab1cd.mongodb.net:27017",
        ]) {
            await exec({ hostname: value });
        }

        expect(hostNames).toEqual(Array(3).fill("ac-prod-shard-00-00.ab1cd.mongodb.net"));
    });

    it("passes an abort signal to the download", async () => {
        setup();
        mockApiClient.downloadClusterLog!.mockResolvedValue(gzipStream("x\n"));

        await exec({});

        const options = mockApiClient.downloadClusterLog!.mock.calls[0]![0] as { signal: AbortSignal };
        expect(options.signal).toBeInstanceOf(AbortSignal);
    });

    it("returns what was gathered with a timeout message when the scan stalls", async () => {
        setup();
        const buffer = gzipSync(Buffer.from(logLine("E", "NETWORK", "before stall") + "\n"));
        const stalling = new ReadableStream<Uint8Array>({
            start(controller): void {
                controller.enqueue(new Uint8Array(buffer));
            },
            pull: (): Promise<void> => new Promise<void>(() => {}),
        });
        mockApiClient.downloadClusterLog!.mockResolvedValue(stalling);
        const realTimeout = AbortSignal.timeout.bind(AbortSignal);
        const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(100));

        const result = await exec({}).finally(() => timeoutSpy.mockRestore());

        expect(result.structuredContent.truncated).toBe(true);
        expect(result.structuredContent.lines).toHaveLength(1);
        expect(result.structuredContent.message).toContain("timed out after");
        expect(result.isError).toBeUndefined();
    });

    it("propagates a client cancellation", async () => {
        setup();
        mockApiClient.downloadClusterLog!.mockResolvedValue(
            new ReadableStream<Uint8Array>({ pull: (): Promise<void> => new Promise<void>(() => {}) })
        );
        const controller = new AbortController();
        setTimeout(() => controller.abort(new Error("cancelled by client")), 30);

        await expect(
            tool["execute"]({ ...baseArgs } as never, { request: { signal: controller.signal } })
        ).rejects.toThrow("cancelled by client");
    });

    it("reports how many older lines were dropped to fit the output cap", async () => {
        setup();
        const lines = Array.from({ length: 40 }, (_, i) => `${i} ${"y".repeat(7000)}`);
        mockApiClient.downloadClusterLog!.mockResolvedValue(gzipStream(lines.join("\n") + "\n"));

        const result = await exec({ limit: 1000 });

        expect(result.structuredContent.droppedForSize).toBeGreaterThan(0);
        const text = result.content.map((c) => (c as { text: string }).text).join("\n");
        expect(text).toContain("dropped");
    });

    it("returns filtered tail lines wrapped as untrusted data", async () => {
        setup();
        const lines = [
            logLine("E", "NETWORK", "first"),
            logLine("I", "NETWORK", "ignored"),
            logLine("E", "NETWORK", "second"),
            logLine("E", "NETWORK", "third"),
        ];
        mockApiClient.downloadClusterLog!.mockResolvedValue(gzipStream(lines.join("\n") + "\n"));

        const result = await exec({ severities: ["E"], limit: 2 });

        expect(result.structuredContent).toMatchObject({
            scanned: 4,
            matched: 3,
            truncated: false,
            lines: [lines[2], lines[3]],
        });
        const text = result.content.map((c) => (c as { text: string }).text).join("\n");
        expect(text).toContain("<untrusted-user-data-");
        expect(text).toContain("second");
        expect(text).not.toContain("ignored");
    });

    it("explains when the cluster is not dedicated", async () => {
        setup({ instanceSize: "M0" });

        const result = await exec({});

        expect(result.isError).toBeUndefined();
        expect((result.content[0] as { text: string }).text).toContain("dedicated");
        expect(result.structuredContent).toMatchObject({ lines: [], scanned: 0, matched: 0, truncated: false });
        expect(mockApiClient.downloadClusterLog).not.toHaveBeenCalled();
    });

    it("explains when the cluster is paused", async () => {
        setup({ paused: true });

        const result = await exec({});

        expect(result.isError).toBeUndefined();
        expect((result.content[0] as { text: string }).text).toContain("paused");
        expect(mockApiClient.downloadClusterLog).not.toHaveBeenCalled();
    });

    it("reports truncation", async () => {
        setup();
        const lines = Array.from({ length: 50 }, (_, i) => logLine("I", "NETWORK", `message ${i}`));
        mockApiClient.downloadClusterLog!.mockResolvedValue(gzipStream(lines.join("\n") + "\n"));
        tool["server"].config.atlasClusterLogMaxScanBytes = 500;

        const result = await exec({});

        expect(result.structuredContent.truncated).toBe(true);
        expect(result.structuredContent.scanned).toBeLessThan(50);
        expect(result.structuredContent.scanned).toBeGreaterThan(0);
        const text = result.content.map((c) => (c as { text: string }).text).join("\n");
        expect(text).toContain("truncated");
    });
});
