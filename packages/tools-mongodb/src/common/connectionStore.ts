import { getRandomUUID, LogId } from "@mongodb-js/mcp-core";
import type { Keychain, LoggerBase } from "@mongodb-js/mcp-core";
import type { NodeDriverServiceProvider } from "@mongosh/service-provider-node-driver";
import { ConnectionString } from "mongodb-connection-string-url";
import { generateConnectionInfoFromCliArgs } from "@mongosh/arg-parser";
import type { DeviceId } from "../helpers/deviceId.js";
import type { ServerMetadata } from "@mongodb-js/mcp-types";
import type { ConnectionInfo } from "./connectionInfo.js";
import type { ConnectionDriverConfig, ConnectionManager } from "./connectionManager.js";
import { MCPConnectionManager } from "./connectionManager.js";
import { ErrorCodes, MongoDBError } from "./errors.js";
import type {
    ConnectionRegistry,
    CreateConnectionEntryOptions,
    CreateConnectionOptions,
} from "./connectionRegistry.js";
import {
    buildEntryName,
    CONNECTION_NAME_PATTERN,
    ConnectionEntry,
    PRECONFIGURED_CONNECTION_ID,
} from "./connectionRegistry.js";

/**
 * Structural subset of the embedder's configuration that the store reads: the
 * store-level knobs plus every config field mongosh's arg-parser maps into
 * the derived connection string / driver options
 * ({@link ConnectionDriverConfig}), so tool-initiated connects apply the
 * server's auth/OIDC/TLS configuration exactly like the preconfigured dial.
 *
 * Kept structural so the embedder's full config satisfies this shape without
 * the store depending on it directly.
 */
export type ConnectionStoreConfig = ConnectionDriverConfig & {
    /**
     * Configured connection strings, keyed by connectionId. Each one seeds a
     * pinned entry that is dialed on first use.
     */
    connectionStrings: Record<string, string>;
    maxActiveConnections: number;
    /**
     * Milliseconds a connection may stay unused before the idle reaper closes
     * it. `0` disables reaping (default 600_000 / 10 minutes).
     */
    connectionIdleTimeoutMs: number;
    /**
     * Milliseconds a connection may stay in the `connecting` state before the
     * reaper closes it, so a stalled dial cannot pin a connection forever. `0`
     * disables it. Separate from `connectionIdleTimeoutMs` so lowering the idle
     * timeout does not abort a legitimate multi-minute OIDC flow. Optional;
     * defaults to {@link DEFAULT_CONNECTION_CONNECT_TIMEOUT_MS}.
     */
    connectionConnectTimeoutMs?: number;
    /**
     * Milliseconds a configured (pinned) connection may stay unused before the
     * idle reaper closes its pool. Unlike {@link connectionIdleTimeoutMs} the
     * entry is kept, so its connectionId stays valid and the next resolve
     * redials. `0` or omitted disables (configured connections stay open).
     */
    preconfiguredConnectionIdleTimeoutMs?: number;
    transport: "stdio" | "http";
    httpHost: string;
    /** Client-side operation timeout (CSOT) applied as the driver `timeoutMS`. */
    timeoutMs?: number;
    /** @deprecated Use `timeoutMs`. Resolved here so directly-constructed configs keep working. */
    maxTimeMS?: number;
};

/**
 * Default deadline (ms) a connection may stay `connecting` before the reaper
 * closes it. Shared with the CLI's `connectionConnectTimeoutMs` schema default.
 */
export const DEFAULT_CONNECTION_CONNECT_TIMEOUT_MS = 600_000;

/**
 * Fallback server metadata used when the embedder does not supply any. The cli
 * normally passes richer metadata through the session; embedders that care
 * about driver `appName` attribution should pass `serverMetadata` in
 * {@link ConnectionStoreOptions}.
 */
const DEFAULT_SERVER_METADATA: ServerMetadata = {
    mcpServerName: "mongodb-mcp-server",
    version: "0.0.0",
};

