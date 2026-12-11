import { describe, it, expect, vi, beforeEach } from "vitest";
import type { IAtlasConfig, AtlasToolServer } from "../../atlasTool.js";
import { ListAccessLogsArgs, ListAccessLogsTool } from "./listAccessLogs.js";
import { z } from "zod";
import type { AtlasTelemetry } from "@mongodb-js/mcp-atlas-telemetry";
import type { CompositeLogger } from "@mongodb-js/mcp-core";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { UIRegistry } from "@mongodb-js/mcp-ui";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";

const dedicatedCluster = (over: { instanceSize?: string; paused?: boolean } = {}): Record<string, unknown> => ({
    name: "c1",
    paused: over.paused ?? false,
    connectionStrings: { standard: "mongodb://c1-shard-00-00.ab1cd.mongodb.net:27017" },
    replicationSpecs: [
        { regionConfigs: [{ providerName: "AWS", electableSpecs: { instanceSize: over.instanceSize ?? "M10" } }] },
    ],
});

const processes = [
    {
        id: "ac-c1-shard-00-00.ab1cd.mongodb.net:27017",
        hostname: "ac-c1-shard-00-00.ab1cd.mongodb.net",
        userAlias: "c1-shard-00-00.ab1cd.mongodb.net",
        port: 27017,
        typeName: "REPLICA_PRIMARY",
    },
];

