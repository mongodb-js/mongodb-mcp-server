import { describe, expect, it } from "vitest";
import { Long, ObjectId } from "bson";
import { CollectionIndexesTool } from "./collectionIndexes.js";

type SearchIndexDetails = { name: string; type: string };

// extractSearchIndexDetails is a pure mapping over the index documents, so we can call it
// without constructing the full tool (which needs a session and connection manager).
const extractTypes = (indexes: Record<string, unknown>[]): SearchIndexDetails[] => {
    const tool = Object.create(CollectionIndexesTool.prototype) as unknown as {
        extractSearchIndexDetails: (indexes: Record<string, unknown>[]) => SearchIndexDetails[];
    };
    return tool.extractSearchIndexDetails(indexes);
};

const resolveType = (index: Record<string, unknown>): string | undefined => extractTypes([index])[0]?.type;

const vectorFields = [{ type: "vector", path: "embedding", numDimensions: 4, similarity: "euclidean" }];

describe("CollectionIndexesTool search index type resolution", () => {
    describe("search index types", () => {
        it("keeps the server-provided type for regular vector indexes", () => {
            expect(resolveType({ name: "vec", type: "vectorSearch", latestDefinition: { fields: vectorFields } })).toBe(
                "vectorSearch"
            );
        });

        it("keeps the server-provided type even when the definition has a fields array", () => {
            expect(resolveType({ name: "x", type: "search", latestDefinition: { fields: vectorFields } })).toBe(
                "search"
            );
        });

        it("uses an explicit definition type before assuming vectorSearch from fields", () => {
            expect(resolveType({ name: "x", latestDefinition: { type: "search", fields: vectorFields } })).toBe(
                "search"
            );
        });

        it("infers vectorSearch from fields when the server provides no type", () => {
            expect(resolveType({ name: "vec", latestDefinition: { fields: vectorFields } })).toBe("vectorSearch");
        });

        it("infers vectorSearch for a vector index with only filter fields when the server provides no type", () => {
            expect(resolveType({ name: "vec", latestDefinition: { fields: [{ type: "filter", path: "age" }] } })).toBe(
                "vectorSearch"
            );
        });

        it("keeps the server-provided type for lexical search indexes", () => {
            expect(
                resolveType({ name: "lex", type: "search", latestDefinition: { mappings: { dynamic: true } } })
            ).toBe("search");
        });

        it("infers search from mappings when the server provides no type", () => {
            expect(resolveType({ name: "lex", latestDefinition: { mappings: { dynamic: true } } })).toBe("search");
        });

        it("treats an autoEmbed definition as vectorSearch", () => {
            expect(
                resolveType({
                    name: "auto",
                    latestDefinition: { fields: [{ type: "autoEmbed", path: "plot", model: "voyage-4-large" }] },
                })
            ).toBe("vectorSearch");
        });

        it("returns UNKNOWN for an unrecognizable definition", () => {
            expect(resolveType({ name: "empty" })).toBe("UNKNOWN");
        });
    });
});

const extractClassic = (indexes: Record<string, unknown>[]): unknown[] => {
    const tool = Object.create(CollectionIndexesTool.prototype) as unknown as {
        extractClassicIndexDetails: (indexes: Record<string, unknown>[]) => unknown[];
    };
    return tool.extractClassicIndexDetails(indexes);
};

describe("CollectionIndexesTool classic index details", () => {
    it("returns only the name and key for an index without options", () => {
        expect(extractClassic([{ v: 2, name: "_id_", key: { _id: 1 } }])).toEqual([{ name: "_id_", key: { _id: 1 } }]);
    });

    it("returns the options that affect index behavior", () => {
        const partialFilterExpression = { age: { $gt: 18 } };
        const collation = { locale: "fr", strength: 2 };
        const wildcardProjection = { "attributes.size": 1 };
        expect(
            extractClassic([
                { v: 2, name: "email_1", key: { email: 1 }, unique: true, sparse: true, hidden: true },
                { v: 2, name: "createdAt_1", key: { createdAt: 1 }, expireAfterSeconds: 3600 },
                { v: 2, name: "name_1", key: { name: 1 }, partialFilterExpression, collation },
                { v: 2, name: "$**_1", key: { "$**": 1 }, wildcardProjection },
            ])
        ).toEqual([
            { name: "email_1", key: { email: 1 }, unique: true, sparse: true, hidden: true },
            { name: "createdAt_1", key: { createdAt: 1 }, expireAfterSeconds: 3600 },
            { name: "name_1", key: { name: 1 }, partialFilterExpression, collation },
            { name: "$**_1", key: { "$**": 1 }, wildcardProjection },
        ]);
    });

    it("keeps BSON types in partial filter expressions", () => {
        const partialFilterExpression = {
            createdAt: { $gt: new Date("2024-01-01T00:00:00.000Z") },
            owner: new ObjectId("65a1b2c3d4e5f6a7b8c9d0e1"),
        };
        expect(extractClassic([{ name: "createdAt_1", key: { createdAt: 1 }, partialFilterExpression }])).toEqual([
            {
                name: "createdAt_1",
                key: { createdAt: 1 },
                partialFilterExpression: {
                    createdAt: { $gt: { $date: "2024-01-01T00:00:00.000Z" } },
                    owner: { $oid: "65a1b2c3d4e5f6a7b8c9d0e1" },
                },
            },
        ]);
    });

    it("normalizes numeric flags to booleans", () => {
        expect(extractClassic([{ name: "a_1", key: { a: 1 }, unique: 1, sparse: 0 }])).toEqual([
            { name: "a_1", key: { a: 1 }, unique: true, sparse: false },
        ]);
    });

    it("unwraps Long values for TTL and flags", () => {
        expect(
            extractClassic([
                {
                    name: "createdAt_1",
                    key: { createdAt: 1 },
                    expireAfterSeconds: Long.fromNumber(3600),
                    unique: Long.fromNumber(1),
                    sparse: Long.fromNumber(0),
                },
            ])
        ).toEqual([
            { name: "createdAt_1", key: { createdAt: 1 }, expireAfterSeconds: 3600, unique: true, sparse: false },
        ]);
    });

    it("keeps int64 values in the index key as Extended JSON", () => {
        expect(extractClassic([{ name: "score_1", key: { score: Long.fromString("9007199254740993") } }])).toEqual([
            { name: "score_1", key: { score: { $numberLong: "9007199254740993" } } },
        ]);
    });

    it("leaves out internal and type-specific fields", () => {
        expect(
            extractClassic([
                {
                    v: 2,
                    name: "text_text",
                    key: { _fts: "text", _ftsx: 1 },
                    weights: { text: 1 },
                    default_language: "english",
                    textIndexVersion: 3,
                },
            ])
        ).toEqual([{ name: "text_text", key: { _fts: "text", _ftsx: 1 } }]);
    });
});