export type ConnectionStoreOptions = {
    /**
     * Connection-level configuration the store reads: the preconfigured
     * connection string, per-scope connection limit, transport, and OIDC
     * browser hint.
     */
    options: ConnectionStoreConfig;
    logger: LoggerBase;
    deviceId: DeviceId;
    /** Server metadata embedded in the driver `appName`; a generic default is used when omitted. */
    serverMetadata?: ServerMetadata;
    /**
     * The immutable redaction keychain used to scrub connection strings and
     * credentials from captured `lastError` values. Required.
     */
    keychain: Keychain;
};

type StoredConnection = {
    entry: ConnectionEntry;
    /**
     * Visibility scope the entry was created under; `undefined` means shared
     * (the preconfigured entry, or entries created through an unbound view).
     * Store bookkeeping — deliberately not exposed on the entry itself.
     */
    scope?: string;
};

/**
 * Owns the app-level storage and lifecycle of MongoDB connection handles: the
 * entry map, the preconfigured entry seeded from a configured connection
 * string, per-scope connection limits, and shutdown. Consumers never hold the
 * store directly — they access entries through {@link ConnectionRegistry}
 * views minted with {@link MCPConnectionStore.view}.
 */
export class MCPConnectionStore {
    private readonly entries = new Map<string, StoredConnection>();
    private readonly options: ConnectionStoreConfig;
    private readonly logger: LoggerBase;
    private readonly deviceId: DeviceId;
    private readonly serverMetadata: ServerMetadata;
    private readonly connectionIdleTimeoutMs: number;
    private readonly connectionConnectTimeoutMs: number;
    private readonly preconfiguredConnectionIdleTimeoutMs: number;
    private readonly keychain: Keychain;
    /** In-flight dial per pinned entry, keyed by connectionId, so concurrent resolves share one dial. */
    private readonly preconfiguredDials = new Map<string, Promise<void>>();
    /** In-flight close per pinned entry (never rejects), so resolve() waits instead of reusing a closing provider. */
    private readonly pinnedCloses = new Map<string, Promise<void>>();
    private sweepTimer?: ReturnType<typeof setInterval>;
    /** Set while a sweep runs, so a tick that fires mid-sweep is skipped instead of reaping the same entries again. */
    private sweeping = false;

    constructor(options: ConnectionStoreOptions) {
        const { options: config, logger, deviceId, serverMetadata, keychain } = options;
        this.options = config;
        this.logger = logger;
        this.deviceId = deviceId;
        this.serverMetadata = serverMetadata ?? DEFAULT_SERVER_METADATA;
        this.connectionIdleTimeoutMs = config.connectionIdleTimeoutMs;
        this.connectionConnectTimeoutMs = config.connectionConnectTimeoutMs ?? DEFAULT_CONNECTION_CONNECT_TIMEOUT_MS;
        this.preconfiguredConnectionIdleTimeoutMs = config.preconfiguredConnectionIdleTimeoutMs ?? 0;
        this.keychain = keychain;

        this.startSweeper();

        for (const connectionId of Object.keys(this.options.connectionStrings)) {
            // Validated here as well as in the CLI config schema, since embedders construct the store directly.
            if (!CONNECTION_NAME_PATTERN.test(connectionId)) {
                throw new Error(
                    `Invalid connection name "${connectionId}": names may only contain letters, digits, '.', '_' and '-' (max 64 characters).`
                );
            }
            this.seedPreconfigured(connectionId);
        }
    }

    /**
     * Registers a pinned entry for a configured connection string. Nothing is
     * dialed here: the entry connects on its first resolve and redials after a
     * disconnect or failure, so configuring many deployments costs no
     * connections until they are used.
     */
    private seedPreconfigured(connectionId: string): void {
        this.entries.set(connectionId, {
            entry: new ConnectionEntry({
                connectionId,
                name: connectionId,
                source: "preconfigured",
                manager: this.createConnectionManager(),
                keychain: this.keychain,
            }),
        });
    }

    /**
     * Transport / browser hints for OIDC auth-type inference, derived from the
     * subset of the user config the store is given.
     */
    private connectionInfo(): ConnectionInfo {
        return {
            transport: this.options.transport,
            httpHost: this.options.httpHost,
            browser: this.options.browser,
        };
    }

