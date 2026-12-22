import { afterEach, describe, expect, it } from "vitest";
import { AllTools, UserConfigSchema, type UserConfig } from "mongodb-mcp-server";
import { createMockElicitInput } from "@mongodb-js/mcp-test-utils";
import { defaultTestConfig, getResponseContent } from "../../../integrationHelpers.js";
import { describeWithMongoDB, type MongoDBIntegrationTestCase } from "../../../mongodbHelpers.js";
import { RenameCollectionTool } from "@mongodb-js/mcp-tools-mongodb";

/**
 * A config that names rename-collection, as the user's config would: the two tool lists go through the
 * config schema, which is where update-collection is added next to rename-collection.
 */
const configNaming = (key: "disabledTools" | "confirmationRequiredTools") => (): UserConfig => ({
    ...structuredClone(defaultTestConfig),
    [key]: UserConfigSchema.shape[key].parse(["rename-collection"]),
});

describe("rename-collection named in the config", () => {
    describeWithMongoDB({
        name: "disabledTools",
        fn: (integration) => {
            it("disables update-collection and leaves rename-collection unknown", async () => {
                const { tools } = await integration.mcpClient().listTools();
                expect(tools.map((t) => t.name)).not.toContain("update-collection");
                expect(tools.map((t) => t.name)).not.toContain("rename-collection");
                expect(tools.map((t) => t.name)).toContain("find");

                const connectionId = await integration.connectMcpClient();
                let text: string;
                try {
                    const response = await integration.mcpClient().callTool({
                        name: "rename-collection",
                        arguments: { connectionId, database: "db", collection: "a", newName: "b" },
                    });
                    text = getResponseContent(response.content);
                } catch (error) {
                    text = (error as Error).message;
                }
                expect(text).toContain("Tool rename-collection not found");
            });
        },
        config: { getUserConfig: configNaming("disabledTools") },
    });

    describe("confirmationRequiredTools", () => {
        const mockElicitInput = createMockElicitInput();
        afterEach(() => {
            mockElicitInput.clear();
        });

        const collectionNames = async (integration: MongoDBIntegrationTestCase): Promise<string[]> =>
            (await integration.mongoClient().db(integration.randomDbName()).listCollections().toArray()).map(
                (c) => c.name
            );

        describeWithMongoDB({
            name: "asks for confirmation before update-collection",
            fn: (integration) => {
                const rename = async (name: string): Promise<Awaited<ReturnType<typeof callTool>>> => {
                    await integration
                        .mongoClient()
                        .db(integration.randomDbName())
                        .collection("before")
                        .insertOne({ v: 1 });
                    return await callTool(name);
                };
                const callTool = async (
                    name: string
                ): Promise<
                    ReturnType<typeof integration.mcpClient>["callTool"] extends (...a: never[]) => Promise<infer R>
                        ? R
                        : never
                > => {
                    const connectionId = await integration.connectMcpClient();
                    const newNameArgs =
                        name === "update-collection"
                            ? { update: [{ type: "rename", newName: "after" }] }
                            : { newName: "after" };
                    return await integration.mcpClient().callTool({
                        name,
                        arguments: {
                            connectionId,
                            database: integration.randomDbName(),
                            collection: "before",
                            ...newNameArgs,
                        },
                    });
                };

                it.each(["update-collection", "rename-collection"])(
                    "%s: renames after the user confirms",
                    async (name) => {
                        mockElicitInput.confirmYes();

                        const response = await rename(name);

                        expect(mockElicitInput.mock).toHaveBeenCalledTimes(1);
                        expect(mockElicitInput.mock).toHaveBeenCalledWith(
                            expect.objectContaining({
                                message: expect.stringContaining("`update-collection`") as unknown,
                            }) as never
                        );
                        expect(response.isError).toBeFalsy();
                        expect(await collectionNames(integration)).toContain("after");
                    }
                );

                it.each(["update-collection", "rename-collection"])(
                    "%s: renames nothing when declined",
                    async (name) => {
                        mockElicitInput.confirmNo();

                        const response = await rename(name);

                        expect(mockElicitInput.mock).toHaveBeenCalledTimes(1);
                        expect(response.isError).toBeTruthy();
                        expect(getResponseContent(response.content)).toContain("User did not confirm");
                        const names = await collectionNames(integration);
                        expect(names).toContain("before");
                        expect(names).not.toContain("after");
                    }
                );
            },
            config: {
                getUserConfig: configNaming("confirmationRequiredTools"),
                getMockElicitationInput: () => mockElicitInput,
            },
        });
    });
});

