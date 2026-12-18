import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";
import { DeleteDBUserTool } from "./deleteDBUser.js";
import type { IAtlasConfig, AtlasToolServer } from "../../atlasTool.js";
import type { ITelemetry, ICompositeLogger, CallToolResult } from "@mongodb-js/mcp-types";
import { Keychain } from "@mongodb-js/mcp-core";
import { ApiClientError, type ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";

describe("DeleteDBUserTool", () => {
    let mockApiClient: Record<string, ReturnType<typeof vi.fn>>;
    let tool: DeleteDBUserTool;

    const projectId = "507f1f77bcf86cd799439011";

    beforeEach(() => {
        mockApiClient = { deleteDatabaseUser: vi.fn().mockResolvedValue(undefined) };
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
        tool = new DeleteDBUserTool({ server });
    });

    const exec = async (args: Record<string, unknown>): Promise<CallToolResult> =>
        (await tool["invoke"](z.object(tool.argsShape()).parse(args), {
            request: { signal: new AbortController().signal },
        })) as CallToolResult;

    it("deletes an admin user by default", async () => {
        const result = await exec({ projectId, username: "alice" });

        expect(mockApiClient.deleteDatabaseUser).toHaveBeenCalledWith(
            { params: { path: { groupId: projectId, databaseName: "admin", username: "alice" } } },
            expect.anything()
        );
        expect((result.content[0] as { text: string }).text).toBe(`User "alice" deleted from project ${projectId}.`);
        expect(result.structuredContent).toEqual({
            projectId,
            authDatabase: "admin",
            username: "alice",
            deleted: true,
        });
    });

    it("adds an authDatabase hint to 404 errors", async () => {
        mockApiClient.deleteDatabaseUser!.mockRejectedValueOnce(
            ApiClientError.fromError({
                response: new Response(null, { status: 404, statusText: "Not Found" }),
                error: { reason: "Not Found", detail: "user missing" } as never,
            })
        );

        const result = await exec({ projectId, username: "client.cert" });

        expect(result.isError).toBe(true);
        expect((result.content.at(-1) as { text: string }).text).toContain("check authDatabase");
    });

    it("uses $external as the database name for external users", async () => {
        await exec({ projectId, username: "client.cert", authDatabase: "$external" });

        expect(mockApiClient.deleteDatabaseUser).toHaveBeenCalledWith(
            { params: { path: { groupId: projectId, databaseName: "$external", username: "client.cert" } } },
            expect.anything()
        );
    });

    it.each(["arn:aws:iam::123456789012:role/app", "idp-id/group", "CN=app,OU=eng,O=acme"])(
        "passes the raw $external username %s as the path param",
        async (username) => {
            await exec({ projectId, username, authDatabase: "$external" });

            expect(mockApiClient.deleteDatabaseUser).toHaveBeenCalledWith(
                { params: { path: { groupId: projectId, databaseName: "$external", username } } },
                expect.anything()
            );
        }
    );

    it("returns an error result when Atlas responds with 404", async () => {
        mockApiClient.deleteDatabaseUser!.mockRejectedValue(
            ApiClientError.fromError({
                response: new Response(null, { status: 404, statusText: "Not Found" }),
                error: "user not found",
            })
        );

        const result = await exec({ projectId, username: "ghost" });

        expect(result.isError).toBe(true);
        expect((result.content[0] as { text: string }).text).toContain("user not found");
    });

    it("describes the deletion in the confirmation message", () => {
        const message = tool["getConfirmationMessage"]({
            projectId,
            username: "al*ice",
            authDatabase: "$external",
        } as never);

        expect(message).toContain("**Username**: al\\*ice");
        expect(message).toContain("$external");
        expect(message).toContain(projectId);
        expect(message).toContain("lose access");
        expect(message).toContain("**Do you confirm the execution of the action?**");
    });
});
