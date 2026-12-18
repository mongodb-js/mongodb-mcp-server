import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";
import { ListCustomDbRolesTool } from "./listCustomDbRoles.js";
import type { IAtlasConfig, AtlasToolServer } from "../../atlasTool.js";
import type { ITelemetry, ICompositeLogger, CallToolResult } from "@mongodb-js/mcp-types";
import { Keychain } from "@mongodb-js/mcp-core";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";

describe("ListCustomDbRolesTool", () => {
    let mockApiClient: Record<string, ReturnType<typeof vi.fn>>;
    let tool: ListCustomDbRolesTool;
    const projectId = "507f1f77bcf86cd799439011";

    beforeEach(() => {
        mockApiClient = { listCustomDbRoles: vi.fn() };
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
        tool = new ListCustomDbRolesTool({ server });
    });

    const exec = async (args: Record<string, unknown>): Promise<CallToolResult> =>
        (await tool["invoke"](z.object(tool.argsShape()).parse(args), {
            request: { signal: new AbortController().signal },
        })) as CallToolResult;

    it("is a read tool with the expected name", () => {
        expect(ListCustomDbRolesTool.toolName).toBe("atlas-list-custom-db-roles");
        expect(ListCustomDbRolesTool.operationType).toBe("read");
    });

    it("reports when no roles exist", async () => {
        mockApiClient.listCustomDbRoles!.mockResolvedValue([]);

        const result = await exec({ projectId });

        expect(mockApiClient.listCustomDbRoles).toHaveBeenCalledWith(
            { params: { path: { groupId: projectId } } },
            expect.anything()
        );
        expect((result.content[0] as { text: string }).text).toBe(
            `No custom database roles found in project ${projectId}.`
        );
        expect(result.structuredContent).toEqual({ projectId, roles: [], totalCount: 0 });
    });

    it("maps roles to the output shape", async () => {
        mockApiClient.listCustomDbRoles!.mockResolvedValue([
            {
                roleName: "reader",
                actions: [
                    {
                        action: "FIND",
                        resources: [
                            { db: "app", collection: "", cluster: false },
                            { db: "app", collection: "c", cluster: false },
                        ],
                    },
                    { action: "LIST_DATABASES", resources: [{ db: "", collection: "", cluster: true }] },
                ],
                inheritedRoles: [{ role: "read", db: "other" }],
            },
            { roleName: "empty" },
        ]);

        const result = await exec({ projectId });

        expect(result.structuredContent).toEqual({
            projectId,
            totalCount: 2,
            roles: [
                {
                    roleName: "reader",
                    privileges: [
                        { action: "FIND", db: "app" },
                        { action: "FIND", db: "app", collection: "c" },
                        { action: "LIST_DATABASES", cluster: true },
                    ],
                    inheritedRoles: [{ role: "read", db: "other" }],
                },
                { roleName: "empty", privileges: [], inheritedRoles: [] },
            ],
        });
        const text = result.content.map((c) => (c as { text: string }).text).join("\n");
        expect(text).toContain("Found 2 custom database roles in project");
        expect(text).toContain("<untrusted-user-data-");
        expect(text).toContain("reader");
    });

    it("propagates API errors", async () => {
        mockApiClient.listCustomDbRoles!.mockRejectedValue(new Error("401 unauthorized"));

        const result = await exec({ projectId });

        expect(result.isError).toBe(true);
        expect((result.content[0] as { text: string }).text).toContain("401 unauthorized");
    });
});
