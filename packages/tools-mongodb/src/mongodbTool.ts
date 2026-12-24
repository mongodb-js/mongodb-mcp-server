import { z, type ZodRawShape } from "zod";
import type { ToolArgs, InputRequiredResult } from "@mongodb-js/mcp-core";
import { ToolBase, ConfirmationDeclinedError } from "@mongodb-js/mcp-core";
import type {
    ToolCategory,
    OperationType,
    ToolExecutionContext,
    ToolRequest,
    CallToolResult,
    ToolServices,
    ToolServer,
    IToolConfig,
} from "@mongodb-js/mcp-types";
import type { ConnectionMetadata } from "@mongodb-js/mcp-atlas-telemetry";
import type { Document } from "mongodb";
import type { NodeDriverServiceProvider } from "@mongosh/service-provider-node-driver";
import { ErrorCodes, MongoDBError } from "./common/errors.js";
import type { ConnectionEntry, ConnectionRegistry } from "./common/connectionRegistry.js";
import { PRECONFIGURED_CONNECTION_ID } from "./common/connectionRegistry.js";
import {
    assertNoInternalOperators,
    assertNoServerSideJS,
    assertNoWriteStages,
    type WriteStageTarget,
} from "./helpers/mqlGuards.js";
import { buildWriteStageConfirmationMessage } from "./helpers/writeStageConfirmation.js";
import { EXPORT_TOOL_NAME } from "./helpers/constants.js";
import { findNamespace, type NamespaceInfo } from "./helpers/viewDefinition.js";
import type { ExportsRegistry } from "./common/exportsManager.js";
import type { ConnectionErrorHandler } from "./connectionErrorHandler.js";

export const DBOperationArgs = {
    database: z.string().describe("Database name"),
};

export const CollOperationArgs = {
    ...DBOperationArgs,
    collection: z.string().describe("Collection name"),
};

/** MongoDB tool subset of server config. */
export type IMongoDBConfig = IToolConfig & {
    /**
     * Connection strings the server is configured with, keyed by the connectionId
     * each one is exposed under.
     */
    connectionStrings: Record<string, string>;
    /**
     * @deprecated Provide the connection string as the `"preconfigured"` entry of
     * `connectionStrings` instead.
     */
    connectionString?: string;
    indexCheck: boolean;
    disableServerSideJs: boolean;
    /** @deprecated The connection-level `timeoutMs` config replaces this. Kept so directly-constructed configs still type-check. */
    maxTimeMS?: number;
    maxDocumentsPerQuery: number;
    maxBytesPerQuery: number;
    httpHost: string;
    queryCountTimeoutMs: number;
    aggregationCountTimeoutMs: number;
    /**
     * Time in milliseconds after which an export expires. The export tool also
     * uses it as the server-side `maxTimeMS` for the export's cursor, replacing
     * the connection-level `timeoutMs`.
     */
    exportTimeoutMs?: number;
};

/**
 * The services specifically injected into MongoDB tools (on top of the base
 * `ToolServices`). Injected individually — there is no server-scoped session
 * object.
 */
export type MongoDBToolServices = ToolServices<IMongoDBConfig> & {
    connectionRegistry: ConnectionRegistry;
    connectionErrorHandler: ConnectionErrorHandler;
} & (
        | {
              /** Creates exports for the `export` tool. */
              exportsRegistry: Pick<ExportsRegistry, "createJSONExport">;
              /** @deprecated Use `exportsRegistry`. */
              exportsManager?: Pick<ExportsRegistry, "createJSONExport">;
          }
        | {
              exportsRegistry?: never;
              /** @deprecated Use `exportsRegistry`. */
              exportsManager: Pick<ExportsRegistry, "createJSONExport">;
          }
    );

/**
 * The server's exports: `exportsRegistry`, or the deprecated `exportsManager`
 * of servers that do not provide it yet.
 */
export function exportsRegistryOf(server: MongoDBToolServices): Pick<ExportsRegistry, "createJSONExport"> {
    const exports = server.exportsRegistry ?? server.exportsManager;
    if (!exports) {
        throw new TypeError("The server provides neither exportsRegistry nor exportsManager.");
    }
    return exports;
}

function connectionIdDescription({ hasPreconfiguredConnection }: { hasPreconfiguredConnection: boolean }): string {
    const preconfigured = hasPreconfiguredConnection
        ? ', or "preconfigured" to use the connection string the server was configured with'
        : "";
    return `The connection to run the operation against. Use the id returned by one of the connect tools${preconfigured}.`;
}

export const ConnectionIdArgs = {
    connectionId: z.string().describe(connectionIdDescription({ hasPreconfiguredConnection: true })),
};

