import { describe, expect, it, vi } from "vitest";
import { CreateCollectionTool } from "./createCollection.js";

type Provider = {
    listCollections: ReturnType<typeof vi.fn>;
    createCollection: ReturnType<typeof vi.fn>;
};

type ToolResult = {
    content: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
};

type Execute = (args: Record<string, unknown>, context: Record<string, unknown>) => Promise<ToolResult>;
type HandleError = (error: unknown, args: Record<string, unknown>) => Promise<ToolResult>;

const baseArgs = { connectionId: "conn", database: "db", collection: "v2", viewOn: "v1", pipeline: [] };

// Building the full tool needs a session and a connection registry, so (like createIndex.test.ts)
// the instance is created without running the constructor and only the members that execute and
// handleError touch are stubbed.
function setup(
    provider: Partial<Provider>,
    {
        disableServerSideJs = false,
        operationTimeoutMs,
    }: { disableServerSideJs?: boolean; operationTimeoutMs?: number } = {}
): {
    execute: Execute;
    handleError: HandleError;
    abortController: AbortController;
    resolveTelemetryMetadata: (args: Record<string, unknown>, result: unknown) => Promise<Record<string, unknown>>;
} {
    const abortController = new AbortController();
    const tool = Object.create(CreateCollectionTool.prototype) as Record<string, unknown>;
    tool.name = "create-collection";
    tool.resolveConnection = vi.fn().mockResolvedValue(provider);
    tool.server = {
        config: { disableServerSideJs, readOnly: false, disabledTools: [] },
        keychain: { redact: (s: string): string => s },
    };
    const context = { request: { signal: abortController.signal } };
    tool.peekConnection = vi.fn().mockResolvedValue(operationTimeoutMs ? { operationTimeoutMs } : undefined);
    tool.getConnectionInfoMetadata = vi.fn().mockReturnValue({});
    return {
        resolveTelemetryMetadata: (args: Record<string, unknown>, result: unknown) =>
            (tool.resolveTelemetryMetadata as (a: unknown, r: unknown) => Promise<Record<string, unknown>>).call(
                tool,
                args,
                { result }
            ),
        execute: (args) => (tool.execute as Execute).call(tool, args, context),
        handleError: (tool.handleError as HandleError).bind(tool),
        abortController,
    };
}

const collationMismatch = (): Error =>
    Object.assign(new Error("View db.v2 has conflicting collation with view db.v1"), {
        code: 167,
        codeName: "OptionNotSupportedOnView",
    });

const textOf = (result: ToolResult): string => result.content[0]?.text ?? "";

