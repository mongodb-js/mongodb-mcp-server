import { describe, expect, it, vi } from "vitest";
import { UpdateCollectionTool } from "./updateCollection.js";

type Provider = {
    listCollections: ReturnType<typeof vi.fn>;
    runCommandWithCheck: ReturnType<typeof vi.fn>;
    renameCollection: ReturnType<typeof vi.fn>;
};

type ToolResult = {
    content: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
};

type Execute = (args: Record<string, unknown>, context: Record<string, unknown>) => Promise<ToolResult>;
type HandleError = (error: unknown, args: Record<string, unknown>) => Promise<ToolResult>;

const textOf = (result: ToolResult): string => result.content[0]?.text ?? "";

// Like createCollection.test.ts: the instance is created without running the constructor and only
// the members that execute, handleError and resolveTelemetryMetadata touch are stubbed.
function setup(
    provider: Partial<Provider>,
    {
        disabledTools = [] as string[],
        disableServerSideJs = false,
        operationTimeoutMs,
        lazyConnection = false,
    }: {
        disabledTools?: string[];
        disableServerSideJs?: boolean;
        operationTimeoutMs?: number;
        lazyConnection?: boolean;
    } = {}
): {
    execute: Execute;
    abort: () => void;
    handleError: HandleError;
    resolveTelemetryMetadata: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
} {
    const tool = Object.create(UpdateCollectionTool.prototype) as Record<string, unknown>;
    tool.name = "update-collection";
    // With a lazy connection, the time limit is only known once the connection has been resolved.
    let resolved = false;
    tool.resolveConnection = vi.fn().mockImplementation(() => {
        resolved = true;
        return Promise.resolve(provider);
    });
    tool.peekConnection = vi
        .fn()
        .mockImplementation(() =>
            Promise.resolve(operationTimeoutMs && (resolved || !lazyConnection) ? { operationTimeoutMs } : undefined)
        );
    tool.getConnectionInfoMetadata = vi.fn().mockReturnValue({});
    tool.server = {
        config: { disableServerSideJs, readOnly: false, disabledTools },
        keychain: { redact: (s: string): string => s },
    };
    const controller = new AbortController();
    const context = { request: { signal: controller.signal } };
    return {
        execute: (args) => (tool.execute as Execute).call(tool, args, context),
        abort: () => controller.abort(),
        handleError: (tool.handleError as HandleError).bind(tool),
        resolveTelemetryMetadata: (args) =>
            (tool.resolveTelemetryMetadata as (a: unknown, r: unknown) => Promise<Record<string, unknown>>).call(
                tool,
                args,
                { result: { content: [] } }
            ),
    };
}

const base = { connectionId: "conn", database: "db", collection: "v" };

