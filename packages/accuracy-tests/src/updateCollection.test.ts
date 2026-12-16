import type { CallToolResult } from "@mongodb-js/mcp-types";
import { formatUntrustedData } from "@mongodb-js/mcp-core";
import { describeAccuracyTests } from "./sdk/describeAccuracyTests.js";
import { Matcher } from "./sdk/matcher.js";

// The test databases only hold ordinary collections, and nothing here should change a real view, so the tests that
// update a view see these definitions and get a canned reply from update-collection.
const views: Record<string, Record<string, unknown>[]> = {
    mflix: [
        { name: "movies", type: "collection" },
        { name: "recent_movies", type: "view", viewOn: "movies", pipeline: [{ $match: { year: { $gt: 2010 } } }] },
    ],
    shop: [
        { name: "products", type: "collection" },
        { name: "products_v2", type: "collection" },
        { name: "cheap_products", type: "view", viewOn: "products", pipeline: [{ $match: { price: { $lt: 20 } } }] },
    ],
};

const mockedViewTools = {
    "list-collections": ({ database }: Record<string, unknown>): CallToolResult => {
        const collections = views[database as string] ?? [];
        return {
            content: formatUntrustedData(
                `Found ${collections.length} collections for the requested database.`,
                JSON.stringify(collections)
            ),
        };
    },
    "update-collection": ({ database, collection }: Record<string, unknown>): CallToolResult => ({
        content: [
            {
                type: "text",
                text: `View "${collection as string}" updated in database "${database as string}".`,
            },
        ],
    }),
} as const;

// Renaming moved from rename-collection (now deprecated) to update-collection with a "rename" update.
describeAccuracyTests([
    {
        prompt: "Rename my 'mflix.movies' namespace to 'mflix.new_movies'",
        expectedToolCalls: [
            {
                toolName: "update-collection",
                parameters: {
                    database: "mflix",
                    collection: "movies",
                    update: [
                        {
                            type: "rename",
                            newName: "new_movies",
                            dropTarget: Matcher.anyOf(Matcher.undefined, Matcher.boolean()),
                        },
                    ],
                },
            },
        ],
    },
    {
        prompt: "Rename mflix.movies to mflix.new_movies, replacing new_movies if it already exists.",
        expectedToolCalls: [
            {
                toolName: "update-collection",
                parameters: {
                    database: "mflix",
                    collection: "movies",
                    update: [{ type: "rename", newName: "new_movies", dropTarget: true }],
                },
            },
        ],
    },
    {
        // Changing a view's definition: the model must use update-collection, not drop and recreate.
        prompt: "The view mflix.recent_movies should now show movies released after 2015 instead. Update it.",
        expectedToolCalls: [
            { toolName: "list-databases", parameters: {}, optional: true },
            { toolName: "list-collections", parameters: { database: "mflix" }, optional: true },
            {
                toolName: "update-collection",
                parameters: {
                    database: "mflix",
                    collection: "recent_movies",
                    update: [{ type: "view", viewOn: Matcher.string(), pipeline: Matcher.anyValue }],
                },
            },
        ],
        mockedTools: mockedViewTools,
    },
    {
        prompt: "Point the view shop.cheap_products at the collection products_v2 instead, keeping its pipeline as it is.",
        expectedToolCalls: [
            { toolName: "list-databases", parameters: {}, optional: true },
            { toolName: "list-collections", parameters: { database: "shop" }, optional: true },
            {
                toolName: "update-collection",
                parameters: {
                    database: "shop",
                    collection: "cheap_products",
                    update: [{ type: "view", viewOn: "products_v2", pipeline: Matcher.anyValue }],
                },
            },
        ],
        mockedTools: mockedViewTools,
    },
]);
