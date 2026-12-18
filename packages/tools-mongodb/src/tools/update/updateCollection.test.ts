import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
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
const renameArgs = (newName: string, dropTarget = false): Record<string, unknown> => ({
    ...base,
    update: [{ type: "rename", newName, dropTarget }],
});
const viewArgs = (viewOn: string, pipeline: unknown[]): Record<string, unknown> => ({
    ...base,
    update: [{ type: "view", viewOn, pipeline }],
});

describe("UpdateCollectionTool execute", () => {
    it("renames a collection", async () => {
        const provider = { renameCollection: vi.fn().mockResolvedValue({ collectionName: "w" }) };
        const { execute } = setup(provider);

        const result = await execute(renameArgs("w"), {});

        expect(provider.renameCollection).toHaveBeenCalledWith("db", "v", "w", { dropTarget: false });
        expect(result.structuredContent).toEqual({
            database: "db",
            collection: "v",
            update: { type: "rename", newName: "w", renamed: true },
        });
    });

    it("refuses dropTarget when delete is disabled, before any database call", async () => {
        const provider = { renameCollection: vi.fn() };
        const { execute } = setup(provider, { disabledTools: ["delete"] });

        await expect(execute(renameArgs("w", true), {})).rejects.toThrow("dropTarget");
        expect(provider.renameCollection).not.toHaveBeenCalled();
    });

    it("allows dropTarget when delete is not disabled", async () => {
        const provider = { renameCollection: vi.fn().mockResolvedValue({ collectionName: "w" }) };
        const { execute } = setup(provider);

        await execute(renameArgs("w", true), {});

        expect(provider.renameCollection).toHaveBeenCalledWith("db", "v", "w", { dropTarget: true });
    });

    it("adds the connection's time limit to a rename", async () => {
        const provider = { renameCollection: vi.fn().mockResolvedValue({ collectionName: "w" }) };
        const { execute } = setup(provider, { operationTimeoutMs: 5000 });

        await execute(renameArgs("w", true), {});

        expect(provider.renameCollection).toHaveBeenCalledWith("db", "v", "w", { dropTarget: true, maxTimeMS: 5000 });
    });

    it("rejects a call without an update", async () => {
        const { execute } = setup({});
        await expect(execute({ ...base, update: [] }, {})).rejects.toThrow("No update provided");
    });

    it("updates a view with collMod and reads the definition back", async () => {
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

        const result = await execute(viewArgs("src", [{ $match: { a: 1 } }]), {});

        expect(provider.runCommandWithCheck).toHaveBeenCalledWith("db", {
            collMod: "v",
            viewOn: "src",
            pipeline: [{ $match: { a: 1 } }],
        });
        expect(result.structuredContent).toEqual({
            database: "db",
            collection: "v",
            update: { type: "view", viewOn: "src", pipeline: [{ $match: { a: 1 } }] },
        });
        expect(textOf(result)).toBe('View "v" updated in database "db". It is now defined on "src".');
    });

    it("passes the abort signal to the lookups", async () => {
        const provider = {
            listCollections: vi
                .fn()
                .mockResolvedValue([{ name: "v", type: "view", options: { viewOn: "src", pipeline: [] } }]),
            runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
        };
        const { execute } = setup(provider);

        await execute(viewArgs("src", []), {});

        for (const call of provider.listCollections.mock.calls) {
            expect((call as [string, unknown, { signal?: AbortSignal }])[2].signal).toBeInstanceOf(AbortSignal);
        }
    });

    it("does not change the view when the request was already cancelled", async () => {
        const provider = {
            listCollections: vi.fn().mockResolvedValue([{ name: "src" }]),
            runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
        };
        const tool = setup(provider);
        tool.abort();

        await expect(tool.execute(viewArgs("src", []), {})).rejects.toBeDefined();
        expect(provider.runCommandWithCheck).not.toHaveBeenCalled();
    });

    it("changes the view even when the source check fails, and throws the error of the change", async () => {
        const provider = {
            listCollections: vi.fn().mockRejectedValue(new Error("lookup failed")),
            runCommandWithCheck: vi.fn().mockRejectedValue(new Error("collMod failed")),
        };
        const { execute } = setup(provider);

        await expect(execute(viewArgs("src", []), {})).rejects.toThrow("collMod failed");
        expect(provider.runCommandWithCheck).toHaveBeenCalledOnce();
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

        const result = await execute(viewArgs("gone", []), {});

        expect(textOf(result)).toContain('Note: source "gone" does not exist in database "db".');
        expect(result.structuredContent?.update).toMatchObject({ type: "view", sourceExists: false });
    });

    it("omits sourceExists when the source exists", async () => {
        const provider = {
            listCollections: vi.fn().mockResolvedValue([{ name: "src" }]),
            runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
        };
        const { execute } = setup(provider);

        const result = await execute(viewArgs("src", []), {});

        expect(result.structuredContent?.update).not.toHaveProperty("sourceExists");
    });

    describe("when the read-back after collMod fails or is empty", () => {
        it("still succeeds, reporting the arguments", async () => {
            const provider = {
                listCollections: vi
                    .fn()
                    .mockResolvedValueOnce([{ name: "src" }]) // source check
                    .mockRejectedValue(new Error("not authorized to execute listCollections")),
                runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
            };
            const { execute } = setup(provider);

            const result = await execute(viewArgs("src", [{ $limit: 1 }]), {});

            expect(result.isError).toBeUndefined();
            expect(result.structuredContent).toEqual({
                database: "db",
                collection: "v",
                update: { type: "view", viewOn: "src", pipeline: [{ $limit: 1 }] },
            });
        });

        it("still succeeds when the request is aborted during the read-back", async () => {
            let abort: () => void = () => undefined;
            const provider = {
                listCollections: vi
                    .fn()
                    .mockResolvedValueOnce([{ name: "src" }])
                    .mockImplementation(() => {
                        abort();
                        return Promise.reject(new Error("aborted"));
                    }),
                runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
            };
            const tool = setup(provider);
            abort = tool.abort;

            const result = await tool.execute(viewArgs("src", [{ $limit: 1 }]), {});

            expect(result.isError).toBeUndefined();
            expect(result.structuredContent?.update).toMatchObject({ type: "view" });
        });

        it("keeps BSON types of the pipeline argument", async () => {
            const provider = {
                listCollections: vi.fn().mockRejectedValue(new Error("not authorized")),
                runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
            };
            const { execute } = setup(provider);
            const pipeline = [{ $match: { d: { $gt: new Date("2020-01-01T00:00:00Z") } } }];

            const result = await execute(viewArgs("src", pipeline), {});

            expect(provider.runCommandWithCheck).toHaveBeenCalledWith("db", { collMod: "v", viewOn: "src", pipeline });
            expect(result.structuredContent?.update).toMatchObject({
                pipeline: [{ $match: { d: { $gt: { $date: expect.anything() as unknown } } } }],
            });
        });
    });

    it("adds the connection's time limit to collMod, as part of the command, and to the lookups", async () => {
        const provider = {
            listCollections: vi.fn().mockResolvedValue([{ name: "src" }]),
            runCommandWithCheck: vi.fn().mockResolvedValue({ ok: 1 }),
        };
        const { execute } = setup(provider, { operationTimeoutMs: 5000 });

        await execute(viewArgs("src", []), {});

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

        await execute(viewArgs("src", []), {});

        expect(provider.listCollections).toHaveBeenCalledTimes(2);
        for (const call of provider.listCollections.mock.calls) {
            expect(call[2]).toMatchObject({ maxTimeMS: 5000 });
        }
    });

    it("lets the server reject a view change on a collection", async () => {
        const error = Object.assign(new Error("option only supported on a view: viewOn"), {
            codeName: "InvalidOptions",
        });
        const provider = {
            listCollections: vi.fn().mockResolvedValue([{ name: "src" }]),
            runCommandWithCheck: vi.fn().mockRejectedValue(error),
        };
        const { execute } = setup(provider);

        await expect(execute(viewArgs("src", []), {})).rejects.toBe(error);
    });

    it.each([
        ["$out", [{ $out: "x" }]],
        ["$merge", [{ $merge: { into: "x" } }]],
    ])("sends %s in the pipeline to the server, which rejects it", async (_name, pipeline) => {
        const error = Object.assign(new Error("cannot be used in the view definition"), {
            codeName: "OptionNotSupportedOnView",
        });
        const provider = {
            listCollections: vi.fn().mockResolvedValue([{ name: "src" }]),
            runCommandWithCheck: vi.fn().mockRejectedValue(error),
        };
        const { execute } = setup(provider);

        await expect(execute(viewArgs("src", pipeline), {})).rejects.toBe(error);
        expect(provider.runCommandWithCheck).toHaveBeenCalledWith("db", { collMod: "v", viewOn: "src", pipeline });
    });

    it("rejects server-side JS in the pipeline when disableServerSideJs is true", async () => {
        const provider = { listCollections: vi.fn(), runCommandWithCheck: vi.fn() };
        const { execute } = setup(provider, { disableServerSideJs: true });
        const pipeline = [{ $addFields: { f: { $function: { body: "function(){return 1}", args: [], lang: "js" } } } }];

        await expect(execute(viewArgs("src", pipeline), {})).rejects.toThrow("is not allowed");
        expect(provider.runCommandWithCheck).not.toHaveBeenCalled();
    });
});