    /**
     * Creates the per-entry {@link ConnectionManager} the store seeds and
     * dials with. Override in a subclass to supply a custom implementation
     * (tests, embedders) — the default dials with
     * {@link MCPConnectionManager} configured from the store's options.
     * Invoked from the constructor when a preconfigured connection string is
     * present, so overrides must not rely on subclass state initialized after
     * `super()`.
     */
    protected createConnectionManager(): ConnectionManager {
        return new MCPConnectionManager({
            logger: this.logger,
            deviceId: this.deviceId,
            serverMetadata: this.serverMetadata,
            connectionInfo: this.connectionInfo(),
            // The store options are a ConnectionDriverConfig superset;
            // the extra store-level fields (connectionStrings,
            // maxActiveConnections, transport, httpHost) are not read
            // by mongosh's arg-parser, so passing the whole object is
            // equivalent to passing just the driver fields.
            driverConfig: this.options,
            timeoutMs: this.options.timeoutMs ?? this.options.maxTimeMS,
        });
    }

    /**
     * Returns a {@link ConnectionRegistry} over this store. When `scope` is
     * provided, entries created through the returned registry are tagged with
     * it and the registry only surfaces entries of that scope plus shared ones
     * (`entry.scope === undefined`, e.g. the preconfigured entry) — invisible
     * handles behave exactly like absent ones. When `scope` is omitted, the
     * registry sees every entry and creates shared ones.
     *
     * `owned` controls what {@link ConnectionRegistry.close} does: an owned
     * registry disconnects every entry it can reach (the preconfigured entry
     * is closed-but-kept per its usual disconnect semantics), an unowned one
     * does nothing. It defaults to whether the view is scoped: scoped entries
     * are unreachable once their scope holder is gone, while an unbound view's
     * entries are shared and must outlive it.
     */
    view({ scope, owned = scope !== undefined }: { scope?: string; owned?: boolean } = {}): ConnectionRegistry {
        const visible = (stored: StoredConnection | undefined): stored is StoredConnection =>
            stored !== undefined && (scope === undefined || stored.scope === undefined || stored.scope === scope);

        const peek = (connectionId: string): Promise<ConnectionEntry | undefined> => {
            const stored = this.entries.get(connectionId);
            return Promise.resolve(visible(stored) ? stored.entry : undefined);
        };

        const get = async (connectionId: string): Promise<ConnectionEntry | undefined> => {
            const entry = await peek(connectionId);
            if (entry) {
                entry.lastUsedAt = new Date();
            }
            return entry;
        };

        const disconnect = async (connectionId: string): Promise<void> => {
            const entry = await peek(connectionId);
            if (!entry) {
                throw new MongoDBError(
                    ErrorCodes.UnknownConnectionId,
                    `Connection "${connectionId}" does not exist or has expired.`
                );
            }
            if (entry.source === "preconfigured") {
                // A startup dial may still be in flight; wait for it first,
                // otherwise this close is a no-op (the manager is still
                // disconnected) and the dial's connection survives it.
                await this.preconfiguredDials.get(entry.connectionId)?.catch(() => undefined);
                await this.closePinned(entry);
                return;
            }
            await this.revoke(entry);
        };

        return {
            createEntry: (opts: CreateConnectionEntryOptions): Promise<ConnectionEntry> =>
                Promise.resolve(this.addEntry({ ...opts, scope })),

            connect: async ({
                settings,
                name,
                clientName,
                atlasCluster,
            }: CreateConnectionOptions): Promise<ConnectionEntry> => {
                name ??= atlasCluster?.clusterName ?? hostFromConnectionString(settings.connectionString);
                const entry = this.addEntry({ name, clientName, scope, atlasCluster });
                try {
                    await entry.connect(settings);
                } catch (error: unknown) {
                    this.entries.delete(entry.connectionId);
                    await entry.close().catch(() => undefined);
                    throw error;
                }
                await this.enforceLimit(scope);
                return entry;
            },

            get,
            peek,

            find: (predicate?: (entry: ConnectionEntry) => boolean): Promise<ConnectionEntry[]> =>
                Promise.resolve(
                    [...this.entries.values()]
                        .filter((stored) => visible(stored) && (predicate?.(stored.entry) ?? true))
                        .map((stored) => stored.entry)
                ),

            resolve: async (connectionId: string): Promise<NodeDriverServiceProvider> => {
                const entry = await get(connectionId);
                if (!entry) {
                    throw new MongoDBError(
                        ErrorCodes.UnknownConnectionId,
                        `Connection "${connectionId}" does not exist or has expired.`
                    );
                }

                if (entry.source === "preconfigured") {
                    // The manager reports `connected` until an in-flight close
                    // finishes; wait for it so we redial instead of handing out
                    // a provider that is being closed.
                    await this.pinnedCloses.get(entry.connectionId);
                    if (entry.state.tag === "disconnected" || entry.state.tag === "errored") {
                        await this.dialPreconfigured(entry);
                    }
                    // Configured connections wait for OIDC auth so the first tool call
                    // succeeds; explicit connections fail fast (caller can retry).
                    return entry.getServiceProviderWhenReady();
                }

                return entry.getServiceProvider();
            },

            disconnect,

            close: async (): Promise<void> => {
                if (!owned) {
                    return;
                }
                const reachable = [...this.entries.values()].filter((stored) =>
                    scope === undefined ? true : stored.scope === scope
                );
                await Promise.allSettled(reachable.map((stored) => disconnect(stored.entry.connectionId)));
            },
        };
    }