describe("UpdateCollectionTool execute", () => {
    it("rejects a call with nothing to update", async () => {
        const { execute } = setup({});
        await expect(execute({ ...base, dropTarget: false }, {})).rejects.toThrow("Nothing to update");
    });

    it.each([
        ["with a view change", { viewOn: "src" }],
        ["alone", {}],
    ])("rejects dropTarget true without newName, %s", async (_name, extra) => {
        const provider = { listCollections: vi.fn(), runCommandWithCheck: vi.fn(), renameCollection: vi.fn() };
        const { execute } = setup(provider);

        await expect(execute({ ...base, ...extra, dropTarget: true }, {})).rejects.toThrow(
            "dropTarget only applies to renames (with newName)."
        );
        expect(provider.runCommandWithCheck).not.toHaveBeenCalled();
        expect(provider.renameCollection).not.toHaveBeenCalled();
    });

    it("passes the abort signal to the read-back lookup", async () => {
        const provider = {
            listCollections: vi
                .fn()
                .mockResolvedValue([{ name: "v", type: "view", options: { viewOn: "src", pipeline: [] } }]),
            runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
        };
        const { execute } = setup(provider);

        await execute({ ...base, pipeline: [], dropTarget: false }, {});

        const [, , options] = provider.listCollections.mock.calls[0] as [string, unknown, { signal?: AbortSignal }];
        expect(options.signal).toBeInstanceOf(AbortSignal);
    });

    it("rejects newName combined with a view change", async () => {
        const { execute } = setup({});
        await expect(execute({ ...base, newName: "w", viewOn: "src", dropTarget: false }, {})).rejects.toThrow(
            "cannot be combined"
        );
    });

    it("renames a collection", async () => {
        const provider = { renameCollection: vi.fn().mockResolvedValue({ collectionName: "w" }) };
        const { execute } = setup(provider);

        const result = await execute({ ...base, newName: "w", dropTarget: false }, {});

        expect(provider.renameCollection).toHaveBeenCalledWith("db", "v", "w", { dropTarget: false });
        expect(result.structuredContent).toEqual({ database: "db", collection: "v", newName: "w", renamed: true });
    });

    it("refuses dropTarget when delete is disabled, before any database call", async () => {
        const provider = { renameCollection: vi.fn() };
        const { execute } = setup(provider, { disabledTools: ["delete"] });

        await expect(execute({ ...base, newName: "w", dropTarget: true }, {})).rejects.toThrow("dropTarget");
        expect(provider.renameCollection).not.toHaveBeenCalled();
    });

    it("allows dropTarget when delete is not disabled", async () => {
        const provider = { renameCollection: vi.fn().mockResolvedValue({ collectionName: "w" }) };
        const { execute } = setup(provider);

        await execute({ ...base, newName: "w", dropTarget: true }, {});

        expect(provider.renameCollection).toHaveBeenCalledWith("db", "v", "w", { dropTarget: true });
    });

    it("updates a view with collMod using only the fields given and reads the definition back", async () => {
        const provider = {
            listCollections: vi
                .fn()
                .mockResolvedValueOnce([{ name: "src" }]) // source check
                .mockResolvedValueOnce([
                    { name: "v", type: "view", options: { viewOn: "src", pipeline: [{ $match: { a: 1 } }] } },
                ]), // read back
            runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
        };
        const { execute } = setup(provider);

        const result = await execute({ ...base, viewOn: "src", dropTarget: false }, {});

        expect(provider.runCommandWithCheck).toHaveBeenCalledWith("db", { collMod: "v", viewOn: "src" });
        expect(result.structuredContent).toEqual({
            database: "db",
            collection: "v",
            viewUpdated: true,
            viewOn: "src",
            pipeline: [{ $match: { a: 1 } }],
        });
    });

    it("adds the missing-source note when the new viewOn does not exist", async () => {
        const provider = {
            listCollections: vi
                .fn()
                .mockResolvedValueOnce([])
                .mockResolvedValueOnce([{ name: "v", type: "view", options: { viewOn: "gone", pipeline: [] } }]),
            runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
        };
        const { execute } = setup(provider);

        const result = await execute({ ...base, viewOn: "gone", dropTarget: false }, {});

        expect(textOf(result)).toContain(
            'Note: source "gone" does not exist in database "db", so the view will return no documents until it is created.'
        );
        expect(result.structuredContent).toMatchObject({ sourceExists: false });
    });

    it("sends only pipeline for a pipeline-only update and does not check a source", async () => {
        const provider = {
            listCollections: vi
                .fn()
                .mockResolvedValueOnce([
                    { name: "v", type: "view", options: { viewOn: "src", pipeline: [{ $limit: 1 }] } },
                ]),
            runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
        };
        const { execute } = setup(provider);

        const result = await execute({ ...base, pipeline: [{ $limit: 1 }], dropTarget: false }, {});

        expect(provider.runCommandWithCheck).toHaveBeenCalledWith("db", { collMod: "v", pipeline: [{ $limit: 1 }] });
        expect(provider.listCollections).toHaveBeenCalledTimes(1);
        expect(result.structuredContent).not.toHaveProperty("sourceExists");
    });

    describe("when the read-back after collMod fails or is empty", () => {
        const failingReadBack = (sourceExists = true): ReturnType<typeof vi.fn> => {
            const fn = vi.fn();
            if (sourceExists) {
                fn.mockResolvedValueOnce([{ name: "src" }]); // source check
            }
            return fn.mockRejectedValue(new Error("not authorized to execute listCollections"));
        };

        it("still succeeds with both fields given, reporting the arguments", async () => {
            const provider = {
                listCollections: failingReadBack(),
                runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
            };
            const { execute } = setup(provider);

            const result = await execute({ ...base, viewOn: "src", pipeline: [{ $limit: 1 }], dropTarget: false }, {});

            expect(result.isError).toBeUndefined();
            expect(result.structuredContent).toEqual({
                database: "db",
                collection: "v",
                viewUpdated: true,
                viewOn: "src",
                pipeline: [{ $limit: 1 }],
            });
        });

        it("omits viewOn when only pipeline was given", async () => {
            const provider = {
                listCollections: failingReadBack(false),
                runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
            };
            const { execute } = setup(provider);

            const result = await execute({ ...base, pipeline: [{ $limit: 1 }], dropTarget: false }, {});

            expect(result.isError).toBeUndefined();
            expect(result.structuredContent).toEqual({
                database: "db",
                collection: "v",
                viewUpdated: true,
                pipeline: [{ $limit: 1 }],
            });
            expect(textOf(result)).toBe('View "v" updated in database "db".');
        });

        it("omits pipeline (not []) when only viewOn was given", async () => {
            const provider = {
                listCollections: failingReadBack(),
                runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
            };
            const { execute } = setup(provider);

            const result = await execute({ ...base, viewOn: "src", dropTarget: false }, {});

            expect(result.isError).toBeUndefined();
            expect(result.structuredContent).not.toHaveProperty("pipeline");
            expect(result.structuredContent).toMatchObject({ viewOn: "src" });
            expect(textOf(result)).toBe('View "v" updated in database "db". It is now defined on "src".');
        });

        it("still succeeds when the request is aborted during the read-back", async () => {
            let abort: () => void = () => undefined;
            const provider = {
                listCollections: vi.fn().mockImplementation(() => {
                    abort();
                    return Promise.reject(new Error("aborted"));
                }),
                runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
            };
            const tool = setup(provider);
            abort = tool.abort;

            const result = await tool.execute({ ...base, pipeline: [{ $limit: 1 }], dropTarget: false }, {});

            expect(result.isError).toBeUndefined();
            expect(result.structuredContent).toMatchObject({ viewUpdated: true });
        });

        it("omits viewOn and prints no 'undefined' when the read-back is empty and only pipeline was given", async () => {
            const provider = {
                listCollections: vi.fn().mockResolvedValue([]),
                runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
            };
            const { execute } = setup(provider);

            const result = await execute({ ...base, pipeline: [], dropTarget: false }, {});

            expect(textOf(result)).not.toContain("undefined");
            expect(textOf(result)).not.toContain("defined on");
            expect(result.structuredContent).not.toHaveProperty("viewOn");
        });
    });

    it("adds the connection's time limit to collMod, as part of the command, and to the lookups", async () => {
        const provider = {
            listCollections: vi.fn().mockResolvedValue([{ name: "src" }]),
            runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
        };
        const { execute } = setup(provider, { operationTimeoutMs: 5000 });

        await execute({ ...base, viewOn: "src", pipeline: [], dropTarget: false }, {});

        expect(provider.runCommandWithCheck).toHaveBeenCalledWith("db", {
            collMod: "v",
            viewOn: "src",
            pipeline: [],
            maxTimeMS: 5000,
        });
        for (const call of provider.listCollections.mock.calls) {
            expect(call[2]).toEqual({ signal: expect.any(AbortSignal) as unknown, maxTimeMS: 5000 });
        }
    });

    it("gets the time limit of a lazy connection into the source check and the read-back", async () => {
        const provider = {
            listCollections: vi.fn().mockResolvedValue([{ name: "src" }]),
            runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
        };
        const { execute } = setup(provider, { operationTimeoutMs: 5000, lazyConnection: true });

        await execute({ ...base, viewOn: "src", pipeline: [], dropTarget: false }, {});

        expect(provider.listCollections).toHaveBeenCalledTimes(2);
        for (const call of provider.listCollections.mock.calls) {
            expect(call[2]).toMatchObject({ maxTimeMS: 5000 });
        }
    });

    it("keeps BSON types of a pipeline argument when the read-back is unavailable", async () => {
        const provider = {
            listCollections: vi.fn().mockRejectedValue(new Error("not authorized")),
            runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
        };
        const { execute } = setup(provider);
        const pipeline = [{ $match: { d: { $gt: new Date("2020-01-01T00:00:00Z") } } }];

        const result = await execute({ ...base, pipeline, dropTarget: false }, {});

        expect(provider.runCommandWithCheck).toHaveBeenCalledWith("db", { collMod: "v", pipeline });
        expect(result.structuredContent?.pipeline).toEqual([
            { $match: { d: { $gt: { $date: expect.anything() as unknown } } } },
        ]);
    });

    it("puts a source read back from the database in the untrusted block, not in the plain text", async () => {
        const provider = {
            listCollections: vi
                .fn()
                .mockResolvedValue([{ name: "v", type: "view", options: { viewOn: "evil source", pipeline: [] } }]),
            runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
        };
        const { execute } = setup(provider);

        const result = await execute({ ...base, pipeline: [], dropTarget: false }, {});

        const all = result.content.map((c) => c.text).join("\n");
        expect(result.content[0]?.text).toContain('View "v" updated in database "db". Its source is given below:');
        expect(result.content[0]?.text).not.toContain("evil source");
        expect(all).toContain('{"viewOn":"evil source"}');
        expect(result.structuredContent).toMatchObject({ viewOn: "evil source" });
    });

    it("keeps the viewOn argument in the plain text when both fields are given", async () => {
        const provider = {
            listCollections: vi
                .fn()
                .mockResolvedValueOnce([{ name: "src" }])
                .mockResolvedValueOnce([{ name: "v", type: "view", options: { viewOn: "src", pipeline: [] } }]),
            runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
        };
        const { execute } = setup(provider);

        const result = await execute({ ...base, viewOn: "src", pipeline: [], dropTarget: false }, {});

        expect(result.content).toHaveLength(1);
        expect(textOf(result)).toBe('View "v" updated in database "db". It is now defined on "src".');
    });

    it("adds the connection's time limit to a rename", async () => {
        const provider = { renameCollection: vi.fn().mockResolvedValue({ collectionName: "w" }) };
        const { execute } = setup(provider, { operationTimeoutMs: 5000 });

        await execute({ ...base, newName: "w", dropTarget: true }, {});

        expect(provider.renameCollection).toHaveBeenCalledWith("db", "v", "w", { dropTarget: true, maxTimeMS: 5000 });
    });

    it("lets the server reject viewOn or pipeline on a collection, without a lookup first", async () => {
        const error = Object.assign(new Error("option only supported on a view: viewOn"), {
            codeName: "InvalidOptions",
        });
        const provider = { listCollections: vi.fn(), runCommandWithCheck: vi.fn().mockRejectedValue(error) };
        const { execute } = setup(provider);

        await expect(execute({ ...base, pipeline: [], dropTarget: false }, {})).rejects.toBe(error);
        expect(provider.listCollections).not.toHaveBeenCalled();
    });

    it.each([
        ["$out", [{ $out: "x" }]],
        ["$merge", [{ $merge: { into: "x" } }]],
    ])("sends %s in the pipeline to the server, which rejects it", async (_name, pipeline) => {
        const error = Object.assign(new Error("cannot be used in the view definition"), {
            codeName: "OptionNotSupportedOnView",
        });
        const provider = { listCollections: vi.fn(), runCommandWithCheck: vi.fn().mockRejectedValue(error) };
        const { execute } = setup(provider);

        await expect(execute({ ...base, pipeline, dropTarget: false }, {})).rejects.toBe(error);
        expect(provider.runCommandWithCheck).toHaveBeenCalledWith("db", { collMod: "v", pipeline });
    });

    it("rejects server-side JS in the pipeline when disableServerSideJs is true", async () => {
        const provider = { listCollections: vi.fn(), runCommandWithCheck: vi.fn() };
        const { execute } = setup(provider, { disableServerSideJs: true });
        const pipeline = [{ $addFields: { f: { $function: { body: "function(){return 1}", args: [], lang: "js" } } } }];

        await expect(execute({ ...base, pipeline, dropTarget: false }, {})).rejects.toThrow("is not allowed");
        expect(provider.runCommandWithCheck).not.toHaveBeenCalled();
    });
});

