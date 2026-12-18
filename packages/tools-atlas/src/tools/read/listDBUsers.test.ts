import { describe, it, expect, vi, beforeEach } from "vitest";
import { ListDBUsersTool } from "./listDBUsers.js";
import type { ITelemetry } from "@mongodb-js/mcp-types";
import type { Elicitation } from "@mongodb-js/mcp-core";
import type { CompositeLogger } from "@mongodb-js/mcp-core";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { UIRegistry } from "@mongodb-js/mcp-ui";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";
import type { AtlasToolServer } from "../../atlasTool.js";

describe("ListDBUsersTool", () => {
    let mockApiClient: Record<string, ReturnType<typeof vi.fn>>;
    let tool: ListDBUsersTool;

    beforeEach(() => {
        mockApiClient = {
            listDatabaseUsers: vi.fn(),
        };

        const mockLogger = {
            info: vi.fn(),
            debug: vi.fn(),
            warning: vi.fn(),
            error: vi.fn(),
        } as unknown as CompositeLogger;

        const mockSession = {
            config: {},
            logger: mockLogger,
            apiClient: mockApiClient as unknown as ApiClient,
        } as unknown as AtlasToolServer;

        const mockTelemetry = {
            isTelemetryEnabled: () => true,
            emitEvents: vi.fn(),
        } as unknown as ITelemetry;

        const mockElicitation = createMockElicitation() as unknown as Elicitation;

        const server: AtlasToolServer = {
            ...mockSession,
            telemetry: mockTelemetry,
            elicitation: mockElicitation,
            metrics: new MockMetrics(),
            uiRegistry: new UIRegistry(),
        };

        tool = new ListDBUsersTool({ server });
    });

    const baseArgs = { projectId: "507f1f77bcf86cd799439011" };
    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    const exec = (args: Record<string, unknown>) =>
        tool["execute"](args as never, {
            request: {
                signal: new AbortController().signal,
            },
        });

    it("returns database users when they exist", async () => {
        mockApiClient.listDatabaseUsers!.mockResolvedValue({
            results: [
                {
                    username: "alice",
                    roles: [{ roleName: "readWrite", databaseName: "admin" }],
                    scopes: [{ type: "CLUSTER", name: "my-cluster" }],
                },
            ],
        });

        const result = await exec({ ...baseArgs });

        const text = result.content.map((c) => (c as { text: string }).text).join("\n");
        expect(text).toContain(`Found 1 database users in project ${baseArgs.projectId}`);
        expect(text).toContain("alice");
        expect(text).toContain("<untrusted-user-data-");
    });

    it("returns empty message when no users found", async () => {
        mockApiClient.listDatabaseUsers!.mockResolvedValue({ results: [] });

        const result = await exec({ ...baseArgs });

        expect((result.content[0] as { text: string }).text).toBe("No database users found");
    });

    it("passes projectId to API", async () => {
        mockApiClient.listDatabaseUsers!.mockResolvedValue({ results: [] });

        await exec({ ...baseArgs });

        expect(mockApiClient.listDatabaseUsers).toHaveBeenCalledWith(
            {
                params: {
                    path: { groupId: baseArgs.projectId },
                    query: { itemsPerPage: 500, pageNum: 1 },
                },
                signal: expect.any(AbortSignal) as AbortSignal,
            },
            expect.anything()
        );
    });

    it("pages through every user until totalCount is reached", async () => {
        const user = (i: number): Record<string, unknown> => ({
            username: `user${i}`,
            databaseName: "admin",
            roles: [{ roleName: "read", databaseName: "admin" }],
        });
        mockApiClient
            .listDatabaseUsers!.mockResolvedValueOnce({
                results: Array.from({ length: 500 }, (_, i) => user(i)),
                totalCount: 501,
            })
            .mockResolvedValueOnce({ results: [user(500)], totalCount: 501 });

        const result = await exec({ ...baseArgs });

        expect(mockApiClient.listDatabaseUsers).toHaveBeenCalledTimes(2);
        expect(mockApiClient.listDatabaseUsers).toHaveBeenLastCalledWith(
            {
                params: { path: { groupId: baseArgs.projectId }, query: { itemsPerPage: 500, pageNum: 2 } },
                signal: expect.any(AbortSignal) as AbortSignal,
            },
            expect.anything()
        );
        const structured = result.structuredContent as { users: { username: string }[]; totalCount: number };
        expect(structured.totalCount).toBe(501);
        expect(structured.users.at(-1)?.username).toBe("user500");
    });

    it("handles null results gracefully", async () => {
        mockApiClient.listDatabaseUsers!.mockResolvedValue({ results: null });

        const result = await exec({ ...baseArgs });

        expect((result.content[0] as { text: string }).text).toBe("No database users found");
    });

    it("omits collectionName from roles when not set", async () => {
        mockApiClient.listDatabaseUsers!.mockResolvedValue({
            results: [
                {
                    username: "bob",
                    roles: [{ roleName: "read", databaseName: "app" }],
                    scopes: [],
                },
            ],
        });

        const result = await exec({ ...baseArgs });

        expect(result.structuredContent?.users[0]?.roles[0]).toEqual({
            roleName: "read",
            databaseName: "app",
        });
        expect(result.structuredContent?.users[0]?.roles[0]).not.toHaveProperty("collectionName");
    });

    it("includes collectionName in roles when set", async () => {
        mockApiClient.listDatabaseUsers!.mockResolvedValue({
            results: [
                {
                    username: "carol",
                    roles: [{ roleName: "read", databaseName: "app", collectionName: "orders" }],
                    scopes: [],
                },
            ],
        });

        const result = await exec({ ...baseArgs });

        expect(result.structuredContent?.users[0]?.roles[0]).toEqual({
            roleName: "read",
            databaseName: "app",
            collectionName: "orders",
        });
    });

    describe("structuredContent", () => {
        it("returns users and totalCount on success", async () => {
            mockApiClient.listDatabaseUsers!.mockResolvedValue({
                results: [
                    {
                        username: "alice",
                        databaseName: "admin",
                        roles: [{ roleName: "readWrite", databaseName: "admin" }],
                        scopes: [{ type: "CLUSTER", name: "my-cluster" }],
                        deleteAfterDate: "2026-12-19T13:24:22Z",
                    },
                    {
                        username: "bob",
                        databaseName: "$external",
                        roles: [{ roleName: "read", databaseName: "app", collectionName: "items" }],
                        scopes: [{ type: "DATA_LAKE", name: "lake-1" }],
                    },
                ],
            });

            const result = await exec({ ...baseArgs });

            expect(result.structuredContent).toEqual({
                projectId: baseArgs.projectId,
                users: [
                    {
                        username: "alice",
                        authDatabase: "admin",
                        roles: [{ roleName: "readWrite", databaseName: "admin" }],
                        scopes: [{ type: "CLUSTER", name: "my-cluster" }],
                        deleteAfterDate: "2026-12-19T13:24:22Z",
                    },
                    {
                        username: "bob",
                        authDatabase: "$external",
                        roles: [{ roleName: "read", databaseName: "app", collectionName: "items" }],
                        scopes: [{ type: "DATA_LAKE", name: "lake-1" }],
                    },
                ],
                totalCount: 2,
            });
        });

        it("returns empty users when no results", async () => {
            mockApiClient.listDatabaseUsers!.mockResolvedValue({ results: [] });

            const result = await exec({ ...baseArgs });

            expect(result.structuredContent).toEqual({
                projectId: baseArgs.projectId,
                users: [],
                totalCount: 0,
            });
        });

        it("omits structuredContent on error paths", async () => {
            mockApiClient.listDatabaseUsers!.mockRejectedValue(new Error("API failure"));

            await expect(exec({ ...baseArgs })).rejects.toThrow("API failure");
        });
    });
    describe("with username", () => {
        const users = ["test_alice", "test_bob", "alice", "app-ci", "CN=app,O=Acme"].map((username) => ({
            username,
            databaseName: username.startsWith("CN=") ? "$external" : "admin",
            roles: [],
        }));

        beforeEach(() => {
            mockApiClient.listDatabaseUsers!.mockResolvedValue({ results: users, totalCount: users.length });
        });

        it.each([
            ["test_*", ["test_alice", "test_bob"]],
            ["*-ci", ["app-ci"]],
            ["*alice", ["test_alice", "alice"]],
            ["alice", ["alice"]],
            ["CN=app,O=Acme", ["CN=app,O=Acme"]],
            ["Alice", []],
            ["*", ["test_alice", "test_bob", "alice", "app-ci", "CN=app,O=Acme"]],
            ["t*_*e", ["test_alice"]],
            ["*a*a*a*a*a*a*a*a*a*a*b", []],
        ])("filters %s", async (username, expected) => {
            const result = await exec({ ...baseArgs, username });

            const structured = result.structuredContent as { users: { username: string }[]; totalCount: number };
            expect(structured.users.map((u) => u.username)).toEqual(expected);
            expect(structured.totalCount).toBe(expected.length);
        });

        it("explains when nothing matches", async () => {
            const result = await exec({ ...baseArgs, username: "prod_*" });

            expect((result.content[0] as { text: string }).text).toBe(
                `No database users matching "prod_*" found in project ${baseArgs.projectId}`
            );
        });
    });
});