// Shared leaf for the variant advertised when no connection string is configured.
// Precomputed once, module-level, so both argsShape() variants can reuse it.
export const ConnectionIdArgsWithoutPreconfigured = {
    connectionId: z.string().describe(connectionIdDescription({ hasPreconfiguredConnection: false })),
};

/**
 * The two static `argsShape()` variants for a tool that takes a `connectionId`: one
 * advertising the "preconfigured" handle, one without. `rest` (and every field within it)
 * is reused by reference in both, so only the `connectionId` leaf differs between them.
 * Call this once per tool, at module scope, and select between the two variants in the
 * tool's `argsShape()` via {@link MongoDBToolBase.selectConnectionScopedArgsShape}.
 */
export function connectionScopedArgsShape<T extends ZodRawShape>(
    rest: T
): { preconfigured: T & typeof ConnectionIdArgs; plain: T & typeof ConnectionIdArgsWithoutPreconfigured } {
    return {
        preconfigured: { ...ConnectionIdArgs, ...rest },
        plain: { ...ConnectionIdArgsWithoutPreconfigured, ...rest },
    };
}

/**
 * `connectionId` description for a server whose configuration declares named
 * connections. The ids are listed so a client can address a deployment without
 * first calling "list-connections"; they are configuration labels, never the
 * connection strings.
 */
function configuredConnectionIdDescription(connectionIds: readonly string[]): string {
    const ids = connectionIds.map((id) => `"${id}"`).join(", ");
    return `The connection to run the operation against. Use one of the connections configured on the server (${ids}), or the id returned by one of the connect tools.`;
}

export type MongoDBToolServer = ToolServer<MongoDBToolServices>;

/** Options shared by the service provider operations a tool runs. */
export type OperationOptions = {
    signal?: AbortSignal;
    /** Server-side time limit in milliseconds. */
    maxTimeMS?: number;
};

export abstract class MongoDBToolBase extends ToolBase<MongoDBToolServer> {
    static category: ToolCategory = "mongodb";

    protected get isExportToolAvailable(): boolean {
        const registeredTools = this.server.tools;
        const exportTool = registeredTools.find((tool) => tool.name === EXPORT_TOOL_NAME);
        return exportTool?.isEnabled() ?? false;
    }

    /**
     * Resolves the required `connectionId` argument to a live service provider
     * via the app-level connection registry. There is deliberately no implicit
     * "current connection" fallback — see the connection-handles proposal.
     */
    protected async resolveConnection(connectionId: string): Promise<NodeDriverServiceProvider> {
        return this.server.connectionRegistry.resolve(connectionId);
    }

    /** The registry entry for the given connectionId, if it exists. Does not affect LRU ordering. */
    protected async peekConnection(connectionId: string | undefined): Promise<ConnectionEntry | undefined> {
        return connectionId ? this.server.connectionRegistry.peek(connectionId) : undefined;
    }

    protected async isSearchSupported(connectionId: string): Promise<boolean> {
        const entry = await this.server.connectionRegistry.peek(connectionId);
        return entry ? entry.isSearchSupported(this.server.logger as never) : false;
    }

    protected async assertSearchSupported(connectionId: string): Promise<void> {
        if (!(await this.isSearchSupported(connectionId))) {
            throw new MongoDBError(
                ErrorCodes.AtlasSearchNotSupported,
                "Atlas Search is not supported in the current cluster."
            );
        }
    }

    /**
     * Returns the common options (signal and server-side time limit) to pass to
     * service provider methods running on the given connection.
     *
     * The time limit is the connection's operation timeout (see the `timeoutMs`
     * config), applied as the server-side `maxTimeMS`. It is omitted when the
     * connection has no limit.
     */
    protected async getOperationOptions(
        request: ToolRequest<IMongoDBConfig>,
        connectionId: string
    ): Promise<OperationOptions> {
        const timeoutMs = (await this.peekConnection(connectionId))?.operationTimeoutMs;
        return {
            ...(request.signal && { signal: request.signal }),
            ...(timeoutMs !== undefined && timeoutMs > 0 && { maxTimeMS: timeoutMs }),
        };
    }

    /**
     * Options for writes and DDL on the given connection: only the server-side
     * time limit. The request's abort signal is left out because aborting a
     * write mid-flight would not undo it on the server.
     */
    protected async getWriteOperationOptions(connectionId: string): Promise<{ maxTimeMS?: number }> {
        const timeoutMs = (await this.peekConnection(connectionId))?.operationTimeoutMs;
        return timeoutMs !== undefined && timeoutMs > 0 ? { maxTimeMS: timeoutMs } : {};
    }