describe("CreateCollectionTool execute", () => {
    it("still creates the view when the source check fails with a non-abort error", async () => {
        const provider = {
            listCollections: vi.fn().mockRejectedValue(new Error("Unauthorized")),
            createCollection: vi.fn().mockResolvedValue(undefined),
        };
        const { execute } = setup(provider);

        const result = await execute(baseArgs, {});

        expect(provider.createCollection).toHaveBeenCalledWith("db", "v2", { viewOn: "v1", pipeline: [] });
        expect(textOf(result)).not.toContain("Note:");
        expect(result.structuredContent).not.toHaveProperty("sourceExists");
        expect(result.structuredContent).toMatchObject({ created: true, collection: "v2", viewOn: "v1" });
    });

    it("does not create the view when the request was already cancelled", async () => {
        const provider = { listCollections: vi.fn().mockResolvedValue([]), createCollection: vi.fn() };
        const { execute, abortController } = setup(provider);
        abortController.abort();

        await expect(execute(baseArgs, {})).rejects.toMatchObject({ name: "AbortError" });
        expect(provider.createCollection).not.toHaveBeenCalled();
    });

    it("creates the view when the request is cancelled once the source check has started", async () => {
        const provider = { listCollections: vi.fn(), createCollection: vi.fn().mockResolvedValue(undefined) };
        const { execute, abortController } = setup(provider);
        provider.listCollections.mockImplementation(() => {
            abortController.abort();
            return Promise.resolve([{ name: "v1" }]);
        });

        const result = await execute(baseArgs, {});

        expect(result.structuredContent).toMatchObject({ created: true, type: "view" });
        expect(provider.createCollection).toHaveBeenCalledOnce();
    });

    it("starts the write without waiting for the source check", async () => {
        const provider = {
            listCollections: vi.fn().mockReturnValue(new Promise(() => undefined)),
            createCollection: vi.fn().mockResolvedValue(undefined),
        };
        const { execute } = setup(provider);

        void execute(baseArgs, {});
        await vi.waitFor(() => expect(provider.createCollection).toHaveBeenCalledOnce());
    });

    it("omits sourceExists, with no warning, when the source is found", async () => {
        const provider = {
            listCollections: vi.fn().mockResolvedValue([{ name: "v1" }]),
            createCollection: vi.fn().mockResolvedValue(undefined),
        };
        const { execute } = setup(provider);

        const result = await execute(baseArgs, {});

        expect(result.structuredContent).not.toHaveProperty("sourceExists");
        expect(textOf(result)).toBe('View "v2" created in database "db" on "v1".');
    });

    it("reports sourceExists false with the exact warning when the source is missing", async () => {
        const provider = {
            listCollections: vi.fn().mockResolvedValue([]),
            createCollection: vi.fn().mockResolvedValue(undefined),
        };
        const { execute } = setup(provider);

        const result = await execute(baseArgs, {});

        expect(result.structuredContent).toMatchObject({ sourceExists: false });
        expect(textOf(result)).toBe(
            'View "v2" created in database "db" on "v1". Note: source "v1" does not exist in database "db".'
        );
    });

    it("passes the collation through to createCollection", async () => {
        const provider = {
            listCollections: vi.fn().mockResolvedValue([{ name: "v1" }]),
            createCollection: vi.fn().mockResolvedValue(undefined),
        };
        const { execute } = setup(provider);

        await execute({ ...baseArgs, collation: { locale: "en", strength: 2 } }, {});

        expect(provider.createCollection).toHaveBeenCalledWith("db", "v2", {
            viewOn: "v1",
            pipeline: [],
            collation: { locale: "en", strength: 2 },
        });
    });

    it.each([
        ["$out", [{ $match: {} }, { $out: "x" }]],
        ["$merge", [{ $merge: { into: "x" } }]],
    ])("leaves %s in a view pipeline for the server to reject", async (_name, pipeline) => {
        const error = Object.assign(new Error("$out cannot be used in the view definition"), {
            codeName: "OptionNotSupportedOnView",
        });
        const provider = {
            listCollections: vi.fn().mockResolvedValue([{ name: "v1" }]),
            createCollection: vi.fn().mockRejectedValue(error),
        };
        const { execute } = setup(provider);

        await expect(execute({ ...baseArgs, pipeline }, {})).rejects.toBe(error);
        expect(provider.createCollection).toHaveBeenCalledWith("db", "v2", { viewOn: "v1", pipeline });
    });

    it("rejects $function pipelines when disableServerSideJs is true, before any database call", async () => {
        const provider = { listCollections: vi.fn(), createCollection: vi.fn() };
        const { execute } = setup(provider, { disableServerSideJs: true });
        const pipeline = [{ $addFields: { f: { $function: { body: "function(){return 1}", args: [], lang: "js" } } } }];

        await expect(execute({ ...baseArgs, pipeline }, {})).rejects.toThrow("is not allowed");
        expect(provider.listCollections).not.toHaveBeenCalled();
        expect(provider.createCollection).not.toHaveBeenCalled();
    });
});