describe("UpdateCollectionTool handleError", () => {
    const withCode = (codeName: string, message = "boom"): Error => Object.assign(new Error(message), { codeName });

    it("returns MongoDB's error as is when renaming a view", async () => {
        const { handleError } = setup({});
        const result = await handleError(withCode("CommandNotSupportedOnView", "cannot rename view: db.v"), {
            ...base,
            newName: "w",
        });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("cannot rename view: db.v");
        expect(textOf(result)).not.toContain("Create a new view");
    });

    it("passes MongoDB's view cycle error through", async () => {
        const { handleError } = setup({});
        const result = await handleError(withCode("GraphContainsCycle", "View cycle detected: db.a -> db.b -> db.a"), {
            ...base,
            viewOn: "a",
        });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("View cycle detected: db.a -> db.b -> db.a");
    });

    it("reports a missing namespace for a rename", async () => {
        const { handleError } = setup({});
        const result = await handleError(withCode("NamespaceNotFound"), { ...base, newName: "w" });

        expect(textOf(result)).toBe('Cannot update "v" because it doesn\'t exist in database "db".');
    });

    it("keeps the target-exists message for a rename", async () => {
        const { handleError } = setup({});
        const result = await handleError(withCode("NamespaceExists"), { ...base, newName: "w" });

        expect(textOf(result)).toContain('set the "dropTarget" argument to true');
    });

    it.each([
        ["NamespaceNotFound", "namespace does not exist: db.v"],
        ["NamespaceExists", "namespace db.v already exists"],
        // Seen on Atlas, where authentication is enabled. The real code name was not captured, so
        // InvalidOptions is assumed: this row is about the message passing through unchanged.
        ["InvalidOptions", "Must specify both 'viewOn' and 'pipeline' when modifying a view and auth is enabled"],
    ])("returns MongoDB's %s error unchanged for a view change", async (codeName, message) => {
        const { handleError } = setup({});
        const result = await handleError(withCode(codeName, message), { ...base, viewOn: "src" });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toBe(`Error running update-collection: ${message}`);
    });
});

