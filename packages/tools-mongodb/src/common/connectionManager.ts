import { EventEmitter } from "events";
import { MongoServerError, type MongoClient, type ReadPreferenceMode, type WriteConcernSettings } from "mongodb";
import { NodeDriverServiceProvider } from "@mongosh/service-provider-node-driver";
import { ConnectionString } from "mongodb-connection-string-url";
import {
    generateConnectionInfoFromCliArgs,
    type CliOptions,
    type ConnectionInfo as MongoshConnectionInfo,
} from "@mongosh/arg-parser";
import type { DeviceId } from "../helpers/deviceId.js";
import { MongoDBError, ErrorCodes } from "./errors.js";
import { type LoggerBase, LogId } from "@mongodb-js/mcp-core";
import { type AppNameComponents, setAppNameParamIfMissing } from "../helpers/connectionOptions.js";
import { DEFAULT_OPERATION_TIMEOUT_MS } from "../helpers/constants.js";
import {
    getConnectionStringInfo,
    type ConnectionStringInfo,
    type ConnectionStringHostType,
    type ConnectionInfo,
    type OIDCConnectionAuthType,
} from "./connectionInfo.js";
import type { ServerMetadata } from "@mongodb-js/mcp-types";

export type { ConnectionStringInfo, OIDCConnectionAuthType } from "./connectionInfo.js";

export interface ConnectionSettings extends Omit<MongoshConnectionInfo, "driverOptions"> {
    /**
     * Driver options for the connect. When omitted (or empty), the manager
     * derives both the connection string and the driver options from the
     * server's {@link ConnectionDriverConfig} plus the MCP defaults —
     * mirroring the preconfigured-connection path.
     */
    driverOptions?: MongoshConnectionInfo["driverOptions"];
    /**
     * Overrides the host type inferred from the connection string. An entry
     * bound to an Atlas cluster passes `"atlas"` so a connection through a
     * private or mesh address is still classified as Atlas.
     */
    hostType?: ConnectionStringHostType;
    /**
     * A pre-connected {@link MongoClient} to wrap instead of building one via
     * devtools-connect. When set, the manager skips the devtools-connect path
     * (which builds a per-connection proxy Agent and merges the system CA
     * bundle) and wraps the provided client directly. Callers that dial a
     * plain connection requiring no proxy/OIDC (e.g. a manual X.509 data-plane
     * connect) use this to avoid that per-connection overhead.
     */
    mongoClient?: MongoClient;
}

export type ConnectionTag = "connected" | "connecting" | "disconnected" | "errored";

export interface ConnectionState {
    tag: ConnectionTag;
    connectionStringInfo?: ConnectionStringInfo;
}

const SEARCH_PROBE_COLLECTION_NAME = "test";

/** See https://github.com/mongodb/mongo/blob/master/src/mongo/base/error_codes.yml (SearchNotEnabled). */
const MONGODB_SEARCH_NOT_ENABLED_ERROR_CODE = 31082;

/**
 * Reported by MongoDB < 8.0 without mongot: "$listSearchIndexes stage is only
 * allowed on MongoDB Atlas". Newer servers report SearchNotEnabled instead.
 */
const MONGODB_LIST_SEARCH_INDEXES_ATLAS_ONLY_ERROR_CODE = 6047401;

export const defaultDriverOptions: MongoshConnectionInfo["driverOptions"] = {
    readConcern: {
        level: "local",
    },
    readPreference: "secondaryPreferred",
    writeConcern: {
        w: "majority",
    },
    proxy: { useEnvironmentVariableProxies: true },
    applyProxyToOIDC: true,
};

type DriverOptions = MongoshConnectionInfo["driverOptions"];

/**
 * Connection string option (lowercased) that sets the same value as each
 * MCP-applied driver option. Modifiers such as `readPreferenceTags`,
 * `maxStalenessSeconds`, `journal` and `wtimeoutMS` are not listed: the driver
 * combines them with the client's read preference mode and `w`.
 */
const CONNECTION_STRING_EQUIVALENTS: Record<"readPreference" | "readConcern" | "writeConcern", string> = {
    readPreference: "readpreference",
    readConcern: "readconcernlevel",
    writeConcern: "w",
};

