import { randomBytes } from "crypto";
import type { NodeDriverServiceProvider } from "@mongosh/service-provider-node-driver";
import type { Keychain, LoggerBase } from "@mongodb-js/mcp-core";
import type { AtlasClusterConnectionInfo } from "@mongodb-js/mcp-types";
import type { AnyConnectionState, ConnectionManager, ConnectionSettings } from "./connectionManager.js";
import { ErrorCodes, MongoDBError } from "./errors.js";

/**
 * The reserved, well-known id of the connection seeded from the `connectionString`
 * config option. Deliberately has no random suffix: it is meant to be citable in
 * docs and tool descriptions, there is exactly one per server, and guessing it on
 * a server without a configured connection string fails with an instructive error.
 */
export const PRECONFIGURED_CONNECTION_ID = "preconfigured";

/**
 * Allowed shape of a name in the `connectionStrings` config option. The name is
 * used verbatim as the connectionId of the connection seeded from it, so it is
 * kept short and free of characters that need quoting.
 */
export const CONNECTION_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

const NAME_SUFFIX_BYTES = 2;
const MAX_SLUG_LENGTH = 40;

export type ConnectionSource = "explicit" | "preconfigured";

export type CreateConnectionEntryOptions = {
    /**
     * Label for the connection — e.g. a host or cluster name. Stored on the
     * entry slugified and disambiguated with a short random suffix, and
     * surfaced in connection listings. Labels are not identifiers: connections
     * are only ever addressed by their opaque connectionId.
     */
    name: string;
    /**
     * Name of the MCP client the connection is established for; embedded in
     * the driver `appName` so connections are attributable in server logs.
     */
    clientName?: string;
    /**
     * Cleanup invoked when the connection is revoked (explicit disconnect,
     * connection-limit overflow, or store shutdown) — e.g. deleting
     * credentials provisioned for the connection. Runs at most once; failures
     * are logged, never thrown.
     */
    onRevoke?: () => Promise<void>;
    /**
     * The Atlas cluster the connection addresses, when known. Marks the
     * connection as an Atlas one for telemetry attribution, the `atlas` host
     * type, and cluster lookups such as `pause-resume-cluster`.
     */
    atlasCluster?: AtlasClusterConnectionInfo;
};

export type CreateConnectionOptions = {
    /** The connection string and driver options to dial with. */
    settings: ConnectionSettings;
    /**
     * Optional label for the connection. Stored on the entry slugified and
     * disambiguated with a short random suffix, and surfaced in connection
     * listings. Generated from the Atlas cluster name or the connection
     * string's host when omitted. Labels are not identifiers: connections are
     * only ever addressed by their opaque connectionId.
     */
    name?: string;
    /**
     * Name of the MCP client the connection is established for; embedded in
     * the driver `appName` so connections are attributable in server logs.
     */
    clientName?: string;
    /**
     * The Atlas cluster the connection addresses, when known. Marks the
     * connection as an Atlas one for telemetry attribution, the `atlas` host
     * type, and cluster lookups such as `pause-resume-cluster`.
     */
    atlasCluster?: AtlasClusterConnectionInfo;
};

/**
 * A named collection of MongoDB connections addressed by opaque connection
 * ids ("handles"). Consumers establish connections via
 * {@link ConnectionRegistry.connect} (or {@link ConnectionRegistry.createEntry}
 * when they drive the dialing themselves) and refer to them everywhere else by
 * the returned entry's id.
 *
 * A registry is always fully bound to the connections it can see: instances
 * are obtained from {@link MCPConnectionStore.view} (which fixes the
 * visibility scope at creation time) or supplied by an embedder. Consequently
 * no method takes any notion of caller identity, scope, or context.
 *
 * Every method is asynchronous: implementations may hold entries in memory
 * (like the default store) or back them with external storage, doing I/O on
 * each lookup.
 */
export interface ConnectionRegistry {
    /** Creates an entry without dialing it, for callers that drive the dial themselves (e.g. retrying connect flows). */
    createEntry(opts: CreateConnectionEntryOptions): Promise<ConnectionEntry>;
    /** Creates an entry and dials it. A failed dial leaves no entry behind. */
    connect(opts: CreateConnectionOptions): Promise<ConnectionEntry>;
    /** Looks up an entry and marks it as used. */
    get(connectionId: string): Promise<ConnectionEntry | undefined>;
    /** Looks up an entry without affecting LRU ordering (telemetry, error handling). */
    peek(connectionId: string): Promise<ConnectionEntry | undefined>;
    /** Entries matching a predicate, without affecting LRU ordering. */
    find(predicate?: (entry: ConnectionEntry) => boolean): Promise<ConnectionEntry[]>;
    /** Resolves a handle to a live service provider; throws `UnknownConnectionId` for absent handles. */
    resolve(connectionId: string): Promise<NodeDriverServiceProvider>;
    /**
     * Closes the identified connection. Explicit entries are revoked — the
     * connectionId stops resolving; the preconfigured entry is closed but
     * remains available and re-dials on next use. Throws `UnknownConnectionId`
     * for absent handles, like {@link ConnectionRegistry.resolve}.
     */
    disconnect(connectionId: string): Promise<void>;
    /**
     * Releases the connections this registry object owns. Called when the
     * session holding the registry closes; implementations whose connections
     * outlive a session (shared or durable registries) should make this a
     * no-op.
     */
    close(): Promise<void>;
}

