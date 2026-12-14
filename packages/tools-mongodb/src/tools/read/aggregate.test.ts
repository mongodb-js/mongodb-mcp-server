import { describe, expect, it, vi } from "vitest";
import { AggregateTool } from "./aggregate.js";

type ToolResult = { content: { type: string; text: string }[]; isError?: boolean };

const textOf = (result: ToolResult, index = 0): string => result.content[index]?.text ?? "";

// The instance is created without running the constructor and only the members that handleError
// touches are stubbed, like in updateCollection.test.ts.
function setup(provider: { listCollections: ReturnType<typeof vi.fn> }): {
    handleError: (error: unknown, args: Record<string, unknown>) => Promise<ToolResult>;
    resolveConnection: ReturnType<typeof vi.fn>;
} {
    const tool = Object.create(AggregateTool.prototype) as Record<string, unknown>;
    tool.name = "aggregate";
    const resolveConnection = vi.fn().mockResolvedValue(provider);
    tool.resolveConnection = resolveConnection;
    tool.peekConnection = vi.fn().mockResolvedValue(undefined);
    tool.server = {
        config: { disableUntrustedDataWarning: false },
        keychain: { redact: (s: string): string => s },
    };
    return {
        handleError: (error, args) =>
            (tool.handleError as (e: unknown, a: unknown) => Promise<ToolResult>).call(tool, error, args),
        resolveConnection,
    };
}

const searchError = (stage: string): Error =>
    Object.assign(new Error(`${stage} is only valid as the first stage in a pipeline.`), { codeName: "Location40602" });

const argsWith = (pipeline: Record<string, unknown>[]): Record<string, unknown> => ({
    connectionId: "conn",
    database: "db",
    collection: "v",
    pipeline,
});

const viewListing = [{ name: "v", type: "view", options: { viewOn: "src" } }];

describe("AggregateTool handleError for search stages on views", () => {
    it.each(["$search", "$vectorSearch", "$listSearchIndexes"])(
        "keeps the server error and adds a note with viewOn when %s is first and the target is a view",
        async (stage) => {
            const provider = { listCollections: vi.fn().mockResolvedValue(viewListing) };
            const { handleError } = setup(provider);

            const result = await handleError(searchError(stage), argsWith([{ [stage]: {} }]));

            expect(result.isError).toBe(true);
            expect(textOf(result)).toBe(
                `Error running aggregate: ${stage} is only valid as the first stage in a pipeline.`
            );
            expect(textOf(result, 1)).toContain("The target is a view.");
            expect(textOf(result, 1)).toBe(
                "The target is a view. On MongoDB 8.0, $search, $searchMeta, $vectorSearch and $listSearchIndexes cannot run against a view; on MongoDB 8.1+ they can. The view's source is given below."
            );
            expect(textOf(result, 1)).not.toContain("reference the view's search index");
            expect(textOf(result, 1)).not.toContain("run them against");
            // viewOn is read from the database, so it is in the untrusted block.
            expect(textOf(result, 2)).toContain('{"view":"v","viewOn":"src"}');
        }
    );

    it("adds no note when the target is a collection", async () => {
        const provider = { listCollections: vi.fn().mockResolvedValue([{ name: "v", type: "collection" }]) };
        const { handleError } = setup(provider);

        const result = await handleError(searchError("$search"), argsWith([{ $search: {} }]));

        expect(result.content).toHaveLength(1);
    });

    it("returns the server error alone when the lookup throws", async () => {
        const provider = { listCollections: vi.fn().mockRejectedValue(new Error("Unauthorized")) };
        const { handleError } = setup(provider);

        const result = await handleError(searchError("$search"), argsWith([{ $search: {} }]));

        expect(result.content).toHaveLength(1);
        expect(textOf(result)).toContain("$search is only valid as the first stage");
    });

    it("returns the server error alone when the connection cannot be resolved", async () => {
        const provider = { listCollections: vi.fn() };
        const { handleError, resolveConnection } = setup(provider);
        resolveConnection.mockRejectedValue(new Error("not connected"));

        const result = await handleError(searchError("$search"), argsWith([{ $search: {} }]));

        expect(result.content).toHaveLength(1);
    });

    it("adds no note and does no lookup when the stage is not first in the pipeline", async () => {
        const provider = { listCollections: vi.fn().mockResolvedValue(viewListing) };
        const { handleError } = setup(provider);

        const result = await handleError(searchError("$search"), argsWith([{ $match: {} }, { $search: {} }]));

        expect(result.content).toHaveLength(1);
        expect(provider.listCollections).not.toHaveBeenCalled();
    });

    it("leaves unrelated errors unchanged and does no lookup", async () => {
        const provider = { listCollections: vi.fn().mockResolvedValue(viewListing) };
        const { handleError } = setup(provider);

        const result = await handleError(new Error("something else"), argsWith([{ $search: {} }]));

        expect(result.content).toHaveLength(1);
        expect(textOf(result)).toBe("Error running aggregate: something else");
        expect(provider.listCollections).not.toHaveBeenCalled();
    });

    it("omits the viewOn part when the source is unknown", async () => {
        const provider = { listCollections: vi.fn().mockResolvedValue([{ name: "v", type: "view" }]) };
        const { handleError } = setup(provider);

        const result = await handleError(searchError("$search"), argsWith([{ $search: {} }]));

        expect(result.content).toHaveLength(2);
        expect(textOf(result, 1)).not.toContain("given below");
        expect(textOf(result, 1)).toBe(
            "The target is a view. On MongoDB 8.0, $search, $searchMeta, $vectorSearch and $listSearchIndexes cannot run against a view; on MongoDB 8.1+ they can."
        );
    });
});
