import {
    getResponseContent,
    databaseParameters,
    validateToolMetadata,
    validateThrowsForInvalidArguments,
    databaseCollectionInvalidArgs,
} from "../../../integrationHelpers.js";
import { describeWithMongoDB, validateAutoConnectBehavior } from "../../../mongodbHelpers.js";
import type { CreateCollectionOutput } from "@mongodb-js/mcp-tools-mongodb";
import { describe, expect, it } from "vitest";
const viewOnDescription =
    "Set only to create a view: the source collection or view in the same database (name only, no 'db.' prefix). Leave unset to create a collection.";

const pipelineDescription =
    "Only with viewOn: the aggregation pipeline that defines the view. Defaults to [], which mirrors the source. $out and $merge are not allowed. If the view will back a Search or Vector Search index, use only $addFields, $set and $match (with $expr). The definition is visible to anyone who can list collections.";

const collationDescription = `Default collation for the collection or view, passed to MongoDB as is. A view doesn't inherit its source's collation, and it can't be changed later.
Keys:
- locale (required): the ICU locale, e.g. "en" or "fr".
- strength: 1 ignores case and diacritics, 2 ignores case, 3 (default) compares both.
- caseLevel: boolean, whether to compare case at strength 1 or 2.
- caseFirst: "upper", "lower" or "off".
- numericOrdering: boolean, if true "10" sorts after "9".
- alternate: "non-ignorable" or "shifted".
- maxVariable: "punct" or "space".
- backwards: boolean, compare secondary differences from the end of the string.
- normalization: boolean.`;

describeWithMongoDB({
    name: "createCollection tool",
    fn: (integration) => {
        validateToolMetadata({
            integration,
            name: "create-collection",
            description:
                "Creates a collection or a view in a database. If the database doesn't exist, it will be created automatically. Without viewOn, it creates a collection; with viewOn, it creates a view on that source, defined by pipeline.",
            operationType: "create",
            parameters: [
                ...databaseParameters,
                {
                    name: "collection",
                    type: "string",
                    description: "Name of the collection or view to create.",
                    required: true,
                },
                { name: "viewOn", type: "string", description: viewOnDescription, required: false },
                { name: "pipeline", type: "array", description: pipelineDescription, required: false },
                { name: "collation", type: "object", description: collationDescription, required: false },
            ],
        });
        validateThrowsForInvalidArguments({
            integration,
            name: "create-collection",
            args: [
                ...databaseCollectionInvalidArgs,
                { database: "test", collection: "v", viewOn: 123 },
                { database: "test", collection: "v", viewOn: "src", pipeline: "not-an-array" },
                { database: "test", collection: "v", viewOn: "src", collation: "en" },
            ],
        });
        describe("with non-existent database", () => {
            it("creates a new collection", async () => {
                const mongoClient = integration.mongoClient();
                let collections = await mongoClient.db(integration.randomDbName()).listCollections().toArray();
                expect(collections).toHaveLength(0);
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "create-collection",
                    arguments: { connectionId, database: integration.randomDbName(), collection: "bar" },
                });
                const content = getResponseContent(response.content);
                expect(content).toEqual(`Collection "bar" created in database "${integration.randomDbName()}".`);
                // Validate structured content
                const structuredContent = response.structuredContent as CreateCollectionOutput;
                expect(structuredContent.database).toBe(integration.randomDbName());
                expect(structuredContent.collection).toBe("bar");
                expect(structuredContent.created).toBe(true);
                collections = await mongoClient.db(integration.randomDbName()).listCollections().toArray();
                expect(collections).toHaveLength(1);
                expect(collections[0]?.name).toEqual("bar");
            });
        });
        describe("with existing database", () => {
            it("creates new collection", async () => {
                const mongoClient = integration.mongoClient();
                await mongoClient.db(integration.randomDbName()).createCollection("collection1");
                let collections = await mongoClient.db(integration.randomDbName()).listCollections().toArray();
                expect(collections).toHaveLength(1);
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "create-collection",
                    arguments: { connectionId, database: integration.randomDbName(), collection: "collection2" },
                });
                const content = getResponseContent(response.content);
                expect(content).toEqual(
                    `Collection "collection2" created in database "${integration.randomDbName()}".`
                );
                // Validate structured content
                const structuredContent = response.structuredContent as CreateCollectionOutput;
                expect(structuredContent.database).toBe(integration.randomDbName());
                expect(structuredContent.collection).toBe("collection2");
                expect(structuredContent.created).toBe(true);
                collections = await mongoClient.db(integration.randomDbName()).listCollections().toArray();
                expect(collections).toHaveLength(2);
                expect(collections.map((c) => c.name)).toIncludeSameMembers(["collection1", "collection2"]);
            });
            it("does nothing if collection already exists", async () => {
                const mongoClient = integration.mongoClient();
                await mongoClient.db(integration.randomDbName()).collection("collection1").insertOne({});
                let collections = await mongoClient.db(integration.randomDbName()).listCollections().toArray();
                expect(collections).toHaveLength(1);
                let documents = await mongoClient
                    .db(integration.randomDbName())
                    .collection("collection1")
                    .find({})
                    .toArray();
                expect(documents).toHaveLength(1);
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "create-collection",
                    arguments: { connectionId, database: integration.randomDbName(), collection: "collection1" },
                });
                const content = getResponseContent(response.content);
                expect(content).toEqual(
                    `Collection "collection1" created in database "${integration.randomDbName()}".`
                );
                // Validate structured content
                const structuredContent = response.structuredContent as CreateCollectionOutput;
                expect(structuredContent.database).toBe(integration.randomDbName());
                expect(structuredContent.collection).toBe("collection1");
                expect(structuredContent.created).toBe(true);
                collections = await mongoClient.db(integration.randomDbName()).listCollections().toArray();
                expect(collections).toHaveLength(1);
                expect(collections[0]?.name).toEqual("collection1");
                // Make sure we didn't drop the existing collection
                documents = await mongoClient
                    .db(integration.randomDbName())
                    .collection("collection1")
                    .find({})
                    .toArray();
                expect(documents).toHaveLength(1);
            });
        });
        validateAutoConnectBehavior({
            integration,
            name: "create-collection",
            validation: () => {
                return {
                    args: { database: integration.randomDbName(), collection: "new-collection" },
                    expectedResponse: `Collection "new-collection" created in database "${integration.randomDbName()}".`,
                };
            },
        });
    },
});
