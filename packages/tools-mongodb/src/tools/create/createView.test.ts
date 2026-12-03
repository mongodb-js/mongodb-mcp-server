import { describe, expect, it, vi } from "vitest";
import { CreateViewTool } from "./createView.js";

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

const baseArgs = { connectionId: "conn", database: "db", view: "v2", viewOn: "v1", pipeline: [] };

// Building the full tool needs a session and a connection registry, so (like createIndex.test.ts)
// the instance is created without running the constructor and only the members that execute and
// handleError touch are stubbed.
function setup(
    provider: Partial<Provider>,
    { disableServerSideJs = false }: { disableServerSideJs?: boolean } = {}
): { execute: Execute; handleError: HandleError; abortController: AbortController } {
    const abortController = new AbortController();
    const tool = Object.create(CreateViewTool.prototype) as Record<string, unknown>;
    tool.name = "create-view";
    tool.resolveConnection = vi.fn().mockResolvedValue(provider);
    tool.server = {
        config: { disableServerSideJs, readOnly: false, disabledTools: [] },
        keychain: { redact: (s: string): string => s },
    };
    const context = { request: { signal: abortController.signal } };
    return {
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

describe("CreateViewTool execute", () => {
    it("still creates the view when the source check fails with a non-abort error", async () => {
        const provider = {
            listCollections: vi.fn().mockRejectedValue(new Error("Unauthorized")),
            createCollection: vi.fn().mockResolvedValue(undefined),
        };
        const { execute } = setup(provider);

        const result = await execute(baseArgs, {});

        expect(provider.createCollection).toHaveBeenCalledWith("db", "v2", { viewOn: "v1", pipeline: [] });
        expect(textOf(result)).not.toContain("Warning:");
        expect(result.structuredContent).not.toHaveProperty("sourceExists");
        expect(result.structuredContent).toMatchObject({ created: true, view: "v2", viewOn: "v1" });
    });

    it("rethrows and does not create the view when the request was aborted during the check", async () => {
        const error = new Error("aborted");
        const provider = {
            listCollections: vi.fn(),
            createCollection: vi.fn(),
        };
        const { execute, abortController } = setup(provider);
        provider.listCollections.mockImplementation(() => {
            abortController.abort();
            return Promise.reject(error);
        });

        await expect(execute(baseArgs, {})).rejects.toBe(error);
        expect(provider.createCollection).not.toHaveBeenCalled();
    });

    it("reports sourceExists true without a warning when the source is found", async () => {
        const provider = {
            listCollections: vi.fn().mockResolvedValue([{ name: "v1" }]),
            createCollection: vi.fn().mockResolvedValue(undefined),
        };
        const { execute } = setup(provider);

        const result = await execute(baseArgs, {});

        expect(result.structuredContent).toMatchObject({ sourceExists: true });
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
            'View "v2" created in database "db" on "v1". Warning: "v1" does not exist in database "db" yet, so the view will return no documents until it is created.'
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

    it("rejects $out pipelines before any database call", async () => {
        const provider = { listCollections: vi.fn(), createCollection: vi.fn() };
        const { execute } = setup(provider);

        await expect(execute({ ...baseArgs, pipeline: [{ $match: {} }, { $out: "x" }] }, {})).rejects.toThrow(
            "Views cannot contain $out or $merge stages"
        );
        expect(provider.listCollections).not.toHaveBeenCalled();
        expect(provider.createCollection).not.toHaveBeenCalled();
    });

    it("rejects $merge pipelines before any database call", async () => {
        const provider = { listCollections: vi.fn(), createCollection: vi.fn() };
        const { execute } = setup(provider);

        await expect(execute({ ...baseArgs, pipeline: [{ $merge: { into: "x" } }] }, {})).rejects.toThrow(
            "Views cannot contain $out or $merge stages"
        );
        expect(provider.listCollections).not.toHaveBeenCalled();
        expect(provider.createCollection).not.toHaveBeenCalled();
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

describe("CreateViewTool handleError", () => {
    it("reports a taken name for NamespaceExists errors", async () => {
        const { handleError } = setup({});
        const error = Object.assign(new Error("Namespace db.v2 already exists"), {
            code: 48,
            codeName: "NamespaceExists",
        });

        const result = await handleError(error, baseArgs);

        expect(result.isError).toBe(true);
        expect(textOf(result)).toBe(
            'Cannot create view "v2": a collection or view with that name already exists in database "db". Choose a different name, or drop the existing one with the drop-collection tool first.'
        );
    });

    describe("collation mismatch", () => {
        const prefix =
            'Cannot create view "v2" on "v1": a view defined on another view must use the same collation as that view.';
        const suffix = 'Pass the same collation, or omit collation only if "v1" has none.';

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
            const text = textOf(result);
            expect(text).toBe(
                `${prefix} "v1" uses ${JSON.stringify({ locale: "en", caseLevel: false, strength: 2, normalization: false, backwards: false })}. ${suffix}`
            );
            expect(text).toContain('"normalization":false');
            expect(text).not.toContain("version");
            expect(provider.listCollections).toHaveBeenCalledWith("db", { name: "v1" });
        });

        it("says the source has no collation when none is set", async () => {
            const provider = {
                listCollections: vi.fn().mockResolvedValue([{ name: "v1", type: "view", options: { viewOn: "src" } }]),
            };
            const { handleError } = setup(provider);

            const text = textOf(await handleError(collationMismatch(), baseArgs));

            expect(text).toBe(`${prefix} "v1" has no collation (binary comparison). ${suffix}`);
        });

        it("falls back to the generic message when the lookup throws", async () => {
            const provider = { listCollections: vi.fn().mockRejectedValue(new Error("Unauthorized")) };
            const { handleError } = setup(provider);

            const result = await handleError(collationMismatch(), baseArgs);

            expect(result.isError).toBe(true);
            const text = textOf(result);
            expect(text).toBe(`${prefix} ${suffix}`);
            expect(text).not.toContain("uses");
            expect(text).not.toContain("has no collation");
        });

        it("falls back to the generic message when the source is not found", async () => {
            const provider = { listCollections: vi.fn().mockResolvedValue([]) };
            const { handleError } = setup(provider);

            const text = textOf(await handleError(collationMismatch(), baseArgs));

            expect(text).toBe(`${prefix} ${suffix}`);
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
            expect(textOf(result)).toBe("Error running create-view: Namespace db.v2 is a view, not a collection");
            expect(textOf(result)).not.toContain("must use the same collation");
            expect(provider.listCollections).not.toHaveBeenCalled();
        });
    });
});