/**
 * Builds the driver options for a connect. Precedence, highest first: the
 * connect's own driver options, the options set in the connection string,
 * the server-configured read preference and write concern, and finally
 * {@link defaultDriverOptions}.
 *
 * The driver lets client options override connection string options, so a
 * configured or default value is left out when the connection string already
 * sets the equivalent option.
 */
function resolveDriverOptions({
    connectionString,
    driverOptions,
    readPreference,
    writeConcern,
}: {
    connectionString: string;
    driverOptions: DriverOptions;
    readPreference?: ReadPreferenceMode;
    writeConcern?: WriteConcernSettings;
}): DriverOptions {
    const fallbacks: DriverOptions = { ...defaultDriverOptions };
    if (readPreference !== undefined) {
        fallbacks.readPreference = readPreference;
    }
    if (writeConcern !== undefined) {
        fallbacks.writeConcern = writeConcern;
    }

    const connectionStringOptions = new Set(
        [...new ConnectionString(connectionString, { looseValidation: true }).searchParams.keys()].map((key) =>
            key.toLowerCase()
        )
    );
    for (const [option, equivalent] of Object.entries(CONNECTION_STRING_EQUIVALENTS)) {
        if (connectionStringOptions.has(equivalent)) {
            delete fallbacks[option as keyof typeof CONNECTION_STRING_EQUIVALENTS];
        }
    }

    return { ...fallbacks, ...driverOptions };
}

export class ConnectionStateConnected implements ConnectionState {
    public tag = "connected" as const;

    public serviceProvider: NodeDriverServiceProvider;
    public connectionStringInfo?: ConnectionStringInfo;
    /**
     * Server-side time limit in milliseconds that tools apply as `maxTimeMS`
     * to the operations they run on this connection. `0` or unset means no
     * limit.
     */
    public readonly operationTimeoutMs?: number;

    constructor({
        serviceProvider,
        connectionStringInfo,
        operationTimeoutMs,
    }: {
        serviceProvider: NodeDriverServiceProvider;
        connectionStringInfo?: ConnectionStringInfo;
        operationTimeoutMs?: number;
    }) {
        this.serviceProvider = serviceProvider;
        this.connectionStringInfo = connectionStringInfo;
        this.operationTimeoutMs = operationTimeoutMs;
    }

    private _isSearchSupported?: boolean;

    public async isSearchSupported(logger: LoggerBase): Promise<boolean> {
        if (this._isSearchSupported === undefined) {
            this._isSearchSupported = await this.probeSearchCapability(logger);
        }

        return this._isSearchSupported;
    }

    private async probeSearchCapability(logger: LoggerBase): Promise<boolean> {
        const databases = await this.buildSearchProbeDatabaseCandidates(logger);

        for (const databaseName of databases) {
            try {
                await this.serviceProvider.getSearchIndexes(databaseName, SEARCH_PROBE_COLLECTION_NAME);
                logger.debug({
                    id: LogId.searchCapabilityProbe,
                    context: "ConnectionStateConnected",
                    message: "Atlas Search capability probe succeeded",
                });
                return true;
            } catch (probeError: unknown) {
                if (
                    probeError instanceof MongoServerError &&
                    (probeError.code === MONGODB_SEARCH_NOT_ENABLED_ERROR_CODE ||
                        probeError.code === MONGODB_LIST_SEARCH_INDEXES_ATLAS_ONLY_ERROR_CODE ||
                        probeError.codeName === "SearchNotEnabled")
                ) {
                    logger.debug({
                        id: LogId.searchCapabilityProbe,
                        context: "ConnectionStateConnected",
                        message: "Atlas Search capability probe: search not enabled on cluster",
                    });

                    return false;
                }

                logger.debug({
                    id: LogId.searchCapabilityProbe,
                    context: "ConnectionStateConnected",
                    message: "Atlas Search capability probe: inconclusive error for database candidate, trying next",
                });
            }
        }

        logger.debug({
            id: LogId.searchCapabilityProbe,
            context: "ConnectionStateConnected",
            message: "Atlas Search capability probe: no success and no SearchNotEnabled; assuming search is supported",
        });

        return true;
    }

