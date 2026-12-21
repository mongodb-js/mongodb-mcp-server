import { describe, it, expect, vi, beforeEach } from "vitest";
import { CreateAccessListTool } from "./createAccessList.js";
import { DEFAULT_ACCESS_LIST_COMMENT } from "../../helpers/accessListUtils.js";
import type { ITelemetry, ICompositeLogger } from "@mongodb-js/mcp-types";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";
import { Keychain, ToolArgumentValidationError } from "@mongodb-js/mcp-core";
import { UIRegistry } from "@mongodb-js/mcp-ui";
import type { RegisteredTool, StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import type { AtlasToolServer } from "../../atlasTool.js";

const projectId = "507f1f77bcf86cd799439011";
const currentIpAddress = "203.0.113.10";

describe("CreateAccessListTool", () => {
    let mockApiClient: Record<string, ReturnType<typeof vi.fn>>;
    let tool: CreateAccessListTool;

    beforeEach(() => {
        mockApiClient = {
            createAccessListEntry: vi.fn().mockResolvedValue({}),
            getIpInfo: vi.fn().mockResolvedValue({ currentIpv4Address: currentIpAddress }),
        };
        Object.assign(mockApiClient, { supportsCurrentIpLookup: true });

        tool = makeTool(mockApiClient);
    });

    function makeTool(apiClient: unknown): CreateAccessListTool {
        const mockLogger = {
            info: vi.fn(),
            debug: vi.fn(),
            warning: vi.fn(),
            error: vi.fn(),
        } as unknown as ICompositeLogger;

        const mockSession = {
            logger: mockLogger,
            apiClient: apiClient as ApiClient,
            keychain: new Keychain(),
            config: {
                apiClientId: "test-api-client-id",
                apiClientSecret: "test-api-client-secret",
                confirmationRequiredTools: [],
                previewFeatures: [],
                disabledTools: [],
            } as unknown as AtlasToolServer["config"],
        } as unknown as AtlasToolServer;

        const server: AtlasToolServer = {
            ...mockSession,
            telemetry: { isTelemetryEnabled: () => false, emitEvents: vi.fn() } as unknown as ITelemetry,
            elicitation: createMockElicitation(),
            metrics: new MockMetrics(),
            uiRegistry: new UIRegistry(),
            mcpServer: { registerTool: () => ({ enabled: true, disable: vi.fn(), enable: vi.fn() }) } as never,
            tools: [],
            isToolCategoryAvailable: () => true,
        };

        return new CreateAccessListTool({ server });
    }

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    const exec = (args: Record<string, unknown>) =>
        tool["execute"](args as never, {
            request: {
                signal: new AbortController().signal,
            },
        });

    it("creates access list entries for IPs and CIDR blocks", async () => {
        const result = await exec({
            projectId,
            ipAddresses: ["192.168.1.1"],
            cidrBlocks: ["10.0.0.0/24"],
        });

        expect((result.content[0] as { text: string }).text).toContain(
            `IP/CIDR ranges added to access list for project ${projectId}`
        );
        expect(mockApiClient.createAccessListEntry).toHaveBeenCalledWith(
            {
                params: { path: { groupId: projectId } },
                body: [
                    { groupId: projectId, ipAddress: "192.168.1.1", comment: DEFAULT_ACCESS_LIST_COMMENT },
                    { groupId: projectId, cidrBlock: "10.0.0.0/24", comment: DEFAULT_ACCESS_LIST_COMMENT },
                ],
            },
            expect.anything()
        );
        expect(result.structuredContent).toEqual({ projectId });
    });

    it("includes current IP when currentIpAddress is true", async () => {
        const result = await exec({
            projectId,
            currentIpAddress: true,
        });

        expect(mockApiClient.getIpInfo).toHaveBeenCalled();
        expect(mockApiClient.createAccessListEntry).toHaveBeenCalledWith(
            {
                params: { path: { groupId: projectId } },
                body: [{ groupId: projectId, ipAddress: currentIpAddress, comment: DEFAULT_ACCESS_LIST_COMMENT }],
            },
            expect.anything()
        );
        expect(result.structuredContent).toEqual({ projectId });
    });

    it("throws when no inputs are provided", async () => {
        await expect(exec({ projectId })).rejects.toThrow(ToolArgumentValidationError);
        await expect(exec({ projectId })).rejects.toThrow(
            "One of ipAddresses, cidrBlocks, currentIpAddress must be provided."
        );
    });

    it("includes the currentIpAddress arg when current IP lookup is supported", () => {
        expect(Object.keys(tool.argsShape())).toContain("currentIpAddress");
    });

    describe("when current IP lookup is not supported", () => {
        beforeEach(() => {
            tool = makeTool({ ...mockApiClient, supportsCurrentIpLookup: false });
        });

        it("omits the currentIpAddress arg", () => {
            expect(Object.keys(tool.argsShape())).not.toContain("currentIpAddress");
        });

        it("directs the user to provide explicit IPs when no inputs are provided", async () => {
            await expect(exec({ projectId })).rejects.toThrow(ToolArgumentValidationError);
            await expect(exec({ projectId })).rejects.toThrow("Either ipAddresses or cidrBlocks must be provided.");
        });

        it("still creates entries for explicitly provided IPs", async () => {
            await exec({ projectId, ipAddresses: ["192.168.1.1"] });

            expect(mockApiClient.getIpInfo).not.toHaveBeenCalled();
            expect(mockApiClient.createAccessListEntry).toHaveBeenCalledWith(
                {
                    params: { path: { groupId: projectId } },
                    body: [{ groupId: projectId, ipAddress: "192.168.1.1", comment: DEFAULT_ACCESS_LIST_COMMENT }],
                },
                expect.anything()
            );
        });
    });

    describe("argsShape variant by IP-lookup support", () => {
        function registeredInputSchema(t: CreateAccessListTool): StandardSchemaWithJSON {
            let inputSchema: unknown;
            (t as unknown as { server: { mcpServer: { registerTool: unknown } } }).server.mcpServer.registerTool = (
                _name: string,
                config: { inputSchema: unknown }
            ): RegisteredTool => {
                inputSchema = config.inputSchema;
                return { enabled: true, disable: vi.fn(), enable: vi.fn() } as unknown as RegisteredTool;
            };
            t.register();
            return inputSchema as StandardSchemaWithJSON;
        }

        async function isValid(schema: StandardSchemaWithJSON, value: unknown): Promise<boolean> {
            const result = await schema["~standard"].validate(value);
            return result.issues === undefined;
        }

        it("produces distinct shapes for the two variants without cross-talk", async () => {
            const withLookup = registeredInputSchema(makeTool({ ...mockApiClient, supportsCurrentIpLookup: true }));
            const withoutLookup = registeredInputSchema(makeTool({ ...mockApiClient, supportsCurrentIpLookup: false }));

            expect(withLookup).not.toBe(withoutLookup);
            expect(await isValid(withLookup, { projectId, currentIpAddress: true })).toBe(true);
            expect(await isValid(withoutLookup, { projectId, currentIpAddress: true })).toBe(false);
        });

        it("returns the same argsShape object across instances selecting the same variant", () => {
            const a = makeTool({ ...mockApiClient, supportsCurrentIpLookup: true });
            const b = makeTool({ ...mockApiClient, supportsCurrentIpLookup: true });
            expect(a.argsShape()).toBe(b.argsShape());
        });

        it("accepts a comment at the 80-character limit and rejects longer ones", async () => {
            const schema = registeredInputSchema(tool);
            expect(await isValid(schema, { projectId, ipAddresses: ["192.168.1.1"], comment: "a".repeat(80) })).toBe(
                true
            );
            expect(await isValid(schema, { projectId, ipAddresses: ["192.168.1.1"], comment: "a".repeat(81) })).toBe(
                false
            );
        });
    });

    it("uses custom comment when provided", async () => {
        await exec({
            projectId,
            ipAddresses: ["192.168.1.1"],
            comment: "office network",
        });

        expect(mockApiClient.createAccessListEntry).toHaveBeenCalledWith(
            {
                params: { path: { groupId: projectId } },
                body: [{ groupId: projectId, ipAddress: "192.168.1.1", comment: "office network" }],
            },
            expect.anything()
        );
    });
});
