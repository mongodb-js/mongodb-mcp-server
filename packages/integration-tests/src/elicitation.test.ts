/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { describe, it, expect, afterEach } from "vitest";
import { type UserConfig } from "mongodb-mcp-server";
import { defaultTestConfig } from "./integrationHelpers.js";
import { Elicitation } from "mongodb-mcp-server";
import { createMockElicitInput } from "@mongodb-js/mcp-test-utils";
import { describeWithMongoDB } from "./mongodbHelpers.js";
function createTestConfig(config: Partial<UserConfig> = {}): UserConfig {
    return {
        ...defaultTestConfig,
        // Add fake API credentials so Atlas tools get registered
        apiClientId: "test-client-id",
        apiClientSecret: "test-client-secret",
        ...config,
    };
}
describe("Elicitation Integration Tests", () => {
    const mockElicitInput = createMockElicitInput();
    afterEach(() => {
        mockElicitInput.clear();
    });
    describeWithMongoDB({
        name: "with elicitation support",
        fn: (integration) => {
            describe("tools requiring confirmation by default", () => {
                it("should request confirmation for drop-database tool and proceed when confirmed", async () => {
                    mockElicitInput.confirmYes();
                    const result = await integration.mcpClient().callTool({
                        name: "drop-database",
                        arguments: { connectionId: "preconfigured", database: "test-db" },
                    });
                    expect(mockElicitInput.mock).toHaveBeenCalledTimes(1);
                    expect(mockElicitInput.mock).toHaveBeenCalledWith(
                        expect.objectContaining({
                            message: expect.stringContaining("You are about to drop the **test\\-db** database"),
                            requestedSchema: Elicitation.CONFIRMATION_SCHEMA,
                            mode: "form",
                        }) as never
                    );
                    // Should attempt to execute (will fail due to no connection, but confirms flow worked)
                    expect(result.isError).toBe(true);
                    expect(result.content).toEqual(
                        expect.arrayContaining([
                            expect.objectContaining({
                                type: "text",
                                text: expect.stringContaining("does not exist or has expired"),
                            }),
                        ])
                    );
                });
                it("should not proceed when user declines confirmation", async () => {
                    mockElicitInput.confirmNo();
                    const result = await integration.mcpClient().callTool({
                        name: "drop-database",
                        arguments: { connectionId: "preconfigured", database: "test-db" },
                    });
                    expect(mockElicitInput.mock).toHaveBeenCalledTimes(1);
                    expect(result.isError).toBeTruthy();
                    expect(result.content).toEqual([
                        {
                            type: "text",
                            text: "User did not confirm the execution of the `drop-database` tool so the operation was not performed.",
                        },
                    ]);
                });
                it("should request confirmation for drop-collection tool", async () => {
                    mockElicitInput.confirmYes();
                    await integration.mcpClient().callTool({
                        name: "drop-collection",
                        arguments: {
                            connectionId: "preconfigured",
                            database: "test-db",
                            collection: "test-collection",
                        },
                    });
                    expect(mockElicitInput.mock).toHaveBeenCalledTimes(1);
                    expect(mockElicitInput.mock).toHaveBeenCalledWith(
                        expect.objectContaining({
                            message: expect.stringContaining(
                                "You are about to drop the **test\\-collection** collection"
                            ),
                            requestedSchema: expect.objectContaining(Elicitation.CONFIRMATION_SCHEMA),
                            mode: "form",
                        }) as never
                    );
                });
                it("escapes markdown special characters in drop-collection names", async () => {
                    mockElicitInput.confirmYes();
                    await integration.mcpClient().callTool({
                        name: "drop-collection",
                        arguments: { connectionId: "preconfigured", database: "test-db", collection: "orders`v2" },
                    });
                    const [firstCallArg] = (mockElicitInput.mock.mock.calls[0] ?? []) as unknown as [
                        {
                            message: string;
                        },
                    ];
                    const message = firstCallArg.message;
                    expect(message).not.toContain("orders`v2");
                    expect(message).toContain("orders\\`v2");
                });
                it("should request confirmation for delete-many tool", async () => {
                    mockElicitInput.confirmYes();
                    await integration.mcpClient().callTool({
                        name: "delete-many",
                        arguments: {
                            connectionId: "preconfigured",
                            database: "test-db",
                            collection: "test-collection",
                            filter: { status: "inactive" },
                        },
                    });
                    expect(mockElicitInput.mock).toHaveBeenCalledTimes(1);
                    expect(mockElicitInput.mock).toHaveBeenCalledWith(
                        expect.objectContaining({
                            message: expect.stringContaining("You are about to delete documents"),
                            requestedSchema: expect.objectContaining(Elicitation.CONFIRMATION_SCHEMA),
                            mode: "form",
                        }) as never
                    );
                });
                it("should request the confirmation and the password for create-db-user tool", async () => {
                    mockElicitInput.acceptWith({ confirmation: "Yes", password: "user-password" });
                    await integration.mcpClient().callTool({
                        name: "atlas-create-db-user",
                        arguments: {
                            projectId: "507f1f77bcf86cd799439011", // Valid 24-char hex string
                            username: "test-user",
                            roles: [{ roleName: "read", databaseName: "test-db" }],
                        },
                    });
                    expect(mockElicitInput.mock).toHaveBeenCalledTimes(1);
                    expect(mockElicitInput.mock).toHaveBeenCalledWith(
                        expect.objectContaining({
                            message: expect.stringContaining("You are about to create a database user"),
                            requestedSchema: expect.objectContaining({
                                properties: expect.objectContaining({
                                    confirmation: expect.objectContaining(
                                        Elicitation.CONFIRMATION_SCHEMA.properties.confirmation
                                    ),
                                    password: expect.objectContaining({ type: "string" }),
                                }),
                            }),
                            mode: "form",
                        }) as never
                    );
                });
                it("should request confirmation for create-access-list tool", async () => {
                    mockElicitInput.confirmYes();
                    await integration.mcpClient().callTool({
                        name: "atlas-create-access-list",
                        arguments: {
                            projectId: "507f1f77bcf86cd799439011", // Valid 24-char hex string
                            ipAddresses: ["192.168.1.1"],
                        },
                    });
                    expect(mockElicitInput.mock).toHaveBeenCalledTimes(1);
                    expect(mockElicitInput.mock).toHaveBeenCalledWith(
                        expect.objectContaining({
                            message: expect.stringContaining(
                                "You are about to add the following entries to the access list"
                            ),
                            requestedSchema: expect.objectContaining(Elicitation.CONFIRMATION_SCHEMA),
                            mode: "form",
                        }) as never
                    );
                });
            });
            describe("tools not requiring confirmation by default", () => {
                it("should not request confirmation for read operations", async () => {
                    const result = await integration.mcpClient().callTool({
                        name: "list-databases",
                        arguments: { connectionId: "preconfigured" },
                    });
                    expect(mockElicitInput.mock).not.toHaveBeenCalled();
                    // Should fail with connection error since we're not connected
                    expect(result.isError).toBe(true);
                });
                it("should not request confirmation for find operations", async () => {
                    const result = await integration.mcpClient().callTool({
                        name: "find",
                        arguments: {
                            connectionId: "preconfigured",
                            database: "test-db",
                            collection: "test-collection",
                        },
                    });
                    expect(mockElicitInput.mock).not.toHaveBeenCalled();
                    // Should fail with connection error since we're not connected
                    expect(result.isError).toBe(true);
                });
            });
        },
        config: {
            getUserConfig: () => createTestConfig(),
            getMockElicitationInput: () => mockElicitInput,
        },
    });
    describeWithMongoDB({
        name: "without elicitation support",
        fn: (integration) => {
            it("should proceed without confirmation for default confirmation-required tools when client lacks elicitation support", async () => {
                const result = await integration.mcpClient().callTool({
                    name: "drop-database",
                    arguments: { connectionId: "preconfigured", database: "test-db" },
                });
                // Note: No mock assertions needed since elicitation is disabled
                // Should fail with connection error since we're not connected, but confirms flow bypassed confirmation
                expect(result.isError).toBe(true);
                expect(result.content).toEqual(
                    expect.arrayContaining([
                        expect.objectContaining({
                            type: "text",
                            text: expect.stringContaining("does not exist or has expired"),
                        }),
                    ])
                );
            });
        },
        config: {
            getUserConfig: () => createTestConfig(),
            getClientCapabilities: () => ({}),
        },
    });
    describeWithMongoDB({
        name: "custom confirmation configuration",
        fn: (integration) => {
            it("should confirm with a generic message with custom configurations for other tools", async () => {
                mockElicitInput.confirmYes();
                await integration.mcpClient().callTool({
                    name: "list-databases",
                    arguments: { connectionId: "preconfigured" },
                });
                expect(mockElicitInput.mock).toHaveBeenCalledTimes(1);
                expect(mockElicitInput.mock).toHaveBeenCalledWith(
                    expect.objectContaining({
                        message: expect.stringMatching(
                            /You are about to execute the `list-databases` tool which requires additional confirmation. Would you like to proceed\?/
                        ),
                        requestedSchema: expect.objectContaining(Elicitation.CONFIRMATION_SCHEMA),
                        mode: "form",
                    }) as never
                );
            });
            it("should not request confirmation when tool is removed from default confirmationRequiredTools", async () => {
                const result = await integration.mcpClient().callTool({
                    name: "drop-database",
                    arguments: { connectionId: "preconfigured", database: "test-db" },
                });
                expect(mockElicitInput.mock).not.toHaveBeenCalled();
                // Should fail with connection error since we're not connected
                expect(result.isError).toBe(true);
            });
        },
        config: {
            getUserConfig: () => createTestConfig({ confirmationRequiredTools: ["list-databases"] }),
            getMockElicitationInput: () => mockElicitInput,
        },
    });
    describeWithMongoDB({
        name: "confirmation message content validation",
        fn: (integration) => {
            it("should include specific details in create-db-user confirmation", async () => {
                mockElicitInput.confirmYes();
                await integration.mcpClient().callTool({
                    name: "atlas-create-db-user",
                    arguments: {
                        projectId: "507f1f77bcf86cd799439011", // Valid 24-char hex string
                        username: "myuser",
                        password: "mypassword",
                        roles: [
                            { roleName: "readWrite", databaseName: "mydb" },
                            { roleName: "read", databaseName: "logs", collectionName: "events" },
                        ],
                        clusters: ["cluster1", "cluster2"],
                    },
                });
                expect(mockElicitInput.mock).toHaveBeenCalledWith(
                    expect.objectContaining({
                        message: expect.stringMatching(/project.*507f1f77bcf86cd799439011/),
                        requestedSchema: expect.objectContaining(Elicitation.CONFIRMATION_SCHEMA),
                        mode: "form",
                    }) as never
                );
            });
            it("should include filter details in delete-many confirmation", async () => {
                mockElicitInput.confirmYes();
                await integration.mcpClient().callTool({
                    name: "delete-many",
                    arguments: {
                        connectionId: "preconfigured",
                        database: "mydb",
                        collection: "users",
                        filter: { status: "inactive", lastLogin: { $lt: "2023-01-01" } },
                    },
                });
                expect(mockElicitInput.mock).toHaveBeenCalledWith(
                    expect.objectContaining({
                        message: expect.stringMatching(/mydb.*database/),
                        requestedSchema: expect.objectContaining(Elicitation.CONFIRMATION_SCHEMA),
                        mode: "form",
                    }) as never
                );
            });
        },
        config: {
            getUserConfig: () => createTestConfig(),
            getMockElicitationInput: () => mockElicitInput,
        },
    });
    describeWithMongoDB({
        name: "error handling in confirmation flow",
        fn: (integration) => {
            it("should handle confirmation errors gracefully", async () => {
                mockElicitInput.rejectWith(new Error("Confirmation service unavailable"));
                const result = await integration.mcpClient().callTool({
                    name: "drop-database",
                    arguments: { connectionId: "preconfigured", database: "test-db" },
                });
                expect(mockElicitInput.mock).toHaveBeenCalledTimes(1);
                expect(result.isError).toBe(true);
                expect(result.content).toEqual(
                    expect.arrayContaining([
                        expect.objectContaining({
                            type: "text",
                            // The legacy shim surfaces a failed elicitation leg as
                            // an isError tool result.
                            text: expect.stringContaining("Confirmation service unavailable"),
                        }),
                    ])
                );
            });
        },
        config: {
            getUserConfig: () => createTestConfig(),
            getMockElicitationInput: () => mockElicitInput,
        },
    });
});