    /**
     * Build an ordered list of database names to try for the search index probe.
     * Prefers the driver's initial database from the connection string (when not
     * a system DB), then other non-system databases from listDatabases, then the
     * fallback #mongodb-mcp database.
     */
    private async buildSearchProbeDatabaseCandidates(logger: LoggerBase): Promise<string[]> {
        type ListDatabasesDocument = { databases?: { name?: string }[] };
        let listedNames: string[] = [];
        try {
            const raw = (await this.serviceProvider.listDatabases("")) as ListDatabasesDocument;
            const rows = raw.databases;
            if (Array.isArray(rows)) {
                listedNames = rows
                    .map((row) => row.name)
                    .filter((name): name is string => typeof name === "string" && name.length > 0);
            }
        } catch {
            logger.debug({
                id: LogId.searchCapabilityProbe,
                context: "ConnectionStateConnected",
                message: "listDatabases failed while building Atlas Search probe candidates",
            });
        }

        // System databases that should be skipped when searching for accessible databases
        const SYSTEM_DATABASES = new Set(["admin", "local", "config"]);

        const nonSystem = listedNames
            .filter((name) => !SYSTEM_DATABASES.has(name))
            .slice(0, 10)
            .sort((a, b) => a.localeCompare(b));

        const result = new Set<string>();
        const initialDb = this.serviceProvider.initialDb;
        if (initialDb.length > 0 && !SYSTEM_DATABASES.has(initialDb)) {
            result.add(initialDb);
        }

        for (const name of nonSystem) {
            result.add(name);
        }

        result.add("#mongodb-mcp");

        return [...result];
    }
}

export interface ConnectionStateConnecting extends ConnectionState {
    tag: "connecting";
    serviceProvider: Promise<NodeDriverServiceProvider>;
    oidcConnectionType: OIDCConnectionAuthType;
    oidcLoginUrl?: string;
    oidcUserCode?: string;
    /** Epoch ms the dial entered `connecting`; drives the connect deadline. */
    startedAt: number;
}

export interface ConnectionStateDisconnected extends ConnectionState {
    tag: "disconnected";
}

export interface ConnectionStateErrored extends ConnectionState {
    tag: "errored";
    errorReason: string;
}

/**
 * The subset of the server's configuration that mongosh's arg-parser
 * (`generateConnectionInfoFromCliArgs`) maps into the derived connection
 * string and driver options when establishing a connection: credentials,
 * authentication mechanism, OIDC, TLS, Server API, GSSAPI, AWS IAM and
 * client-side-encryption settings.
 *
 * Kept structural — the embedder's full config satisfies this shape — and
 * derived from mongosh's own {@link CliOptions} so the field set can never
 * drift from the arg-parser schema it is threaded into.
 */
export type ConnectionDriverConfig = Pick<
    CliOptions,
    | "username"
    | "password"
    | "authenticationMechanism"
    | "authenticationDatabase"
    | "retryWrites"
    | "oidcRedirectUri"
    | "oidcFlows"
    | "oidcNoNonce"
    | "oidcTrustedEndpoint"
    | "oidcIdTokenAsAccessToken"
    | "browser"
    | "tls"
    | "tlsAllowInvalidCertificates"
    | "tlsAllowInvalidHostnames"
    | "tlsCAFile"
    | "tlsCRLFile"
    | "tlsCertificateKeyFile"
    | "tlsCertificateKeyFilePassword"
    | "apiVersion"
    | "apiStrict"
    | "apiDeprecationErrors"
    | "gssapiServiceName"
    | "sspiRealmOverride"
    | "sspiHostnameCanonicalization"
    | "awsIamSessionToken"
    | "awsAccessKeyId"
    | "awsSecretAccessKey"
    | "awsSessionToken"
    | "keyVaultNamespace"
    | "csfleLibraryPath"
    | "cryptSharedLibPath"
>;

export type AnyConnectionState =
    | ConnectionStateConnected
    | ConnectionStateConnecting
    | ConnectionStateDisconnected
    | ConnectionStateErrored;

export interface ConnectionManagerEvents {
    "connection-request": [AnyConnectionState];
    "connection-success": [ConnectionStateConnected];
    "connection-time-out": [ConnectionStateErrored];
    "connection-close": [ConnectionStateDisconnected];
    "connection-error": [ConnectionStateErrored];
    close: [AnyConnectionState];
}

export abstract class ConnectionManager {
    public clientName: string;
    protected readonly _events: EventEmitter<ConnectionManagerEvents>;
    readonly events: Pick<EventEmitter<ConnectionManagerEvents>, "on" | "off" | "once">;
    private state: AnyConnectionState;

    constructor() {
        this.clientName = "unknown";
        this.events = this._events = new EventEmitter<ConnectionManagerEvents>();
        this.state = { tag: "disconnected" };
    }

