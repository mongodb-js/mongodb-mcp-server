import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";
import { ManageCustomDbRoleTool } from "./manageCustomDbRole.js";
import type { IAtlasConfig, AtlasToolServer } from "../../atlasTool.js";
import type { ITelemetry, ICompositeLogger, CallToolResult } from "@mongodb-js/mcp-types";
import { Keychain } from "@mongodb-js/mcp-core";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";

describe("ManageCustomDbRoleTool", () => {
    let mockApiClient: Record<string, ReturnType<typeof vi.fn>>;
    let tool: ManageCustomDbRoleTool;

    const projectId = "507f1f77bcf86cd799439011";
    const roleName = "reader";
    const privileges = [
        { action: "FIND", db: "app", collection: "c" },
        { action: "FIND", db: "app", collection: "d" },
        { action: "LIST_DATABASES", cluster: true },
    ];
    const atlasActions = [
        {
            action: "FIND",
            resources: [
                { db: "app", collection: "c", cluster: false },
                { db: "app", collection: "d", cluster: false },
            ],
        },
        { action: "LIST_DATABASES", resources: [{ db: "", collection: "", cluster: true }] },
    ];

    beforeEach(() => {
        mockApiClient = {
            createCustomDbRole: vi.fn(),
            getCustomDbRole: vi.fn(),
            updateCustomDbRole: vi.fn(),
            deleteCustomDbRole: vi.fn().mockResolvedValue(undefined),
        };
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
        tool = new ManageCustomDbRoleTool({ server });
    });

    const exec = async (args: Record<string, unknown>): Promise<CallToolResult> =>
        (await tool["invoke"](z.object(tool.argsShape()).parse(args), {
            request: { signal: new AbortController().signal },
        })) as CallToolResult;

    const textOf = (result: CallToolResult): string => (result.content[0] as { text: string }).text;

    const expectNoApiCalls = (): void => {
        for (const fn of Object.values(mockApiClient)) {
            expect(fn).not.toHaveBeenCalled();
        }
    };

    it("is an update tool with the expected name", () => {
        expect(ManageCustomDbRoleTool.toolName).toBe("atlas-manage-custom-db-role");
        expect(ManageCustomDbRoleTool.operationType).toBe("update");
    });

    describe("validation", () => {
        it.each(["create", "update"])("rejects %s without privileges or inheritedRoles", async (action) => {
            const result = await exec({ projectId, action, roleName });

            expect(result.isError).toBe(true);
            expect(textOf(result)).toContain("privileges or inheritedRoles");
            expectNoApiCalls();
        });

        it("rejects delete with privileges", async () => {
            const result = await exec({ projectId, action: "delete", roleName, privileges });

            expect(result.isError).toBe(true);
            expect(textOf(result)).toContain("delete");
            expectNoApiCalls();
        });

        it("rejects delete with inheritedRoles", async () => {
            const result = await exec({
                projectId,
                action: "delete",
                roleName,
                inheritedRoles: [{ role: "read" }],
            });

            expect(result.isError).toBe(true);
            expectNoApiCalls();
        });

        it("rejects a cluster privilege that also names a db", async () => {
            const result = await exec({
                projectId,
                action: "create",
                roleName,
                privileges: [{ action: "FIND", cluster: true, db: "app" }],
            });

            expect(result.isError).toBe(true);
            expect(textOf(result)).toContain("db and collection must be omitted");
            expectNoApiCalls();
        });

        it("rejects a privilege with neither db nor cluster", async () => {
            const result = await exec({ projectId, action: "create", roleName, privileges: [{ action: "FIND" }] });

            expect(result.isError).toBe(true);
            expect(textOf(result)).toContain("provide db");
            expectNoApiCalls();
        });
    });

    describe("create", () => {
        it("sends grouped actions and inherited roles", async () => {
            mockApiClient.createCustomDbRole!.mockResolvedValue({
                roleName,
                actions: atlasActions,
                inheritedRoles: [{ role: "read", db: "admin" }],
            });

            const result = await exec({
                projectId,
                action: "create",
                roleName,
                privileges,
                inheritedRoles: [{ role: "read" }],
            });

            expect(mockApiClient.createCustomDbRole).toHaveBeenCalledWith(
                {
                    params: { path: { groupId: projectId } },
                    body: { roleName, actions: atlasActions, inheritedRoles: [{ role: "read", db: "admin" }] },
                },
                expect.anything()
            );
            expect(textOf(result)).toBe(`Custom role "${roleName}" created in project ${projectId}.`);
            expect(result.structuredContent).toEqual({
                projectId,
                action: "create",
                roleName,
                role: {
                    roleName,
                    privileges: [
                        { action: "FIND", db: "app", collection: "c" },
                        { action: "FIND", db: "app", collection: "d" },
                        { action: "LIST_DATABASES", cluster: true },
                    ],
                    inheritedRoles: [{ role: "read", db: "admin" }],
                },
            });
        });

        it("sends empty arrays for the omitted field", async () => {
            mockApiClient.createCustomDbRole!.mockResolvedValue({ roleName });

            await exec({ projectId, action: "create", roleName, inheritedRoles: [{ role: "read" }] });

            expect(mockApiClient.createCustomDbRole).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: { roleName, actions: [], inheritedRoles: [{ role: "read", db: "admin" }] },
                }),
                expect.anything()
            );
        });
    });

    describe("update", () => {
        const current = {
            roleName,
            actions: atlasActions,
            inheritedRoles: [{ role: "read", db: "admin" }],
        };

        beforeEach(() => {
            mockApiClient.getCustomDbRole!.mockResolvedValue(current);
            mockApiClient.updateCustomDbRole!.mockResolvedValue({ roleName });
        });

        it("keeps fetched actions when only inheritedRoles is given", async () => {
            const result = await exec({
                projectId,
                action: "update",
                roleName,
                inheritedRoles: [{ role: "readWrite", db: "app" }],
            });

            expect(mockApiClient.getCustomDbRole).toHaveBeenCalledWith(
                { params: { path: { groupId: projectId, roleName } } },
                expect.anything()
            );
            expect(mockApiClient.updateCustomDbRole).toHaveBeenCalledWith(
                {
                    params: { path: { groupId: projectId, roleName } },
                    body: { actions: atlasActions, inheritedRoles: [{ role: "readWrite", db: "app" }] },
                },
                expect.anything()
            );
            expect(textOf(result)).toBe(`Custom role "${roleName}" updated in project ${projectId}.`);
            expect(result.structuredContent).toEqual({
                projectId,
                action: "update",
                roleName,
                role: { roleName, privileges: [], inheritedRoles: [] },
            });
        });

        it("keeps fetched inheritedRoles when only privileges is given", async () => {
            await exec({
                projectId,
                action: "update",
                roleName,
                privileges: [{ action: "INSERT", db: "app" }],
            });

            expect(mockApiClient.updateCustomDbRole).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: {
                        actions: [{ action: "INSERT", resources: [{ db: "app", collection: "", cluster: false }] }],
                        inheritedRoles: [{ role: "read", db: "admin" }],
                    },
                }),
                expect.anything()
            );
        });

        it("treats an explicit empty array as a replacement", async () => {
            await exec({ projectId, action: "update", roleName, inheritedRoles: [] });

            expect(mockApiClient.updateCustomDbRole).toHaveBeenCalledWith(
                expect.objectContaining({ body: { actions: atlasActions, inheritedRoles: [] } }),
                expect.anything()
            );
        });

        it("tolerates a role with no actions or inherited roles", async () => {
            mockApiClient.getCustomDbRole!.mockResolvedValue({ roleName });

            await exec({ projectId, action: "update", roleName, privileges: [{ action: "FIND", db: "app" }] });

            expect(mockApiClient.updateCustomDbRole).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: {
                        actions: [{ action: "FIND", resources: [{ db: "app", collection: "", cluster: false }] }],
                        inheritedRoles: [],
                    },
                }),
                expect.anything()
            );
        });

        it("does not update when the role cannot be fetched", async () => {
            mockApiClient.getCustomDbRole!.mockRejectedValueOnce(new Error("404 not found"));

            const result = await exec({ projectId, action: "update", roleName, inheritedRoles: [] });

            expect(result.isError).toBe(true);
            expect(textOf(result)).toContain("404 not found");
            expect(mockApiClient.updateCustomDbRole).not.toHaveBeenCalled();
        });
    });

    describe("delete", () => {
        it("calls deleteCustomDbRole with the group and role name", async () => {
            const result = await exec({ projectId, action: "delete", roleName });

            expect(mockApiClient.deleteCustomDbRole).toHaveBeenCalledWith(
                { params: { path: { groupId: projectId, roleName } } },
                expect.anything()
            );
            expect(textOf(result)).toBe(`Custom role "${roleName}" deleted in project ${projectId}.`);
            expect(result.structuredContent).toEqual({ projectId, action: "delete", roleName });
        });

        it("surfaces API errors", async () => {
            mockApiClient.deleteCustomDbRole!.mockRejectedValueOnce(new Error("403 forbidden"));

            const result = await exec({ projectId, action: "delete", roleName });

            expect(result.isError).toBe(true);
            expect(textOf(result)).toContain("403 forbidden");
        });
    });

    describe("when delete operations are disabled", () => {
        beforeEach(() => {
            (tool["server"].config as { disabledTools: string[] }).disabledTools = ["delete"];
        });

        it("rejects action delete without calling the API", async () => {
            const result = await exec({ projectId, action: "delete", roleName });

            expect(result.isError).toBe(true);
            expect(textOf(result)).toContain("'delete' operations are disabled");
            expectNoApiCalls();
        });

        it("rejects action delete in the confirmation message", () => {
            expect(() =>
                tool["getConfirmationMessage"](
                    z.object(tool.argsShape()).parse({ projectId, action: "delete", roleName }) as never
                )
            ).toThrow("'delete' operations are disabled");
            expectNoApiCalls();
        });

        it("still allows create", async () => {
            mockApiClient.createCustomDbRole!.mockResolvedValueOnce({ roleName, actions: atlasActions });

            const result = await exec({ projectId, action: "create", roleName, privileges });

            expect(result.isError).toBeFalsy();
        });
    });

    describe("getConfirmationMessage", () => {
        const confirm = (args: Record<string, unknown>): string =>
            tool["getConfirmationMessage"](z.object(tool.argsShape()).parse(args) as never);

        it("throws for create or update without anything to set", () => {
            expect(() => confirm({ projectId, action: "create", roleName })).toThrow("privileges or inheritedRoles");
            expect(() => confirm({ projectId, action: "update", roleName })).toThrow("privileges or inheritedRoles");
        });

        it("throws for delete with privileges", () => {
            expect(() => confirm({ projectId, action: "delete", roleName, privileges })).toThrow("delete");
        });

        it("throws for a cluster privilege with db", () => {
            expect(() =>
                confirm({
                    projectId,
                    action: "create",
                    roleName,
                    privileges: [{ action: "FIND", cluster: true, db: "a" }],
                })
            ).toThrow("db and collection must be omitted");
        });

        it("throws for a privilege without db or cluster", () => {
            expect(() => confirm({ projectId, action: "update", roleName, privileges: [{ action: "FIND" }] })).toThrow(
                "provide db"
            );
        });

        it("lists privileges and inherited roles for create, with escaping", () => {
            const message = confirm({
                projectId,
                action: "create",
                roleName: "re_ader",
                privileges,
                inheritedRoles: [{ role: "read", db: "a*b" }],
            });

            expect(message).toContain("create");
            expect(message).toContain("re\\_ader");
            expect(message).toContain("FIND on app\\.c");
            expect(message).toContain("LIST\\_DATABASES on cluster");
            expect(message).toContain("read on a\\*b");
            expect(message).toContain("**Do you confirm the execution of the action?**");
        });

        it("explains that omitted fields are kept for update", () => {
            const message = confirm({ projectId, action: "update", roleName, inheritedRoles: [] });

            expect(message).toContain("update");
            expect(message).toContain("unchanged");
        });

        it("explains that Atlas rejects deleting a role that is still assigned", () => {
            const message = confirm({ projectId, action: "delete", roleName });

            expect(message).toContain("delete");
            expect(message).toContain("still assigned");
            expect(message).toContain("**Do you confirm the execution of the action?**");
        });
    });
});
