import { describeWithAtlas, withProject, randomId, assertApiClientIsAvailable } from "./atlasHelpers.js";
import { expectDefined, getResponseElements } from "../../integrationHelpers.js";
import { ApiClientError } from "@mongodb-js/mcp-atlas-api-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Keychain } from "@mongodb-js/mcp-core";

describeWithAtlas("db users", (integration) => {
    withProject(integration, ({ getProjectId }) => {
        let userName: string;
        beforeEach(() => {
            userName = "testuser-" + randomId();
        });

        const createUserWithMCP = async (password?: string): Promise<unknown> => {
            return await integration.mcpClient().callTool({
                name: "atlas-create-db-user",
                arguments: {
                    projectId: getProjectId(),
                    username: userName,
                    password,
                    roles: [
                        {
                            roleName: "readWrite",
                            databaseName: "admin",
                        },
                    ],
                },
            });
        };

        afterEach(async () => {
            const projectId = getProjectId();
            if (!projectId) {
                // projectId may be empty if beforeAll failed
                return;
            }

            try {
                const server = integration.mcpServer();
                assertApiClientIsAvailable(server);
                const apiClient = server.apiClient;
                await apiClient.deleteDatabaseUser({
                    params: {
                        path: {
                            groupId: projectId,
                            username: userName,
                            databaseName: "admin",
                        },
                    },
                });
            } catch (error) {
                // Ignore 404 errors when deleting the user
                if (!(error instanceof ApiClientError) || error.response?.status !== 404) {
                    throw error;
                }
            }
        });

        describe("atlas-create-db-user", () => {
            it("should have correct metadata", async () => {
                const { tools } = await integration.mcpClient().listTools();
                const createDbUser = tools.find((tool) => tool.name === "atlas-create-db-user");
                expectDefined(createDbUser);
                expect(createDbUser.inputSchema.type).toBe("object");
                expectDefined(createDbUser.inputSchema.properties);
                expect(createDbUser.inputSchema.properties).toHaveProperty("projectId");
                expect(createDbUser.inputSchema.properties).toHaveProperty("username");
                expect(createDbUser.inputSchema.properties).toHaveProperty("password");
                expect(createDbUser.inputSchema.properties).toHaveProperty("roles");
                expect(createDbUser.inputSchema.properties).toHaveProperty("clusters");
            });

            it("should create a database user with supplied password", async () => {
                const response = await createUserWithMCP("testpassword");

                // The tool may append an IP access list note depending on whether the
                // runner's IP was already present in the project's access list.
                const elements = getResponseElements(response).filter((e) => !e.text.includes("IP access list"));
                expect(elements).toHaveLength(1);
                expect(elements[0]?.text).toContain("created successfully");
                expect(elements[0]?.text).toContain(userName);
                expect(elements[0]?.text).not.toContain("testpassword");

                const keychain = new Keychain({
                    [userName]: "user",
                    testpassword: "password",
                });
                expect(keychain.redact(userName)).toBe("<user>");
                expect(keychain.redact("testpassword")).toBe("<password>");
            });

            it("should create a database user with generated password", async () => {
                const response = await createUserWithMCP();
                // The tool may append an IP access list note depending on whether the
                // runner's IP was already present in the project's access list.
                const elements = getResponseElements(response).filter((e) => !e.text.includes("IP access list"));
                expect(elements).toHaveLength(1);
                expect(elements[0]?.text).toContain("created successfully");
                expect(elements[0]?.text).toContain(userName);
                expect(elements[0]?.text).toContain("with password: `");

                const passwordStart = elements[0]?.text.lastIndexOf(":") ?? -1;
                const passwordEnd = elements[0]?.text.length ?? 1 - 1;

                const password = (elements[0]?.text ?? "")
                    .substring(passwordStart + 1, passwordEnd - 1)
                    .replace(/`/g, "")
                    .trim();

                const keychain = new Keychain({
                    [userName]: "user",
                    [password]: "password",
                });
                expect(keychain.redact(userName)).toBe("<user>");
                expect(keychain.redact(password)).toBe("<password>");
            });

            it("should add current IP to access list when creating a database user", async () => {
                const projectId = getProjectId();
                const server = integration.mcpServer();
                assertApiClientIsAvailable(server);
                const ipInfo = await server.apiClient.getIpInfo();
                await createUserWithMCP();
                const accessList = await server.apiClient.listAccessListEntries({
                    params: { path: { groupId: projectId } },
                });
                const found = accessList.results?.some((entry) => entry.ipAddress === ipInfo.currentIpv4Address);
                expect(found).toBe(true);
            });
        });
        describe("atlas-update-db-user", () => {
            it("should have correct metadata", async () => {
                const { tools } = await integration.mcpClient().listTools();
                const updateDbUser = tools.find((tool) => tool.name === "atlas-update-db-user");
                expectDefined(updateDbUser);
                expectDefined(updateDbUser.inputSchema.properties);
                for (const property of [
                    "projectId",
                    "username",
                    "authDatabase",
                    "roles",
                    "scopes",
                    "password",
                    "rotatePassword",
                    "deleteAfterDate",
                    "description",
                ]) {
                    expect(updateDbUser.inputSchema.properties).toHaveProperty(property);
                }
            });

            it("should update the roles of a database user and then delete it", async () => {
                const projectId = getProjectId();
                await createUserWithMCP();

                const updateResponse = await integration.mcpClient().callTool({
                    name: "atlas-update-db-user",
                    arguments: {
                        projectId,
                        username: userName,
                        roles: [{ roleName: "read", databaseName: "admin" }],
                    },
                });
                expect(updateResponse.isError).toBeFalsy();
                expect(updateResponse.structuredContent).toEqual({
                    projectId,
                    authDatabase: "admin",
                    username: userName,
                    updatedFields: ["roles"],
                });

                const listResponse = await integration
                    .mcpClient()
                    .callTool({ name: "atlas-list-db-users", arguments: { projectId } });
                const users = (
                    listResponse.structuredContent as {
                        users: { username: string; authDatabase: string; roles: unknown[] }[];
                    }
                ).users;
                const user = users.find((u) => u.username === userName);
                expect(user?.authDatabase).toBe("admin");
                expect(user?.roles).toEqual([{ roleName: "read", databaseName: "admin" }]);

                const deleteResponse = await integration
                    .mcpClient()
                    .callTool({ name: "atlas-delete-db-user", arguments: { projectId, username: userName } });
                expect(deleteResponse.isError).toBeFalsy();
                expect(deleteResponse.structuredContent).toEqual({
                    projectId,
                    authDatabase: "admin",
                    username: userName,
                    deleted: true,
                });
            });
        });

        describe("atlas-delete-db-user", () => {
            it("should have correct metadata", async () => {
                const { tools } = await integration.mcpClient().listTools();
                const deleteDbUser = tools.find((tool) => tool.name === "atlas-delete-db-user");
                expectDefined(deleteDbUser);
                expectDefined(deleteDbUser.inputSchema.properties);
                expect(deleteDbUser.inputSchema.properties).toHaveProperty("projectId");
                expect(deleteDbUser.inputSchema.properties).toHaveProperty("username");
                expect(deleteDbUser.inputSchema.properties).toHaveProperty("authDatabase");
            });
        });

        describe("atlas-list-db-users", () => {
            it("should have correct metadata", async () => {
                const { tools } = await integration.mcpClient().listTools();
                const listDbUsers = tools.find((tool) => tool.name === "atlas-list-db-users");
                expectDefined(listDbUsers);
                expect(listDbUsers.inputSchema.type).toBe("object");
                expectDefined(listDbUsers.inputSchema.properties);
                expect(listDbUsers.inputSchema.properties).toHaveProperty("projectId");
            });

            it("returns database users by project", async () => {
                const projectId = getProjectId();

                await createUserWithMCP();

                const response = await integration
                    .mcpClient()
                    .callTool({ name: "atlas-list-db-users", arguments: { projectId } });

                const elements = getResponseElements(response);
                expect(elements).toHaveLength(2);
                expect(elements[0]?.text).toContain("Found 1 database users in project");
                expect(elements[1]?.text).toContain("<untrusted-user-data-");
                expect(elements[1]?.text).toContain(userName);

                expectDefined(response.structuredContent);
                expect(response.structuredContent).toEqual({
                    projectId,
                    totalCount: 1,
                    users: [
                        {
                            username: userName,
                            authDatabase: "admin",
                            roles: [{ roleName: "readWrite", databaseName: "admin" }],
                            scopes: [],
                        },
                    ],
                });
            });
        });
    });
});
