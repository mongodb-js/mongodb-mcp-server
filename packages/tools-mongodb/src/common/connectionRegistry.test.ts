import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { atlasClusterSlug, PRECONFIGURED_CONNECTION_ID } from "./connectionRegistry.js";
import { MCPConnectionStore, type ConnectionStoreOptions, type ConnectionStoreConfig } from "./connectionStore.js";
import { summarizeConnection } from "./connectionSummary.js";
import { FakeConnectionManager } from "./mocks/connectionManager.js";
import { ConnectionManager, type ConnectionStateConnecting, type AnyConnectionState } from "./connectionManager.js";
import type { NodeDriverServiceProvider } from "@mongosh/service-provider-node-driver";
import { CompositeLogger, Keychain } from "@mongodb-js/mcp-core";
import { DeviceId } from "../helpers/deviceId.js";
import { ErrorCodes, MongoDBError } from "./errors.js";

const defaultTestConfig: ConnectionStoreConfig = {
    connectionStrings: {},
    maxActiveConnections: 10,
    connectionIdleTimeoutMs: 600_000,
    transport: "stdio",
    httpHost: "127.0.0.1",
};

const fakeProvider = { fake: true } as unknown as NodeDriverServiceProvider;

/** A ConnectionManager that stays in the `connecting` state, like an Atlas dial in progress. */
class ConnectingManager extends ConnectionManager {
    private readonly oidcConnectionType: ConnectionStateConnecting["oidcConnectionType"];
    private readonly serviceProvider: Promise<NodeDriverServiceProvider>;

    constructor(
        oidcConnectionType: ConnectionStateConnecting["oidcConnectionType"] = "oidc-auth-flow",
        serviceProvider: Promise<NodeDriverServiceProvider> = Promise.resolve(fakeProvider)
    ) {
        super();
        this.oidcConnectionType = oidcConnectionType;
        this.serviceProvider = serviceProvider;
    }

    override connect(): Promise<AnyConnectionState> {
        const connecting: ConnectionStateConnecting = {
            tag: "connecting",
            serviceProvider: this.serviceProvider,
            oidcConnectionType: this.oidcConnectionType,
            startedAt: Date.now(),
        };
        return Promise.resolve(this.changeState("connection-request", connecting));
    }

    override disconnect(): Promise<{ tag: "disconnected" }> {
        return Promise.resolve(this.changeState("connection-close", { tag: "disconnected" }));
    }

    override close(): Promise<void> {
        return this.disconnect().then(() => undefined);
    }

    /** Mimics the plugin switching an inferred auth-code flow to device flow. */
    switchToDeviceFlow(): void {
        const state = this.currentConnectionState;
        if (state.tag !== "connecting") {
            return;
        }
        this.changeState("connection-request", {
            ...state,
            oidcConnectionType: "oidc-device-flow",
            oidcLoginUrl: "https://example.com/device",
            oidcUserCode: "ABCD-1234",
        });
    }
}

/**
 * A FakeConnectionManager whose close waits on a gate before disconnecting, like
 * MCPConnectionManager, which keeps reporting `connected` until the provider close finishes.
 */
class GatedCloseManager extends FakeConnectionManager {
    public closeStarted = false;
    public closeCalls = 0;
    private readonly closeGate: Promise<void>;

    constructor(closeGate: Promise<void>) {
        super();
        this.closeGate = closeGate;
    }

    override async close(): Promise<void> {
        this.closeStarted = true;
        this.closeCalls++;
        await this.closeGate;
        await super.close();
    }
}

