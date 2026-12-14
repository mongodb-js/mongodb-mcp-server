import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/server";
import { CompositeLogger, Elicitation, Keychain, LoggerBase } from "@mongodb-js/mcp-core";
import type { LogLevel, LogPayload } from "@mongodb-js/mcp-types";
import type {
    ConnectionRegistry,
    ExportsManager,
    ExportsRegistry,
    ConnectionErrorHandler,
} from "@mongodb-js/mcp-tools-mongodb";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import type { AtlasTelemetry } from "@mongodb-js/mcp-atlas-telemetry";
import type { IMetrics, DefaultMetricDefinitions } from "@mongodb-js/mcp-types";
import type { AnyToolBase } from "@mongodb-js/mcp-core";
import { DeprecatedMongoDBTools } from "@mongodb-js/mcp-tools-mongodb";
import { CliServer } from "./cliServer.js";
import { validateAppConfig } from "./createServerServices.js";
import { UserConfigSchema, type UserConfig } from "./config/userConfig.js";

const serverMetadata = {
    mcpServerName: "test-server",
    version: "1.0.0",
};

function makeConfig(overrides: Partial<UserConfig> = {}): UserConfig {
    return UserConfigSchema.parse({
        telemetry: "disabled",
        loggers: ["stderr"],
        // A connection string that `validateConnectionString` rejects.
        connectionString: "not-a-valid-connection-string",
        apiClientId: "test-client-id",
        apiClientSecret: "test-client-secret",
        apiBaseUrl: "https://example.com",
        ...overrides,
    });
}

class InMemoryLogger extends LoggerBase {
    public readonly messages: { level: LogLevel; payload: LogPayload }[] = [];
    public log(level: LogLevel, payload: LogPayload): void {
        this.messages.push({ level, payload });
    }
}

function makeApiClient(): { apiClient: ApiClient; validateAuthConfig: ReturnType<typeof vi.fn> } {
    const validateAuthConfig = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn().mockResolvedValue(undefined);
    const apiClient = { validateAuthConfig, close } as unknown as ApiClient;
    return { apiClient, validateAuthConfig };
}

type ExportsOptions =
    | { exportsRegistry: ExportsRegistry; exportsManager?: never }
    | { exportsRegistry?: never; exportsManager: ExportsRegistry | ExportsManager };

function makeServer(
    config: UserConfig,
    apiClient: ApiClient,
    {
        connectionRegistry = {} as unknown as ConnectionRegistry,
        exports = { exportsRegistry: {} as unknown as ExportsRegistry },
    }: { connectionRegistry?: ConnectionRegistry; exports?: ExportsOptions } = {}
): CliServer {
    const mcpServer = new McpServer({ name: "test-server", version: "1.0.0" });
    // `register()` wraps the SDK's existing `tools/call` handler, which a tool's
    // `register` normally installs. Register one minimal tool so the handler and
    // the `tools` capability exist.
    mcpServer.registerTool("test-tool", { inputSchema: z.object({}) }, () =>
        Promise.resolve({ content: [{ type: "text", text: "ok" }] })
    );
    return new CliServer({
        config,
        logger: new CompositeLogger({ loggers: [] }),
        keychain: new Keychain(),
        connectionRegistry,
        ...exports,
        apiClient,
        connectionErrorHandler: {} as unknown as ConnectionErrorHandler,
        mcpServer,
        telemetry: {} as unknown as AtlasTelemetry,
        elicitation: new Elicitation({ server: mcpServer.server }),
        metrics: {} as unknown as IMetrics<DefaultMetricDefinitions>,
        tools: [],
        resources: [],
        serverMetadata,
    });
}

describe("CliServer config validation", () => {
    it("does not re-validate config on register (validation is startup-only)", async () => {
        const { apiClient, validateAuthConfig } = makeApiClient();
        const server = makeServer(makeConfig(), apiClient);

        // The config has an invalid connection string and Atlas credentials. If
        // `register` re-validated config, it would throw here. It must not: the
        // per-request server never re-validates app-fixed config because that is
        // done once at startup by `validateAppConfig`.
        await expect(server.register()).resolves.toBeUndefined();

        expect(validateAuthConfig).not.toHaveBeenCalled();
    });
});