describe("UpdateCollectionTool handleError", () => {
    const withCode = (codeName: string, message = "boom"): Error => Object.assign(new Error(message), { codeName });

    it("returns MongoDB's error as is when renaming a view", async () => {
        const { handleError } = setup({});
        const result = await handleError(
            withCode("CommandNotSupportedOnView", "cannot rename view: db.v"),
            renameArgs("w")
        );

        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("cannot rename view: db.v");
    });

    it("passes MongoDB's view cycle error through", async () => {
        const { handleError } = setup({});
        const result = await handleError(
            withCode("GraphContainsCycle", "View cycle detected: db.a -> db.b -> db.a"),
            viewArgs("a", [])
        );

        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("View cycle detected: db.a -> db.b -> db.a");
    });

    it("reports a missing namespace for a rename", async () => {
        const { handleError } = setup({});
        const result = await handleError(withCode("NamespaceNotFound"), renameArgs("w"));

        expect(textOf(result)).toBe('Cannot update "v" because it doesn\'t exist in database "db".');
    });

    it("keeps the target-exists message for a rename", async () => {
        const { handleError } = setup({});
        const result = await handleError(withCode("NamespaceExists"), renameArgs("w"));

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
        const result = await handleError(withCode(codeName, message), viewArgs("src", []));

        expect(result.isError).toBe(true);
        expect(textOf(result)).toBe(`Error running update-collection: ${message}`);
    });
});

