import { describe, expect, it, vi } from "vitest";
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

type ExecuteResult = { content: { type: string; text: string }[]; structuredContent: Record<string, unknown> };

function setupExecute(
    provider: Record<string, unknown>,
    signal: AbortSignal = new AbortController().signal
): () => Promise<ExecuteResult> {
    const tool = Object.create(CollectionIndexesTool.prototype) as Record<string, unknown>;
    tool.resolveConnection = vi.fn().mockResolvedValue(provider);
    tool.isSearchSupported = vi.fn().mockResolvedValue(true);
    tool.peekConnection = vi.fn().mockResolvedValue(undefined);
    tool.server = { config: { disableServerSideJs: false, readOnly: false, disabledTools: [] } };
    const context = { request: { signal } };
    return () =>
        (tool.execute as (a: unknown, c: unknown) => Promise<ExecuteResult>).call(
            tool,
            { connectionId: "conn", database: "db", collection: "v" },
            context
        );
}

const viewError = (): Error =>
    Object.assign(new Error("Namespace db.v is a view, not a collection"), { codeName: "CommandNotSupportedOnView" });

describe("CollectionIndexesTool on views", () => {
    it("treats CommandNotSupportedOnView as a view, still returns search indexes and explains", async () => {
        const provider = {
            listCollections: vi.fn().mockResolvedValue([{ name: "v", type: "view", options: { viewOn: "src" } }]),
            getIndexes: vi.fn().mockRejectedValue(viewError()),
            getSearchIndexes: vi.fn().mockResolvedValue([{ name: "s", type: "search", latestDefinition: {} }]),
        };

        const result = await setupExecute(provider)();

        expect(provider.getSearchIndexes).toHaveBeenCalledWith("db", "v", undefined, {
            signal: expect.any(AbortSignal) as unknown,
        });
        expect(result.structuredContent).toMatchObject({
            classicIndexes: [],
            classicIndexesCount: 0,
            searchIndexesCount: 1,
            viewOn: "src",
        });
        expect(result.content[0]?.text).toBe(
            '"v" is a view: views have no classic indexes of their own. Queries use the indexes of its source, given below:'
        );
        // viewOn is read from the database, so it is in the untrusted block.
        expect(result.content[1]?.text).toContain('{"viewOn":"src"}');
        expect(result.content[0]?.text).not.toContain("src");
    });

    describe("when $listSearchIndexes refuses to run against the view (MongoDB 8.0)", () => {
        const firstStageError = (): Error =>
            Object.assign(new Error("$listSearchIndexes is only valid as the first stage in a pipeline"), {
                code: 40602,
            });

        it("returns the view information and the server error, without calling it a permissions problem", async () => {
            const provider = {
                listCollections: vi.fn().mockResolvedValue([{ name: "v", type: "view", options: { viewOn: "src" } }]),
                getIndexes: vi.fn().mockRejectedValue(viewError()),
                getSearchIndexes: vi.fn().mockRejectedValue(firstStageError()),
            };

            const result = await setupExecute(provider)();

            expect(result.structuredContent).toMatchObject({ searchIndexes: [], searchIndexesCount: 0, viewOn: "src" });
            const texts = result.content.map((element) => element.text ?? "");
            expect(texts.join("\n")).toContain("$listSearchIndexes is only valid as the first stage in a pipeline");
            expect(texts.join("\n")).not.toContain("lacks the listSearchIndexes privilege");
            // The server text is in an untrusted block, not in the explanation.
            expect(texts.find((text) => text.startsWith("Search indexes of this view"))).not.toContain(
                "only valid as the first stage"
            );
        });

        it("still fails when the message matches but the error has no code 40602", async () => {
            const provider = {
                listCollections: vi.fn().mockResolvedValue([]),
                getIndexes: vi.fn().mockRejectedValue(viewError()),
                getSearchIndexes: vi
                    .fn()
                    .mockRejectedValue(new Error("$listSearchIndexes is only valid as the first stage in a pipeline")),
            };

            await expect(setupExecute(provider)()).rejects.toThrow("only valid as the first stage");
        });

        it("still fails for a collection", async () => {
            const provider = {
                getIndexes: vi.fn().mockResolvedValue([]),
                getSearchIndexes: vi.fn().mockRejectedValue(firstStageError()),
            };

            await expect(setupExecute(provider)()).rejects.toThrow("only valid as the first stage");
        });

        it("still fails for a view on other search errors", async () => {
            const provider = {
                listCollections: vi.fn().mockResolvedValue([]),
                getIndexes: vi.fn().mockRejectedValue(viewError()),
                getSearchIndexes: vi.fn().mockRejectedValue(new Error("boom")),
            };

            await expect(setupExecute(provider)()).rejects.toThrow("boom");
        });
    });

    it("throws when the request is cancelled during the view lookup, even if the lookup succeeds", async () => {
        const controller = new AbortController();
        const provider = {
            listCollections: vi.fn().mockImplementation(() => {
                controller.abort();
                return Promise.resolve([{ name: "v", type: "view", options: { viewOn: "src" } }]);
            }),
            getIndexes: vi.fn().mockRejectedValue(viewError()),
            getSearchIndexes: vi.fn().mockResolvedValue([]),
        };

        await expect(setupExecute(provider, controller.signal)()).rejects.toMatchObject({ name: "AbortError" });
    });

    it("omits viewOn when the lookup fails", async () => {
        const provider = {
            listCollections: vi.fn().mockRejectedValue(new Error("Unauthorized")),
            getIndexes: vi.fn().mockRejectedValue(viewError()),
            getSearchIndexes: vi.fn().mockResolvedValue([]),
        };

        const result = await setupExecute(provider)();

        expect(result.structuredContent).toMatchObject({ classicIndexes: [], classicIndexesCount: 0 });
        expect(result.structuredContent).not.toHaveProperty("viewOn");
        expect(result.content[0]?.text).toBe('"v" is a view: views have no classic indexes of their own.');
    });

    it("does not look the target up for a plain collection", async () => {
        const provider = {
            listCollections: vi.fn(),
            getIndexes: vi.fn().mockResolvedValue([{ name: "_id_", key: { _id: 1 } }]),
            getSearchIndexes: vi.fn().mockResolvedValue([]),
        };

        const result = await setupExecute(provider)();

        expect(provider.listCollections).not.toHaveBeenCalled();
        expect(result.structuredContent).toMatchObject({ classicIndexesCount: 1 });
        expect(result.structuredContent).not.toHaveProperty("note");
    });

    it("rethrows other getIndexes errors", async () => {
        const provider = {
            listCollections: vi.fn(),
            getIndexes: vi.fn().mockRejectedValue(Object.assign(new Error("boom"), { codeName: "Other" })),
            getSearchIndexes: vi.fn().mockResolvedValue([]),
        };

        await expect(setupExecute(provider)()).rejects.toThrow("boom");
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