    /**
     * Best-effort lookup of a namespace for an error handler, to add context to an error. Returns undefined
     * when the connection or the lookup fails, null when the namespace does not exist. An error handler has
     * no request, so only the time limit applies (as for a write), not the abort signal.
     */
    protected async findNamespaceForError(
        connectionId: string,
        { database, name }: { database: string; name: string }
    ): Promise<NamespaceInfo | null | undefined> {
        try {
            return await findNamespace(await this.resolveConnection(connectionId), {
                database,
                name,
                options: await this.getWriteOperationOptions(connectionId),
            });
        } catch {
            return undefined;
        }
    }

    /**
     * Adds the operation's `maxTimeMS` to a raw command document. Raw commands
     * ignore `maxTimeMS` in the driver options, so it has to be part of the
     * command itself.
     */
    protected withTimeLimit<T extends Document>(command: T, { maxTimeMS }: { maxTimeMS?: number }): T {
        return maxTimeMS !== undefined ? { ...command, maxTimeMS } : command;
    }

    /**
     * Options bounding the internal count phase of find and aggregate. The
     * count runs alongside the main operation, so it gets its own server-side
     * time limit: the smaller of the operation's `maxTimeMS` and the configured
     * count cap. Without an operation limit the cap is used as-is.
     */
    protected getCountPhaseTimeoutOptions(operationOptions: OperationOptions, cap: number): OperationOptions {
        const { maxTimeMS } = operationOptions;
        return {
            ...(operationOptions.signal && { signal: operationOptions.signal }),
            maxTimeMS: maxTimeMS !== undefined ? Math.min(maxTimeMS, cap) : cap,
        };
    }

    /**
     * Resolves the effective config for a call: the deprecated per-call
     * {@link ToolExecutionContext.config} override layered over the server's
     * config. Unset fields fall back to `this.server.config`.
     */
    protected resolveConfig(context: ToolExecutionContext<IMongoDBConfig>): IMongoDBConfig {
        return context.config ? { ...this.server.config, ...context.config } : this.server.config;
    }

    /**
     * Rejects the operation when the provided MQL input is not permitted by the
     * current configuration:
     *  - internal operators and aggregation stages (names starting with
     *    `$_internal`) are always rejected, regardless of any configuration
     *    option: they are not part of MongoDB's public API.
     *  - server-side JavaScript operators (such as $where, $function, or
     *    $accumulator) are rejected when the `disableServerSideJs` configuration
     *    option is enabled. This applies to both query filters and aggregation
     *    pipelines.
     *  - aggregation pipelines containing a write stage ($out or $merge) are
     *    rejected in readOnly mode or when create/update/delete operations are
     *    disabled. This prevents read-oriented tools such as aggregate and
     *    export from being used to circumvent those restrictions.
     *
     * Write stages only exist in aggregation pipelines, which are passed as an
     * array, so that check is skipped for plain query filters.
     *
     * Pass every operator-bearing fragment that reaches the server (e.g. filter
     * and projection for a find), since each is validated independently.
     *
     * @param config The effective config for the current request — the MQL
     * permission checks (server-side JS, read-only write stages, disabled
     * write operations) are request-dependent.
     */
    protected assertMqlIsAllowed(
        config: IMongoDBConfig,
        ...values: (Record<string, unknown> | Record<string, unknown>[] | undefined)[]
    ): void {
        for (const value of values) {
            this.assertSingleMqlValueIsAllowed(config, value);
        }
    }

    /**
     * Asks the user to confirm the write stages of an aggregation pipeline,
     * throwing when they decline so that the pipeline never runs.
     *
     * Multi-round-trip (protocol revision 2026-07-28): when this round carries
     * no answer yet, returns the `inputRequired` result the handler must
     * return instead of proceeding (null means "continue"). On re-entry the
     * answer is read back from `inputResponses`.
     */
    protected confirmWriteStages(
        targets: WriteStageTarget[],
        context: ToolExecutionContext
    ): InputRequiredResult | null {
        if (this.requiresConfirmation() || !this.server.elicitation.supportsElicitation(context.request)) {
            return null;
        }

        const message = buildWriteStageConfirmationMessage(targets);
        const confirmed = this.requestConfirmation(message, context);
        if (confirmed === undefined) {
            return this.server.elicitation.confirmationRequired(message);
        }
        if (!confirmed) {
            throw new ConfirmationDeclinedError(
                "User did not confirm the write stages of the aggregation pipeline so the aggregation was not performed."
            );
        }
        return null;
    }

