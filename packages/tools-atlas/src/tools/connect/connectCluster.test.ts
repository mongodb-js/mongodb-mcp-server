import { createMockLogger, type MockLogger } from "@mongodb-js/mcp-test-utils";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { ConnectClusterTool } from "./connectCluster.js";
import { ACCESS_LIST_ADDED_NOTE } from "../../helpers/accessListUtils.js";
import type { IAtlasConfig } from "../../atlasTool.js";
import type { ITelemetry, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { CompositeLogger } from "@mongodb-js/mcp-core";
import { ApiClientError, type ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import type { AtlasClusterConnectionInfo } from "@mongodb-js/mcp-types";
import {
    MCPConnectionStore,
    type ConnectionRegistry,
    DeviceId,
    FakeConnectionManager,
} from "@mongodb-js/mcp-tools-mongodb";
import type { ConnectionManager } from "@mongodb-js/mcp-tools-mongodb";
import { Keychain } from "@mongodb-js/mcp-core";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";
import { UIRegistry } from "@mongodb-js/mcp-ui";
import { UserConfigSchema, type UserConfig } from "@mongodb-js/mcp-cli";
import type { AtlasToolServer } from "../../atlasTool.js";

const defaultTestConfig: UserConfig = {
    ...UserConfigSchema.parse({}),
    telemetry: "disabled",
    loggers: ["stderr"],
};

const ATLAS_INFO: AtlasClusterConnectionInfo = {
    projectId: "proj1",
    clusterName: "cluster1",
    clusterId: "cluster1-id",
    instanceType: "DEDICATED",
};

// A dedicated (M10) cluster description as returned by the Atlas API. Dedicated
// clusters skip the shared-tier alerts hook, keeping execute() free of extra
// API calls.
const CLUSTER_DESCRIPTION = {
    id: "cluster1-id",
    name: "cluster1",
    stateName: "IDLE",
    replicationSpecs: [
        {
            regionConfigs: [{ providerName: "AWS", regionName: "US_EAST_1", electableSpecs: { instanceSize: "M10" } }],
        },
    ],
    connectionStrings: { standardSrv: "mongodb+srv://cluster1.abcde.mongodb.net" },
};

describe("ConnectClusterTool", () => {
    let mockLogger: MockLogger;
    let mockApiClient: Record<string, ReturnType<typeof vi.fn>>;
    let mockSession: Partial<AtlasToolServer>;
    let connectionRegistry: ConnectionRegistry;
    let tool: ConnectClusterTool;

    beforeEach(() => {
        mockLogger = createMockLogger();

        mockApiClient = {
            getCluster: vi.fn().mockResolvedValue(CLUSTER_DESCRIPTION),
            createDatabaseUser: vi.fn().mockResolvedValue({}),
            createAccessListEntry: vi.fn().mockResolvedValue({}),
            getIpInfo: vi.fn().mockResolvedValue({ currentIpv4Address: "1.2.3.4" }),
            getGroup: vi.fn().mockResolvedValue({ name: "Test Project" }),
        };

        class TestStore extends MCPConnectionStore {
            protected override createConnectionManager(): ConnectionManager {
                return new FakeConnectionManager();
            }
        }
        connectionRegistry = new TestStore({
            options: defaultTestConfig,
            logger: new CompositeLogger(),
            deviceId: DeviceId.create(new CompositeLogger()),
            keychain: new Keychain(),
        }).view();

        mockSession = {
            logger: mockLogger.asCompositeLogger(),
            apiClient: { ...mockApiClient, logger: mockLogger.asCompositeLogger() } as unknown as ApiClient,
            connectionRegistry,
            keychain: new Keychain(),
            config: {
                confirmationRequiredTools: [],
                previewFeatures: [],
                disabledTools: [],
                apiClientId: "test-id",
                apiClientSecret: "test-secret",
                atlasTemporaryDatabaseUserLifetimeMs: 14_400_000,
            } as unknown as IAtlasConfig,
        };

        const mockTelemetry = {
            isTelemetryEnabled: () => true,
            emitEvents: vi.fn(),
        } as unknown as ITelemetry;

        const mockElicitation = createMockElicitation();

        const server: AtlasToolServer = {
            ...mockSession,
            telemetry: mockTelemetry,
            elicitation: mockElicitation,
            metrics: new MockMetrics(),
            uiRegistry: new UIRegistry(),
        } as unknown as AtlasToolServer;

        tool = new ConnectClusterTool({ server });
    });

    describe("execute", () => {
        const args = { projectId: "proj1", clusterName: "cluster1", connectionType: "standard" as const };

        it("names the entry combining the project and cluster names", async () => {
            const result = await tool["execute"](args, {
                request: {
                    signal: new AbortController().signal,
                },
            });

            expect(mockApiClient.getGroup).toHaveBeenCalledWith(
                { params: { path: { groupId: "proj1" } } },
                expect.anything()
            );
            expect(result.structuredContent?.state).toBe("connected");
            const connectionId = result.structuredContent?.connectionId;
            const entry = await connectionRegistry.peek(connectionId);
            expect(entry?.name).toMatch(/^test-project-cluster1-[0-9a-f]{4}$/);
        });

        it("does not leak the temporary connection credentials into the result or logs", async () => {
            const result = await tool["execute"](args, { request: { signal: new AbortController().signal } });

            // Recover the temp user's username/password from the Atlas API call.
            const createUserCall = mockApiClient.createDatabaseUser!.mock.calls[0]?.[0] as {
                body: { username: string; password: string };
            };
            const { username, password } = createUserCall.body;
            // UUID suffix keeps generated usernames unique across temporary users.
            expect(username).toMatch(/^mcpUser[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

            // The temp credentials live only in the connection string handed to
            // the driver. They must not surface in the tool result (content or
            // structuredContent) nor in any logger output.
            const resultText = JSON.stringify(result);
            expect(resultText).not.toContain(password);
            expect(resultText).not.toContain(username);
            expect(resultText).not.toContain("mongodb+srv://");

            // Both temp-user fields (username and password) must stay out of the
            // logs, not just the password.
            expect(mockLogger.allLogMessages()).not.toContain(password);
            expect(mockLogger.allLogMessages()).not.toContain(username);
        });

        it("records the cluster id alongside the project and cluster name on the connection", async () => {
            const result = await tool["execute"](args, { request: { signal: new AbortController().signal } });

            const connectionId = result.structuredContent?.connectionId;
            const entry = await connectionRegistry.peek(connectionId);
            expect(entry?.atlasCluster).toMatchObject({
                projectId: "proj1",
                clusterName: "cluster1",
                clusterId: "cluster1-id",
                instanceType: "DEDICATED",
            });
        });

        it("fails before creating a temporary user when the Atlas API omits the cluster id", async () => {
            const { id: _id, ...withoutId } = CLUSTER_DESCRIPTION;
            void _id;
            mockApiClient.getCluster?.mockResolvedValue(withoutId);

            await expect(tool["execute"](args, { request: { signal: new AbortController().signal } })).rejects.toThrow(
                'Atlas did not return an id for cluster "cluster1" in project "proj1"'
            );
            expect(mockApiClient.createDatabaseUser).not.toHaveBeenCalled();
        });

        describe("clusters that are not running", () => {
            const ctx = { request: { signal: new AbortController().signal } };

            it.each(["CREATING", "UPDATING", "REPAIRING", "DELETING"])(
                "rejects a cluster in state %s and points to atlas-inspect-cluster",
                async (stateName) => {
                    mockApiClient.getCluster?.mockResolvedValue({ ...CLUSTER_DESCRIPTION, stateName });

                    await expect(tool["execute"](args, ctx)).rejects.toThrow(
                        new RegExp(`state is ${stateName}.*atlas-inspect-cluster`, "s")
                    );
                    expect(mockApiClient.createDatabaseUser).not.toHaveBeenCalled();
                    expect(mockApiClient.createAccessListEntry).not.toHaveBeenCalled();
                }
            );

            it("rejects a cluster whose state is absent", async () => {
                const { stateName: _state, ...withoutState } = CLUSTER_DESCRIPTION;
                void _state;
                mockApiClient.getCluster?.mockResolvedValue(withoutState);

                await expect(tool["execute"](args, ctx)).rejects.toThrow(/state is unknown/);
            });
        });

        describe("paused clusters", () => {
            const ctx = { request: { signal: new AbortController().signal } };

            it("rejects a paused dedicated cluster and points to atlas-pause-resume-cluster", async () => {
                mockApiClient.getCluster?.mockResolvedValue({ ...CLUSTER_DESCRIPTION, paused: true });

                await expect(tool["execute"](args, ctx)).rejects.toThrow(/is paused.*atlas-pause-resume-cluster/s);
            });

            it("rejects a paused free (M0) cluster and points to the Atlas UI", async () => {
                mockApiClient.getCluster?.mockResolvedValue({
                    ...CLUSTER_DESCRIPTION,
                    paused: true,
                    replicationSpecs: [
                        {
                            regionConfigs: [
                                {
                                    providerName: "TENANT",
                                    backingProviderName: "AWS",
                                    regionName: "US_EAST_1",
                                    electableSpecs: { instanceSize: "M0" },
                                },
                            ],
                        },
                    ],
                });

                const result = tool["execute"](args, ctx);
                await expect(result).rejects.toThrow(/cannot be resumed through the Atlas API.*Atlas UI/s);
                await expect(result).rejects.not.toThrow(/atlas-pause-resume-cluster/);
            });

            it("has no side effects when the cluster is paused", async () => {
                mockApiClient.getCluster?.mockResolvedValue({ ...CLUSTER_DESCRIPTION, paused: true });

                await expect(tool["execute"](args, ctx)).rejects.toThrow();

                expect(mockApiClient.createDatabaseUser).not.toHaveBeenCalled();
                expect(mockApiClient.createAccessListEntry).not.toHaveBeenCalled();
                expect(mockApiClient.getIpInfo).not.toHaveBeenCalled();
                expect(await connectionRegistry.find(() => true)).toHaveLength(0);
            });

            it("connects to a cluster whose paused flag is false", async () => {
                mockApiClient.getCluster?.mockResolvedValue({ ...CLUSTER_DESCRIPTION, paused: false });

                const result = await tool["execute"](args, ctx);

                expect(result.structuredContent?.createdTemporaryUser).toBe(true);
            });
        });

        it("falls back to the cluster name alone when the project lookup fails", async () => {
            mockApiClient.getGroup?.mockRejectedValue(new Error("forbidden"));

            const result = await tool["execute"](args, {
                request: {
                    signal: new AbortController().signal,
                },
            });

            expect(result.structuredContent?.state).toBe("connected");
            const connectionId = result.structuredContent?.connectionId;
            const entry = await connectionRegistry.peek(connectionId);
            expect(entry?.name).toMatch(/^cluster1-[0-9a-f]{4}$/);
        });

        it("reuses the existing entry when called again for the same cluster", async () => {
            const first = await tool["execute"](args, {
                request: {
                    signal: new AbortController().signal,
                },
            });
            const second = await tool["execute"](args, {
                request: {
                    signal: new AbortController().signal,
                },
            });

            expect(second.structuredContent?.connectionId).toBe(first.structuredContent?.connectionId);
            expect(first.structuredContent?.createdTemporaryUser).toBe(true);
            expect(second.structuredContent?.createdTemporaryUser).toBe(false);
            // The repeat call must not provision another temporary user.
            expect(mockApiClient.createDatabaseUser).toHaveBeenCalledTimes(1);
            await expect(connectionRegistry.find(() => true)).resolves.toHaveLength(1);
        });

        it("creates a separate entry for a different cluster", async () => {
            const first = await tool["execute"](args, {
                request: {
                    signal: new AbortController().signal,
                },
            });
            mockApiClient.getCluster?.mockResolvedValue({ ...CLUSTER_DESCRIPTION, name: "cluster2" });
            const second = await tool["execute"](
                { ...args, clusterName: "cluster2" },
                {
                    request: {
                        signal: new AbortController().signal,
                    },
                }
            );

            expect(second.structuredContent?.connectionId).not.toBe(first.structuredContent?.connectionId);
            expect(mockApiClient.createDatabaseUser).toHaveBeenCalledTimes(2);
        });

        describe("IP access list", () => {
            const request = (): ToolExecutionContext<IAtlasConfig> => ({
                request: { signal: new AbortController().signal },
            });

            // The api client the tool sees is a copy of mockApiClient, so the
            // lookup mock is attached to both to stay inspectable from the test.
            let getAccessListEntry: ReturnType<typeof vi.fn>;

            beforeEach(() => {
                getAccessListEntry = vi.fn().mockRejectedValue(
                    ApiClientError.fromError({
                        response: { status: 404, statusText: "Not Found" } as Response,
                        error: { message: "Not Found" } as never,
                    })
                );
                mockApiClient.getAccessListEntry = getAccessListEntry;
                Object.assign(mockSession.apiClient as object, {
                    supportsCurrentIpLookup: true,
                    getAccessListEntry,
                });
            });

            const accessListEntry = (): { ipAddress: string; deleteAfterDate?: string } =>
                (
                    mockApiClient.createAccessListEntry!.mock.calls[0]?.[0] as {
                        body: { ipAddress: string; deleteAfterDate?: string }[];
                    }
                ).body[0]!;
            const temporaryUser = (): { deleteAfterDate: string } =>
                (mockApiClient.createDatabaseUser!.mock.calls[0]?.[0] as { body: { deleteAfterDate: string } }).body;

            it("adds a temporary entry for the current IP that expires with the temporary user", async () => {
                const before = Date.now();
                const result = await tool["execute"](args, request());

                expect(mockApiClient.createAccessListEntry).toHaveBeenCalledTimes(1);
                expect(result.structuredContent?.addedCurrentIp).toBe(true);
                expect(result.content).toContainEqual({ type: "text", text: ACCESS_LIST_ADDED_NOTE });

                const { ipAddress, deleteAfterDate } = accessListEntry();
                expect(ipAddress).toBe("1.2.3.4");
                const expiry = Date.parse(deleteAfterDate ?? "");
                expect(expiry).toBeGreaterThanOrEqual(before + 14_400_000);
                expect(Math.abs(expiry - Date.parse(temporaryUser().deleteAfterDate))).toBeLessThan(1_000);
            });

            it("adds a temporary entry when reusing an existing connection", async () => {
                await tool["execute"](args, request());
                mockApiClient.createAccessListEntry!.mockClear();
                await tool["execute"](args, request());

                expect(mockApiClient.createAccessListEntry).toHaveBeenCalledTimes(1);
                expect(accessListEntry().deleteAfterDate).toBeDefined();
            });

            it("extends the entry another connection in the same project created when it would expire first", async () => {
                // Connecting to a second cluster in the project finds the entry
                // the first connection created, which expires before the new
                // temporary user does.
                getAccessListEntry.mockResolvedValue({
                    groupId: "proj1",
                    ipAddress: "1.2.3.4",
                    comment: "Added by MongoDB MCP Server to enable tool access",
                    deleteAfterDate: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
                });

                const result = await tool["execute"](args, request());

                expect(mockApiClient.createAccessListEntry).toHaveBeenCalledTimes(1);
                expect(
                    Math.abs(
                        Date.parse(accessListEntry().deleteAfterDate ?? "") -
                            Date.parse(temporaryUser().deleteAfterDate)
                    )
                ).toBeLessThan(1_000);
                // The IP was already listed, so nothing new was added.
                expect(result.structuredContent?.addedCurrentIp).toBe(false);
                expect(result.content).not.toContainEqual({ type: "text", text: ACCESS_LIST_ADDED_NOTE });
            });

            it("leaves a permanent entry for the current IP untouched", async () => {
                getAccessListEntry.mockResolvedValue({ groupId: "proj1", ipAddress: "1.2.3.4", comment: "office" });

                const result = await tool["execute"](args, request());

                expect(mockApiClient.createAccessListEntry).not.toHaveBeenCalled();
                expect(result.structuredContent?.addedCurrentIp).toBe(false);
            });

            it("still adds the current IP in readOnly mode so the temporary user can connect", async () => {
                (mockSession.config as { readOnly: boolean }).readOnly = true;

                const result = await tool["execute"](args, request());

                expect(mockApiClient.createAccessListEntry).toHaveBeenCalledTimes(1);
                expect(accessListEntry().deleteAfterDate).toBeDefined();
                expect(result.structuredContent?.addedCurrentIp).toBe(true);
            });
        });
    });

    describe("connectToCluster request ID logging", () => {
        it("includes x-request-id in attempt and success debug logs", async () => {
            const context: ToolExecutionContext<IAtlasConfig> = {
                request: {
                    signal: new AbortController().signal,
                    headers: { "x-request-id": "req-connect-abc" },
                },
            };

            const entry = await connectionRegistry.createEntry({ name: ATLAS_INFO.clusterName });
            await tool["connectToCluster"]({
                entry,
                connectionString: "mongodb://localhost",
                atlas: ATLAS_INFO,
                request: context.request,
            });

            expect(mockLogger.debug).toHaveBeenCalledWith(
                expect.objectContaining({
                    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
                    message: expect.stringContaining("attempting to connect"),
                    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
                    attributes: expect.objectContaining({ "x-request-id": "req-connect-abc" }),
                })
            );
            expect(mockLogger.debug).toHaveBeenCalledWith(
                expect.objectContaining({
                    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
                    message: expect.stringContaining("connected to cluster"),
                    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
                    attributes: expect.objectContaining({ "x-request-id": "req-connect-abc" }),
                })
            );
        });

        it("omits x-request-id from log attributes when context carries no headers", async () => {
            const context: ToolExecutionContext<IAtlasConfig> = {
                request: {
                    signal: new AbortController().signal,
                },
            };

            const entry = await connectionRegistry.createEntry({ name: ATLAS_INFO.clusterName });
            await tool["connectToCluster"]({
                entry,
                connectionString: "mongodb://localhost",
                atlas: ATLAS_INFO,
                request: context.request,
            });

            for (const [payload] of (mockLogger.debug as ReturnType<typeof vi.fn>).mock.calls) {
                expect((payload as { attributes?: Record<string, string> }).attributes).not.toHaveProperty(
                    "x-request-id"
                );
            }
        });
    });

    describe("connectToCluster credential redaction", () => {
        it("redacts the temporary credentials from a failed dial log", async () => {
            const context: ToolExecutionContext<IAtlasConfig> = {
                request: {
                    signal: new AbortController().signal,
                },
            };

            const entry = await connectionRegistry.createEntry({ name: ATLAS_INFO.clusterName });

            // A driver error that carries the generated username/password without a
            // full `mongodb://` run — those values are not on the immutable keychain,
            // so only the URI pattern would normally be scrubbed.
            const driverError = new Error("dial failed for mcpUser123:p4ssw0rd456 rejected");
            const connectSpy = vi.spyOn(entry, "connect");
            connectSpy.mockRejectedValueOnce(driverError);
            // Succeed on the retry so the dial loop breaks immediately instead of
            // running its full 600-retry backoff.
            connectSpy.mockResolvedValueOnce({} as never);

            await tool["connectToCluster"]({
                entry,
                connectionString: "mongodb://mcpUser123:p4ssw0rd456@cluster.example.com:27017/?authSource=admin",
                atlas: ATLAS_INFO,
                request: context.request,
            });

            const all = mockLogger.allLogMessages();
            expect(all).not.toContain("mcpUser123");
            expect(all).not.toContain("p4ssw0rd456");
            expect(all).toContain("<redacted>");
        });
    });
});