describe("UpdateCollectionTool telemetry", () => {
    it("derives update_action from the args", async () => {
        const { resolveTelemetryMetadata } = setup({});

        expect(await resolveTelemetryMetadata({ connectionId: "conn", newName: "w" })).toMatchObject({
            update_action: "rename",
        });
        expect(await resolveTelemetryMetadata({ connectionId: "conn", pipeline: [] })).toMatchObject({
            update_action: "view",
        });
        expect(await resolveTelemetryMetadata({ connectionId: "conn", viewOn: "x" })).toMatchObject({
            update_action: "view",
        });
        expect((await resolveTelemetryMetadata({ connectionId: "conn" }))["update_action"]).toBeUndefined();
    });
});

describe("UpdateCollectionTool descriptions", () => {
    const tool = Object.create(UpdateCollectionTool.prototype) as {
        argsShape: () => Record<string, { description?: string }>;
        server: unknown;
        selectConnectionScopedArgsShape: unknown;
    };
    tool.server = { config: { connectionStrings: {} } };
    const shape = (): Record<string, { description?: string }> => tool.argsShape.call(tool);

    it.each(["viewOn", "pipeline"])("explains in %s that both fields are needed with authentication", (key) => {
        const description = shape()[key]?.description ?? "";
        expect(description).toContain("give both viewOn and pipeline");
        expect(description).toContain("authentication enabled, such as Atlas");
        expect(description).toContain("pass its current value as shown by list-collections");
    });

    it("says an empty pipeline replaces the definition rather than meaning unchanged", () => {
        const description = shape()["pipeline"]?.description ?? "";
        expect(description).toContain('does not mean "unchanged"');
        expect(description).toContain("replaces the definition with an empty pipeline");
    });
});
