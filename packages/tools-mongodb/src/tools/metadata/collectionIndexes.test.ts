import { describe, expect, it } from "vitest";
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

type ExecuteResult = {
    content: { type: string; text: string }[];
    structuredContent: { classicIndexes: unknown[]; searchIndexes: unknown[]; searchIndexesCount: number };
};

// Runs execute() against a stubbed provider, without a session or connection manager.
const runExecute = (getSearchIndexes: () => Promise<Record<string, unknown>[]>): Promise<ExecuteResult> => {
    const tool = Object.create(CollectionIndexesTool.prototype) as Record<string, unknown>;
    Object.defineProperty(tool, "server", {
        value: { logger: { debug: (): void => {} }, config: { disableUntrustedDataWarning: true } },
    });
    tool.isSearchSupported = (): Promise<boolean> => Promise.resolve(true);
    tool.resolveConnection = (): Promise<unknown> =>
        Promise.resolve({
            getIndexes: (): Promise<Record<string, unknown>[]> => Promise.resolve([{ name: "_id_", key: { _id: 1 } }]),
            getSearchIndexes,
        });
    const execute = tool.execute as (args: Record<string, string>) => Promise<ExecuteResult>;
    return execute.call(tool, { connectionId: "preconfigured", database: "shop", collection: "items" });
};

describe("CollectionIndexesTool when search indexes cannot be listed", () => {
    it("returns the classic indexes when listing search indexes is not authorized", async () => {
        const unauthorized = Object.assign(new Error("not authorized on shop to execute command"), {
            codeName: "Unauthorized",
        });
        const result = await runExecute(() => Promise.reject(unauthorized));

        expect(result.structuredContent.classicIndexes).toEqual([{ name: "_id_", key: { _id: 1 } }]);
        expect(result.structuredContent.searchIndexes).toEqual([]);
        expect(result.structuredContent.searchIndexesCount).toBe(0);
        expect(result.content.map((c) => c.text)).toContain(
            "Search indexes could not be listed for this collection, so only classic indexes are shown."
        );
    });

    it("does not add the note when search indexes are listed", async () => {
        const result = await runExecute(() => Promise.resolve([]));

        expect(result.content.map((c) => c.text)).not.toContain(
            "Search indexes could not be listed for this collection, so only classic indexes are shown."
        );
    });
});
