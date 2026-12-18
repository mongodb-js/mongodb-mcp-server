import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";
import type { IAtlasConfig, AtlasToolServer } from "../../atlasTool.js";
import type { ITelemetry, ICompositeLogger, CallToolResult } from "@mongodb-js/mcp-types";
import { Keychain } from "@mongodb-js/mcp-core";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";
import { UpdateCustomDbRoleTool } from "./updateCustomDbRole.js";

describe("UpdateCustomDbRoleTool", () => {
    let mockApiClient: { getCustomDbRole: ReturnType<typeof vi.fn>; updateCustomDbRole: ReturnType<typeof vi.fn> };
    let tool: UpdateCustomDbRoleTool;

    const projectId = "507f1f77bcf86cd799439011";
    const roleName = "reader";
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
    const current = { roleName, actions: atlasActions, inheritedRoles: [{ role: "read", db: "admin" }] };

    beforeEach(() => {
        mockApiClient = {
            getCustomDbRole: vi.fn().mockResolvedValue(current),
            updateCustomDbRole: vi.fn().mockResolvedValue({ roleName }),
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
        tool = new UpdateCustomDbRoleTool({ server });
    });

    const exec = async (args: Record<string, unknown>): Promise<CallToolResult> =>
        (await tool["invoke"](z.object(tool.argsShape()).parse(args), {
            request: { signal: new AbortController().signal },
        })) as CallToolResult;

    const confirm = (args: Record<string, unknown>): string =>
        tool["getConfirmationMessage"](z.object(tool.argsShape()).parse(args) as never);

    const textOf = (result: CallToolResult): string => (result.content[0] as { text: string }).text;

    it("is an update tool with the expected name", () => {
        expect(UpdateCustomDbRoleTool.toolName).toBe("atlas-update-custom-db-role");
        expect(UpdateCustomDbRoleTool.operationType).toBe("update");
    });

    it("rejects an update without privileges or inheritedRoles", async () => {
        const result = await exec({ projectId, roleName });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("privileges or inheritedRoles");
        expect(mockApiClient.getCustomDbRole).not.toHaveBeenCalled();
        expect(mockApiClient.updateCustomDbRole).not.toHaveBeenCalled();
    });

    it("validates privileges before the confirmation prompt", () => {
        expect(() => confirm({ projectId, roleName, privileges: [{ action: "FIND" }] })).toThrow("provide db");
    });

    it("keeps fetched actions when only inheritedRoles is given", async () => {
        const result = await exec({ projectId, roleName, inheritedRoles: [{ role: "readWrite", db: "app" }] });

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
            roleName,
            role: { roleName, privileges: [], inheritedRoles: [] },
        });
    });

    it("keeps fetched all-database privileges when only inheritedRoles is given", async () => {
        const wildcard = [{ action: "FIND", resources: [{ db: "", collection: "", cluster: false }] }];
        mockApiClient.getCustomDbRole.mockResolvedValue({ roleName, actions: wildcard });

        await exec({ projectId, roleName, inheritedRoles: [] });

        expect(mockApiClient.updateCustomDbRole).toHaveBeenCalledWith(
            expect.objectContaining({ body: { actions: wildcard, inheritedRoles: [] } }),
            expect.anything()
        );
    });

    it("keeps fetched inheritedRoles when only privileges is given", async () => {
        await exec({ projectId, roleName, privileges: [{ action: "INSERT", db: "app" }] });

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

    it("tolerates a role with no actions or inherited roles", async () => {
        mockApiClient.getCustomDbRole.mockResolvedValue({ roleName });

        await exec({ projectId, roleName, privileges: [{ action: "FIND", db: "app" }] });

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
        mockApiClient.getCustomDbRole.mockRejectedValueOnce(new Error("404 not found"));

        const result = await exec({ projectId, roleName, inheritedRoles: [] });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("404 not found");
        expect(mockApiClient.updateCustomDbRole).not.toHaveBeenCalled();
    });

    it("says which fields are replaced and which are unchanged", () => {
        const message = confirm({ projectId, roleName, inheritedRoles: [] });

        expect(message).toContain("update custom database role");
        expect(message).toContain("**Privileges**: unchanged");
        expect(message).toContain("**Inherited roles** (replaces all current inherited roles):\n- none");
    });
});