    get currentConnectionState(): AnyConnectionState {
        return this.state;
    }

    protected changeState<Event extends keyof ConnectionManagerEvents, State extends ConnectionManagerEvents[Event][0]>(
        event: Event,
        newState: State
    ): State {
        this.state = newState;
        // TypeScript doesn't seem to be happy with the spread operator and generics
        // eslint-disable-next-line
        this._events.emit(event, ...([newState] as any));
        return newState;
    }

    setClientName(clientName: string): void {
        this.clientName = clientName;
    }

    abstract connect(settings: ConnectionSettings): Promise<AnyConnectionState>;
    abstract disconnect(): Promise<ConnectionStateDisconnected | ConnectionStateErrored>;
    abstract close(): Promise<void>;
}

/**
 * Configuration options for creating an {@link MCPConnectionManager}.
 */
export type ConnectionManagerOptions = {
    /** Logger used for OIDC and disconnect diagnostics. */
    logger: LoggerBase;
    /** Provider of the stable device identifier embedded in the connection's `appName`. */
    deviceId: DeviceId;
    /** Product name and version merged into MongoDB driver `appName` when not already set on the URI. */
    serverMetadata: ServerMetadata;
    /** Transport / browser hints for OIDC auth inference. */
    connectionInfo: ConnectionInfo;
    /**
     * Server-configured connection settings (credentials, auth mechanism,
     * OIDC, TLS, ...) applied by mongosh's arg-parser when a
     * {@link ConnectionManager.connect} call does not supply explicit driver
     * options — mirroring the preconfigured-connection path. Defaults to no
     * settings.
     */
    driverConfig?: ConnectionDriverConfig;
    /**
     * Server-side time limit in milliseconds for the operations tools run on
     * every connection, applied as `maxTimeMS`. Overrides the MCP default.
     * When unset, a `timeoutMS` in the connection's own driver options or
     * {@link DEFAULT_OPERATION_TIMEOUT_MS} is used. `0` disables the limit.
     */
    timeoutMs?: number;
    /**
     * Read preference for every connection, replacing the MCP default
     * (`secondaryPreferred`). Ignored for a connection whose connection
     * string or explicit driver options set a read preference.
     */
    readPreference?: ReadPreferenceMode;
    /**
     * Write concern for every connection, replacing the MCP default
     * (`{ w: "majority" }`). Ignored for a connection whose connection string
     * or explicit driver options set a write concern.
     */
    writeConcern?: WriteConcernSettings;
    /** Optional event emitter shared with the OIDC plugin to receive `mongodb-oidc-plugin:auth-*` notifications. */
    bus?: EventEmitter;
};

/**
 * Default {@link ConnectionManager} implementation used by the MongoDB MCP
 * server.
 *
 * Establishes and tears down MongoDB connections via mongosh's
 * NodeDriverServiceProvider, applying MCP-specific defaults such as the
 * `appName` (composed from package info, device id and client name) and driver
 * options (read/write concerns, proxy and OIDC settings).
 *
 * Tracks connection lifecycle as an {@link AnyConnectionState} and emits
 * `connection-request`, `connection-success`, `connection-error`,
 * `connection-close` and `close` events on {@link ConnectionManager.events}.
 * For OIDC connection strings it stays in the `connecting` state until the OIDC
 * plugin reports auth success or failure (via the shared event bus), surfacing
 * device-flow verification URL and user code when applicable.
 */
export class MCPConnectionManager extends ConnectionManager {
    private deviceId: DeviceId;
    private bus: EventEmitter;

    private readonly serverMetadata: ServerMetadata;
    private readonly connectionInfo: ConnectionInfo;
    private readonly driverConfig: ConnectionDriverConfig;
    private readonly timeoutMs: number | undefined;
    /** Configured read preference replacing the MCP default; `undefined` keeps the default. */
    protected readonly readPreference: ReadPreferenceMode | undefined;
    /** Configured write concern replacing the MCP default; `undefined` keeps the default. */
    protected readonly writeConcern: WriteConcernSettings | undefined;
    /** The operation timeout resolved for the most recent connect, carried into the OIDC `connected` state. */
    private operationTimeoutMs: number | undefined;
    private logger: LoggerBase;

