import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";
import type { IAtlasConfig, AtlasToolServer } from "../../atlasTool.js";
import type { ITelemetry, ICompositeLogger, CallToolResult } from "@mongodb-js/mcp-types";
import { Keychain } from "@mongodb-js/mcp-core";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";
import { CreateCustomDbRoleTool } from "./createCustomDbRole.js";

describe("CreateCustomDbRoleTool", () => {
    let mockApiClient: { createCustomDbRole: ReturnType<typeof vi.fn> };
    let tool: CreateCustomDbRoleTool;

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
        mockApiClient = { createCustomDbRole: vi.fn() };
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
        tool = new CreateCustomDbRoleTool({ server });
    });

    const exec = async (args: Record<string, unknown>): Promise<CallToolResult> =>
        (await tool["invoke"](z.object(tool.argsShape()).parse(args), {
            request: { signal: new AbortController().signal },
        })) as CallToolResult;

    const confirm = (args: Record<string, unknown>): string =>
        tool["getConfirmationMessage"](z.object(tool.argsShape()).parse(args) as never);

    const textOf = (result: CallToolResult): string => (result.content[0] as { text: string }).text;

    it("is a create tool with the expected name", () => {
        expect(CreateCustomDbRoleTool.toolName).toBe("atlas-create-custom-db-role");
        expect(CreateCustomDbRoleTool.operationType).toBe("create");
    });

    describe("validation", () => {
        it("rejects a role without privileges or inheritedRoles", async () => {
            const result = await exec({ projectId, roleName });

            expect(result.isError).toBe(true);
            expect(textOf(result)).toContain("privileges or inheritedRoles");
            expect(mockApiClient.createCustomDbRole).not.toHaveBeenCalled();
        });

        it("rejects a cluster privilege that also names a db", async () => {
            const result = await exec({
                projectId,
                roleName,
                privileges: [{ action: "FIND", cluster: true, db: "app" }],
            });

            expect(result.isError).toBe(true);
            expect(textOf(result)).toContain("db and collection must be omitted");
            expect(mockApiClient.createCustomDbRole).not.toHaveBeenCalled();
        });

        it("rejects a privilege with neither db nor cluster", async () => {
            const result = await exec({ projectId, roleName, privileges: [{ action: "FIND" }] });

            expect(result.isError).toBe(true);
            expect(textOf(result)).toContain("provide db");
            expect(mockApiClient.createCustomDbRole).not.toHaveBeenCalled();
        });

        it("validates before the confirmation prompt", () => {
            expect(() => confirm({ projectId, roleName })).toThrow("privileges or inheritedRoles");
        });
    });

    it("sends grouped actions and inherited roles", async () => {
        mockApiClient.createCustomDbRole.mockResolvedValue({
            roleName,
            actions: atlasActions,
            inheritedRoles: [{ role: "read", db: "admin" }],
        });

        const result = await exec({ projectId, roleName, privileges, inheritedRoles: [{ role: "read" }] });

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
            roleName,
            role: { roleName, privileges, inheritedRoles: [{ role: "read", db: "admin" }] },
        });
    });

    it("sends empty arrays for the omitted field", async () => {
        mockApiClient.createCustomDbRole.mockResolvedValue({ roleName });

        await exec({ projectId, roleName, inheritedRoles: [{ role: "read" }] });

        expect(mockApiClient.createCustomDbRole).toHaveBeenCalledWith(
            expect.objectContaining({
                body: { roleName, actions: [], inheritedRoles: [{ role: "read", db: "admin" }] },
            }),
            expect.anything()
        );
    });

    it("lists privileges and inherited roles in the confirmation, with escaping", () => {
        const message = confirm({
            projectId,
            roleName: "re_ader",
            privileges: [...privileges, { action: "INSERT", db: "" }],
            inheritedRoles: [{ role: "read", db: "a*b" }],
        });

        expect(message).toContain("create custom database role re\\_ader");
        expect(message).toContain("FIND on app\\.c");
        expect(message).toContain("LIST\\_DATABASES on cluster");
        expect(message).toContain("INSERT on all databases");
        expect(message).toContain("read on a\\*b");
        expect(message).not.toContain("replaces");
        expect(message).toContain("**Do you confirm the execution of the action?**");
    });
});