describe("CliServer deprecated tools", () => {
    type Handler = (request: unknown, ctx: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>;

    async function callTool(
        name: string,
        { withUpdateCollection, enabled = true }: { withUpdateCollection: boolean; enabled?: boolean }
    ): Promise<{ content: { text: string }[]; isError?: boolean }> {
        const { apiClient } = makeApiClient();
        const server = makeServer(makeConfig(), apiClient);
        await server.register();
        if (withUpdateCollection) {
            server.tools.push({
                name: "update-collection",
                normalizeRawArgs: (a: unknown) => a,
                isEnabled: () => enabled,
            } as AnyToolBase);
        }
        const handlers = (server as unknown as { mcpServer: McpServer }).mcpServer.server["_requestHandlers"] as Map<
            string,
            Handler
        >;
        const handler = handlers.get("tools/call") as Handler;
        return handler(
            { method: "tools/call", params: { name, arguments: {} } },
            { mcpReq: { requestState: () => undefined } }
        ).catch((error: unknown) => ({
            content: [{ text: String((error as Error).message) }],
            isError: true,
            thrown: true,
        }));
    }

    const message = (DeprecatedMongoDBTools["rename-collection"] as { message: string }).message;

    it("answers a deprecated tool with its message when update-collection is registered", async () => {
        const result = await callTool("rename-collection", { withUpdateCollection: true });
        expect(result).toEqual({ content: [{ type: "text", text: message }], isError: true });
    });

    it("keeps the usual unknown-tool error when update-collection is not registered", async () => {
        const result = await callTool("rename-collection", { withUpdateCollection: false });
        expect(JSON.stringify(result)).not.toContain(message);
    });

    it("keeps the usual unknown-tool error when update-collection is registered but disabled", async () => {
        const result = await callTool("rename-collection", { withUpdateCollection: true, enabled: false });
        expect(JSON.stringify(result)).not.toContain(message);
    });

    it("does not treat names inherited from Object.prototype as deprecated tools", async () => {
        const result = await callTool("constructor", { withUpdateCollection: true });
        expect(JSON.stringify(result)).not.toContain("function");
        expect(result.content[0]?.text).not.toBe(message);
    });
});

describe("validateAppConfig", () => {
    it("validates the connection string at startup", async () => {
        const { apiClient } = makeApiClient();
        await expect(
            validateAppConfig({
                config: makeConfig({ connectionString: "not-a-valid-connection-string" }),
                logger: new CompositeLogger({ loggers: [] }),
                apiClient,
            })
        ).rejects.toThrow("Connection string validation failed");
    });

    it("validates Atlas API client credentials at startup", async () => {
        const { apiClient, validateAuthConfig } = makeApiClient();
        // A well-formed connection string so execution reaches the credential check.
        await validateAppConfig({
            config: makeConfig({ connectionString: "mongodb://localhost:27017" }),
            logger: new CompositeLogger({ loggers: [] }),
            apiClient,
        });

        expect(validateAuthConfig).toHaveBeenCalledTimes(1);
    });

    it("warns when apiBaseUrl is not https", async () => {
        const { apiClient } = makeApiClient();
        const logger = new InMemoryLogger();
        await validateAppConfig({
            config: makeConfig({ connectionString: "mongodb://localhost:27017", apiBaseUrl: "http://localhost:8080" }),
            logger: logger as unknown as CompositeLogger,
            apiClient,
        });

        expect(
            logger.messages.some(
                (msg) =>
                    msg.level === "warning" &&
                    String(msg.payload.message).includes(
                        "apiBaseUrl is configured to use http:, which is not secure. It is strongly recommended to use HTTPS for secure communication."
                    )
            )
        ).toBe(true);
    });
});

describe("CliServer close", () => {
    it("closes the exports view together with the connection registry, once", async () => {
        const { apiClient } = makeApiClient();
        const closeConnections = vi.fn().mockResolvedValue(undefined);
        const connectionRegistry = { close: closeConnections } as unknown as ConnectionRegistry;
        const closeExports = vi.fn().mockResolvedValue(undefined);
        const exportsRegistry = { close: closeExports } as unknown as ExportsRegistry;
        const server = makeServer(makeConfig({ connectionString: "mongodb://localhost:27017" }), apiClient, {
            connectionRegistry,
            exports: { exportsRegistry },
        });

        await server.close();
        await server.close();

        expect(closeConnections).toHaveBeenCalledTimes(1);
        expect(closeExports).toHaveBeenCalledTimes(1);
    });

    it("uses an unscoped view when given the deprecated ExportsManager, and never closes the manager", async () => {
        const { apiClient } = makeApiClient();
        const connectionRegistry = { close: vi.fn().mockResolvedValue(undefined) } as unknown as ConnectionRegistry;
        const closeView = vi.fn().mockResolvedValue(undefined);
        const view = { close: closeView } as unknown as ExportsRegistry;
        const createView = vi.fn().mockReturnValue(view);
        const closeManager = vi.fn().mockResolvedValue(undefined);
        const manager = { view: createView, close: closeManager } as unknown as ExportsManager;
        const server = makeServer(makeConfig({ connectionString: "mongodb://localhost:27017" }), apiClient, {
            connectionRegistry,
            exports: { exportsManager: manager },
        });

        expect(createView).toHaveBeenCalledExactlyOnceWith();
        expect(server.exportsRegistry).toBe(view);
        expect(server.exportsManager).toBe(view);

        await server.close();

        expect(closeView).toHaveBeenCalledTimes(1);
        expect(closeManager).not.toHaveBeenCalled();
    });

    it("uses a view passed as the deprecated exportsManager as is", () => {
        const { apiClient } = makeApiClient();
        const view = { close: vi.fn() } as unknown as ExportsRegistry;
        const server = makeServer(makeConfig({}), apiClient, { exports: { exportsManager: view } });

        expect(server.exportsRegistry).toBe(view);
        expect(server.exportsManager).toBe(view);
    });

    it("throws when given no exports", () => {
        const { apiClient } = makeApiClient();

        expect(() => makeServer(makeConfig({}), apiClient, { exports: {} as unknown as ExportsOptions })).toThrow(
            /exportsRegistry/
        );
    });
});