    private assertSingleMqlValueIsAllowed(
        config: IMongoDBConfig,
        value: Record<string, unknown> | Record<string, unknown>[] | undefined
    ): void {
        // Internal operators and stages (names starting with `$_internal`) are
        // never allowed, regardless of any configuration option: they are not
        // part of MongoDB's public API. This is checked before the configurable
        // checks below so that internal operators always report this reason.
        assertNoInternalOperators(value);

        if (config.disableServerSideJs) {
            assertNoServerSideJS(value);
        }

        if (Array.isArray(value)) {
            // Only check for forbidden write stages when the value is an array, which indicates it's an
            // aggregation pipeline. Query filters are objects, so they won't be checked for write stages,
            // which is correct since they can't contain them.
            const writeOperations: OperationType[] = ["update", "create", "delete"];

            let writeStageForbiddenErrorMessage = "";
            if (config.readOnly) {
                writeStageForbiddenErrorMessage =
                    "In readOnly mode you can not run pipelines with $out or $merge stages.";
            } else if (config.disabledTools.some((t) => writeOperations.includes(t as OperationType))) {
                writeStageForbiddenErrorMessage =
                    "When 'create', 'update', or 'delete' operations are disabled, you can not run pipelines with $out or $merge stages.";
            }

            if (writeStageForbiddenErrorMessage) {
                assertNoWriteStages(value, writeStageForbiddenErrorMessage);
            }
        }
    }

    /**
     * Selects the connectionId-scoped argsShape variant matching whether a
     * connection string is preconfigured for this request, so the "preconfigured"
     * handle is only mentioned when it actually exists. When named connection
     * strings are configured, their names are listed in the description instead.
     */
    protected selectConnectionScopedArgsShape<T extends ZodRawShape>(variants: { preconfigured: T; plain: T }): T {
        const connectionIds = Object.keys(this.server.config.connectionStrings);
        if (connectionIds.length === 0) {
            return variants.plain;
        }
        if (connectionIds.length === 1 && connectionIds[0] === PRECONFIGURED_CONNECTION_ID) {
            return variants.preconfigured;
        }
        // Named connections are per-server configuration, so this variant
        // cannot be precomputed at module scope like the other two.
        return {
            ...variants.plain,
            connectionId: z.string().describe(configuredConnectionIdDescription(connectionIds)),
        };
    }

    protected async handleError(
        error: unknown,
        args: ToolArgs<ReturnType<typeof this.argsShape>>
    ): Promise<CallToolResult> {
        if (error instanceof MongoDBError) {
            switch (error.code) {
                case ErrorCodes.NotConnectedToMongoDB:
                case ErrorCodes.MisconfiguredConnectionString:
                case ErrorCodes.UnknownConnectionId: {
                    const rawConnectionError = error as MongoDBError<
                        | typeof ErrorCodes.NotConnectedToMongoDB
                        | typeof ErrorCodes.MisconfiguredConnectionString
                        | typeof ErrorCodes.UnknownConnectionId
                    >;
                    // The message may embed a driver error verbatim (e.g. MisconfiguredConnectionString),
                    // which can contain secrets from the connection string; redact before it is
                    // interpolated into any handler's (default or injected) output.
                    const connectionError = new MongoDBError(
                        rawConnectionError.code,
                        this.server.keychain.redact(rawConnectionError.message)
                    );
                    const outcome = await this.server.connectionErrorHandler(connectionError, {
                        availableTools: this.server.tools,
                        connectionState: (await this.peekConnection(args.connectionId as string | undefined))?.state,
                    });
                    if (outcome.errorHandled) {
                        return outcome.result;
                    }

                    return super.handleError(error, args);
                }
                // Retained for consumers that still throw the public MongoDBError code.
                case ErrorCodes.ConfirmationDeclined:
                case ErrorCodes.ForbiddenCollscan:
                    return {
                        content: [
                            {
                                type: "text",
                                text: error.message,
                            },
                        ],
                        isError: true,
                    };
                case ErrorCodes.AtlasSearchNotSupported: {
                    const CTA = this.server.isToolCategoryAvailable("atlas-local")
                        ? "`atlas-local` tools"
                        : "Atlas CLI";
                    return {
                        content: [
                            {
                                text: `The connected MongoDB deployment does not support Atlas Search or Vector Search indexes. Either connect to a MongoDB Atlas cluster or use the ${CTA} to create and manage a local Atlas deployment.`,
                                type: "text",
                            },
                        ],
                        isError: true,
                    };
                }
            }
        }

        return super.handleError(error, args);
    }

    /**
     * Resolves the tool metadata from the arguments passed to the mongoDB tools.
     *
     * Since MongoDB tools are executed against a MongoDB instance, the tool calls will always have the connection information.
     *
     * @param result - The result of the tool call.
     * @param args - The arguments passed to the tool
     * @returns The tool metadata
     */
    protected async resolveTelemetryMetadata(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        { result }: { result: CallToolResult }
    ): Promise<ConnectionMetadata> {
        const { connectionId } = args as { connectionId?: string };
        return {
            ...(connectionId && { connection_id: connectionId }),
            ...this.getConnectionInfoMetadata(await this.peekConnection(connectionId)),
        };
    }
}