describe("CreateCollectionTool handleError", () => {
    it("passes NamespaceExists through unchanged", async () => {
        const { handleError } = setup({});
        const error = Object.assign(new Error("Namespace db.v2 already exists"), {
            code: 48,
            codeName: "NamespaceExists",
        });

        const result = await handleError(error, baseArgs);

        expect(result.isError).toBe(true);
        expect(textOf(result)).toBe("Error running create-collection: Namespace db.v2 already exists");
    });

    describe("collation mismatch", () => {
        const serverError = "Error running create-collection: View db.v2 has conflicting collation with view db.v1";
        const context = "A view defined on another view must use the same collation as that view.";

        it("prints the source collation restricted to the accepted keys", async () => {
            const provider = {
                listCollections: vi.fn().mockResolvedValue([
                    {
                        name: "v1",
                        type: "view",
                        options: {
                            viewOn: "src",
                            collation: {
                                locale: "en",
                                caseLevel: false,
                                strength: 2,
                                normalization: false,
                                backwards: false,
                                version: "57.1",
                            },
                        },
                    },
                ]),
            };
            const { handleError } = setup(provider);

            const result = await handleError(collationMismatch(), baseArgs);

            expect(result.isError).toBe(true);
            expect(textOf(result)).toBe(serverError);
            expect(result.content[1]?.text).toContain(context);
            // The source view's name and collation are read from the database, so they are in the untrusted block.
            const data = result.content[2]?.text ?? "";
            expect(data).toContain(
                JSON.stringify({
                    view: "v1",
                    collation: { locale: "en", caseLevel: false, strength: 2, normalization: false, backwards: false },
                })
            );
            expect(data).not.toContain("version");
            expect(provider.listCollections).toHaveBeenCalledWith("db", { name: "v1" }, {});
        });

        it("says the source has no collation when none is set", async () => {
            const provider = {
                listCollections: vi.fn().mockResolvedValue([{ name: "v1", type: "view", options: { viewOn: "src" } }]),
            };
            const { handleError } = setup(provider);

            const result = await handleError(collationMismatch(), { ...baseArgs, collation: { locale: "fr" } });

            expect(textOf(result)).toBe(serverError);
            expect(result.content[1]?.text).toContain(context);
            expect(result.content[2]?.text).toContain(JSON.stringify({ view: "v1", collation: null }));
        });

        it.each([
            ["both are none", undefined, { name: "v1", type: "view", options: { viewOn: "src" } }],
            [
                "a simple collation is requested and the source has none",
                { locale: "simple" },
                { name: "v1", type: "view", options: { viewOn: "src" } },
            ],
            [
                "the source has the requested collation plus the stored defaults",
                { locale: "fr" },
                { name: "v1", type: "view", options: { viewOn: "src", collation: { locale: "fr", strength: 3 } } },
            ],
        ])(
            "returns the server error alone when %s, as the conflict is with another view in the pipeline",
            async (_name, collation, source) => {
                const provider = { listCollections: vi.fn().mockResolvedValue([source]) };
                const { handleError } = setup(provider);

                const actual = await handleError(collationMismatch(), {
                    ...baseArgs,
                    ...(collation ? { collation } : {}),
                });

                expect(actual.isError).toBe(true);
                expect(actual.content).toHaveLength(1);
                expect(textOf(actual)).toBe(serverError);
            }
        );

        it("returns the server error alone when the source is a collection, even with a different collation", async () => {
            const provider = {
                listCollections: vi
                    .fn()
                    .mockResolvedValue([
                        { name: "v1", type: "collection", options: { collation: { locale: "fr", strength: 3 } } },
                    ]),
            };
            const { handleError } = setup(provider);

            const result = await handleError(collationMismatch(), baseArgs);

            expect(result.content).toHaveLength(1);
            expect(textOf(result)).toBe(serverError);
        });

        it("adds the note when a requested key differs from the stored one", async () => {
            const provider = {
                listCollections: vi.fn().mockResolvedValue([
                    {
                        name: "v1",
                        type: "view",
                        options: { viewOn: "src", collation: { locale: "fr", strength: 3 } },
                    },
                ]),
            };
            const { handleError } = setup(provider);

            const result = await handleError(collationMismatch(), {
                ...baseArgs,
                collation: { locale: "fr", strength: 1 },
            });

            expect(result.content).toHaveLength(3);
        });

        it("returns the server error alone when the lookup throws", async () => {
            const provider = { listCollections: vi.fn().mockRejectedValue(new Error("Unauthorized")) };
            const { handleError } = setup(provider);

            const result = await handleError(collationMismatch(), baseArgs);

            expect(result.isError).toBe(true);
            expect(result.content).toHaveLength(1);
            expect(textOf(result)).toBe(serverError);
        });

        it("returns the server error alone when the source is not found", async () => {
            const provider = { listCollections: vi.fn().mockResolvedValue([]) };
            const { handleError } = setup(provider);

            const result = await handleError(collationMismatch(), baseArgs);

            expect(result.content).toHaveLength(1);
            expect(textOf(result)).toBe(serverError);
        });

        it("does not treat other OptionNotSupportedOnView errors as collation mismatches", async () => {
            const provider = { listCollections: vi.fn() };
            const { handleError } = setup(provider);
            const error = Object.assign(new Error("Namespace db.v2 is a view, not a collection"), {
                code: 167,
                codeName: "OptionNotSupportedOnView",
            });

            const result = await handleError(error, baseArgs);

            expect(result.isError).toBe(true);
            expect(textOf(result)).toBe("Error running create-collection: Namespace db.v2 is a view, not a collection");
            expect(textOf(result)).not.toContain("must use the same collation");
            expect(provider.listCollections).not.toHaveBeenCalled();
        });
    });
});