describe("ListAccessLogsTool", () => {
    let mockApiClient: Record<string, ReturnType<typeof vi.fn>>;
    let tool: ListAccessLogsTool;

    beforeEach(() => {
        mockApiClient = {
            getAccessHistoryCluster: vi.fn(),
            getAccessHistoryProcess: vi.fn(),
            getCluster: vi.fn().mockResolvedValue(dedicatedCluster()),
            getFlexCluster: vi.fn().mockRejectedValue(new Error("not found")),
            listGroupProcesses: vi.fn().mockResolvedValue({ results: processes, totalCount: processes.length }),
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

        tool = new ListAccessLogsTool({ server });
    });

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    const exec = (args: Record<string, unknown>) =>
        tool["execute"](args as never, { request: { signal: new AbortController().signal } });
    const textOf = (result: Awaited<ReturnType<typeof exec>>): string =>
        result.content.map((c) => (c as { text: string }).text).join("\n");

    const baseArgs = { projectId: "proj1", clusterName: "c1", limit: 100 };
    const log = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
        timestamp: "2026-01-01T00:00:00Z",
        username: "alice",
        ipAddress: "1.1.1.1",
        authResult: true,
        authSource: "admin",
        hostname: "h1",
        logLine: "SECRET LOG LINE",
        ...over,
    });

    it("uses the process endpoint when hostname is given", async () => {
        mockApiClient.getAccessHistoryProcess!.mockResolvedValue({ accessLogs: [] });

        await exec({ ...baseArgs, hostname: "ac-c1-shard-00-00.ab1cd.mongodb.net" });

        expect(mockApiClient.getAccessHistoryProcess).toHaveBeenCalledWith(
            {
                params: {
                    path: { groupId: "proj1", hostname: "ac-c1-shard-00-00.ab1cd.mongodb.net" },
                    query: { nLogs: 100 },
                },
            },
            expect.anything()
        );
        expect(mockApiClient.getAccessHistoryCluster).not.toHaveBeenCalled();
    });

    it("resolves a userAlias to the process hostname", async () => {
        mockApiClient.getAccessHistoryProcess!.mockResolvedValue({ accessLogs: [] });

        await exec({ ...baseArgs, hostname: "c1-shard-00-00.ab1cd.mongodb.net:27017" });

        const call = mockApiClient.getAccessHistoryProcess!.mock.calls[0]![0] as {
            params: { path: { hostname: string } };
        };
        expect(call.params.path.hostname).toBe("ac-c1-shard-00-00.ab1cd.mongodb.net");
    });

    it("keeps only the requested host's entries from the by-hostname endpoint", async () => {
        mockApiClient.getAccessHistoryProcess!.mockResolvedValue({
            accessLogs: [
                log({ hostname: "ac-c1-shard-00-00.ab1cd.mongodb.net", username: "on-host", authResult: false }),
                log({ hostname: "c1-shard-00-00.ab1cd.mongodb.net:27017", username: "on-alias", authResult: false }),
                log({ hostname: "ac-c1-shard-00-01.ab1cd.mongodb.net", username: "other-node", authResult: false }),
            ],
        });

        const result = await exec({ ...baseArgs, hostname: "c1-shard-00-00.ab1cd.mongodb.net" });

        expect(result.structuredContent.entries.map((e) => e.username)).toEqual(["on-host", "on-alias"]);
        expect(result.structuredContent.summary.failures).toBe(2);
        expect(result.structuredContent.summary.topFailedUsers.map((u) => u.username)).not.toContain("other-node");
    });

    it("warns that older entries may exist when the capped response has none for the host", async () => {
        mockApiClient.getAccessHistoryProcess!.mockResolvedValue({
            accessLogs: [
                log({ hostname: "ac-c1-shard-00-01.ab1cd.mongodb.net" }),
                log({ hostname: "ac-c1-shard-00-02.ab1cd.mongodb.net" }),
            ],
        });

        const result = await exec({ ...baseArgs, limit: 2, hostname: "c1-shard-00-00.ab1cd.mongodb.net" });

        expect(result.structuredContent.entries).toEqual([]);
        expect(textOf(result)).toContain("older entries for it may exist");
        expect(result.structuredContent.message).toContain("older entries for it may exist");
    });

    it("rejects a host that is not part of the cluster", async () => {
        await expect(exec({ ...baseArgs, hostname: "foreign.example.com" })).rejects.toThrow(
            /not part of cluster "c1".*ac-c1-shard-00-00\.ab1cd\.mongodb\.net/
        );
        expect(mockApiClient.getAccessHistoryProcess).not.toHaveBeenCalled();
    });

    it.each([
        ["an M0 cluster", { instanceSize: "M0" }, "dedicated"],
        ["a paused cluster", { paused: true }, "paused"],
    ])("returns non-error text without calling access history for %s", async (_name, over, word) => {
        mockApiClient.getCluster!.mockResolvedValue(dedicatedCluster(over));

        const result = await exec(baseArgs);

        expect(result.isError).toBeUndefined();
        expect(textOf(result)).toContain(word);
        expect(result.structuredContent).toMatchObject({
            entries: [],
            message: expect.stringContaining(word) as unknown,
        });
        expect(mockApiClient.getAccessHistoryCluster).not.toHaveBeenCalled();
        expect(mockApiClient.getAccessHistoryProcess).not.toHaveBeenCalled();
    });

    it.each([
        ["an M0 cluster", { instanceSize: "M0" }],
        ["a paused cluster", { paused: true }],
    ])("returns non-error text for %s when a hostname is given", async (_name, over) => {
        mockApiClient.getCluster!.mockResolvedValue(dedicatedCluster(over));

        const result = await exec({ ...baseArgs, hostname: "c1-shard-00-00.ab1cd.mongodb.net" });

        expect(result.isError).toBeUndefined();
        expect(mockApiClient.getAccessHistoryProcess).not.toHaveBeenCalled();
    });

    it("hints that results are capped when the limit is reached", async () => {
        mockApiClient.getAccessHistoryCluster!.mockResolvedValue({ accessLogs: [log(), log()] });

        const result = await exec({ ...baseArgs, limit: 2 });

        expect(textOf(result)).toContain("capped at 2");
        expect(textOf(result)).toContain('authResult "failure"');
    });

    it("does not hint about the cap when below the limit", async () => {
        mockApiClient.getAccessHistoryCluster!.mockResolvedValue({ accessLogs: [log()] });

        const result = await exec({ ...baseArgs, limit: 2 });

        expect(textOf(result)).not.toContain("capped");
    });

    it("uses the cluster endpoint without hostname", async () => {
        mockApiClient.getAccessHistoryCluster!.mockResolvedValue({ accessLogs: [] });

        await exec(baseArgs);

        expect(mockApiClient.getAccessHistoryCluster).toHaveBeenCalledWith(
            { params: { path: { groupId: "proj1", clusterName: "c1" }, query: { nLogs: 100 } } },
            expect.anything()
        );
        expect(mockApiClient.getAccessHistoryProcess).not.toHaveBeenCalled();
    });

    it("maps authResult/start/end/limit to API params", async () => {
        mockApiClient.getAccessHistoryCluster!.mockResolvedValue({ accessLogs: [] });

        await exec({
            ...baseArgs,
            authResult: "failure",
            ipAddress: "2.2.2.2",
            start: "2026-01-01T00:00:00Z",
            end: "2026-01-02T00:00:00Z",
            limit: 5,
        });

        expect(mockApiClient.getAccessHistoryCluster).toHaveBeenCalledWith(
            {
                params: {
                    path: { groupId: "proj1", clusterName: "c1" },
                    query: {
                        authResult: false,
                        ipAddress: "2.2.2.2",
                        start: 1767225600000,
                        end: 1767312000000,
                        nLogs: 5,
                    },
                },
            },
            expect.anything()
        );
    });

    it("maps authResult success to true", async () => {
        mockApiClient.getAccessHistoryCluster!.mockResolvedValue({ accessLogs: [] });

        await exec({ ...baseArgs, authResult: "success" });

        const call = mockApiClient.getAccessHistoryCluster!.mock.calls[0]![0] as {
            params: { query: { authResult: boolean } };
        };
        expect(call.params.query.authResult).toBe(true);
    });

    it("rejects a non-ISO timestamp at the schema level", () => {
        const schema = z.object(ListAccessLogsArgs);
        const baseArgs = { projectId: "507f1f77bcf86cd799439011", clusterName: "c1", limit: 100 };
        expect(schema.safeParse({ ...baseArgs, start: "nope", end: "2026-01-02T00:00:00Z" }).success).toBe(false);
        expect(schema.safeParse({ ...baseArgs, start: "2026-01-01", end: "2026-01-02T00:00:00Z" }).success).toBe(false);
        expect(
            schema.safeParse({ ...baseArgs, start: "2026-01-01T00:00:00Z", end: "2026-01-02T00:00:00Z" }).success
        ).toBe(true);
    });

    it("rejects start without end, and end without start, before calling the API", async () => {
        await expect(exec({ ...baseArgs, start: "2026-01-01T00:00:00Z" })).rejects.toThrow(/together/);
        await expect(exec({ ...baseArgs, end: "2026-01-01T00:00:00Z" })).rejects.toThrow(/together/);
        expect(mockApiClient.getAccessHistoryCluster).not.toHaveBeenCalled();
    });

    it("rejects start at or after end before calling the API", async () => {
        await expect(exec({ ...baseArgs, start: "2026-01-02T00:00:00Z", end: "2026-01-02T00:00:00Z" })).rejects.toThrow(
            /start must be before end/
        );
        expect(mockApiClient.getCluster).not.toHaveBeenCalled();
        expect(mockApiClient.getAccessHistoryCluster).not.toHaveBeenCalled();
    });

    it("summarizes failures by user and ip, sorted by count desc", async () => {
        mockApiClient.getAccessHistoryCluster!.mockResolvedValue({
            accessLogs: [
                log(),
                log({ authResult: false, username: "bob", ipAddress: "9.9.9.9", failureReason: "UserNotFound" }),
                log({ authResult: false, username: "mallory", ipAddress: "8.8.8.8" }),
                log({ authResult: false, username: "mallory", ipAddress: "8.8.8.8" }),
                log({ authResult: false, username: "mallory", ipAddress: "9.9.9.9" }),
            ],
        });

        const result = await exec(baseArgs);

        expect(result.structuredContent).toMatchObject({
            projectId: "proj1",
            clusterName: "c1",
            summary: {
                total: 5,
                successes: 1,
                failures: 4,
                topFailedUsers: [
                    { username: "mallory", count: 3 },
                    { username: "bob", count: 1 },
                ],
                topFailedIps: [
                    { ipAddress: "9.9.9.9", count: 2 },
                    { ipAddress: "8.8.8.8", count: 2 },
                ],
            },
        });
    });

    it("keeps only the top 10 failed users", async () => {
        mockApiClient.getAccessHistoryCluster!.mockResolvedValue({
            accessLogs: Array.from({ length: 15 }, (_, i) => log({ authResult: false, username: `u${i}` })),
        });

        const result = await exec(baseArgs);

        const summary = (result.structuredContent as { summary: { topFailedUsers: unknown[] } }).summary;
        expect(summary.topFailedUsers).toHaveLength(10);
    });

    it("does not include logLine", async () => {
        mockApiClient.getAccessHistoryCluster!.mockResolvedValue({ accessLogs: [log()] });

        const result = await exec(baseArgs);

        expect(textOf(result)).not.toContain("SECRET LOG LINE");
        expect(JSON.stringify(result.structuredContent)).not.toContain("logLine");
    });

    it("wraps entries in untrusted data", async () => {
        mockApiClient.getAccessHistoryCluster!.mockResolvedValue({ accessLogs: [log()] });

        const result = await exec(baseArgs);

        expect(textOf(result)).toContain("<untrusted-user-data-");
        expect(textOf(result)).toContain("alice");
    });

    it("returns an empty-state message", async () => {
        mockApiClient.getAccessHistoryCluster!.mockResolvedValue({});

        const result = await exec(baseArgs);

        expect(textOf(result)).toContain("No access log entries found");
        expect(result.structuredContent).toMatchObject({ summary: { total: 0 }, entries: [] });
    });
});