// RenameCollectionTool is still exported, so an embedder can register it explicitly. The old name is kept in the
// settings, so that it is disabled or asks for confirmation like any other tool.
describe("rename-collection registered explicitly and named in the config", () => {
    const tools = [...AllTools, RenameCollectionTool];

    describeWithMongoDB({
        name: "disabledTools",
        fn: (integration) => {
            it("disables rename-collection and update-collection", async () => {
                const names = (await integration.mcpClient().listTools()).tools.map((t) => t.name);
                expect(names).not.toContain("rename-collection");
                expect(names).not.toContain("update-collection");
                expect(names).toContain("find");
            });
        },
        config: { getUserConfig: configNaming("disabledTools"), tools },
    });

    describe("confirmationRequiredTools", () => {
        const mockElicitInput = createMockElicitInput();
        afterEach(() => {
            mockElicitInput.clear();
        });

        describeWithMongoDB({
            name: "asks for confirmation before rename-collection",
            fn: (integration) => {
                it("does not rename when the user declines", async () => {
                    mockElicitInput.confirmNo();
                    await integration
                        .mongoClient()
                        .db(integration.randomDbName())
                        .collection("before")
                        .insertOne({ v: 1 });
                    const connectionId = await integration.connectMcpClient();

                    const response = await integration.mcpClient().callTool({
                        name: "rename-collection",
                        arguments: {
                            connectionId,
                            database: integration.randomDbName(),
                            collection: "before",
                            newName: "after",
                        },
                    });

                    expect(mockElicitInput.mock).toHaveBeenCalledTimes(1);
                    expect(mockElicitInput.mock).toHaveBeenCalledWith(
                        expect.objectContaining({
                            message: expect.stringContaining("`rename-collection`") as unknown,
                        }) as never
                    );
                    expect(response.isError).toBeTruthy();
                    expect(getResponseContent(response.content)).toContain("User did not confirm");
                    const names = (
                        await integration.mongoClient().db(integration.randomDbName()).listCollections().toArray()
                    ).map((c) => c.name);
                    expect(names).toContain("before");
                    expect(names).not.toContain("after");
                });
            },
            config: {
                getUserConfig: configNaming("confirmationRequiredTools"),
                getMockElicitationInput: () => mockElicitInput,
                tools,
            },
        });
    });
});

describeWithMongoDB({
    name: "rename-collection called with arguments that do not fit (redirected to update-collection)",
    fn: (integration) => {
        // The error comes from update-collection and names its own fields (update.0.newName), not the ones the caller sent.
        it.each([
            [
                "no newName",
                {},
                "Input validation error: Invalid arguments for tool update-collection: update.0.newName: Invalid input: expected string, received undefined",
            ],
            [
                "a newName of the wrong type",
                { newName: 5 },
                "Input validation error: Invalid arguments for tool update-collection: update.0.newName: Invalid input: expected string, received number",
            ],
        ])("returns the update-collection validation error for %s", async (_name, extra, expected) => {
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "rename-collection",
                arguments: { connectionId, database: "db", collection: "a", ...extra },
            });
            expect(response.isError).toBe(true);
            expect(getResponseContent(response.content)).toBe(expected);
        });
    },
});
