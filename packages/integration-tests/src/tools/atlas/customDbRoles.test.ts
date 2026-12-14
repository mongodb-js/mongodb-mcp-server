import { afterEach, describe, expect, it } from "vitest";
import { assertApiClientIsAvailable, describeWithAtlas, randomId, withProject } from "./atlasHelpers.js";
import type { CallToolResult } from "@mongodb-js/mcp-types";
import { expectDefined } from "../../integrationHelpers.js";

type RoleOutput = {
    roleName: string;
    privileges: { action: string; db?: string; collection?: string; cluster?: boolean }[];
    inheritedRoles: { role: string; db: string }[];
};

describeWithAtlas("custom database roles", (integration) => {
    withProject(integration, ({ getProjectId }) => {
        const roleName = `mcp-role-${randomId()}`;

        describe("atlas-list-custom-db-roles", () => {
            it("should have correct metadata", async () => {
                const { tools } = await integration.mcpClient().listTools();
                const tool = tools.find((t) => t.name === "atlas-list-custom-db-roles");
                expectDefined(tool);
                expectDefined(tool.inputSchema.properties);
                expect(tool.inputSchema.properties).toHaveProperty("projectId");
            });
        });

        describe("atlas-manage-custom-db-role", () => {
            it("should have correct metadata", async () => {
                const { tools } = await integration.mcpClient().listTools();
                const tool = tools.find((t) => t.name === "atlas-manage-custom-db-role");
                expectDefined(tool);
                expectDefined(tool.inputSchema.properties);
                for (const property of ["projectId", "action", "roleName", "privileges", "inheritedRoles"]) {
                    expect(tool.inputSchema.properties).toHaveProperty(property);
                }
            });

            describe("live role lifecycle", () => {
                afterEach(async () => {
                    const projectId = getProjectId();
                    if (!projectId) {
                        return;
                    }
                    const server = integration.mcpServer();
                    assertApiClientIsAvailable(server);
                    // The role may not exist if the test failed before creating it.
                    await server.apiClient
                        .deleteCustomDbRole({ params: { path: { groupId: projectId, roleName } } })
                        .catch(() => undefined);
                });

                it("creates, lists, updates inheritedRoles only, and deletes a role", async () => {
                    const projectId = getProjectId();
                    const manage = (args: Record<string, unknown>): Promise<CallToolResult> =>
                        integration.mcpClient().callTool({
                            name: "atlas-manage-custom-db-role",
                            arguments: { projectId, roleName, ...args },
                        });

                    const created = await manage({
                        action: "create",
                        privileges: [
                            { action: "FIND", db: "mcp_test", collection: "items" },
                            { action: "INSERT", db: "mcp_test" },
                        ],
                    });
                    expect(created.isError).toBeFalsy();

                    const listed = await integration
                        .mcpClient()
                        .callTool({ name: "atlas-list-custom-db-roles", arguments: { projectId } });
                    const listedRole = (listed.structuredContent as { roles: RoleOutput[] }).roles.find(
                        (r) => r.roleName === roleName
                    );
                    expect(listedRole?.privileges).toEqual(
                        expect.arrayContaining([
                            { action: "FIND", db: "mcp_test", collection: "items" },
                            { action: "INSERT", db: "mcp_test" },
                        ])
                    );

                    const updated = await manage({
                        action: "update",
                        inheritedRoles: [{ role: "read", db: "mcp_test" }],
                    });
                    expect(updated.isError).toBeFalsy();
                    const updatedRole = (updated.structuredContent as { role: RoleOutput }).role;
                    expect(updatedRole.inheritedRoles).toEqual([{ role: "read", db: "mcp_test" }]);
                    expect(updatedRole.privileges).toEqual(
                        expect.arrayContaining([
                            { action: "FIND", db: "mcp_test", collection: "items" },
                            { action: "INSERT", db: "mcp_test" },
                        ])
                    );

                    const deleted = await manage({ action: "delete" });
                    expect(deleted.isError).toBeFalsy();
                    expect(deleted.structuredContent).toEqual({ action: "delete", roleName });

                    const after = await integration
                        .mcpClient()
                        .callTool({ name: "atlas-list-custom-db-roles", arguments: { projectId } });
                    const names = (after.structuredContent as { roles: RoleOutput[] }).roles.map((r) => r.roleName);
                    expect(names).not.toContain(roleName);
                });
            });
        });
    });
});
