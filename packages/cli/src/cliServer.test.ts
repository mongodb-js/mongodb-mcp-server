import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/server";
import { CompositeLogger, Elicitation, Keychain, LoggerBase } from "@mongodb-js/mcp-core";
import type { LogLevel, LogPayload } from "@mongodb-js/mcp-types";
import { MongoDBTools } from "@mongodb-js/mcp-tools-mongodb";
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
import type { CallToolResult } from "@mongodb-js/mcp-types";
import { CliServer, type ToolRegistry } from "./cliServer.js";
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
        tools = [],
    }: { connectionRegistry?: ConnectionRegistry; exports?: ExportsOptions; tools?: ToolRegistry } = {}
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
        metrics: { labels: {} } as unknown as IMetrics<DefaultMetricDefinitions>,
        tools,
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
    type Handler = (request: unknown, ctx: unknown) => Promise<{ content?: { text: string }[] }>;

    /**
     * Calls the tools/call handler with a fake update-collection tool. The SDK does not know the fake tool, so it
     * ends with an unknown-tool error naming the tool that the call was routed to. `normalizedArgs` are the
     * arguments the wrapper handed to that tool.
     */
    async function callTool(
        name: string,
        args: Record<string, unknown>,
        { withUpdateCollection, enabled = true }: { withUpdateCollection: boolean; enabled?: boolean }
    ): Promise<{ error: string; normalizedArgs: unknown[] }> {
        const { apiClient } = makeApiClient();
        const server = makeServer(makeConfig(), apiClient);
        await server.register();
        const normalizeRawArgs = vi.fn((a: unknown) => ({ ...(a as object), normalized: true }));
        if (withUpdateCollection) {
            server.tools.push({
                name: "update-collection",
                normalizeRawArgs,
                isEnabled: () => enabled,
            } as unknown as AnyToolBase);
        }
        const handlers = (server as unknown as { mcpServer: McpServer }).mcpServer.server["_requestHandlers"] as Map<
            string,
            Handler
        >;
        const handler = handlers.get("tools/call") as Handler;
        const outcome = await handler(
            { method: "tools/call", params: { name, arguments: args } },
            { mcpReq: { requestState: () => undefined } }
        ).then(
            (result) => result.content?.[0]?.text ?? "",
            (error: unknown) => String((error as Error).message)
        );
        return { error: outcome, normalizedArgs: normalizeRawArgs.mock.calls.map(([a]) => a) };
    }

    const renameArgs = { connectionId: "c", database: "db", collection: "a", newName: "b" };

    it("registers update-collection from MongoDBTools, but not the deprecated rename-collection", async () => {
        const { apiClient } = makeApiClient();
        const server = makeServer(makeConfig(), apiClient, { tools: MongoDBTools });

        await server.register();

        const names = server.tools.map((tool) => tool.name);
        expect(names).toContain("update-collection");
        expect(names).not.toContain("rename-collection");
    });

    it("redirects a rename-collection call to update-collection when it is registered", async () => {
        const { error, normalizedArgs } = await callTool("rename-collection", renameArgs, {
            withUpdateCollection: true,
        });
        expect(error).toContain("Tool update-collection not found");
        expect(normalizedArgs).toEqual([
            {
                connectionId: "c",
                database: "db",
                collection: "a",
                update: [{ type: "rename", newName: "b" }],
            },
        ]);
    });

    /** Calls rename-collection when the fake update-collection tool returns `replacementResult`. */
    async function callRedirected(replacementResult: CallToolResult): Promise<CallToolResult | undefined> {
        const { apiClient } = makeApiClient();
        const server = makeServer(makeConfig(), apiClient);
        const { mcpServer } = server as unknown as { mcpServer: McpServer };
        mcpServer.registerTool("update-collection", { inputSchema: z.object({}).loose() }, () =>
            Promise.resolve(replacementResult)
        );
        await server.register();
        server.tools.push({
            name: "update-collection",
            normalizeRawArgs: (a: unknown) => a,
            isEnabled: () => true,
        } as unknown as AnyToolBase);
        const handlers = mcpServer.server["_requestHandlers"] as Map<
            string,
            (request: unknown, ctx: unknown) => Promise<CallToolResult>
        >;

        return handlers.get("tools/call")?.(
            { method: "tools/call", params: { name: "rename-collection", arguments: renameArgs } },
            { mcpReq: { requestState: () => undefined } }
        );
    }

    it.each([
        ["a successful", false],
        ["a failed", true],
    ])("returns the rename-collection output shape for %s redirected call", async (_name, failed) => {
        const result = await callRedirected({
            content: [{ type: "text", text: "text" }],
            isError: failed,
            structuredContent: {
                database: "db",
                collection: "a",
                update: { type: "rename", newName: "b", renamed: !failed },
            },
        });

        expect(result?.isError).toBe(failed);
        expect(result?.structuredContent).toEqual({
            database: "db",
            oldCollection: "a",
            newCollection: "b",
            renamed: !failed,
        });
    });

    it("passes a result without structured content through unchanged", async () => {
        const replacementResult: CallToolResult = { content: [{ type: "text", text: "declined" }], isError: true };

        const result = await callRedirected(replacementResult);

        expect(result).toEqual(replacementResult);
    });

    it("passes dropTarget on", async () => {
        const { normalizedArgs } = await callTool(
            "rename-collection",
            { ...renameArgs, dropTarget: true },
            { withUpdateCollection: true }
        );
        expect(normalizedArgs[0]).toMatchObject({ update: [{ type: "rename", newName: "b", dropTarget: true }] });
    });

    it("leaves the call alone when update-collection is not registered", async () => {
        const { error } = await callTool("rename-collection", renameArgs, { withUpdateCollection: false });
        expect(error).toContain("Tool rename-collection not found");
    });

    it("leaves the call alone when update-collection is registered but disabled", async () => {
        const { error, normalizedArgs } = await callTool("rename-collection", renameArgs, {
            withUpdateCollection: true,
            enabled: false,
        });
        expect(error).toContain("Tool rename-collection not found");
        expect(normalizedArgs).toEqual([]);
    });

    it("does not treat names inherited from Object.prototype as deprecated tools", async () => {
        const { error, normalizedArgs } = await callTool("constructor", renameArgs, { withUpdateCollection: true });
        expect(error).not.toContain("update-collection");
        expect(normalizedArgs).toEqual([]);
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
