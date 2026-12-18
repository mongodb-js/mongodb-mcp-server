import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";
import { DeleteAccessListTool } from "./deleteAccessList.js";
import type { IAtlasConfig, AtlasToolServer } from "../../atlasTool.js";
import type { ITelemetry, ICompositeLogger, CallToolResult } from "@mongodb-js/mcp-types";
import { Keychain } from "@mongodb-js/mcp-core";
import { ApiClientError, type ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";

describe("DeleteAccessListTool", () => {
    let mockApiClient: Record<string, ReturnType<typeof vi.fn>>;
    let tool: DeleteAccessListTool;

    const projectId = "507f1f77bcf86cd799439011";

    beforeEach(() => {
        mockApiClient = { deleteAccessListEntry: vi.fn().mockResolvedValue(undefined) };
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
        tool = new DeleteAccessListTool({ server });
    });

    const exec = async (args: Record<string, unknown>): Promise<CallToolResult> =>
        (await tool["invoke"](z.object(tool.argsShape()).parse(args), {
            request: { signal: new AbortController().signal },
        })) as CallToolResult;

    const textOf = (result: CallToolResult): string => (result.content[0] as { text: string }).text;

    describe("validation", () => {
        it("rejects a call with no entries", async () => {
            const result = await exec({ projectId });

            expect(result.isError).toBe(true);
            expect(textOf(result)).toContain("Provide ipAddresses, cidrBlocks or both");
            expect(mockApiClient.deleteAccessListEntry).not.toHaveBeenCalled();
        });

        it.each(["ipAddresses", "cidrBlocks"] as const)("limits %s to between 1 and 50 entries", (field) => {
            const schema = z.object(tool.argsShape());
            const entry = field === "ipAddresses" ? "10.0.0.1" : "10.0.0.0/16";

            expect(schema.safeParse({ projectId, [field]: [] }).success).toBe(false);
            expect(schema.safeParse({ projectId, [field]: Array(50).fill(entry) }).success).toBe(true);
            expect(schema.safeParse({ projectId, [field]: Array(51).fill(entry) }).success).toBe(false);
        });
    });

    describe("execute", () => {
        it("passes IPs then CIDR blocks raw as entryValue, in order", async () => {
            const result = await exec({
                projectId,
                ipAddresses: ["1.2.3.4", "5.6.7.8"],
                cidrBlocks: ["10.0.0.0/24"],
            });

            const values = mockApiClient.deleteAccessListEntry!.mock.calls.map(
                (call) => (call[0] as { params: { path: { groupId: string; entryValue: string } } }).params.path
            );
            expect(values).toEqual([
                { groupId: projectId, entryValue: "1.2.3.4" },
                { groupId: projectId, entryValue: "5.6.7.8" },
                { groupId: projectId, entryValue: "10.0.0.0/24" },
            ]);
            expect(textOf(result)).toBe(`Removed 3 of 3 entries from the access list of project ${projectId}.`);
            expect(result.isError).toBeUndefined();
            expect(result.structuredContent).toEqual({
                projectId,
                results: [
                    { entry: "1.2.3.4", deleted: true },
                    { entry: "5.6.7.8", deleted: true },
                    { entry: "10.0.0.0/24", deleted: true },
                ],
            });
        });

        it("reports a failed entry without hiding the others and does not set isError", async () => {
            mockApiClient
                .deleteAccessListEntry!.mockResolvedValueOnce(undefined)
                .mockRejectedValueOnce(new Error("not found"))
                .mockResolvedValueOnce(undefined);

            const result = await exec({ projectId, ipAddresses: ["1.2.3.4", "5.6.7.8"], cidrBlocks: ["10.0.0.0/24"] });

            expect(result.isError).toBeUndefined();
            expect(textOf(result)).toBe(
                `Removed 2 of 3 entries from the access list of project ${projectId}.\n` +
                    "These entries were not removed:\n" +
                    "- 5.6.7.8: not found"
            );
            expect(result.structuredContent).toEqual({
                projectId,
                results: [
                    { entry: "1.2.3.4", deleted: true },
                    { entry: "5.6.7.8", deleted: false, error: "not found" },
                    { entry: "10.0.0.0/24", deleted: true },
                ],
            });
        });

        it("sets isError when every entry fails", async () => {
            mockApiClient.deleteAccessListEntry!.mockRejectedValue(new Error("boom"));

            const result = await exec({ projectId, ipAddresses: ["1.2.3.4"], cidrBlocks: ["10.0.0.0/24"] });

            expect(result.isError).toBe(true);
            expect(textOf(result)).toContain("Removed 0 of 2 entries");
            expect(textOf(result)).toContain("- 1.2.3.4: boom");
            expect(textOf(result)).toContain("- 10.0.0.0/24: boom");
            expect(result.structuredContent).toEqual({
                projectId,
                results: [
                    { entry: "1.2.3.4", deleted: false, error: "boom" },
                    { entry: "10.0.0.0/24", deleted: false, error: "boom" },
                ],
            });
        });

        it("forwards the request's abort signal to each deletion", async () => {
            const controller = new AbortController();

            await tool["execute"]({ projectId, ipAddresses: ["1.2.3.4"] } as never, {
                request: { signal: controller.signal },
            });

            const options = mockApiClient.deleteAccessListEntry!.mock.calls[0]![0] as { signal?: AbortSignal };
            expect(options.signal).toBe(controller.signal);
        });

        it("stops when the request is aborted between entries", async () => {
            const controller = new AbortController();
            mockApiClient.deleteAccessListEntry!.mockImplementation(() => {
                controller.abort();
            });

            await expect(
                tool["execute"]({ projectId, ipAddresses: ["1.2.3.4", "5.6.7.8"] } as never, {
                    request: { signal: controller.signal },
                })
            ).rejects.toThrow();
            expect(mockApiClient.deleteAccessListEntry).toHaveBeenCalledTimes(1);
        });
    });

    describe("other cases", () => {
        it("rejects instead of reporting a failure when the request is aborted during a call", async () => {
            const controller = new AbortController();
            mockApiClient.deleteAccessListEntry!.mockImplementation(() => {
                controller.abort();
                throw new Error("aborted");
            });

            await expect(
                tool["execute"]({ projectId, ipAddresses: ["1.2.3.4"] } as never, {
                    request: { signal: controller.signal },
                })
            ).rejects.toThrow();
        });

        it("reports an ApiClientError 404 per entry", async () => {
            mockApiClient.deleteAccessListEntry!.mockRejectedValue(
                ApiClientError.fromError({
                    response: new Response(null, { status: 404, statusText: "Not Found" }),
                    error: { reason: "Not Found", detail: "entry missing" } as never,
                })
            );

            const result = await exec({ projectId, ipAddresses: ["1.2.3.4"] });

            expect(result.isError).toBe(true);
            expect(result.structuredContent).toMatchObject({
                projectId,
                results: [{ entry: "1.2.3.4", deleted: false }],
            });
            expect(textOf(result)).toContain("- 1.2.3.4: ");
        });

        it("deletes duplicate entries only once", async () => {
            await exec({ projectId, ipAddresses: ["1.2.3.4", "1.2.3.4"] });

            expect(mockApiClient.deleteAccessListEntry).toHaveBeenCalledTimes(1);
        });
    });

    describe("authorization failures", () => {
        const forbidden = (): ApiClientError =>
            ApiClientError.fromError({
                response: new Response(null, { status: 403, statusText: "Forbidden" }),
                error: { reason: "Forbidden", detail: "no access" } as never,
            });

        it("rethrows a 403 on the first entry so the auth hint is surfaced", async () => {
            mockApiClient.deleteAccessListEntry!.mockRejectedValue(forbidden());

            const result = await exec({ projectId, ipAddresses: ["1.2.3.4", "5.6.7.8", "9.9.9.9"] });

            expect(result.isError).toBe(true);
            expect(textOf(result)).not.toContain("Removed");
            expect(textOf(result)).toContain("Forbidden API Error");
            expect(mockApiClient.deleteAccessListEntry).toHaveBeenCalledTimes(1);
        });

        it("stops after a 403 on a later entry and marks the rest as not attempted", async () => {
            mockApiClient.deleteAccessListEntry!.mockResolvedValueOnce(undefined).mockRejectedValueOnce(forbidden());

            const result = await exec({ projectId, ipAddresses: ["1.2.3.4", "5.6.7.8", "9.9.9.9"] });

            expect(mockApiClient.deleteAccessListEntry).toHaveBeenCalledTimes(2);
            expect(result.isError).toBeUndefined();
            expect(textOf(result)).toContain("Removed 1 of 3 entries");
            const results = (
                result.structuredContent as { results: { entry: string; deleted: boolean; error?: string }[] }
            ).results;
            expect(results[0]).toEqual({ entry: "1.2.3.4", deleted: true });
            expect(results[1]).toMatchObject({ entry: "5.6.7.8", deleted: false });
            expect(results[2]).toEqual({
                entry: "9.9.9.9",
                deleted: false,
                error: "Not attempted after an authorization error",
            });
        });
    });

    describe("getConfirmationMessage", () => {
        it("throws for zero entries instead of prompting", () => {
            expect(() => tool["getConfirmationMessage"]({ projectId } as never)).toThrow(
                "Provide ipAddresses, cidrBlocks or both"
            );
        });

        it("lists every entry, the project and the warning", () => {
            const message = tool["getConfirmationMessage"]({
                projectId,
                ipAddresses: ["1.2.3.4", "5.6.7.8"],
                cidrBlocks: ["10.0.0.0/24"],
            });

            expect(message).toContain(projectId);
            expect(message).toContain("- `1.2.3.4`");
            expect(message).toContain("- `5.6.7.8`");
            expect(message).toContain("- `10.0.0.0/24`");
            expect(message).toContain("lose access");
            expect(message).toContain("**Do you confirm the execution of the action?**");
        });
    });
});