    /**
     * @param options.logger - Logger used for OIDC and disconnect diagnostics.
     * @param options.deviceId - Provider of the stable device identifier embedded in
     * the connection's `appName`.
     * @param options.serverMetadata - Product name and version for MongoDB driver `appName`.
     * @param options.connectionInfo - Transport / browser hints for OIDC auth inference.
     * @param options.driverConfig - Server-configured connection settings applied to
     * connects without explicit driver options.
     * @param options.timeoutMs - Server-side time limit applied as `maxTimeMS` to the
     * operations tools run on every connection.
     * @param options.readPreference - Read preference replacing the MCP default.
     * @param options.writeConcern - Write concern replacing the MCP default.
     * @param options.bus - Optional event emitter shared with the OIDC plugin.
     */
    constructor({
        logger,
        deviceId,
        bus,
        serverMetadata,
        connectionInfo,
        driverConfig,
        timeoutMs,
        readPreference,
        writeConcern,
    }: ConnectionManagerOptions) {
        super();
        this.serverMetadata = serverMetadata;
        this.connectionInfo = connectionInfo;
        this.driverConfig = driverConfig ?? {};
        this.timeoutMs = timeoutMs;
        this.readPreference = readPreference;
        this.writeConcern = writeConcern;
        this.logger = logger;
        this.bus = bus ?? new EventEmitter();
        this.bus.on("mongodb-oidc-plugin:auth-failed", this.onOidcAuthFailed.bind(this));
        // eslint-disable-next-line @typescript-eslint/no-misused-promises
        this.bus.on("mongodb-oidc-plugin:auth-succeeded", this.onOidcAuthSucceeded.bind(this));
        this.deviceId = deviceId;
    }

