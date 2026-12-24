import { describe, expect, it, vi } from "vitest";
import { AggregateTool } from "./aggregate.js";

type ToolResult = { content: { type: string; text: string }[]; isError?: boolean };

const textOf = (result: ToolResult, index = 0): string => result.content[index]?.text ?? "";

// The instance is created without running the constructor and only the members that handleError
// touches are stubbed, like in updateCollection.test.ts.
function setup(provider: { listCollections: ReturnType<typeof vi.fn>; runCommand?: ReturnType<typeof vi.fn> }): {
    handleError: (error: unknown, args: Record<string, unknown>) => Promise<ToolResult>;
    resolveConnection: ReturnType<typeof vi.fn>;
} {
    const tool = Object.create(AggregateTool.prototype) as Record<string, unknown>;
    tool.name = "aggregate";
    // A server older than 8.1, unless the test says otherwise.
    provider.runCommand ??= buildInfoOf(8, 0);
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

const buildInfoOf = (major: number, minor: number): ReturnType<typeof vi.fn> =>
    vi.fn().mockResolvedValue({ versionArray: [major, minor, 0, 0] });

const searchError = (stage: string): Error =>
    Object.assign(new Error(`${stage} is only valid as the first stage in a pipeline.`), {
        code: 40602,
        codeName: "Location40602",
    });

const argsWith = (pipeline: Record<string, unknown>[]): Record<string, unknown> => ({
    connectionId: "conn",
    database: "db",
    collection: "v",
    pipeline,
});

const viewListing = [{ name: "v", type: "view", options: { viewOn: "src" } }];

describe("AggregateTool handleError for search stages on views", () => {
    // The integration tests also run all four search stages, these two included, against a real MongoDB 8.0.
    it.each(["$searchMeta", "$listSearchIndexes"])(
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
                "The target is a view. On MongoDB 8.0, $search, $searchMeta, $vectorSearch and $listSearchIndexes cannot run against a view that has stages of its own; on MongoDB 8.1+ they can. The view's source is given below."
            );
            // viewOn is read from the database, so it is in the untrusted block.
            expect(textOf(result, 2)).toContain('{"view":"v","viewOn":"src"}');
        }
    );

    it("adds no note when the message matches but the error has no code 40602", async () => {
        const provider = {
            listCollections: vi.fn().mockResolvedValue([{ name: "v", type: "view", options: { viewOn: "src" } }]),
        };
        const { handleError } = setup(provider);

        const result = await handleError(
            new Error("$search is only valid as the first stage in a pipeline."),
            argsWith([{ $search: {} }])
        );

        expect(result.content).toHaveLength(1);
        expect(provider.listCollections).not.toHaveBeenCalled();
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

    it("omits the viewOn part when the source is unknown", async () => {
        const provider = { listCollections: vi.fn().mockResolvedValue([{ name: "v", type: "view" }]) };
        const { handleError } = setup(provider);

        const result = await handleError(searchError("$search"), argsWith([{ $search: {} }]));

        expect(result.content).toHaveLength(2);
        expect(textOf(result, 1)).not.toContain("given below");
        expect(textOf(result, 1)).toBe(
            "The target is a view. On MongoDB 8.0, $search, $searchMeta, $vectorSearch and $listSearchIndexes cannot run against a view that has stages of its own; on MongoDB 8.1+ they can."
        );
    });

    it.each([
        ["the server is 8.1", buildInfoOf(8, 1)],
        ["the server is 9.0", buildInfoOf(9, 0)],
        ["buildInfo fails", vi.fn().mockRejectedValue(new Error("Unauthorized"))],
        ["buildInfo has no versionArray", vi.fn().mockResolvedValue({})],
    ])("returns the server error alone when %s", async (_name, runCommand) => {
        const provider = { listCollections: vi.fn().mockResolvedValue(viewListing), runCommand };
        const { handleError } = setup(provider);

        const result = await handleError(searchError("$search"), argsWith([{ $search: {} }]));

        expect(result.content).toHaveLength(1);
        expect(textOf(result)).toBe("Error running aggregate: $search is only valid as the first stage in a pipeline.");
    });
});