describe("UpdateCollectionTool telemetry", () => {
    it("derives update_action from the update type", async () => {
        const { resolveTelemetryMetadata } = setup({});

        expect(await resolveTelemetryMetadata(renameArgs("w"))).toMatchObject({ update_action: "rename" });
        expect(await resolveTelemetryMetadata(viewArgs("x", []))).toMatchObject({ update_action: "view" });
    });
});

describe("UpdateCollectionTool arguments", () => {
    const tool = Object.create(UpdateCollectionTool.prototype) as {
        argsShape: () => Record<string, z.ZodType>;
        server: unknown;
    };
    tool.server = { config: { connectionStrings: {} } };
    const schema = (): z.ZodObject => z.object(tool.argsShape.call(tool));
    const parse = (update: unknown): boolean =>
        schema().safeParse({ connectionId: "c", database: "db", collection: "v", update }).success;

    it("accepts a rename and a view change, one at a time", () => {
        expect(parse([{ type: "rename", newName: "w" }])).toBe(true);
        expect(parse([{ type: "rename", newName: "w", dropTarget: true }])).toBe(true);
        expect(parse([{ type: "view", viewOn: "src", pipeline: [] }])).toBe(true);
    });

    it.each([
        ["nothing", []],
        [
            "two updates",
            [
                { type: "rename", newName: "w" },
                { type: "view", viewOn: "src", pipeline: [] },
            ],
        ],
        ["a rename without newName", [{ type: "rename" }]],
        ["a view change without pipeline", [{ type: "view", viewOn: "src" }]],
        ["a view change without viewOn", [{ type: "view", pipeline: [] }]],
        ["an unknown type", [{ type: "collmod" }]],
        ["a bare object", { type: "rename", newName: "w" }],
    ])("rejects %s", (_name, update) => {
        expect(parse(update)).toBe(false);
    });
});