    /**
     * Dials the preconfigured connection ahead of the first tool call so
     * interactive auth flows get a head start. No-op without a configured
     * connection string or when already dialing; failures are logged, not
     * thrown, so startup is never blocked (the lazy path retries). Named
     * connections are not dialed here: they connect on first use, so a server
     * configured with many deployments does not open them all (or start
     * several auth flows) at startup.
     */
    async connectPreconfigured(): Promise<void> {
        const entry = this.entries.get(PRECONFIGURED_CONNECTION_ID)?.entry;
        if (!entry || entry.state.tag === "connected" || entry.state.tag === "connecting") {
            return;
        }

        try {
            await this.dialPreconfigured(entry);
        } catch {
            // dialPreconfigured already logged the failure; a later resolve retries.
        }
    }

    /** Closes and removes every entry, including the preconfigured one. For process/runner shutdown. */
    async closeAll(): Promise<void> {
        this.stopSweeper();
        const stored = [...this.entries.values()];
        this.entries.clear();
        await Promise.allSettled(stored.map(({ entry }) => this.revoke(entry)));
    }

    /**
     * Releases connections that have been idle past {@link connectionIdleTimeoutMs}.
     * This restores the per-session lifetime bound the sessionful model provided
     * (session idle timeout closed its connections) now that connections in
     * named/global scopes have no other natural teardown. Reaping routes through
     * {@link revoke} so temp-user cleanup, list-connections removal, and the
     * revocation log behave exactly as an LRU overflow.
     *
     * A dial is left alone until it exceeds {@link connectionConnectTimeoutMs}.
     *
     * Configured connections are pinned (auto-redial on next resolve), so they
     * are never revoked here. When {@link preconfiguredConnectionIdleTimeoutMs}
     * is set, an idle configured connection is only closed — the same as the
     * disconnect tool does for it — so its connectionId stays valid and the
     * next tool call redials. An in-progress configured dial is left alone.
     */
    private async sweepIdleConnections(): Promise<void> {
        const now = Date.now();
        const expired: ConnectionEntry[] = [];
        const idlePinned: ConnectionEntry[] = [];
        for (const { entry } of this.entries.values()) {
            if (entry.source === "preconfigured") {
                if (this.isIdlePinned(entry, now)) {
                    idlePinned.push(entry);
                }
                continue;
            }
            if (entry.state.tag === "connecting") {
                // Measure from when the dial started, not lastUsedAt: resolving
                // a stalled connection refreshes lastUsedAt and would reset the
                // deadline.
                if (
                    this.connectionConnectTimeoutMs > 0 &&
                    now - entry.state.startedAt > this.connectionConnectTimeoutMs
                ) {
                    expired.push(entry);
                }
                continue;
            }
            if (this.connectionIdleTimeoutMs > 0 && now - entry.lastUsedAt.getTime() > this.connectionIdleTimeoutMs) {
                expired.push(entry);
            }
        }
        for (const entry of expired) {
            this.entries.delete(entry.connectionId);
            await this.revoke(entry);
        }
        for (const entry of idlePinned) {
            // The awaits above (and earlier closes) yield, so a tool call may have
            // used this entry since the snapshot; re-check right before closing.
            // From here to closePinned registering the close there is no await,
            // and resolve() waits on that registered close.
            if (!this.isIdlePinned(entry, Date.now())) {
                continue;
            }
            this.logger.info({
                id: LogId.connectionRegistryIdleClosed,
                context: "connectionRegistry",
                message: `Closing configured connection "${entry.connectionId}" after ${this.preconfiguredConnectionIdleTimeoutMs}ms without use; it reconnects on next use.`,
            });
            try {
                await this.closePinned(entry);
            } catch {
                // best-effort: a failed close leaves the entry errored, and the next resolve redials it
            }
        }
    }