type ConnectionEntryOptions = {
    connectionId: string;
    name: string;
    source: ConnectionSource;
    manager: ConnectionManager;
    onRevoke?: () => Promise<void>;
    atlasCluster?: AtlasClusterConnectionInfo;
    /** The immutable redaction keychain used to scrub connection strings from captured errors. Required. */
    keychain: Keychain;
};

/**
 * A named connection held by a {@link ConnectionRegistry}. Each entry owns its
 * own {@link ConnectionManager} (dialing, state machine, OIDC handling), so the
 * registry is a collection of independent connection lifecycles keyed by handle.
 */
export class ConnectionEntry {
    /**
     * The opaque handle the connection is addressed by — a UUID with no
     * derivable structure. The one exception is the preconfigured entry, whose
     * id is the well-known literal "preconfigured".
     */
    readonly connectionId: string;
    /**
     * Human/model-readable label: the supplied or generated name, slugified
     * and suffixed for disambiguation (e.g. `my-project-cluster0-4f2a`).
     */
    readonly name: string;
    readonly source: ConnectionSource;
    /**
     * The Atlas cluster this entry addresses, if any. Fixed at creation: the
     * cluster identifies the handle, independently of whether a live
     * connection to it exists right now.
     */
    readonly atlasCluster?: AtlasClusterConnectionInfo;
    readonly createdAt: Date = new Date();
    lastUsedAt: Date = new Date();
    lastError?: string;

    /** Revocation cleanup armed at creation; see {@link CreateConnectionEntryOptions.onRevoke}. */
    private onRevoke?: () => Promise<void>;

    private readonly manager: ConnectionManager;
    private readonly keychain: Keychain;

    constructor({ connectionId, name, source, manager, onRevoke, atlasCluster, keychain }: ConnectionEntryOptions) {
        this.connectionId = connectionId;
        this.name = name;
        this.source = source;
        this.manager = manager;
        this.onRevoke = onRevoke;
        this.atlasCluster = atlasCluster;
        this.keychain = keychain;
    }

    get state(): AnyConnectionState {
        return this.manager.currentConnectionState;
    }

    /**
     * Server-side time limit in milliseconds for operations on this
     * connection, applied by tools as `maxTimeMS`. `undefined` while the entry
     * is not connected or when no limit was resolved for it.
     */
    get operationTimeoutMs(): number | undefined {
        const state = this.state;
        return state.tag === "connected" ? state.operationTimeoutMs : undefined;
    }

    /**
     * Invokes the revocation cleanup supplied at creation and disarms it, so
     * the cleanup runs at most once even when triggered both directly and by
     * a later revocation.
     */
    async runRevokeCleanup(): Promise<void> {
        const onRevoke = this.onRevoke;
        this.onRevoke = undefined;
        await onRevoke?.();
    }

    async connect(settings: ConnectionSettings): Promise<AnyConnectionState> {
        try {
            // An Atlas cluster reached through a private or mesh address is
            // not recognizable from its connection string alone.
            const state = await this.manager.connect(
                this.atlasCluster !== undefined ? { ...settings, hostType: "atlas" } : { ...settings }
            );
            this.lastError = undefined;
            return state;
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            // The driver/arg-parser error can embed the connection string verbatim (e.g. a
            // malformed URI), which may contain credentials. lastError is read back later by
            // list-connections, so it has to be redacted here at the point of capture, not
            // only where the response for this call happens to be built.
            this.lastError = this.keychain.redact(message);
            throw error;
        }
    }

    /**
     * Returns the live service provider or throws a `NotConnectedToMongoDB` error
     * describing why the entry is not usable (Atlas dial still in progress, OIDC
     * flow pending, or plain not connected).
     */
    getServiceProvider(): NodeDriverServiceProvider {
        const state = this.state;
        if (state.tag === "connected") {
            return state.serviceProvider;
        }

        if (this.atlasCluster && (state.tag === "connecting" || state.tag === "disconnected")) {
            throw new MongoDBError(
                ErrorCodes.NotConnectedToMongoDB,
                `Connection "${this.connectionId}" is still being established to Atlas cluster "${this.atlasCluster.clusterName}", try again in a few seconds.`
            );
        }

        throw new MongoDBError(ErrorCodes.NotConnectedToMongoDB, `Connection "${this.connectionId}" is not connected.`);
    }