describe("ConnectionRegistry", () => {
    let managers: FakeConnectionManager[];
    let managerFactory: () => ConnectionManager;

    /**
     * Test store that records every manager it creates, using a mutable
     * `managerFactory` so individual tests can swap in managers with special
     * behavior (e.g. failing connects).
     */
    class TestStore extends MCPConnectionStore {
        protected override createConnectionManager(): ConnectionManager {
            const manager = managerFactory();
            managers.push(manager as FakeConnectionManager);
            return manager;
        }
    }

    function makeStore(overrides: Partial<ConnectionStoreOptions> = {}): MCPConnectionStore {
        return new TestStore({
            options: defaultTestConfig,
            logger: new CompositeLogger(),
            deviceId: DeviceId.create(new CompositeLogger()),
            keychain: new Keychain(),
            ...overrides,
        });
    }

    beforeEach(() => {
        managers = [];
        managerFactory = (): FakeConnectionManager => {
            const manager = new FakeConnectionManager();
            managers.push(manager);
            return manager;
        };
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    describe("connect", () => {
        it("returns an entry with an opaque id and a name derived from the host", async () => {
            const registry = makeStore().view();
            const entry = await registry.connect({
                settings: { connectionString: "mongodb://user:pass@my-host.example.com:27017/db" },
            });
            expect(entry.connectionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
            expect(entry.name).toMatch(/^my-host-example-com-[0-9a-f]{4}$/);
            expect(entry.source).toBe("explicit");
        });

        it("prefers the connectionName for the name slug", async () => {
            const registry = makeStore().view();
            const entry = await registry.connect({
                settings: { connectionString: "mongodb://localhost:27017" },
                name: "Test Fixtures!",
            });
            expect(entry.name).toMatch(/^test-fixtures-[0-9a-f]{4}$/);
        });

        it("suffixes names so labels cannot be confused with the preconfigured id", async () => {
            const registry = makeStore().view();
            const entry = await registry.connect({
                settings: { connectionString: "mongodb://localhost:27017" },
                name: PRECONFIGURED_CONNECTION_ID,
            });
            expect(entry.name).toMatch(/^preconfigured-[0-9a-f]{4}$/);
            expect(entry.connectionId).not.toBe(PRECONFIGURED_CONNECTION_ID);
        });

        it("leaves no entry behind when the dial fails", async () => {
            managerFactory = (): FakeConnectionManager => {
                const manager = new FakeConnectionManager();
                manager.failNextConnect = new Error("dial failed");
                managers.push(manager);
                return manager;
            };
            const registry = makeStore().view();
            await expect(
                registry.connect({ settings: { connectionString: "mongodb://localhost:27017" } })
            ).rejects.toThrow("dial failed");
            await expect(registry.find(() => true)).resolves.toHaveLength(0);
        });
    });

    describe("resolve", () => {
        it("returns the service provider for a connected entry", async () => {
            const registry = makeStore().view();
            const entry = await registry.connect({
                settings: { connectionString: "mongodb://localhost:27017" },
            });
            await expect(registry.resolve(entry.connectionId)).resolves.toEqual({ fake: true });
        });

        it("throws UnknownConnectionId for absent handles", async () => {
            const registry = makeStore().view();
            const error = await registry.resolve("nope-12345678").catch((e: unknown) => e);
            expect(error).toBeInstanceOf(MongoDBError);
            expect((error as MongoDBError).code).toBe(ErrorCodes.UnknownConnectionId);
        });

        it("waits for an in-flight OIDC auth-code flow on the preconfigured connection", async () => {
            managerFactory = (): ConnectionManager => new ConnectingManager("oidc-auth-flow");
            const registry = makeStore({
                options: {
                    ...defaultTestConfig,
                    connectionStrings: { [PRECONFIGURED_CONNECTION_ID]: "mongodb://localhost:27017" },
                },
            }).view();

            await expect(registry.resolve(PRECONFIGURED_CONNECTION_ID)).resolves.toEqual({ fake: true });
        });

        it("stops waiting and fails fast when the preconfigured auth-code flow switches to device flow", async () => {
            const never = new Promise<NodeDriverServiceProvider>(() => undefined);
            const connecting = new ConnectingManager("oidc-auth-flow", never);
            managerFactory = (): ConnectionManager => connecting;
            const registry = makeStore({
                options: {
                    ...defaultTestConfig,
                    connectionStrings: { [PRECONFIGURED_CONNECTION_ID]: "mongodb://localhost:27017" },
                },
            }).view();

            const resolving = registry.resolve(PRECONFIGURED_CONNECTION_ID);
            // Let resolve() dial and start waiting before the plugin switches flows.
            await vi.advanceTimersByTimeAsync(0);
            connecting.switchToDeviceFlow();

            const error = await resolving.catch((e: unknown) => e);
            expect(error).toBeInstanceOf(MongoDBError);
            expect((error as MongoDBError).code).toBe(ErrorCodes.NotConnectedToMongoDB);
        });

        it("fails fast for an explicit connection's pending OIDC auth-code flow", async () => {
            managerFactory = (): ConnectionManager => new ConnectingManager("oidc-auth-flow");
            const registry = makeStore().view();
            const entry = await registry.connect({
                settings: { connectionString: "mongodb://host:27017" },
            });

            const error = await registry.resolve(entry.connectionId).catch((e: unknown) => e);
            expect(error).toBeInstanceOf(MongoDBError);
            expect((error as MongoDBError).code).toBe(ErrorCodes.NotConnectedToMongoDB);
        });

        it("fails fast for a pending device flow so the caller can surface the verification URL", async () => {
            managerFactory = (): ConnectionManager => new ConnectingManager("oidc-device-flow");
            const registry = makeStore().view();
            const entry = await registry.connect({
                settings: { connectionString: "mongodb://host:27017" },
            });

            const error = await registry.resolve(entry.connectionId).catch((e: unknown) => e);
            expect(error).toBeInstanceOf(MongoDBError);
            expect((error as MongoDBError).code).toBe(ErrorCodes.NotConnectedToMongoDB);
        });

        it("reports a NotConnectedToMongoDB error when a preconfigured OIDC auth-code flow rejects", async () => {
            let rejectProvider!: (error: unknown) => void;
            const provider = new Promise<NodeDriverServiceProvider>((_, reject) => {
                rejectProvider = reject;
            });
            managerFactory = (): ConnectionManager => new ConnectingManager("oidc-auth-flow", provider);
            const registry = makeStore({
                options: {
                    ...defaultTestConfig,
                    connectionStrings: { [PRECONFIGURED_CONNECTION_ID]: "mongodb://localhost:27017" },
                },
            }).view();
            const entry = await registry.peek(PRECONFIGURED_CONNECTION_ID);
            if (!entry) throw new Error("expected a preconfigured entry");
            await entry.connect({ connectionString: "mongodb://localhost:27017" });

            const ready = entry.getServiceProviderWhenReady();
            rejectProvider(new Error("auth denied"));

            const error = await ready.catch((e: unknown) => e);
            expect(error).toBeInstanceOf(MongoDBError);
            expect((error as MongoDBError).code).toBe(ErrorCodes.NotConnectedToMongoDB);
            expect((error as MongoDBError).message).toContain("auth denied");
        });
    });

    describe("preconfigured entry", () => {
        const config = {
            ...defaultTestConfig,
            connectionStrings: { [PRECONFIGURED_CONNECTION_ID]: "mongodb://localhost:27017" },
        };

        it("is seeded undialed when a connection string is configured", async () => {
            const registry = makeStore({ options: config }).view();
            const summaries = (await registry.find(() => true)).map((entry) => summarizeConnection(entry));
            expect(summaries).toHaveLength(1);
            expect(summaries[0]?.connectionId).toBe(PRECONFIGURED_CONNECTION_ID);
            expect(summaries[0]?.source).toBe("preconfigured");
            expect(summaries[0]?.state).toBe("disconnected");
            expect(managers[0]?.connectCalls).toHaveLength(0);
        });

        it("is not seeded without a connection string", async () => {
            const registry = makeStore().view();
            await expect(registry.find(() => true)).resolves.toHaveLength(0);
        });

        it("dials lazily on first resolve and reuses the connection afterwards", async () => {
            const registry = makeStore({ options: config }).view();
            await expect(registry.resolve(PRECONFIGURED_CONNECTION_ID)).resolves.toEqual({ fake: true });
            await expect(registry.resolve(PRECONFIGURED_CONNECTION_ID)).resolves.toEqual({ fake: true });
            expect(managers[0]?.connectCalls).toHaveLength(1);
        });

        it("survives disconnect and re-dials on next use", async () => {
            const registry = makeStore({ options: config }).view();
            await registry.resolve(PRECONFIGURED_CONNECTION_ID);
            await expect(registry.disconnect(PRECONFIGURED_CONNECTION_ID)).resolves.toBeUndefined();
            const entry = await registry.peek(PRECONFIGURED_CONNECTION_ID);
            expect(entry).toBeDefined();
            expect(entry?.state.tag).toBe("disconnected");
            await expect(registry.resolve(PRECONFIGURED_CONNECTION_ID)).resolves.toEqual({ fake: true });
            expect(managers[0]?.connectCalls).toHaveLength(2);
        });

        it("reports a MisconfiguredConnectionString error when the dial fails", async () => {
            const registry = makeStore({ options: config }).view();
            expect(managers[0]).toBeDefined();
            (managers[0] as FakeConnectionManager).failNextConnect = new Error("bad string");
            const error = await registry.resolve(PRECONFIGURED_CONNECTION_ID).catch((e: unknown) => e);
            expect((error as MongoDBError).code).toBe(ErrorCodes.MisconfiguredConnectionString);
            expect((error as MongoDBError).message).toBe("bad string");
            expect((await registry.peek(PRECONFIGURED_CONNECTION_ID))?.lastError).toBe("bad string");
        });

        it("redacts a credential-bearing connection string from lastError without keychain registration", async () => {
            // The built-in mongodb-redact pattern (applied inside Keychain.redact
            // regardless of registered secrets) scrubs the whole mongodb:// URI run,
            // so a driver error that embeds a connection string with credentials is
            // never surfaced even though the runtime connection string is not
            // registered on the (immutable) keychain.
            const registry = makeStore({ options: config }).view();
            expect(managers[0]).toBeDefined();
            (managers[0] as FakeConnectionManager).failNextConnect = new Error(
                "connect to mongodb://mcpUser12345:s3cr3t@my-cluster.example.com:27017/?authSource=admin failed"
            );
            await registry.resolve(PRECONFIGURED_CONNECTION_ID).catch(() => undefined);
            const lastError = (await registry.peek(PRECONFIGURED_CONNECTION_ID))?.lastError;
            expect(lastError).toBeDefined();
            expect(lastError).not.toContain("s3cr3t");
            expect(lastError).not.toContain("mcpUser12345");
            expect(lastError).toContain("<mongodb uri>");
        });

        it("connectPreconfigured dials the preconfigured connection ahead of any tool call", async () => {
            const store = makeStore({ options: config });
            await store.connectPreconfigured();

            expect(managers[0]?.connectCalls).toHaveLength(1);
            expect((await store.view().peek(PRECONFIGURED_CONNECTION_ID))?.state.tag).toBe("connected");
        });

        it("connectPreconfigured is a no-op without a connection string", async () => {
            const store = makeStore();
            await expect(store.connectPreconfigured()).resolves.toBeUndefined();
            expect(managers).toHaveLength(0);
        });

        it("connectPreconfigured is a no-op when already connecting or connected", async () => {
            const store = makeStore({ options: config });
            await store.connectPreconfigured();
            await store.connectPreconfigured();

            expect(managers[0]?.connectCalls).toHaveLength(1);
        });

        it("connectPreconfigured swallows dial failures so startup is not blocked", async () => {
            const store = makeStore({ options: config });
            (managers[0] as FakeConnectionManager).failNextConnect = new Error("bad string");

            await expect(store.connectPreconfigured()).resolves.toBeUndefined();
            expect((await store.view().peek(PRECONFIGURED_CONNECTION_ID))?.lastError).toBe("bad string");
        });

        it("closes a startup dial that completes after the store is closed", async () => {
            const store = makeStore({ options: config });
            const manager = managers[0] as FakeConnectionManager;
            const entry = await store.view().peek(PRECONFIGURED_CONNECTION_ID);
            if (!entry) throw new Error("expected a preconfigured entry");
            let release!: () => void;
            manager.connectGate = new Promise<void>((resolve) => {
                release = resolve;
            });

            const dialing = store.connectPreconfigured();
            await store.closeAll();
            release();
            await dialing;

            expect(entry.state.tag).toBe("disconnected");
        });

        it("closes a startup dial that completes after the preconfigured entry was disconnected", async () => {
            const store = makeStore({ options: config });
            const manager = managers[0] as FakeConnectionManager;
            const entry = await store.view().peek(PRECONFIGURED_CONNECTION_ID);
            if (!entry) throw new Error("expected a preconfigured entry");
            let release!: () => void;
            manager.connectGate = new Promise<void>((resolve) => {
                release = resolve;
            });

            const dialing = store.connectPreconfigured();
            const disconnecting = store.view().disconnect(PRECONFIGURED_CONNECTION_ID);
            release();
            await Promise.all([dialing, disconnecting]);

            expect(entry.state.tag).toBe("disconnected");
        });
    });

    describe("named connection strings", () => {
        const named = {
            analytics: "mongodb://analytics.example.com:27017",
            "orders-replica": "mongodb://orders.example.com:27017",
        };
        const config = {
            ...defaultTestConfig,
            connectionStrings: { [PRECONFIGURED_CONNECTION_ID]: "mongodb://default.example.com:27017", ...named },
        };

        /** The seeded managers in seeding order: preconfigured, analytics, orders-replica. */
        function seededManagers(): FakeConnectionManager[] {
            return [...new Set(managers)];
        }

        it("seeds one undialed pinned entry per name, with the name as its connectionId", async () => {
            const registry = makeStore({ options: config }).view();
            const summaries = (await registry.find(() => true)).map((entry) => summarizeConnection(entry));
            expect(summaries.map((summary) => summary.connectionId)).toEqual([
                PRECONFIGURED_CONNECTION_ID,
                "analytics",
                "orders-replica",
            ]);
            for (const summary of summaries) {
                expect(summary.source).toBe("preconfigured");
                expect(summary.state).toBe("disconnected");
            }
            expect(managers.every((manager) => manager.connectCalls.length === 0)).toBe(true);
        });

        it("is seeded without a default connection string", async () => {
            const registry = makeStore({ options: { ...config, connectionStrings: named } }).view();
            await expect(registry.peek(PRECONFIGURED_CONNECTION_ID)).resolves.toBeUndefined();
            await expect(registry.peek("analytics")).resolves.toBeDefined();
        });

        it("dials only the used entry, with its own connection string", async () => {
            const registry = makeStore({ options: config }).view();
            await expect(registry.resolve("orders-replica")).resolves.toEqual({ fake: true });

            const [preconfigured, analytics, orders] = seededManagers();
            expect(preconfigured?.connectCalls).toHaveLength(0);
            expect(analytics?.connectCalls).toHaveLength(0);
            expect(orders?.connectCalls).toHaveLength(1);
            expect(orders?.connectCalls[0]?.connectionString).toContain("orders.example.com");
        });

        it("dials different entries concurrently, each to its own deployment", async () => {
            const registry = makeStore({ options: config }).view();
            await Promise.all([
                registry.resolve(PRECONFIGURED_CONNECTION_ID),
                registry.resolve("analytics"),
                registry.resolve("orders-replica"),
            ]);

            const [preconfigured, analytics, orders] = seededManagers();
            expect(preconfigured?.connectCalls[0]?.connectionString).toContain("default.example.com");
            expect(analytics?.connectCalls[0]?.connectionString).toContain("analytics.example.com");
            expect(orders?.connectCalls[0]?.connectionString).toContain("orders.example.com");
        });

        it("connectPreconfigured dials only the preconfigured entry, leaving named ones for first use", async () => {
            const store = makeStore({ options: config });
            await store.connectPreconfigured();

            const [preconfigured, analytics, orders] = seededManagers();
            expect(preconfigured?.connectCalls).toHaveLength(1);
            expect(analytics?.connectCalls).toHaveLength(0);
            expect(orders?.connectCalls).toHaveLength(0);
            expect((await store.view().peek("analytics"))?.state.tag).toBe("disconnected");
        });

        it("closes a named dial that completes after the entry was disconnected", async () => {
            const store = makeStore({ options: config });
            const manager = seededManagers()[1] as FakeConnectionManager;
            const entry = await store.view().peek("analytics");
            if (!entry) throw new Error("expected a named entry");
            let release!: () => void;
            manager.connectGate = new Promise<void>((resolve) => {
                release = resolve;
            });

            const resolving = store
                .view()
                .resolve("analytics")
                .catch(() => undefined);
            // Disconnect only once the dial is in flight.
            await vi.waitFor(() => expect(manager.connectCalls).toHaveLength(1));
            const disconnecting = store.view().disconnect("analytics");
            release();
            await Promise.all([resolving, disconnecting]);

            expect(entry.state.tag).toBe("disconnected");
        });

        it("shares one dial between concurrent resolves of the same entry", async () => {
            const registry = makeStore({ options: config }).view();
            await Promise.all([registry.resolve("analytics"), registry.resolve("analytics")]);
            expect(seededManagers()[1]?.connectCalls).toHaveLength(1);
        });

        it("survives disconnect and re-dials on next use", async () => {
            const registry = makeStore({ options: config }).view();
            await registry.resolve("analytics");
            await registry.disconnect("analytics");
            expect((await registry.peek("analytics"))?.state.tag).toBe("disconnected");
            await registry.resolve("analytics");
            expect(seededManagers()[1]?.connectCalls).toHaveLength(2);
        });

        it("names the failing connection when its dial fails", async () => {
            const logger = new CompositeLogger();
            const errorSpy = vi.spyOn(logger, "error");
            const registry = makeStore({ options: config, logger }).view();
            (seededManagers()[1] as FakeConnectionManager).failNextConnect = new Error("bad string");

            const error = await registry.resolve("analytics").catch((e: unknown) => e);

            expect((error as MongoDBError).code).toBe(ErrorCodes.MisconfiguredConnectionString);
            expect(errorSpy).toHaveBeenCalledWith(
                expect.objectContaining({ message: expect.stringContaining('"analytics"') as string })
            );
        });

        it.each([
            { name: "has space", error: /may only contain/ },
            { name: "a".repeat(65), error: /may only contain/ },
        ])("rejects the invalid name $name when the store is constructed directly", ({ name, error }) => {
            expect(() =>
                makeStore({ options: { ...defaultTestConfig, connectionStrings: { [name]: "mongodb://localhost" } } })
            ).toThrow(error);
        });

        it("are neither reaped nor counted against maxActiveConnections", async () => {
            const store = makeStore({
                options: { ...config, maxActiveConnections: 1, connectionIdleTimeoutMs: 1000 },
            });
            const registry = store.view();
            await registry.resolve("analytics");
            await registry.connect({ settings: { connectionString: "mongodb://explicit:27017" } });

            await vi.advanceTimersByTimeAsync(120_000);

            await expect(registry.peek("analytics")).resolves.toBeDefined();
            await expect(registry.peek("orders-replica")).resolves.toBeDefined();
            expect(seededManagers()[1]?.closed).toBe(false);
        });
    });

    describe("disconnect", () => {
        it("revokes explicit entries and runs the onRevoke callback", async () => {
            const registry = makeStore().view();
            const onRevoke = vi.fn().mockResolvedValue(undefined);
            const entry = await registry.createEntry({ name: "revocable", onRevoke });
            await entry.connect({ connectionString: "mongodb://localhost:27017" });

            await expect(registry.disconnect(entry.connectionId)).resolves.toBeUndefined();
            await expect(registry.find(() => true)).resolves.toHaveLength(0);
            expect(onRevoke).toHaveBeenCalledOnce();
            expect(managers[0]?.closed).toBe(true);
        });

        it("throws UnknownConnectionId for unknown handles", async () => {
            const registry = makeStore().view();
            const error = await registry.disconnect("nope-12345678").catch((e: unknown) => e);
            expect(error).toBeInstanceOf(MongoDBError);
            expect((error as MongoDBError).code).toBe(ErrorCodes.UnknownConnectionId);
            expect((error as MongoDBError).message).toContain("does not exist or has expired");
        });
    });

    describe("maxActiveConnections", () => {
        it("revokes the least-recently-used explicit entry on overflow, never the preconfigured one", async () => {
            const registry = makeStore({
                options: {
                    ...defaultTestConfig,
                    connectionStrings: { [PRECONFIGURED_CONNECTION_ID]: "mongodb://localhost:27017" },
                    maxActiveConnections: 2,
                },
            }).view();

            const first = await registry.connect({
                settings: { connectionString: "mongodb://first:27017" },
            });
            vi.advanceTimersByTime(10);
            const second = await registry.connect({
                settings: { connectionString: "mongodb://second:27017" },
            });
            vi.advanceTimersByTime(10);
            const third = await registry.connect({
                settings: { connectionString: "mongodb://third:27017" },
            });

            const ids = (await registry.find(() => true)).map((entry) => entry.connectionId);
            expect(ids).toContain(PRECONFIGURED_CONNECTION_ID);
            expect(ids).toContain(second.connectionId);
            expect(ids).toContain(third.connectionId);
            expect(ids).not.toContain(first.connectionId);
            expect(ids).toHaveLength(3);
        });

        it("enforces the limit per scope, so one scope cannot evict another's entries", async () => {
            const store = makeStore({ options: { ...defaultTestConfig, maxActiveConnections: 1 } });
            const viewA = store.view({ scope: "scope-a" });
            const viewB = store.view({ scope: "scope-b" });

            const bEntry = await viewB.connect({
                settings: { connectionString: "mongodb://b-host:27017" },
            });
            vi.advanceTimersByTime(10);
            const aFirst = await viewA.connect({
                settings: { connectionString: "mongodb://a-first:27017" },
            });
            vi.advanceTimersByTime(10);
            const aSecond = await viewA.connect({
                settings: { connectionString: "mongodb://a-second:27017" },
            });

            const ids = (await store.view().find(() => true)).map((entry) => entry.connectionId);
            expect(ids).not.toContain(aFirst.connectionId);
            expect(ids).toContain(aSecond.connectionId);
            expect(ids).toContain(bEntry.connectionId);
            expect(ids).toHaveLength(2);
        });
    });

    describe("scoped views", () => {
        const scopedConfig = {
            ...defaultTestConfig,
            connectionStrings: { [PRECONFIGURED_CONNECTION_ID]: "mongodb://localhost:27017" },
        };

        it("hides entries created through one view from other views", async () => {
            const store = makeStore();
            const viewA = store.view({ scope: "scope-a" });
            const viewB = store.view({ scope: "scope-b" });

            const entry = await viewA.connect({
                settings: { connectionString: "mongodb://localhost:27017" },
            });

            // Visible and usable through the creating view.
            await expect(viewA.peek(entry.connectionId)).resolves.toBe(entry);
            await expect(viewA.get(entry.connectionId)).resolves.toBe(entry);
            expect((await viewA.find(() => true)).map((e) => e.connectionId)).toContain(entry.connectionId);
            await expect(viewA.resolve(entry.connectionId)).resolves.toEqual({ fake: true });

            // Behaves exactly like an absent handle through any other view.
            await expect(viewB.peek(entry.connectionId)).resolves.toBeUndefined();
            await expect(viewB.get(entry.connectionId)).resolves.toBeUndefined();
            expect((await viewB.find(() => true)).map((e) => e.connectionId)).not.toContain(entry.connectionId);
            const resolveError = await viewB.resolve(entry.connectionId).catch((e: unknown) => e);
            expect(resolveError).toBeInstanceOf(MongoDBError);
            expect((resolveError as MongoDBError).code).toBe(ErrorCodes.UnknownConnectionId);
            expect((resolveError as MongoDBError).message).toContain("does not exist or has expired");
            const disconnectError = await viewB.disconnect(entry.connectionId).catch((e: unknown) => e);
            expect(disconnectError).toBeInstanceOf(MongoDBError);
            expect((disconnectError as MongoDBError).code).toBe(ErrorCodes.UnknownConnectionId);

            // The failed cross-scope disconnect must not have removed the entry.
            await expect(viewA.peek(entry.connectionId)).resolves.toBe(entry);
        });

        it("shows the preconfigured entry through every view", async () => {
            const store = makeStore({ options: scopedConfig });
            const viewA = store.view({ scope: "scope-a" });
            const viewB = store.view({ scope: "scope-b" });

            expect((await viewA.find(() => true)).map((e) => e.connectionId)).toContain(PRECONFIGURED_CONNECTION_ID);
            expect((await viewB.find(() => true)).map((e) => e.connectionId)).toContain(PRECONFIGURED_CONNECTION_ID);
            await expect(viewA.resolve(PRECONFIGURED_CONNECTION_ID)).resolves.toEqual({ fake: true });
            await expect(viewB.resolve(PRECONFIGURED_CONNECTION_ID)).resolves.toEqual({ fake: true });
        });

        it("close revokes only the view's own entries (scoped views are owned by default)", async () => {
            const store = makeStore({ options: scopedConfig });
            const viewA = store.view({ scope: "scope-a" });
            const viewB = store.view({ scope: "scope-b" });

            const aFirst = await viewA.connect({
                settings: { connectionString: "mongodb://a-first:27017" },
            });
            const aSecond = await viewA.connect({
                settings: { connectionString: "mongodb://a-second:27017" },
            });
            const bEntry = await viewB.connect({
                settings: { connectionString: "mongodb://b-host:27017" },
            });

            await viewA.close();

            const ids = (await store.view().find(() => true)).map((entry) => entry.connectionId);
            expect(ids).not.toContain(aFirst.connectionId);
            expect(ids).not.toContain(aSecond.connectionId);
            expect(ids).toContain(bEntry.connectionId);
            expect(ids).toContain(PRECONFIGURED_CONNECTION_ID);
        });

        it("close is a no-op on an unowned view", async () => {
            const store = makeStore();
            const unowned = store.view();
            const entry = await unowned.connect({
                settings: { connectionString: "mongodb://host:27017" },
            });

            await unowned.close();

            await expect(unowned.peek(entry.connectionId)).resolves.toBe(entry);
            expect(managers[0]?.closed).toBe(false);
        });

        it("close revokes everything reachable through an owned unbound view", async () => {
            const store = makeStore();
            const owned = store.view({ owned: true });
            const entry = await owned.connect({
                settings: { connectionString: "mongodb://host:27017" },
            });

            await owned.close();

            await expect(owned.peek(entry.connectionId)).resolves.toBeUndefined();
            expect(managers[0]?.closed).toBe(true);
        });
    });

    describe("store closeAll", () => {
        it("closes and removes every entry, including the preconfigured one", async () => {
            const store = makeStore({
                options: {
                    ...defaultTestConfig,
                    connectionStrings: { [PRECONFIGURED_CONNECTION_ID]: "mongodb://localhost:27017" },
                },
            });
            const scoped = store.view({ scope: "scope-a" });
            const unbound = store.view();

            const scopedEntry = await scoped.connect({
                settings: { connectionString: "mongodb://a-host:27017" },
            });
            const sharedEntry = await unbound.connect({
                settings: { connectionString: "mongodb://b-host:27017" },
            });
            await unbound.resolve(PRECONFIGURED_CONNECTION_ID);

            await store.closeAll();

            await expect(store.view().find(() => true)).resolves.toHaveLength(0);
            await expect(unbound.peek(scopedEntry.connectionId)).resolves.toBeUndefined();
            await expect(unbound.peek(sharedEntry.connectionId)).resolves.toBeUndefined();
            await expect(unbound.peek(PRECONFIGURED_CONNECTION_ID)).resolves.toBeUndefined();
            expect(managers.every((manager) => manager.closed)).toBe(true);
        });
    });

    describe("idle reaping", () => {
        it("revokes an explicit entry idle past the timeout", async () => {
            const store = makeStore({
                options: { ...defaultTestConfig, connectionIdleTimeoutMs: 1000 },
            });
            const registry = store.view();
            const entry = await registry.connect({
                settings: { connectionString: "mongodb://host:27017" },
            });

            await vi.advanceTimersByTimeAsync(60_000);

            await expect(registry.peek(entry.connectionId)).resolves.toBeUndefined();
            expect(managers[0]?.closed).toBe(true);
        });

        it("reaps on the timeout cadence (short timeout released promptly)", async () => {
            // A fixed slow cadence would not fire a sweep within 15s for a 5s
            // timeout; running on the timeout cadence releases it on time.
            const store = makeStore({
                options: { ...defaultTestConfig, connectionIdleTimeoutMs: 5000 },
            });
            const registry = store.view();
            const entry = await registry.connect({
                settings: { connectionString: "mongodb://host:27017" },
            });

            await vi.advanceTimersByTimeAsync(15_000);

            await expect(registry.peek(entry.connectionId)).resolves.toBeUndefined();
            expect(managers[0]?.closed).toBe(true);
        });

        it("reaps a very short timeout", async () => {
            // A sub-second timeout simply makes the reaper run that often; the idle
            // entry is released within the timeout (not delayed to a fixed cadence).
            const store = makeStore({
                options: { ...defaultTestConfig, connectionIdleTimeoutMs: 200 },
            });
            const registry = store.view();
            const entry = await registry.connect({
                settings: { connectionString: "mongodb://host:27017" },
            });

            await vi.advanceTimersByTimeAsync(5_000);

            await expect(registry.peek(entry.connectionId)).resolves.toBeUndefined();
            expect(managers[0]?.closed).toBe(true);
        });

        it("0 disables reaping", async () => {
            const store = makeStore({
                options: { ...defaultTestConfig, connectionIdleTimeoutMs: 0 },
            });
            const registry = store.view();
            const entry = await registry.connect({
                settings: { connectionString: "mongodb://host:27017" },
            });

            await vi.advanceTimersByTimeAsync(60_000);

            await expect(registry.peek(entry.connectionId)).resolves.toBe(entry);
            expect(managers[0]?.closed).toBe(false);
        });

        it("keeps an entry that is still used within the timeout", async () => {
            const store = makeStore({
                options: { ...defaultTestConfig, connectionIdleTimeoutMs: 600_000 },
            });
            const registry = store.view();
            const entry = await registry.connect({
                settings: { connectionString: "mongodb://host:27017" },
            });

            await vi.advanceTimersByTimeAsync(60_000);

            await expect(registry.peek(entry.connectionId)).resolves.toBe(entry);
            expect(managers[0]?.closed).toBe(false);
        });

        it("never reaps the preconfigured connection", async () => {
            const store = makeStore({
                options: {
                    ...defaultTestConfig,
                    connectionStrings: { [PRECONFIGURED_CONNECTION_ID]: "mongodb://localhost:27017" },
                    connectionIdleTimeoutMs: 1000,
                },
            });
            const registry = store.view();

            await vi.advanceTimersByTimeAsync(120_000);

            await expect(registry.peek(PRECONFIGURED_CONNECTION_ID)).resolves.toBeDefined();
            expect(managers[0]?.closed).toBe(false);
        });

        it("keeps a dialed configured connection open by default", async () => {
            const store = makeStore({
                options: {
                    ...defaultTestConfig,
                    connectionStrings: { prod: "mongodb://localhost:27017" },
                    connectionIdleTimeoutMs: 1000,
                },
            });
            const registry = store.view();
            await registry.resolve("prod");

            await vi.advanceTimersByTimeAsync(120_000);

            const entry = await registry.peek("prod");
            expect(entry?.state.tag).toBe("connected");
            expect(managers[0]?.closed).toBe(false);
        });

        it("closes an idle configured connection after preconfiguredConnectionIdleTimeoutMs, keeping its id", async () => {
            const store = makeStore({
                options: {
                    ...defaultTestConfig,
                    connectionStrings: { prod: "mongodb://localhost:27017", dev: "mongodb://localhost:27018" },
                    preconfiguredConnectionIdleTimeoutMs: 1000,
                },
            });
            const registry = store.view();
            await registry.resolve("prod");

            await vi.advanceTimersByTimeAsync(5_000);

            const entry = await registry.peek("prod");
            expect(entry).toBeDefined();
            expect(entry?.state.tag).toBe("disconnected");
            expect(managers[0]?.closed).toBe(true);
            // The never-dialed connection is untouched (one manager per configured entry, in seeding order).
            const [, devManager] = [...new Set(managers)];
            expect(devManager?.closed).toBe(false);
            expect(devManager?.connectCalls).toHaveLength(0);

            // The connectionId still works: the next use redials.
            await expect(registry.resolve("prod")).resolves.toEqual({ fake: true });
            expect(managers[0]?.connectCalls).toHaveLength(2);
        });

        it("keeps a configured connection that is used within preconfiguredConnectionIdleTimeoutMs", async () => {
            const store = makeStore({
                options: {
                    ...defaultTestConfig,
                    connectionStrings: { prod: "mongodb://localhost:27017" },
                    preconfiguredConnectionIdleTimeoutMs: 60_000,
                },
            });
            const registry = store.view();
            await registry.resolve("prod");
            await vi.advanceTimersByTimeAsync(45_000);
            await registry.resolve("prod");
            await vi.advanceTimersByTimeAsync(45_000);

            const entry = await registry.peek("prod");
            expect(entry?.state.tag).toBe("connected");
            expect(managers[0]?.connectCalls).toHaveLength(1);
        });

        it("makes a tool call that arrives during an idle close wait and redial", async () => {
            let releaseClose!: () => void;
            const gate = new Promise<void>((resolve) => {
                releaseClose = resolve;
            });
            const gated = new GatedCloseManager(gate);
            managerFactory = (): ConnectionManager => gated;
            const store = makeStore({
                options: {
                    ...defaultTestConfig,
                    connectionStrings: { prod: "mongodb://localhost:27017" },
                    preconfiguredConnectionIdleTimeoutMs: 1000,
                },
            });
            const registry = store.view();
            await registry.resolve("prod");

            // The sweep starts closing; the manager still reports "connected" until the close finishes.
            await vi.advanceTimersByTimeAsync(2_500);
            expect(gated.closeStarted).toBe(true);
            expect((await registry.peek("prod"))?.state.tag).toBe("connected");

            let resolved = false;
            const resolving = registry.resolve("prod").then((provider) => {
                resolved = true;
                return provider;
            });
            await vi.advanceTimersByTimeAsync(0);
            expect(resolved).toBe(false);

            releaseClose();
            await expect(resolving).resolves.toEqual({ fake: true });
            // It redialed instead of returning the provider that was being closed.
            expect(gated.connectCalls).toHaveLength(2);
            expect((await registry.peek("prod"))?.state.tag).toBe("connected");
        });

        it("does not close a configured connection that was used while the sweep was busy", async () => {
            let releaseClose!: () => void;
            const gate = new Promise<void>((resolve) => {
                releaseClose = resolve;
            });
            // "a" closes slowly; "b" is idle in the same sweep snapshot.
            const slow = new GatedCloseManager(gate);
            const fast = new GatedCloseManager(Promise.resolve());
            const queue: ConnectionManager[] = [slow, fast];
            managerFactory = (): ConnectionManager => queue.shift() ?? new FakeConnectionManager();
            const store = makeStore({
                options: {
                    ...defaultTestConfig,
                    connectionStrings: { a: "mongodb://localhost:27017", b: "mongodb://localhost:27018" },
                    preconfiguredConnectionIdleTimeoutMs: 1000,
                },
            });
            const registry = store.view();
            await registry.resolve("a");
            await registry.resolve("b");

            // The sweep snapshots both as idle and blocks on closing "a".
            await vi.advanceTimersByTimeAsync(2_500);
            expect(slow.closeStarted).toBe(true);
            expect(fast.closeStarted).toBe(false);

            // A tool call uses "b" while the sweep is still busy with "a".
            await registry.resolve("b");
            releaseClose();
            await vi.advanceTimersByTimeAsync(0);

            expect(fast.closeStarted).toBe(false);
            expect((await registry.peek("b"))?.state.tag).toBe("connected");
        });

        it("does not start a sweep while the previous one is still running", async () => {
            let releaseClose!: () => void;
            const gate = new Promise<void>((resolve) => {
                releaseClose = resolve;
            });
            // "a" closes slowly; "b" is idle in the same sweep snapshot.
            const slow = new GatedCloseManager(gate);
            const fast = new GatedCloseManager(Promise.resolve());
            const queue: ConnectionManager[] = [slow, fast];
            managerFactory = (): ConnectionManager => queue.shift() ?? new FakeConnectionManager();
            const store = makeStore({
                options: { ...defaultTestConfig, connectionIdleTimeoutMs: 1000 },
            });
            const registry = store.view();
            await registry.connect({ settings: { connectionString: "mongodb://host-a:27017" } });
            await registry.connect({ settings: { connectionString: "mongodb://host-b:27017" } });

            // The first sweep snapshots both as idle and blocks on revoking "a";
            // later ticks fire while it is still busy.
            await vi.advanceTimersByTimeAsync(5_000);
            expect(slow.closeCalls).toBe(1);
            expect(fast.closeCalls).toBe(0);

            releaseClose();
            await vi.advanceTimersByTimeAsync(0);

            // "b" is reaped once, by the sweep that snapshotted it.
            expect(fast.closeCalls).toBe(1);
            await expect(registry.find(() => true)).resolves.toHaveLength(0);
        });

        it("closes idle configured connections even when connectionIdleTimeoutMs is 0", async () => {
            const store = makeStore({
                options: {
                    ...defaultTestConfig,
                    connectionStrings: { prod: "mongodb://localhost:27017" },
                    connectionIdleTimeoutMs: 0,
                    preconfiguredConnectionIdleTimeoutMs: 1000,
                },
            });
            const registry = store.view();
            await registry.resolve("prod");
            const explicit = await registry.connect({
                settings: { connectionString: "mongodb://host:27017" },
            });

            await vi.advanceTimersByTimeAsync(5_000);

            expect((await registry.peek("prod"))?.state.tag).toBe("disconnected");
            // connectionIdleTimeoutMs = 0 still disables reaping explicit connections.
            await expect(registry.peek(explicit.connectionId)).resolves.toBe(explicit);
        });

        it("leaves a connecting entry alone (an in-progress Atlas dial)", async () => {
            const store = makeStore({
                options: { ...defaultTestConfig, connectionIdleTimeoutMs: 1000 },
            });
            managerFactory = (): ConnectionManager => new ConnectingManager();
            const registry = store.view();
            const entry = await registry.connect({
                settings: { connectionString: "mongodb://host:27017" },
            });

            await vi.advanceTimersByTimeAsync(120_000);

            await expect(registry.peek(entry.connectionId)).resolves.toBe(entry);
            expect(entry.state.tag).toBe("connecting");
        });

        it("reaps a connecting entry once it exceeds the connect deadline (a stalled dial)", async () => {
            const store = makeStore({
                options: {
                    ...defaultTestConfig,
                    // Idle reaping off: only the connect deadline can reap here.
                    connectionIdleTimeoutMs: 0,
                    connectionConnectTimeoutMs: 1000,
                },
            });
            managerFactory = (): ConnectionManager => new ConnectingManager();
            const registry = store.view();
            const entry = await registry.connect({
                settings: { connectionString: "mongodb://host:27017" },
            });

            await vi.advanceTimersByTimeAsync(60_000);

            await expect(registry.peek(entry.connectionId)).resolves.toBeUndefined();
        });

        it("reaps a stalled dial even while it keeps being resolved", async () => {
            // Resolving refreshes lastUsedAt, so the deadline must be measured
            // from when the dial started or polling would keep it alive.
            const store = makeStore({
                options: {
                    ...defaultTestConfig,
                    connectionIdleTimeoutMs: 0,
                    connectionConnectTimeoutMs: 1000,
                },
            });
            managerFactory = (): ConnectionManager => new ConnectingManager();
            const registry = store.view();
            const entry = await registry.connect({
                settings: { connectionString: "mongodb://host:27017" },
            });

            for (let i = 0; i < 10; i++) {
                await registry.get(entry.connectionId);
                await vi.advanceTimersByTimeAsync(500);
            }

            await expect(registry.peek(entry.connectionId)).resolves.toBeUndefined();
        });

        it("stops reaping after closeAll", async () => {
            const store = makeStore({
                options: { ...defaultTestConfig, connectionIdleTimeoutMs: 1000 },
            });
            const registry = store.view();
            await registry.connect({
                settings: { connectionString: "mongodb://host:27017" },
            });

            await store.closeAll();
            await expect(store.view().find(() => true)).resolves.toHaveLength(0);
        });
    });

    describe("atlasClusterSlug", () => {
        it("combines the project and cluster names", () => {
            expect(atlasClusterSlug("Test Project", "Cluster0")).toBe("test-project-cluster0");
        });

        it("uses the cluster name alone when the project name is unknown", () => {
            expect(atlasClusterSlug(undefined, "Cluster0")).toBe("cluster0");
        });

        it("truncates the project half so the full cluster slug survives within the budget", () => {
            const slug = atlasClusterSlug("An Extremely Long Atlas Project Name That Never Ends", "Cluster0");
            expect(slug.length).toBeLessThanOrEqual(40);
            expect(slug.endsWith("-cluster0")).toBe(true);
        });
    });
});