    /**
     * Whether a configured entry should be closed by the idle reaper now: the
     * timeout is enabled, the entry is still the stored one, it is connected,
     * no dial or close is in flight, and it has been unused past the timeout.
     */
    private isIdlePinned(entry: ConnectionEntry, now: number): boolean {
        return (
            this.preconfiguredConnectionIdleTimeoutMs > 0 &&
            this.entries.get(entry.connectionId)?.entry === entry &&
            entry.state.tag === "connected" &&
            !this.preconfiguredDials.has(entry.connectionId) &&
            !this.pinnedCloses.has(entry.connectionId) &&
            now - entry.lastUsedAt.getTime() > this.preconfiguredConnectionIdleTimeoutMs
        );
    }

    /**
     * Closes a configured entry's provider while keeping the entry (it redials
     * on next resolve). Concurrent callers share one close, and resolve() waits
     * for it, since the manager keeps reporting `connected` until the provider
     * close finishes.
     */
    private closePinned(entry: ConnectionEntry): Promise<void> {
        const { connectionId } = entry;
        const inFlight = this.pinnedCloses.get(connectionId);
        if (inFlight) {
            return inFlight;
        }
        const closing = entry.close().finally(() => {
            this.pinnedCloses.delete(connectionId);
        });
        this.pinnedCloses.set(
            connectionId,
            closing.catch(() => undefined)
        );
        return closing;
    }

    private startSweeper(): void {
        // Reap on the shortest enabled timeout's cadence; a `0` timeout disables its rule.
        const cadences = [
            this.connectionIdleTimeoutMs,
            this.connectionConnectTimeoutMs,
            this.preconfiguredConnectionIdleTimeoutMs,
        ].filter((ms) => ms > 0);
        if (cadences.length === 0) {
            return;
        }
        const cadence = Math.min(...cadences);
        this.sweepTimer = setInterval(() => {
            // A sweep awaits each close, which can outlast a short interval. The
            // snapshot of a running sweep still holds entries it has not reaped
            // yet, so an overlapping sweep would reap them a second time.
            if (this.sweeping) {
                return;
            }
            this.sweeping = true;
            void this.sweepIdleConnections().finally(() => {
                this.sweeping = false;
            });
        }, cadence);
        // Browser-safe: unref() is a Node-only method that keeps the timer from
        // holding the process open; skip it when unavailable (e.g. in a web build).
        if (typeof this.sweepTimer?.unref === "function") {
            this.sweepTimer.unref();
        }
    }

    private stopSweeper(): void {
        if (this.sweepTimer) {
            clearInterval(this.sweepTimer);
            this.sweepTimer = undefined;
        }
    }

