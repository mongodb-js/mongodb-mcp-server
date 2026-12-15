import { describe, expect, it, vi } from "vitest";
import { ListCollectionsTool } from "./listCollections.js";

type Result = { structuredContent?: { collections: Record<string, unknown>[]; totalCount: number } };

async function list(entries: unknown[]): Promise<Result> {
    const tool = Object.create(ListCollectionsTool.prototype) as Record<string, unknown>;
    tool.name = "list-collections";
    tool.resolveConnection = vi.fn().mockResolvedValue({ listCollections: vi.fn().mockResolvedValue(entries) });
    tool.peekConnection = vi.fn().mockResolvedValue(undefined);
    tool.server = { config: { disableUntrustedDataWarning: false }, keychain: { redact: (s: string): string => s } };
    const execute = tool.execute as (a: unknown, c: unknown) => Promise<Result>;
    return await execute.call(tool, { connectionId: "c", database: "db" }, { request: {} });
}

describe("ListCollectionsTool entries", () => {
    it("gives a view its source and pipeline", async () => {
        const result = await list([
            { name: "v", type: "view", options: { viewOn: "src", pipeline: [{ $match: { a: 1 } }] } },
        ]);
        expect(result.structuredContent?.collections).toEqual([
            { name: "v", type: "view", viewOn: "src", pipeline: [{ $match: { a: 1 } }] },
        ]);
    });

    it("passes other types through as reported, without view fields", async () => {
        const result = await list([
            { name: "c", type: "collection", options: {} },
            { name: "t", type: "timeseries", options: { timeseries: { timeField: "t" } } },
            { name: "x", type: "somethingnew", options: {} },
        ]);
        expect(result.structuredContent?.collections).toEqual([
            { name: "c", type: "collection" },
            { name: "t", type: "timeseries" },
            { name: "x", type: "somethingnew" },
        ]);
    });

    it("includes the collation only when set", async () => {
        const result = await list([
            { name: "c", type: "collection", options: { collation: { locale: "en", strength: 2, version: "57.1" } } },
            { name: "d", type: "collection", options: {} },
        ]);
        expect(result.structuredContent?.collections).toEqual([
            { name: "c", type: "collection", collation: { locale: "en", strength: 2 } },
            { name: "d", type: "collection" },
        ]);
    });

    it("lists a view reported without its source or pipeline as a plain entry, so output validation holds", async () => {
        const result = await list([
            { name: "v1", type: "view", options: {} },
            { name: "v2", type: "view", options: { viewOn: "src" } },
        ]);
        expect(result.structuredContent?.collections).toEqual([
            { name: "v1", type: "view" },
            { name: "v2", type: "view" },
        ]);
    });
});
