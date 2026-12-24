import { assertApiClientIsAvailable, describeWithAtlas, withProject } from "./atlasHelpers.js";
import {
    expectDefined,
    getDataFromUntrustedContent,
    getResponseContent,
    getResponseElements,
} from "../../integrationHelpers.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureCurrentIpInAccessList } from "@mongodb-js/mcp-tools-atlas";

function generateRandomIp(): string {
    const randomIp: number[] = [192];
    for (let i = 0; i < 3; i++) {
        randomIp.push(Math.floor(Math.random() * 256));
    }
    return randomIp.join(".");
}

describeWithAtlas("ip access lists", (integration) => {
    withProject(integration, ({ getProjectId }) => {
        const ips = [generateRandomIp(), generateRandomIp()];
        const cidrBlocks = [generateRandomIp() + "/16", generateRandomIp() + "/24"];
        const values = [...ips, ...cidrBlocks];

        beforeAll(async () => {
            const server = integration.mcpServer();
            assertApiClientIsAvailable(server);
            const apiClient = server.apiClient;
            const ipInfo = await apiClient.getIpInfo();
            values.push(ipInfo.currentIpv4Address);
        });

        afterAll(async () => {
            const server = integration.mcpServer();
            assertApiClientIsAvailable(server);
            const apiClient = server.apiClient;

            const projectId = getProjectId();
            if (projectId) {
                // projectId may be empty if beforeAll failed.
                for (const value of values) {
                    await apiClient.deleteAccessListEntry({
                        params: {
                            path: {
                                groupId: projectId,
                                entryValue: value,
                            },
                        },
                    });
                }
            }
        });

        describe("atlas-create-access-list", () => {
            it("should have correct metadata", async () => {
                const { tools } = await integration.mcpClient().listTools();
                const createAccessList = tools.find((tool) => tool.name === "atlas-create-access-list");
                expectDefined(createAccessList);
                expect(createAccessList.inputSchema.type).toBe("object");
                expectDefined(createAccessList.inputSchema.properties);
                expect(createAccessList.inputSchema.properties).toHaveProperty("projectId");
                expect(createAccessList.inputSchema.properties).toHaveProperty("ipAddresses");
                expect(createAccessList.inputSchema.properties).toHaveProperty("cidrBlocks");
                expect(createAccessList.inputSchema.properties).toHaveProperty("currentIpAddress");
                expect(createAccessList.inputSchema.properties).toHaveProperty("comment");
            });

            it("should create an access list", async () => {
                const projectId = getProjectId();

                const response = await integration.mcpClient().callTool({
                    name: "atlas-create-access-list",
                    arguments: {
                        projectId,
                        ipAddresses: ips,
                        cidrBlocks: cidrBlocks,
                        currentIpAddress: true,
                    },
                });
                const elements = getResponseElements(response.content);
                expect(elements).toHaveLength(1);
                expect(elements[0]?.text).toContain("IP/CIDR ranges added to access list");

                expectDefined(response.structuredContent);
                expect(response.structuredContent).toEqual({
                    projectId,
                });
            });

            it("rejects a comment longer than 80 characters", async () => {
                const projectId = getProjectId();

                const response = await integration.mcpClient().callTool({
                    name: "atlas-create-access-list",
                    arguments: {
                        projectId,
                        ipAddresses: [generateRandomIp()],
                        comment: "a".repeat(81),
                    },
                });

                expect(response.isError).toBe(true);
                const message = getResponseContent(response.content);
                expect(message).toContain("Input validation error:");
                expect(message).toContain("comment: Too big: expected string to have <=80 characters");
            });
        });

        describe("atlas-inspect-access-list", () => {
            it("should have correct metadata", async () => {
                const { tools } = await integration.mcpClient().listTools();
                const inspectAccessList = tools.find((tool) => tool.name === "atlas-inspect-access-list");
                expectDefined(inspectAccessList);
                expect(inspectAccessList.inputSchema.type).toBe("object");
                expectDefined(inspectAccessList.inputSchema.properties);
                expect(inspectAccessList.inputSchema.properties).toHaveProperty("projectId");
            });

            it("returns access list data", async () => {
                const projectId = getProjectId();

                const response = await integration
                    .mcpClient()
                    .callTool({ name: "atlas-inspect-access-list", arguments: { projectId } });

                const elements = getResponseElements(response);
                expect(elements).toHaveLength(2);
                expect(elements[1]?.text).toContain("<untrusted-user-data-");
                for (const value of values) {
                    expect(elements[1]?.text).toContain(value);
                }

                const contentEntries = JSON.parse(getDataFromUntrustedContent(elements[1]?.text ?? "")) as {
                    ipAddress?: string;
                    cidrBlock?: string;
                    comment?: string;
                }[];

                expectDefined(response.structuredContent);
                expect(response.structuredContent).toEqual({
                    projectId,
                    entries: contentEntries,
                    totalCount: contentEntries.length,
                });
                expect(contentEntries.length).toBeGreaterThanOrEqual(values.length);
                expect(elements[0]?.text).toBe(`Found ${contentEntries.length} access list entries`);
            });
        });

        describe("atlas-delete-access-list", () => {
            it("should have correct metadata", async () => {
                const { tools } = await integration.mcpClient().listTools();
                const deleteAccessList = tools.find((tool) => tool.name === "atlas-delete-access-list");
                expectDefined(deleteAccessList);
                expect(deleteAccessList.inputSchema.type).toBe("object");
                expectDefined(deleteAccessList.inputSchema.properties);
                expect(deleteAccessList.inputSchema.properties).toHaveProperty("projectId");
                expect(deleteAccessList.inputSchema.properties).toHaveProperty("ipAddresses");
                expect(deleteAccessList.inputSchema.properties).toHaveProperty("cidrBlocks");
            });

            it("removes a CIDR block and an IP address that were added", async () => {
                const projectId = getProjectId();
                const ip = generateRandomIp();
                const cidr = generateRandomIp() + "/24";

                const createResponse = await integration.mcpClient().callTool({
                    name: "atlas-create-access-list",
                    arguments: { projectId, ipAddresses: [ip], cidrBlocks: [cidr] },
                });
                expect(createResponse.isError).toBeFalsy();

                const deleteResponse = await integration.mcpClient().callTool({
                    name: "atlas-delete-access-list",
                    arguments: { projectId, ipAddresses: [ip], cidrBlocks: [cidr] },
                });
                expect(deleteResponse.isError).toBeFalsy();
                expect(getResponseElements(deleteResponse.content)[0]?.text).toContain("Removed 2 of 2 entries");
                expect(deleteResponse.structuredContent).toEqual({
                    projectId,
                    results: [
                        { entry: ip, deleted: true },
                        { entry: cidr, deleted: true },
                    ],
                });

                const inspectResponse = await integration
                    .mcpClient()
                    .callTool({ name: "atlas-inspect-access-list", arguments: { projectId } });
                expect(inspectResponse.isError).toBeFalsy();
                const remaining = (
                    inspectResponse.structuredContent as { entries: { ipAddress?: string; cidrBlock?: string }[] }
                ).entries.map((entry) => entry.ipAddress ?? entry.cidrBlock);
                expect(remaining).not.toContain(ip);
                expect(remaining).not.toContain(cidr);
            });
        });

        describe("ensureCurrentIpInAccessList helper", () => {
            it("should add the current IP to the access list and be idempotent", async () => {
                const server = integration.mcpServer();
                assertApiClientIsAvailable(server);
                const apiClient = server.apiClient;
                const projectId = getProjectId();
                const ipInfo = await apiClient.getIpInfo();
                // First call should add the IP
                await expect(ensureCurrentIpInAccessList({ apiClient, projectId })).resolves.not.toThrow();
                // Second call should be a no-op (idempotent)
                await expect(ensureCurrentIpInAccessList({ apiClient, projectId })).resolves.not.toThrow();
                // Check that the IP is present in the access list
                const accessList = await apiClient.listAccessListEntries({
                    params: { path: { groupId: projectId } },
                });
                const found = accessList.results?.some((entry) => entry.ipAddress === ipInfo.currentIpv4Address);
                expect(found).toBe(true);
            });
        });
    });
});