    private addEntry({
        name,
        clientName,
        scope,
        onRevoke,
        atlasCluster,
    }: CreateConnectionEntryOptions & { scope?: string }): ConnectionEntry {
        const manager = this.createConnectionManager();
        if (clientName) {
            manager.setClientName(clientName);
        }

        const entry = new ConnectionEntry({
            connectionId: getRandomUUID(),
            name: buildEntryName(name),
            source: "explicit",
            manager,
            onRevoke,
            atlasCluster,
            keychain: this.keychain,
        });
        this.entries.set(entry.connectionId, { entry, scope });
        void this.enforceLimit(scope);
        return entry;
    }

    private async dialPreconfigured(entry: ConnectionEntry): Promise<void> {
        const { connectionId } = entry;
        let dial = this.preconfiguredDials.get(connectionId);
        if (!dial) {
            dial = (async (): Promise<void> => {
                const connectionInfo = generateConnectionInfoFromCliArgs({
                    // Same rationale as in the constructor: mongosh only consumes
                    // known CLI-option keys, so spreading the whole store config is
                    // fine and keeps the preconfigured dial on equal footing with
                    // tool-initiated connects.
                    ...this.options,
                    // Read at dial time rather than captured at seeding, like the
                    // single connection string always was.
                    connectionSpecifier: this.options.connectionStrings[connectionId],
                });
                await entry.connect(connectionInfo);
                // The store may have been closed while the dial was in flight, in
                // which case the entry is no longer reachable — close the provider
                // we just created instead of leaking it.
                if (this.entries.get(connectionId)?.entry !== entry) {
                    await entry.close().catch(() => undefined);
                }
            })().finally(() => {
                this.preconfiguredDials.delete(connectionId);
            });
            this.preconfiguredDials.set(connectionId, dial);
        }

        try {
            await dial;
        } catch (error: unknown) {
            this.logger.error({
                id: LogId.connectionRegistryDialFailure,
                context: "connectionRegistry",
                message: `Failed to connect using the configured connection string for "${connectionId}": ${error as string}`,
            });
            const fallbackMessage = error instanceof Error ? error.message : String(error);
            throw new MongoDBError(ErrorCodes.MisconfiguredConnectionString, entry.lastError ?? fallbackMessage);
        }
    }

    /**
     * Enforces `maxActiveConnections` per scope, counting explicit entries only
     * (the preconfigured entry is pinned). Per-scope counting means one scope
     * (e.g. session) cannot evict another's handles.
     */
    private async enforceLimit(scope: string | undefined): Promise<void> {
        while (true) {
            const scoped = [...this.entries.values()].filter(
                (stored) => stored.entry.source !== "preconfigured" && stored.scope === scope
            );
            if (scoped.length <= this.options.maxActiveConnections) {
                return;
            }
            const lru = scoped.sort((a, b) => a.entry.lastUsedAt.getTime() - b.entry.lastUsedAt.getTime())[0];
            if (!lru) {
                return;
            }
            this.logger.info({
                id: LogId.connectionRegistryRevoked,
                context: "connectionRegistry",
                message: `Revoking least-recently-used connection "${lru.entry.connectionId}" because its scope exceeded ${this.options.maxActiveConnections} connections.`,
            });
            this.entries.delete(lru.entry.connectionId);
            await this.revoke(lru.entry);
        }
    }

    private async revoke(entry: ConnectionEntry): Promise<void> {
        this.entries.delete(entry.connectionId);
        try {
            await entry.close();
        } catch {
            // best-effort, don't throw on close failure, the entry is already removed from the store
        }

        try {
            await entry.runRevokeCleanup();
        } catch (error: unknown) {
            this.logger.error({
                id: LogId.connectionRegistryRevokeCallbackFailure,
                context: "connectionRegistry",
                message: `Revocation cleanup for connection "${entry.connectionId}" failed: ${error as string}`,
            });
        }
    }
}

/** The first host of the connection string (without port), as a slug source for generated names. */
function hostFromConnectionString(connectionString: string | undefined): string {
    if (!connectionString) {
        return "connection";
    }

    try {
        const host = new ConnectionString(connectionString, { looseValidation: true }).hosts[0];
        return host?.split(":")[0] || "connection";
    } catch {
        return "connection";
    }
}
