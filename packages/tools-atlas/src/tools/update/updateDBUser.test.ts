import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";
import { UpdateDBUserTool } from "./updateDBUser.js";
import type { IAtlasConfig, AtlasToolServer } from "../../atlasTool.js";
import type { ITelemetry, ICompositeLogger, CallToolResult } from "@mongodb-js/mcp-types";
import { Keychain } from "@mongodb-js/mcp-core";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";

vi.mock("../../helpers/generatePassword.js", () => ({
    generateSecurePassword: vi.fn().mockResolvedValue("generated-password"),
}));

describe("UpdateDBUserTool", () => {
    let mockApiClient: Record<string, ReturnType<typeof vi.fn>>;
    let tool: UpdateDBUserTool;

    const projectId = "507f1f77bcf86cd799439011";
    const base = { projectId, username: "alice" };
    const roles = [{ roleName: "read", databaseName: "app" }];
    const inOneDay = (): string => new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    beforeEach(() => {
        mockApiClient = { updateDatabaseUser: vi.fn().mockResolvedValue({}) };
        const server = {
            logger: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn() } as unknown as ICompositeLogger,
            apiClient: mockApiClient as unknown as ApiClient,
            keychain: new Keychain(),
            config: {
                confirmationRequiredTools: [],
                previewFeatures: [],
                disabledTools: [],
                apiClientId: "test-id",
                apiClientSecret: "test-secret",
            } as unknown as IAtlasConfig,
            telemetry: { isTelemetryEnabled: () => false, emitEvents: vi.fn() } as unknown as ITelemetry,
            elicitation: createMockElicitation(),
            metrics: new MockMetrics(),
        } as unknown as AtlasToolServer;
        tool = new UpdateDBUserTool({ server });
    });

    const exec = async (args: Record<string, unknown>): Promise<CallToolResult> =>
        (await tool["invoke"](z.object(tool.argsShape()).parse(args), {
            request: { signal: new AbortController().signal },
        })) as CallToolResult;

    const bodyOf = (): Record<string, unknown> =>
        (mockApiClient.updateDatabaseUser!.mock.calls[0]![0] as { body: Record<string, unknown> }).body;

    describe("validation", () => {
        it.each([
            ["in the past", -60 * 60 * 1000],
            ["more than a week away", 8 * 24 * 60 * 60 * 1000],
        ])("rejects a deleteAfterDate %s before confirmation", async (_, offsetMs) => {
            const deleteAfterDate = new Date(Date.now() + offsetMs).toISOString();

            const result = await exec({ ...base, deleteAfterDate });

            expect(result.isError).toBe(true);
            expect((result.content[0] as { text: string }).text).toContain("at most one week from now");
            expect(mockApiClient.updateDatabaseUser).not.toHaveBeenCalled();
            expect(() =>
                tool["getConfirmationMessage"]({ ...base, authDatabase: "admin", deleteAfterDate } as never)
            ).toThrow("at most one week from now");
        });

        it("rejects an update with nothing to change", async () => {
            const result = await exec(base);

            expect(result.isError).toBe(true);
            expect((result.content[0] as { text: string }).text).toContain(
                "Nothing to update. Provide at least one of roles, scopes, password, rotatePassword, deleteAfterDate or description."
            );
            expect(mockApiClient.updateDatabaseUser).not.toHaveBeenCalled();
        });

        it("treats rotatePassword: false as nothing to change", async () => {
            const result = await exec({ ...base, rotatePassword: false });

            expect(result.isError).toBe(true);
            expect(mockApiClient.updateDatabaseUser).not.toHaveBeenCalled();
        });

        it("rejects control characters in the description", () => {
            const parsed = z.object(tool.argsShape()).safeParse({ ...base, description: "x\n\n**Password**: none" });

            expect(parsed.success).toBe(false);
        });

        it("rejects password together with rotatePassword", async () => {
            const result = await exec({ ...base, password: "pw", rotatePassword: true });

            expect(result.isError).toBe(true);
            expect((result.content[0] as { text: string }).text).toContain("password");
            expect(mockApiClient.updateDatabaseUser).not.toHaveBeenCalled();
        });

        it.each([{ password: "pw" }, { rotatePassword: true }])(
            "rejects password changes for $external users: %j",
            async (extra) => {
                const result = await exec({ ...base, authDatabase: "$external", ...extra });

                expect(result.isError).toBe(true);
                expect((result.content[0] as { text: string }).text).toContain("admin");
                expect(mockApiClient.updateDatabaseUser).not.toHaveBeenCalled();
            }
        );
    });

    describe("when delete operations are disabled", () => {
        const deleteAfterDate = inOneDay();

        beforeEach(() => {
            (tool["server"].config as { disabledTools: string[] }).disabledTools = ["delete"];
        });

        it("rejects deleteAfterDate without calling the API", async () => {
            const result = await exec({ ...base, deleteAfterDate });

            expect(result.isError).toBe(true);
            expect((result.content[0] as { text: string }).text).toContain("'delete' operations are disabled");
            expect(mockApiClient.updateDatabaseUser).not.toHaveBeenCalled();
        });

        it("rejects deleteAfterDate in the confirmation message", () => {
            expect(() =>
                tool["getConfirmationMessage"]({ ...base, authDatabase: "admin", deleteAfterDate } as never)
            ).toThrow("'delete' operations are disabled");
            expect(mockApiClient.updateDatabaseUser).not.toHaveBeenCalled();
        });

        it("still allows other updates", async () => {
            const result = await exec({ ...base, roles });

            expect(result.isError).toBeFalsy();
        });
    });

    describe("execution", () => {
        it("sends only roles when only roles are given", async () => {
            const result = await exec({ ...base, roles });

            expect(mockApiClient.updateDatabaseUser).toHaveBeenCalledWith(
                expect.objectContaining({
                    params: { path: { groupId: projectId, databaseName: "admin", username: "alice" } },
                }),
                expect.anything()
            );
            expect(bodyOf()).toEqual({ groupId: projectId, databaseName: "admin", username: "alice", roles });
            expect(bodyOf()).not.toHaveProperty("password");
            expect(bodyOf()).not.toHaveProperty("scopes");
            expect((result.content[0] as { text: string }).text).toBe(
                `User "alice" updated in project ${projectId} (roles).`
            );
            expect(result.structuredContent).toEqual({
                projectId,
                authDatabase: "admin",
                username: "alice",
                updatedFields: ["roles"],
            });
        });

        it("sends empty scopes when scopes is an empty array", async () => {
            await exec({ ...base, scopes: [] });

            expect(bodyOf()).toMatchObject({ scopes: [] });
        });

        it("sends scopes of every type, defaulting to CLUSTER", async () => {
            await exec({
                ...base,
                scopes: [{ name: "c1" }, { type: "DATA_LAKE", name: "fdi" }, { type: "STREAM", name: "ws" }],
            });

            expect(bodyOf()).toMatchObject({
                scopes: [
                    { type: "CLUSTER", name: "c1" },
                    { type: "DATA_LAKE", name: "fdi" },
                    { type: "STREAM", name: "ws" },
                ],
            });
            expect(mockApiClient.updateDatabaseUser).toHaveBeenCalledOnce();
        });

        it("sends only the new password when rotating, leaving roles and scopes untouched", async () => {
            await exec({ ...base, rotatePassword: true });

            expect(Object.keys(bodyOf()).sort()).toEqual(["databaseName", "groupId", "password", "username"]);
        });

        it("sends a supplied password without echoing it", async () => {
            const result = await exec({ ...base, password: "user-pw" });

            expect(bodyOf()).toMatchObject({ password: "user-pw" });
            expect(JSON.stringify(result)).not.toContain("user-pw");
            expect(result.structuredContent).not.toHaveProperty("password");
        });

        it("generates and returns a new password when rotatePassword is set", async () => {
            const result = await exec({ ...base, rotatePassword: true });

            expect(bodyOf()).toMatchObject({ password: "generated-password" });
            expect((result.content[0] as { text: string }).text).toContain("`generated-password`");
            expect(result.structuredContent).toEqual({
                projectId,
                authDatabase: "admin",
                username: "alice",
                updatedFields: ["password"],
                password: "generated-password",
            });
        });

        it("uses $external as the database name for external users", async () => {
            await exec({ ...base, authDatabase: "$external", roles });

            const call = mockApiClient.updateDatabaseUser!.mock.calls[0]![0] as {
                params: { path: Record<string, string> };
            };
            expect(call.params.path).toEqual({ groupId: projectId, databaseName: "$external", username: "alice" });
            expect(bodyOf()).toMatchObject({ databaseName: "$external" });
        });

        it.each(["arn:aws:iam::123456789012:role/app", "idp-id/group", "CN=app,OU=eng,O=acme"])(
            "passes the raw $external username %s as the path param",
            async (username) => {
                await exec({ projectId, username, authDatabase: "$external", roles });

                const call = mockApiClient.updateDatabaseUser!.mock.calls[0]![0] as {
                    params: { path: Record<string, string> };
                };
                expect(call.params.path.username).toBe(username);
                expect(bodyOf()).toMatchObject({ username });
            }
        );

        it("passes deleteAfterDate and description through", async () => {
            const deleteAfterDate = inOneDay();
            const result = await exec({ ...base, deleteAfterDate, description: "temp" });

            expect(bodyOf()).toMatchObject({ deleteAfterDate, description: "temp" });
            expect(result.structuredContent).toEqual({
                projectId,
                authDatabase: "admin",
                username: "alice",
                updatedFields: ["deleteAfterDate", "description"],
            });
        });
    });

    describe("getConfirmationMessage", () => {
        it("throws a validation error for an empty update instead of prompting", () => {
            expect(() => tool["getConfirmationMessage"]({ ...base, authDatabase: "admin" } as never)).toThrow(
                "Nothing to update"
            );
        });

        it("throws for a password change on a $external user", () => {
            expect(() =>
                tool["getConfirmationMessage"]({ ...base, authDatabase: "$external", rotatePassword: true } as never)
            ).toThrow("admin");
        });

        it("lists each change with escaped values", () => {
            const deleteAfterDate = inOneDay();
            const message = tool["getConfirmationMessage"]({
                ...base,
                username: "al*ice",
                authDatabase: "admin",
                roles: [{ roleName: "read", databaseName: "db<!--x", collectionName: "c*" }],
                scopes: [],
                rotatePassword: true,
                deleteAfterDate,
                description: "d*",
            } as never);

            expect(message).toContain("user al\\*ice (");
            expect(message).toContain("db\\<\\!\\-\\-x.c\\*");
            expect(message).toContain("All resources in the project");
            expect(message).toContain("(auto-generated)");
            expect(message).toContain(deleteAfterDate);
            expect(message).toContain("d\\*");
            expect(message).toContain("**Do you confirm the execution of the action?**");
        });

        it("lists scopes with their type", () => {
            const message = tool["getConfirmationMessage"]({
                ...base,
                authDatabase: "admin",
                scopes: [
                    { type: "CLUSTER", name: "c_1" },
                    { type: "STREAM", name: "ws" },
                ],
            } as never);

            expect(message).toContain("c\\_1 (CLUSTER), ws (STREAM)");
        });

        it("labels a user-provided password", () => {
            const message = tool["getConfirmationMessage"]({ ...base, authDatabase: "admin", password: "pw" } as never);

            expect(message).toContain("(user-provided)");
            expect(message).not.toContain("pw)");
        });
    });
});