    /**
     * Like {@link getServiceProvider}, but waits for an in-flight OIDC
     * auth-code flow to finish. Device flow (including a flow that switches to
     * it mid-wait) still fails fast so the caller can surface its URL/user
     * code. Used for the preconfigured connection only.
     */
    async getServiceProviderWhenReady(): Promise<NodeDriverServiceProvider> {
        const state = this.state;
        if (state.tag === "connecting" && state.oidcConnectionType === "oidc-auth-flow") {
            return this.waitForAuthCode(state.serviceProvider);
        }

        return this.getServiceProvider();
    }

    /**
     * Awaits an auth-code connection, but stops as soon as the plugin switches
     * the flow to device flow: that flow needs the caller to surface the
     * verification URL/code, so blocking on it would hide them.
     */
    private async waitForAuthCode(
        serviceProvider: Promise<NodeDriverServiceProvider>
    ): Promise<NodeDriverServiceProvider> {
        const deviceFlowError = (): MongoDBError =>
            new MongoDBError(
                ErrorCodes.NotConnectedToMongoDB,
                `Connection "${this.connectionId}" switched to device flow.`
            );
        let rejectDeviceFlow!: (error: unknown) => void;
        const deviceFlow = new Promise<never>((_, reject) => {
            rejectDeviceFlow = reject;
        });
        const onStateChange = (next: AnyConnectionState): void => {
            if (next.tag === "connecting" && next.oidcConnectionType === "oidc-device-flow") {
                rejectDeviceFlow(deviceFlowError());
            }
        };
        this.manager.events.on("connection-request", onStateChange);
        try {
            // The switch may have happened between reading the state and
            // attaching the listener, so re-check before awaiting.
            if (this.state.tag === "connecting" && this.state.oidcConnectionType === "oidc-device-flow") {
                rejectDeviceFlow(deviceFlowError());
            }
            return await Promise.race([serviceProvider, deviceFlow]);
        } catch (error: unknown) {
            if (error instanceof MongoDBError) {
                throw error;
            }
            const message = error instanceof Error ? error.message : String(error);
            throw new MongoDBError(
                ErrorCodes.NotConnectedToMongoDB,
                `Failed to authenticate connection "${this.connectionId}": ${message}`
            );
        } finally {
            this.manager.events.off("connection-request", onStateChange);
        }
    }

    async isSearchSupported(logger: LoggerBase): Promise<boolean> {
        const state = this.state;
        if (state.tag === "connected") {
            return state.isSearchSupported(logger);
        }
        return false;
    }

    async assertSearchSupported(logger: LoggerBase): Promise<void> {
        if (!(await this.isSearchSupported(logger))) {
            throw new MongoDBError(
                ErrorCodes.AtlasSearchNotSupported,
                "Atlas Search is not supported in the current cluster."
            );
        }
    }

    async close(): Promise<void> {
        await this.manager.close();
    }
}

/**
 * Slug source for Atlas cluster handles: `<projectName>-<clusterName>`.
 * Cluster names are only unique within a project, so the project name
 * disambiguates; when the combination exceeds the slug budget, the project
 * half is truncated first so the cluster name always survives.
 */
export function atlasClusterSlug(projectName: string | undefined, clusterName: string): string {
    const clusterSlug = slugify(clusterName);
    const projectSlug = projectName
        ? slugify(projectName).slice(0, Math.max(0, MAX_SLUG_LENGTH - clusterSlug.length - 1))
        : "";
    return projectSlug ? `${projectSlug}-${clusterSlug}` : clusterSlug;
}

export function buildEntryName(rawName: string): string {
    // Names with no alphanumeric characters slugify to the empty string.
    const slug = slugify(rawName) || "connection";
    return `${slug}-${randomBytes(NAME_SUFFIX_BYTES).toString("hex")}`;
}

/**
 * Reduces a label to lowercase alphanumerics separated by single hyphens
 * (e.g. `My Project/Cluster0` → `my-project-cluster0`), capped at
 * {@link MAX_SLUG_LENGTH}. Can return the empty string if the label contains
 * no alphanumeric characters.
 */
function slugify(value: string): string {
    // After the collapsing replace, hyphens never repeat, so trimming a single
    // leading/trailing hyphen is complete — and keeps the trim regexes free of
    // quantifiers that backtrack polynomially on untrusted input.
    return value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, MAX_SLUG_LENGTH)
        .replace(/-$/, "");
}