describe("CreateCollectionTool collections and argument errors", () => {
    it("passes the connection's time limit to creating a collection and a view", async () => {
        const provider = {
            listCollections: vi.fn().mockResolvedValue([{ name: "src" }]),
            createCollection: vi.fn().mockResolvedValue(undefined),
        };
        const { execute } = setup(provider, { operationTimeoutMs: 5000 });

        await execute({ connectionId: "conn", database: "db", collection: "c" }, {});
        await execute({ connectionId: "conn", database: "db", collection: "v", viewOn: "src" }, {});

        expect(provider.createCollection).toHaveBeenNthCalledWith(1, "db", "c", { maxTimeMS: 5000 });
        expect(provider.createCollection).toHaveBeenNthCalledWith(2, "db", "v", {
            viewOn: "src",
            pipeline: [],
            maxTimeMS: 5000,
        });
        // The source check is a read, so it also gets the request's signal.
        expect(provider.listCollections).toHaveBeenCalledWith(
            "db",
            { name: "src" },
            { signal: expect.any(AbortSignal) as unknown, maxTimeMS: 5000 }
        );
    });

    it("keeps BSON types in the pipeline it returns, and passes the BSON pipeline to MongoDB", async () => {
        const provider = {
            listCollections: vi.fn().mockResolvedValue([{ name: "src" }]),
            createCollection: vi.fn().mockResolvedValue(undefined),
        };
        const { execute } = setup(provider);
        const pipeline = [{ $match: { d: { $gt: new Date("2020-01-01T00:00:00Z") } } }];

        const result = await execute(
            { connectionId: "conn", database: "db", collection: "v", viewOn: "src", pipeline },
            {}
        );

        expect(provider.createCollection).toHaveBeenCalledWith("db", "v", { viewOn: "src", pipeline });
        expect(result.structuredContent?.pipeline).toEqual([
            { $match: { d: { $gt: { $date: expect.anything() as unknown } } } },
        ]);
    });

    it("creates a plain collection without options", async () => {
        const provider = { listCollections: vi.fn(), createCollection: vi.fn().mockResolvedValue(undefined) };
        const { execute } = setup(provider);

        const result = await execute({ connectionId: "conn", database: "db", collection: "c" }, {});

        expect(provider.createCollection).toHaveBeenCalledWith("db", "c", {});
        expect(provider.listCollections).not.toHaveBeenCalled();
        expect(textOf(result)).toBe('Collection "c" created in database "db".');
        expect(result.structuredContent).toEqual({
            database: "db",
            collection: "c",
            created: true,
            type: "collection",
        });
    });

    it("passes a collation to a plain collection", async () => {
        const provider = { listCollections: vi.fn(), createCollection: vi.fn().mockResolvedValue(undefined) };
        const { execute } = setup(provider);
        const collation = { locale: "en", strength: 2 };

        const result = await execute({ connectionId: "conn", database: "db", collection: "c", collation }, {});

        expect(provider.createCollection).toHaveBeenCalledWith("db", "c", { collation });
        expect(result.structuredContent).toMatchObject({ type: "collection", collation });
    });

    it("leaves a pipeline without viewOn for the server to reject", async () => {
        const error = Object.assign(new Error("'pipeline' requires 'viewOn' to also be specified"), {
            codeName: "InvalidOptions",
        });
        const provider = { listCollections: vi.fn(), createCollection: vi.fn().mockRejectedValue(error) };
        const { execute } = setup(provider);
        const pipeline = [{ $match: {} }];

        await expect(execute({ connectionId: "conn", database: "db", collection: "c", pipeline }, {})).rejects.toBe(
            error
        );
        expect(provider.createCollection).toHaveBeenCalledWith("db", "c", { pipeline });
        expect(provider.listCollections).not.toHaveBeenCalled();
    });

    it("defaults the pipeline to an empty array for a view and reports it", async () => {
        const provider = {
            listCollections: vi.fn().mockResolvedValue([{ name: "v1" }]),
            createCollection: vi.fn().mockResolvedValue(undefined),
        };
        const { execute } = setup(provider);

        const result = await execute({ connectionId: "conn", database: "db", collection: "v2", viewOn: "v1" }, {});

        expect(provider.createCollection).toHaveBeenCalledWith("db", "v2", { viewOn: "v1", pipeline: [] });
        expect(result.structuredContent).toMatchObject({ type: "view", viewOn: "v1", pipeline: [] });
    });

    it("tags telemetry from the args, including failed calls", async () => {
        const { resolveTelemetryMetadata } = setup({});
        const failed = { content: [], isError: true };

        expect(await resolveTelemetryMetadata({ connectionId: "conn", viewOn: "src" }, failed)).toMatchObject({
            collection_type: "view",
        });
        expect(await resolveTelemetryMetadata({ connectionId: "conn", collection: "c" }, failed)).toMatchObject({
            collection_type: "collection",
        });
    });
});
