import { describe, it, expect, vi, beforeEach } from "vitest";
import type { IAtlasConfig, AtlasToolServer } from "../../atlasTool.js";
import { z } from "zod";
import { ListEventsArgs, ListEventsTool } from "./listEvents.js";
import type { AtlasTelemetry } from "@mongodb-js/mcp-atlas-telemetry";
import type { CompositeLogger } from "@mongodb-js/mcp-core";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { UIRegistry } from "@mongodb-js/mcp-ui";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";

describe("ListEventsTool", () => {
    let mockApiClient: Record<string, ReturnType<typeof vi.fn>>;
    let tool: ListEventsTool;

    beforeEach(() => {
        mockApiClient = {
            listGroupEvents: vi.fn(),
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

        tool = new ListEventsTool({ server });
    });

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    const exec = (args: Record<string, unknown>) =>
        tool["execute"](args as never, { request: { signal: new AbortController().signal } });
    const textOf = (result: Awaited<ReturnType<typeof exec>>): string =>
        result.content.map((c) => (c as { text: string }).text).join("\n");

    const baseArgs = { projectId: "proj1", limit: 50, pageNum: 1 };

    it("passes filters through", async () => {
        mockApiClient.listGroupEvents!.mockResolvedValue({ results: [] });

        await exec({
            ...baseArgs,
            eventTypes: ["CLUSTER_CREATED"],
            clusterNames: ["c1"],
            minDate: "2026-01-01T00:00:00Z",
            maxDate: "2026-01-02T00:00:00Z",
            limit: 10,
            pageNum: 2,
        });

        expect(mockApiClient.listGroupEvents).toHaveBeenCalledWith(
            {
                params: {
                    path: { groupId: "proj1" },
                    query: {
                        eventType: ["CLUSTER_CREATED"],
                        clusterNames: ["c1"],
                        minDate: "2026-01-01T00:00:00Z",
                        maxDate: "2026-01-02T00:00:00Z",
                        itemsPerPage: 10,
                        pageNum: 2,
                        includeRaw: false,
                    },
                },
            },
            expect.anything()
        );
    });

    it("omits unset filters", async () => {
        mockApiClient.listGroupEvents!.mockResolvedValue({ results: [] });

        await exec(baseArgs);

        expect(mockApiClient.listGroupEvents).toHaveBeenCalledWith(
            {
                params: {
                    path: { groupId: "proj1" },
                    query: { itemsPerPage: 50, pageNum: 1, includeRaw: false },
                },
            },
            expect.anything()
        );
    });

    it("adds a pagination hint for a full page", async () => {
        mockApiClient.listGroupEvents!.mockResolvedValue({
            results: Array.from({ length: 2 }, (_, i) => ({
                id: `e${i}`,
                created: "2026-01-01T00:00:00Z",
                eventTypeName: "HOST_DOWN",
            })),
        });

        const result = await exec({ ...baseArgs, limit: 2 });

        expect(textOf(result)).toContain("Use pagination arguments if more results are expected.");
    });

    it("does not add a pagination hint for a partial page", async () => {
        mockApiClient.listGroupEvents!.mockResolvedValue({
            results: [{ id: "e1", created: "2026-01-01T00:00:00Z", eventTypeName: "HOST_DOWN" }],
        });

        const result = await exec(baseArgs);

        expect(textOf(result)).not.toContain("pagination");
        expect(textOf(result)).toContain("<untrusted-user-data-");
    });

    it("drops raw payloads", async () => {
        mockApiClient.listGroupEvents!.mockResolvedValue({
            results: [
                {
                    id: "e1",
                    created: "2026-01-01T00:00:00Z",
                    eventTypeName: "CLUSTER_UPDATE_SUBMITTED",
                    clusterName: "c1",
                    username: "alice",
                    remoteAddress: "1.2.3.4",
                    raw: { secret: "RAW PAYLOAD" },
                    links: [{ href: "x" }],
                },
            ],
        });

        const result = await exec(baseArgs);

        expect(textOf(result)).not.toContain("RAW PAYLOAD");
        expect(result.structuredContent).toEqual({
            projectId: "proj1",
            events: [
                {
                    id: "e1",
                    created: "2026-01-01T00:00:00Z",
                    eventTypeName: "CLUSTER_UPDATE_SUBMITTED",
                    clusterName: "c1",
                    username: "alice",
                    remoteAddress: "1.2.3.4",
                },
            ],
        });
    });

    it("keeps the fields that identify what an event affected", async () => {
        mockApiClient.listGroupEvents!.mockResolvedValue({
            results: [
                {
                    id: "e2",
                    created: "2026-01-01T00:00:00Z",
                    eventTypeName: "MONGODB_USER_UPDATED",
                    dbUserUsername: "app-user",
                    username: "alice",
                    groupId: "proj1",
                    orgId: "org1",
                    isGlobalAdmin: false,
                },
                {
                    id: "e3",
                    created: "2026-01-01T00:00:00Z",
                    eventTypeName: "HOST_DOWN",
                    hostname: "prod-shard-00-01.ab1cd.mongodb.net",
                    port: 27017,
                    replicaSetName: "atlas-abc-shard-0",
                    shardName: "atlas-abc-shard-0",
                },
            ],
        });

        const result = await exec(baseArgs);

        expect(result.structuredContent).toEqual({
            projectId: "proj1",
            events: [
                {
                    id: "e2",
                    created: "2026-01-01T00:00:00Z",
                    eventTypeName: "MONGODB_USER_UPDATED",
                    dbUserUsername: "app-user",
                    username: "alice",
                },
                {
                    id: "e3",
                    created: "2026-01-01T00:00:00Z",
                    eventTypeName: "HOST_DOWN",
                    hostname: "prod-shard-00-01.ab1cd.mongodb.net",
                    port: 27017,
                    replicaSetName: "atlas-abc-shard-0",
                    shardName: "atlas-abc-shard-0",
                },
            ],
        });
    });

    it("returns an empty-state message", async () => {
        mockApiClient.listGroupEvents!.mockResolvedValue({ results: [] });

        const result = await exec(baseArgs);

        expect(textOf(result)).toContain("No events found");
        expect(result.structuredContent).toEqual({ projectId: "proj1", events: [] });
    });

    it("validates minDate and maxDate as ISO 8601 timestamps", () => {
        const schema = z.object(ListEventsArgs);
        const base = { projectId: "507f1f77bcf86cd799439011" };

        expect(schema.safeParse({ ...base, minDate: "yesterday" }).success).toBe(false);
        expect(schema.safeParse({ ...base, maxDate: "2026-01-01" }).success).toBe(false);
        expect(schema.safeParse({ ...base, minDate: "2026-01-01T00:00:00Z" }).success).toBe(true);
    });
});