    /**
     * Opens a new MongoDB connection from the supplied {@link ConnectionSettings},
     * disconnecting any prior connection first.
     *
     * Resolves to a `connected` state for non-OIDC auth and to a `connecting`
     * state for OIDC flows (which transition to `connected` once the OIDC
     * plugin reports success on the shared event bus). On failure, transitions
     * to an `errored` state and throws a {@link MongoDBError} with either
     * {@link ErrorCodes.MisconfiguredConnectionString} or
     * {@link ErrorCodes.NotConnectedToMongoDB}.
     */
    override async connect(settings: ConnectionSettings): Promise<AnyConnectionState> {
        this._events.emit("connection-request", this.currentConnectionState);

        if (this.currentConnectionState.tag === "connected" || this.currentConnectionState.tag === "connecting") {
            await this.disconnect();
        }

        let serviceProvider: Promise<NodeDriverServiceProvider>;
        let connectionStringInfo: ConnectionStringInfo = { authType: "scram", hostType: "unknown" };

        try {
            settings = { ...settings };
            const appNameComponents: AppNameComponents = {
                appName: `${this.serverMetadata.mcpServerName} ${this.serverMetadata.version}`,
                deviceId: this.deviceId.get(),
                clientName: this.clientName,
            };

            settings.connectionString = await setAppNameParamIfMissing({
                connectionString: settings.connectionString,
                components: appNameComponents,
            });

            const derivedConnectionInfo: MongoshConnectionInfo =
                settings.driverOptions && Object.keys(settings.driverOptions).length > 0
                    ? {
                          connectionString: settings.connectionString,
                          driverOptions: settings.driverOptions,
                      }
                    : // Mirror the preconfigured-connection path: derive BOTH the
                      // connection string and the driver options from the server's
                      // connection config. The arg-parser bakes config values such
                      // as `authenticationMechanism: "MONGODB-OIDC"` and `username`
                      // into the rewritten connection string, which the auth-type
                      // inference below and the driver connect both rely on. It
                      // only maps the CLI options it knows, so the MCP defaults are
                      // applied separately below.
                      generateConnectionInfoFromCliArgs({
                          ...this.driverConfig,
                          // `connectionInfo` stays the authoritative source for the
                          // browser hint; `driverConfig` only fills it in for
                          // managers constructed without one.
                          browser: this.connectionInfo.browser ?? this.driverConfig.browser,
                          connectionSpecifier: settings.connectionString,
                      });
            const mongoshConnectionInfo: MongoshConnectionInfo = {
                connectionString: derivedConnectionInfo.connectionString,
                driverOptions: resolveDriverOptions({
                    connectionString: derivedConnectionInfo.connectionString,
                    driverOptions: derivedConnectionInfo.driverOptions,
                    readPreference: this.readPreference,
                    writeConcern: this.writeConcern,
                }),
            };

            if (mongoshConnectionInfo.driverOptions.oidc) {
                mongoshConnectionInfo.driverOptions.oidc.allowedFlows ??= ["auth-code"];
                mongoshConnectionInfo.driverOptions.oidc.notifyDeviceFlow ??= this.onOidcNotifyDeviceFlow.bind(this);
            }

            mongoshConnectionInfo.driverOptions.proxy ??= { useEnvironmentVariableProxies: true };
            mongoshConnectionInfo.driverOptions.applyProxyToOIDC ??= true;

            connectionStringInfo = getConnectionStringInfo({
                connectionString: mongoshConnectionInfo.connectionString,
                connectionInfo: this.connectionInfo,
                hostType: settings.hostType,
            });

            // The driver ignores `timeoutMS` (it is deprecated and a no-op), so
            // it is never forwarded. A value in the connection's own driver
            // options still sets the operation timeout tools apply as
            // `maxTimeMS`. Precedence: server config, then the connection's
            // own driver options, then the default.
            const { timeoutMS: driverTimeoutMs, ...driverOptions } = mongoshConnectionInfo.driverOptions;
            this.operationTimeoutMs = this.timeoutMs ?? driverTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
            const clientOptions = {
                productDocsLink: "https://github.com/mongodb-js/mongodb-mcp-server/",
                productName: "MongoDB MCP",
                ...driverOptions,
            };
            serviceProvider = settings.mongoClient
                ? Promise.resolve(
                      new NodeDriverServiceProvider(
                          settings.mongoClient,
                          this.bus,
                          clientOptions,
                          new ConnectionString(mongoshConnectionInfo.connectionString)
                      )
                  )
                : NodeDriverServiceProvider.connect(
                      mongoshConnectionInfo.connectionString,
                      clientOptions,
                      undefined,
                      this.bus
                  );
        } catch (error: unknown) {
            const errorReason = error instanceof Error ? error.message : `${error as string}`;
            this.changeState("connection-error", {
                tag: "errored",
                errorReason,
                connectionStringInfo,
            });
            throw new MongoDBError(ErrorCodes.MisconfiguredConnectionString, errorReason);
        }

        try {
            if (connectionStringInfo.authType.startsWith("oidc")) {
                // The provider only settles once the OIDC flow completes, and
                // the startup dial never awaits it. If it rejects before the
                // plugin reports `auth-failed` (e.g. server selection fails
                // first), observe the rejection here so it is not unhandled
                // and the state does not stay stuck in `connecting` — an
                // `errored` entry is re-dialed by the next resolve.
                serviceProvider.catch((error: unknown) => {
                    this.onPendingServiceProviderRejected(serviceProvider, error);
                });
                return this.changeState("connection-request", {
                    tag: "connecting",
                    serviceProvider,
                    connectionStringInfo,
                    oidcConnectionType: connectionStringInfo.authType as OIDCConnectionAuthType,
                    startedAt: Date.now(),
                });
            }

            return this.changeState(
                "connection-success",
                new ConnectionStateConnected({
                    serviceProvider: await serviceProvider,
                    connectionStringInfo,
                    operationTimeoutMs: this.operationTimeoutMs,
                })
            );
        } catch (error: unknown) {
            const errorReason = error instanceof Error ? error.message : `${error as string}`;
            this.changeState("connection-error", {
                tag: "errored",
                errorReason,
                connectionStringInfo,
            });
            throw new MongoDBError(ErrorCodes.NotConnectedToMongoDB, errorReason);
        }
    }

    /**
     * Closes the underlying NodeDriverServiceProvider (awaiting it first when
     * the manager is still in the `connecting` state) and emits
     * `connection-close`. No-op when already `disconnected` or `errored`, in
     * which case the current state is returned as-is.
     */
    override async disconnect(): Promise<ConnectionStateDisconnected | ConnectionStateErrored> {
        if (this.currentConnectionState.tag === "disconnected" || this.currentConnectionState.tag === "errored") {
            return this.currentConnectionState;
        }

        if (this.currentConnectionState.tag === "connected" || this.currentConnectionState.tag === "connecting") {
            try {
                if (this.currentConnectionState.tag === "connected") {
                    await this.currentConnectionState.serviceProvider?.close();
                }
                if (this.currentConnectionState.tag === "connecting") {
                    // A dial that never settles must not block teardown (or the
                    // idle sweep that calls it): close the provider when it
                    // resolves instead of awaiting it here.
                    void this.currentConnectionState.serviceProvider
                        .then((serviceProvider) => serviceProvider.close())
                        .catch(() => undefined);
                }
            } finally {
                this.changeState("connection-close", {
                    tag: "disconnected",
                });
            }
        }

        return { tag: "disconnected" };
    }

