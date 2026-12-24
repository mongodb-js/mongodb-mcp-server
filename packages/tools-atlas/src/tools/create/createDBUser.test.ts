import { createMockLogger, type MockLogger } from "@mongodb-js/mcp-test-utils";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";
import { CreateDBUserTool, CreateDBUserArgs } from "./createDBUser.js";
import type { IAtlasConfig } from "../../atlasTool.js";
import type { ITelemetry } from "@mongodb-js/mcp-types";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { MockMetrics } from "../../mockMetrics.js";
import { createMockElicitation } from "@mongodb-js/mcp-test-utils";
import type { IElicitation } from "@mongodb-js/mcp-types";
import type { MockedFunction } from "vitest";
import type * as McpCore from "@mongodb-js/mcp-core";
import { Keychain, createPasswordForm, waitForPasswordForm, type CallToolResult } from "@mongodb-js/mcp-core";
import { ensureCurrentIpInAccessList } from "../../helpers/accessListUtils.js";
import type * as AccessListUtils from "../../helpers/accessListUtils.js";
import type { AtlasToolServer } from "../../atlasTool.js";

vi.mock("../../helpers/accessListUtils.js", async (importOriginal) => {
    const actual = await importOriginal<typeof AccessListUtils>();
    return {
        ...actual,
        ensureCurrentIpInAccessList: vi.fn().mockResolvedValue("already-present"),
    };
});

vi.mock("../../helpers/generatePassword.js", () => ({
    generateSecurePassword: vi.fn().mockResolvedValue("generated-password"),
}));

vi.mock("@mongodb-js/mcp-core", async (importOriginal) => {
    const actual = await importOriginal<typeof McpCore>();
    return {
        ...actual,
        createPasswordForm: vi.fn(() => ({
            token: "form-token",
            path: "/elicitation/password?token=form-token",
            password: Promise.resolve("form-password"),
        })),
        waitForPasswordForm: vi.fn().mockResolvedValue("form-password"),
        getLoopbackPasswordFormBaseUrl: vi.fn().mockResolvedValue("http://127.0.0.1:1234"),
    };
});

