import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";
import type { IAtlasConfig, AtlasToolServer } from "../../atlasTool.js";
import type { ITelemetry, ICompositeLogger, CallToolResult } from "@mongodb-js/mcp-types";
import { Keychain } from "@mongodb-js/mcp-core";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";
import { DeleteCustomDbRoleTool } from "./deleteCustomDbRole.js";

describe("DeleteCustomDbRoleTool", () => {
    let mockApiClient: { deleteCustomDbRole: ReturnType<typeof vi.fn> };
    let tool: DeleteCustomDbRoleTool;

    const projectId = "507f1f77bcf86cd799439011";
    const roleName = "reader";

    beforeEach(() => {
        mockApiClient = { deleteCustomDbRole: vi.fn().mockResolvedValue(undefined) };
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
        tool = new DeleteCustomDbRoleTool({ server });
    });

    const exec = async (args: Record<string, unknown>): Promise<CallToolResult> =>
        (await tool["invoke"](z.object(tool.argsShape()).parse(args), {
            request: { signal: new AbortController().signal },
        })) as CallToolResult;

    const confirm = (args: Record<string, unknown>): string =>
        tool["getConfirmationMessage"](z.object(tool.argsShape()).parse(args));

    const textOf = (result: CallToolResult): string => (result.content[0] as { text: string }).text;

    it("is a delete tool with the expected name", () => {
        expect(DeleteCustomDbRoleTool.toolName).toBe("atlas-delete-custom-db-role");
        expect(DeleteCustomDbRoleTool.operationType).toBe("delete");
    });

    it("calls deleteCustomDbRole with the group and role name", async () => {
        const result = await exec({ projectId, roleName });

        expect(mockApiClient.deleteCustomDbRole).toHaveBeenCalledWith(
            { params: { path: { groupId: projectId, roleName } } },
            expect.anything()
        );
        expect(textOf(result)).toBe(`Custom role "${roleName}" deleted from project ${projectId}.`);
        expect(result.structuredContent).toEqual({ projectId, roleName, deleted: true });
    });

    it("surfaces API errors", async () => {
        mockApiClient.deleteCustomDbRole.mockRejectedValueOnce(new Error("409 role still assigned"));

        const result = await exec({ projectId, roleName });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("409 role still assigned");
    });

    it("explains that Atlas rejects deleting a role that is still assigned", () => {
        const message = confirm({ projectId, roleName: "re_ader" });

        expect(message).toContain("delete custom database role re\\_ader");
        expect(message).toContain("still assigned");
        expect(message).toContain("**Do you confirm the execution of the action?**");
    });
});