    /**
     * Permanently shuts the manager down: best-effort disconnect (errors are
     * logged, not thrown) followed by emission of the `close` event with the
     * final connection state.
     */
    override async close(): Promise<void> {
        try {
            await this.disconnect();
        } catch (err: unknown) {
            const error = err instanceof Error ? err : new Error(String(err));
            this.logger.error({
                id: LogId.mongodbDisconnectFailure,
                context: "ConnectionManager",
                message: `Error when closing ConnectionManager: ${error.message}`,
            });
        } finally {
            this._events.emit("close", this.currentConnectionState);
        }
    }

    /**
     * Resets a still-`connecting` OIDC connection to `errored` when the
     * provider it is waiting on rejects. Only the current provider is acted
     * on, so a provider that was superseded by a reconnect or already closed
     * by a disconnect is left alone.
     */
    private onPendingServiceProviderRejected(
        serviceProvider: Promise<NodeDriverServiceProvider>,
        error: unknown
    ): void {
        const state = this.currentConnectionState;
        if (state.tag !== "connecting" || state.serviceProvider !== serviceProvider) {
            return;
        }

        const errorReason = error instanceof Error ? error.message : String(error);
        this.logger.warning({
            id: LogId.oidcFlow,
            context: "pendingServiceProviderRejected",
            message: `OIDC authentication failed before completing: ${errorReason}`,
        });
        this.changeState("connection-error", {
            tag: "errored",
            errorReason,
            connectionStringInfo: state.connectionStringInfo,
        });
    }

    private onOidcAuthFailed(error: unknown): void {
        if (
            this.currentConnectionState.tag === "connecting" &&
            this.currentConnectionState.connectionStringInfo?.authType?.startsWith("oidc")
        ) {
            void this.disconnectOnOidcError(error);
        }
    }

    private async onOidcAuthSucceeded(): Promise<void> {
        if (
            this.currentConnectionState.tag === "connecting" &&
            this.currentConnectionState.connectionStringInfo?.authType?.startsWith("oidc")
        ) {
            this.changeState(
                "connection-success",
                new ConnectionStateConnected({
                    serviceProvider: await this.currentConnectionState.serviceProvider,
                    connectionStringInfo: this.currentConnectionState.connectionStringInfo,
                    operationTimeoutMs: this.operationTimeoutMs,
                })
            );
        }

        this.logger.info({
            id: LogId.oidcFlow,
            context: "mongodb-oidc-plugin:auth-succeeded",
            message: "Authenticated successfully.",
        });
    }

    private onOidcNotifyDeviceFlow(flowInfo: { verificationUrl: string; userCode: string }): void {
        if (
            this.currentConnectionState.tag === "connecting" &&
            this.currentConnectionState.connectionStringInfo?.authType?.startsWith("oidc")
        ) {
            this.changeState("connection-request", {
                ...this.currentConnectionState,
                tag: "connecting",
                // The plugin can fall back to device flow even when auth-code
                // was inferred; keep the state in sync so callers don't wait.
                oidcConnectionType: "oidc-device-flow",
                connectionStringInfo: {
                    ...this.currentConnectionState.connectionStringInfo,
                    authType: "oidc-device-flow",
                },
                oidcLoginUrl: flowInfo.verificationUrl,
                oidcUserCode: flowInfo.userCode,
            });
        }

        this.logger.info({
            id: LogId.oidcFlow,
            context: "mongodb-oidc-plugin:notify-device-flow",
            message: "OIDC Flow changed automatically to device flow.",
        });
    }

    private async disconnectOnOidcError(error: unknown): Promise<void> {
        try {
            await this.disconnect();
        } catch (error: unknown) {
            this.logger.warning({
                id: LogId.oidcFlow,
                context: "disconnectOnOidcError",
                message: String(error),
            });
        } finally {
            this.changeState("connection-error", { tag: "errored", errorReason: String(error) });
        }
    }
}