describe("CreateDBUserTool", () => {
    let mockApiClient: Record<string, ReturnType<typeof vi.fn>>;
    let keychain: Keychain;
    let tool: CreateDBUserTool;
    let mockLogger: MockLogger;
    let emitEvents: ReturnType<typeof vi.fn>;
    let telemetryEnabled: boolean;
    let elicitation: ReturnType<typeof createMockElicitation>;
    let supportsForm: boolean;
    let supportsUrl: boolean;
    let readInput: MockedFunction<IElicitation["readInput"]>;
    let readConfirmation: MockedFunction<IElicitation["readConfirmation"]>;
    let inputRequired: MockedFunction<IElicitation["inputRequired"]>;
    let urlRequired: MockedFunction<IElicitation["urlRequired"]>;
    let confirmationRequiredTools: string[];
    let requestState: string | undefined;

    const baseArgs = {
        projectId: "507f1f77bcf86cd799439011",
        username: "test-user",
        roles: [{ roleName: "readWrite", databaseName: "admin" }],
    };

    beforeEach(() => {
        keychain = new Keychain();
        mockApiClient = {
            createDatabaseUser: vi.fn().mockResolvedValue({}),
        };

        mockLogger = createMockLogger();
        confirmationRequiredTools = [];

        const mockSession = {
            logger: mockLogger.asCompositeLogger(),
            apiClient: mockApiClient as unknown as ApiClient,
            keychain,
            config: {
                apiClientId: "test-id",
                apiClientSecret: "test-secret",
                // Empty by default so the tool asks only for the password; the
                // confirmation is asked in the same form when the tool is
                // configured as confirmation-required.
                confirmationRequiredTools,
                previewFeatures: [],
            } as unknown as IAtlasConfig,
        } as unknown as AtlasToolServer;

        telemetryEnabled = false;
        emitEvents = vi.fn();
        supportsForm = true;
        supportsUrl = true;
        requestState = undefined;
        readInput = vi.fn<IElicitation["readInput"]>().mockReturnValue(undefined);
        readConfirmation = vi.fn<IElicitation["readConfirmation"]>().mockReturnValue(undefined);
        inputRequired = vi.fn<IElicitation["inputRequired"]>().mockReturnValue({ content: [] } as never);
        urlRequired = vi.fn<IElicitation["urlRequired"]>().mockReturnValue({ content: [] } as never);
        elicitation = createMockElicitation({
            supportsFormElicitation: () => supportsForm,
            supportsUrlElicitation: () => supportsUrl,
            readInput,
            readConfirmation,
            inputRequired,
            urlRequired,
        });
        const server: AtlasToolServer = {
            ...mockSession,
            telemetry: {
                isTelemetryEnabled: () => telemetryEnabled,
                emitEvents,
            } as unknown as ITelemetry,
            elicitation,
            metrics: new MockMetrics(),
        };

        tool = new CreateDBUserTool({ server });
    });

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    const exec = (args: Record<string, unknown> = baseArgs) =>
        tool["execute"](args as never, {
            request: {
                signal: new AbortController().signal,
                requestState: () => requestState as never,
            },
        }) as Promise<CallToolResult>;

    it("creates a user with a supplied password", async () => {
        const result = await exec({ ...baseArgs, password: "user-password" });

        expect((result.content[0] as { text: string }).text).toBe('User "test-user" created successfully.');
        // The keychain is immutable and set once at construction; a created DB
        // user's password is only delivered to the caller (in content), never
        // registered on the keychain.
        expect(result.structuredContent).toEqual({
            username: baseArgs.username,
        });
    });

    it("asks the user to open a one-time password form without creating the user", async () => {
        const result = await exec();

        expect(createPasswordForm).toHaveBeenCalledOnce();
        expect(urlRequired).toHaveBeenCalledOnce();
        expect(urlRequired.mock.calls[0]?.[0]).toMatchObject({
            key: CreateDBUserTool.ELICIT_URL_KEY,
            url: "http://127.0.0.1:1234/elicitation/password?token=form-token",
            state: "form-token",
        });
        expect(mockApiClient.createDatabaseUser).not.toHaveBeenCalled();
        expect(result).toEqual({ content: [] });
    });

    it("asks for confirmation alongside the password form when confirmation is configured", async () => {
        confirmationRequiredTools.push(CreateDBUserTool.toolName);

        await exec();

        expect(urlRequired.mock.calls[0]?.[0]?.confirmationMessage).toContain(
            "You are about to create a database user"
        );
    });

    it("creates the user with the password submitted through the form and never returns it", async () => {
        requestState = "form-token";
        readInput.mockReturnValue({ accepted: true, fields: {} });

        const result = await exec();

        expect(waitForPasswordForm).toHaveBeenCalledWith("form-token", expect.any(AbortSignal));
        expect(mockApiClient.createDatabaseUser).toHaveBeenCalledOnce();
        const call = mockApiClient.createDatabaseUser?.mock.calls[0]?.[0] as { body: Record<string, unknown> };
        expect(call.body).toMatchObject({ password: "form-password" });

        const text = result.content.map((c) => (c as { text: string }).text).join("\n");
        expect(text).toBe('User "test-user" created successfully.');
        expect(text).not.toContain("form-password");
        expect(result.structuredContent).toEqual({ username: baseArgs.username });
    });

    it("does not create the user when the user declines the form", async () => {
        requestState = "form-token";
        readInput.mockReturnValue({ accepted: false });

        await expect(exec()).rejects.toThrow(/declined to open the password form/);
        expect(mockApiClient.createDatabaseUser).not.toHaveBeenCalled();
    });

    it("does not create the user when the user does not confirm", async () => {
        confirmationRequiredTools.push(CreateDBUserTool.toolName);
        requestState = "form-token";
        readInput.mockReturnValue({ accepted: true, fields: {} });
        readConfirmation.mockReturnValue(false);

        await expect(exec()).rejects.toThrow(/did not confirm the action/);
        expect(mockApiClient.createDatabaseUser).not.toHaveBeenCalled();
    });

    it("generates a password with a change-credential warning when the client cannot open a form", async () => {
        supportsUrl = false;

        const result = await exec();

        expect(urlRequired).not.toHaveBeenCalled();
        expect(mockApiClient.createDatabaseUser).toHaveBeenCalledOnce();
        const call = mockApiClient.createDatabaseUser?.mock.calls[0]?.[0] as { body: Record<string, unknown> };
        expect(call.body).toMatchObject({ password: "generated-password" });

        const text = result.content.map((c) => (c as { text: string }).text).join("\n");
        expect(text).toContain("with password: `generated-password`");
        expect(text).toContain("Tell the user to change");
        expect(text).toContain("may be present in conversation history and client logs");
        expect(result.structuredContent).toEqual({
            username: baseArgs.username,
            password: "generated-password",
            note: (result.content[1] as { text: string }).text,
        });
        expect(mockLogger.allLogMessages()).not.toContain("generated-password");
    });

    it("never leaks the password to the logger or telemetry (only to the delivered result)", async () => {
        // The keychain is immutable and the password is not registered on it, so
        // the tool must keep the generated/supplied password out of every side
        // channel: logger output and telemetry. It is only returned to the caller.
        telemetryEnabled = true;
        const password = "LeakyS3cret-Passw0rd";

        const result = (await tool["invoke"](
            z
                .object(CreateDBUserArgs as never)
                .strict()
                .parse(tool.normalizeRawArgs({ ...baseArgs, password })),
            {
                request: { signal: new AbortController().signal },
            }
        )) as CallToolResult;

        // Delivered to the caller (in the content text for a supplied password it
        // is not echoed, but structuredContent carries the username only; the
        // password is not re-emitted). Assert neither logger nor telemetry saw it.
        expect(result.isError).toBeFalsy();

        expect(mockLogger.allLogMessages()).not.toContain(password);

        const telemetryEvents = emitEvents.mock.calls.map((call) => JSON.stringify(call)).join(" ");
        expect(telemetryEvents).not.toContain(password);
        expect(emitEvents).toHaveBeenCalled();
    });

    it("explains that the current IP cannot be determined when the IP setup is skipped", async () => {
        vi.mocked(ensureCurrentIpInAccessList).mockResolvedValue("skipped");

        const result = await exec({ ...baseArgs, password: "user-password" });

        const text = result.content.map((c) => (c as { text: string }).text).join("\n");
        expect(text).toContain('User "test-user" created successfully');
        expect(text).toContain("cannot determine your public IP address");
    });

    it("explains that adding the current IP did not succeed when the IP setup fails", async () => {
        vi.mocked(ensureCurrentIpInAccessList).mockResolvedValue("failed");

        const result = await exec({ ...baseArgs, password: "user-password" });

        const text = result.content.map((c) => (c as { text: string }).text).join("\n");
        expect(text).toContain('User "test-user" created successfully');
        expect(text).toContain("did not succeed");
    });

    it("discloses that the current IP was added to the access list", async () => {
        vi.mocked(ensureCurrentIpInAccessList).mockResolvedValue("added");

        const result = await exec({ ...baseArgs, password: "user-password" });

        const text = result.content.map((c) => (c as { text: string }).text).join("\n");
        expect(text).toContain("Your current IP address has been added");
    });

    it("does not mention the access list when the current IP is already present", async () => {
        vi.mocked(ensureCurrentIpInAccessList).mockResolvedValue("already-present");

        const result = await exec({ ...baseArgs, password: "user-password" });

        const text = result.content.map((c) => (c as { text: string }).text).join("\n");
        expect(text).not.toContain("access list");
    });

    it("passes cluster scopes to the API when clusters are provided", async () => {
        await exec({ ...baseArgs, password: "user-password", clusters: ["cluster-a", "cluster-b"] });

        expect(mockApiClient.createDatabaseUser).toHaveBeenCalledOnce();
        const call = mockApiClient.createDatabaseUser?.mock.calls[0]?.[0] as { body: Record<string, unknown> };
        expect(call.body).toMatchObject({
            scopes: [
                { type: "CLUSTER", name: "cluster-a" },
                { type: "CLUSTER", name: "cluster-b" },
            ],
        });
    });

    describe("roleName validation", () => {
        const rolesSchema = z.object(CreateDBUserArgs).shape.roles;

        it.each(["atlasAdmin", "readWrite", "readAnyDatabase"])("accepts the built-in role %s", (roleName) => {
            expect(rolesSchema.safeParse([{ roleName, databaseName: "admin" }]).success).toBe(true);
        });

        it("accepts an alphanumeric custom role name", () => {
            expect(rolesSchema.safeParse([{ roleName: "my_custom-role1", databaseName: "admin" }]).success).toBe(true);
        });

        it.each(["atlasAdmin`<!--", "read*write*", "admin|role", "<b>read</b>", "role name"])(
            "rejects a role name containing markdown/HTML metacharacters: %j",
            (roleName) => {
                expect(rolesSchema.safeParse([{ roleName, databaseName: "admin" }]).success).toBe(false);
            }
        );
    });

    describe("getConfirmationMessage", () => {
        it("escapes markdown metacharacters in role database and collection names", () => {
            const message = tool["getConfirmationMessage"]({
                ...baseArgs,
                roles: [{ roleName: "readWrite", databaseName: "db<!--hidden", collectionName: "col*bold*" }],
            } as never);

            expect(message).not.toContain("db<!--hidden");
            expect(message).not.toContain("col*bold*");
            expect(message).toContain("db\\<\\!\\-\\-hidden");
            expect(message).toContain("col\\*bold\\*");
        });
    });

    describe("structuredContent", () => {
        it("omits the password when the user supplies one", async () => {
            const result = await exec({
                ...baseArgs,
                password: "secret",
            });

            expect(result.structuredContent).toEqual({
                username: baseArgs.username,
            });
        });

        it("omits the password when it was submitted through the form", async () => {
            requestState = "form-token";
            readInput.mockReturnValue({ accepted: true, fields: {} });

            const result = await exec();

            expect(result.structuredContent).toEqual({
                username: baseArgs.username,
            });
        });
    });
});
