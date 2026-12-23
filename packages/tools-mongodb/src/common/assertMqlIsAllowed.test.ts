import { describe, it, expect, vi } from "vitest";

import { FindTool } from "../tools/read/find.js";
import type { MongoDBToolServer, IMongoDBConfig } from "../mongodbTool.js";
import type { ITelemetry, ToolExecutionContext } from "@mongodb-js/mcp-types";
import type { CompositeLogger } from "@mongodb-js/mcp-core";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";

type TestTool = {
    assertMqlIsAllowed: (config: IMongoDBConfig, ...values: unknown[]) => void;
    resolveConfig: (context: ToolExecutionContext<IMongoDBConfig>) => IMongoDBConfig;
};

// assertMqlIsAllowed only reads config, so a minimally-constructed MongoDB tool is enough to exercise it.
function makeFindTool(config: Partial<IMongoDBConfig>): TestTool {
    const mockLogger = {
        info: vi.fn(),
        debug: vi.fn(),
        warning: vi.fn(),
        error: vi.fn(),
    } as unknown as CompositeLogger;

    const server: MongoDBToolServer = {
        config: {
            disableServerSideJs: true,
            readOnly: false,
            disabledTools: [],
            confirmationRequiredTools: [],
            previewFeatures: [],
            ...config,
        } as unknown as IMongoDBConfig,
        logger: mockLogger,
        keychain: { redact: (value: unknown) => value } as never,
        connectionRegistry: {} as never,
        connectionErrorHandler: (() => ({ errorHandled: false, result: undefined })) as never,
        exportsRegistry: { createJSONExport: vi.fn() },
        telemetry: { isTelemetryEnabled: () => false, emitEvents: vi.fn() } as unknown as ITelemetry,
        elicitation: createMockElicitation(),
        metrics: new MockMetrics(),
        uiRegistry: { get: vi.fn().mockResolvedValue(null) },
    } as unknown as MongoDBToolServer;

    return new FindTool({ server }) as unknown as TestTool;
}

function makeContext(override?: Partial<IMongoDBConfig>): ToolExecutionContext<IMongoDBConfig> {
    return { request: { signal: new AbortController().signal }, ...(override ? { config: override } : {}) };
}

function assertWith(tool: TestTool, override: Partial<IMongoDBConfig> | undefined, ...values: unknown[]): void {
    tool.assertMqlIsAllowed(tool.resolveConfig(makeContext(override)), ...values);
}

function makeTool(config: Partial<IMongoDBConfig>): (...values: unknown[]) => void {
    const tool = makeFindTool(config);
    return (...values: unknown[]) => assertWith(tool, undefined, ...values);
}

const jsProjection = { computed: { $function: { body: "function() { return 1; }", args: [], lang: "js" } } };
const internalJsProjection = {
    computed: { $_internalJsEmit: { this: "$$ROOT", eval: "function () { emit('k', 1); }" } },
};

describe("assertMqlIsAllowed", () => {
    describe("with disableServerSideJs enabled", () => {
        it("rejects a server-side JS operator found in any of the passed fragments", () => {
            const assert = makeTool({ disableServerSideJs: true });
            expect(() => assert({ age: { $gt: 8 } }, jsProjection)).toThrow(/\$function/);
            expect(() => assert({ age: { $gt: 8 } }, internalJsProjection)).toThrow(/\$_internalJsEmit/);
        });

        it("does not reject when no fragment contains a server-side JS operator", () => {
            const assert = makeTool({ disableServerSideJs: true });
            expect(() => assert({ age: { $gt: 8 } }, { name: 1 })).not.toThrow();
        });

        it("tolerates undefined fragments", () => {
            const assert = makeTool({ disableServerSideJs: true });
            expect(() => assert(undefined, { name: 1 })).not.toThrow();
        });
    });

    describe("with disableServerSideJs disabled", () => {
        it("allows a server-side JS operator in any fragment", () => {
            const assert = makeTool({ disableServerSideJs: false });
            expect(() => assert({}, jsProjection)).not.toThrow();
        });

        it("still rejects internal operators and stages in any fragment", () => {
            const assert = makeTool({ disableServerSideJs: false });
            expect(() => assert({}, internalJsProjection)).toThrow(/\$_internalJsEmit/);
            expect(() => assert({}, { scores: { $_internalGreatestN: { n: 3, input: "$s" } } })).toThrow(
                /\$_internalGreatestN/
            );
            expect(() => assert([{ $_internalInhibitOptimization: {} }])).toThrow(/\$_internalInhibitOptimization/);
        });
    });

    describe("internal operators and stages", () => {
        it("are rejected regardless of the disableServerSideJs setting", () => {
            for (const disableServerSideJs of [true, false]) {
                const assert = makeTool({ disableServerSideJs });
                expect(() => assert({}, internalJsProjection)).toThrow(/\$_internalJsEmit/);
                expect(() => assert([{ $match: { age: { $gt: 8 } } }, { $_internalInhibitOptimization: {} }])).toThrow(
                    /not part of the public API/
                );
            }
        });
    });

    describe("write-stage checks still apply per fragment", () => {
        it("rejects a pipeline containing a write stage in readOnly mode", () => {
            const assert = makeTool({ readOnly: true });
            expect(() => assert([{ $out: "leaked" }])).toThrow(/\$out or \$merge/);
        });

        it("allows a pipeline without write stages", () => {
            const assert = makeTool({ readOnly: true });
            expect(() => assert([{ $match: { age: { $gt: 8 } } }])).not.toThrow();
        });
    });

    describe("with a per-call config override", () => {
        it("rejects a write stage when the override forces readOnly on", () => {
            const tool = makeFindTool({ readOnly: false });
            expect(() => assertWith(tool, { readOnly: true }, [{ $out: "leaked" }])).toThrow(/\$out or \$merge/);
        });

        it("allows a write stage when the override forces readOnly off", () => {
            const tool = makeFindTool({ readOnly: true });
            expect(() => assertWith(tool, { readOnly: false }, [{ $out: "leaked" }])).not.toThrow();
        });

        it("falls back to the server config when the override is absent", () => {
            const tool = makeFindTool({ readOnly: true });
            expect(() => assertWith(tool, undefined, [{ $merge: { into: "leaked" } }])).toThrow(/\$out or \$merge/);
        });
    });
});
