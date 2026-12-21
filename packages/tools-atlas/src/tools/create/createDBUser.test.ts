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
import { Keychain, type CallToolResult } from "@mongodb-js/mcp-core";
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

describe("CreateDBUserTool", () => {
    let mockApiClient: Record<string, ReturnType<typeof vi.fn>>;
    let keychain: Keychain;
    let tool: CreateDBUserTool;
    let mockLogger: MockLogger;
    let emitEvents: ReturnType<typeof vi.fn>;
    let telemetryEnabled: boolean;
    let elicitation: ReturnType<typeof createMockElicitation>;
    let supportsElicitation: boolean;
    let readInput: MockedFunction<IElicitation["readInput"]>;
    let inputRequired: MockedFunction<IElicitation["inputRequired"]>;
    let confirmationRequiredTools: string[];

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
        supportsElicitation = true;
        readInput = vi.fn<IElicitation["readInput"]>().mockReturnValue(undefined);
        inputRequired = vi.fn<IElicitation["inputRequired"]>().mockReturnValue({ content: [] } as never);
        elicitation = createMockElicitation({
            supportsElicitation: () => supportsElicitation,
            readInput,
            inputRequired,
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

    it("asks the user for a password when none is supplied, without creating the user", async () => {
        const result = await exec();

        expect(inputRequired).toHaveBeenCalledOnce();
        expect(inputRequired.mock.calls[0]?.[0]).toMatchObject({
            key: CreateDBUserTool.ELICIT_INPUT_KEY,
            schema: { required: ["password"] },
        });
        // Nothing is created until the user has answered.
        expect(mockApiClient.createDatabaseUser).not.toHaveBeenCalled();
        expect(result).toEqual({ content: [] });
    });

    it("asks for the confirmation and the password in a single form", async () => {
        confirmationRequiredTools.push(CreateDBUserTool.toolName);

        await exec();

        expect(inputRequired).toHaveBeenCalledOnce();
        const params = inputRequired.mock.calls[0]?.[0] as { schema: { required: string[] } };
        expect(params.schema.required).toEqual(["confirmation", "password"]);
    });

    it("creates the user with the elicited password and never returns it", async () => {
        readInput.mockReturnValue({ accepted: true, fields: { password: "elicited-password" } });

        const result = await exec();

        expect(mockApiClient.createDatabaseUser).toHaveBeenCalledOnce();
        const call = mockApiClient.createDatabaseUser?.mock.calls[0]?.[0] as { body: Record<string, unknown> };
        expect(call.body).toMatchObject({ password: "elicited-password" });

        const text = result.content.map((c) => (c as { text: string }).text).join("\n");
        expect(text).toBe('User "test-user" created successfully.');
        expect(text).not.toContain("elicited-password");
        expect(result.structuredContent).toEqual({ username: baseArgs.username });
    });

    it("does not create the user when the user declines the form", async () => {
        readInput.mockReturnValue({ accepted: false });

        await expect(exec()).rejects.toThrow(/declined to confirm the action/);
        expect(mockApiClient.createDatabaseUser).not.toHaveBeenCalled();
    });

    it("does not create the user when the user does not confirm", async () => {
        confirmationRequiredTools.push(CreateDBUserTool.toolName);
        readInput.mockReturnValue({ accepted: true, fields: { confirmation: "No", password: "elicited-password" } });

        await expect(exec()).rejects.toThrow(/did not confirm the action/);
        expect(mockApiClient.createDatabaseUser).not.toHaveBeenCalled();
    });

    it("does not create the user when no password was provided", async () => {
        readInput.mockReturnValue({ accepted: true, fields: {} });

        await expect(exec()).rejects.toThrow(/No password was provided/);
        expect(mockApiClient.createDatabaseUser).not.toHaveBeenCalled();
    });

    it("generates a password with a change-credential warning when the client cannot elicit", async () => {
        supportsElicitation = false;

        const result = await exec();

        expect(readInput).not.toHaveBeenCalled();
        expect(mockApiClient.createDatabaseUser).toHaveBeenCalledOnce();
        const call = mockApiClient.createDatabaseUser?.mock.calls[0]?.[0] as { body: Record<string, unknown> };
        expect(call.body).toMatchObject({ password: "generated-password" });

        const text = result.content.map((c) => (c as { text: string }).text).join("\n");
        expect(text).toContain("with password: `generated-password`");
        expect(text).toContain("may have been stored in conversation history and client logs");
        expect(text).toContain("Change this database user's password in Atlas as soon as possible");
        expect(result.structuredContent).toEqual({ username: baseArgs.username });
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

        it("omits the password when it was elicited from the user", async () => {
            readInput.mockReturnValue({ accepted: true, fields: { password: "elicited-password" } });

            const result = await exec();

            expect(result.structuredContent).toEqual({
                username: baseArgs.username,
            });
        });
    });
});
