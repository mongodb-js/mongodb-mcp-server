import { describe, expect, it, vi } from "vitest";
import { checkSourceExists, findNamespace, parseNamespaceEntry } from "./viewDefinition.js";

const provider = (listCollections: ReturnType<typeof vi.fn>): Parameters<typeof findNamespace>[0] =>
    ({ listCollections }) as unknown as Parameters<typeof findNamespace>[0];

describe("findNamespace", () => {
    it("returns the definition of a view, with the collation reduced to the accepted keys", async () => {
        const listCollections = vi.fn().mockResolvedValue([
            {
                name: "v",
                type: "view",
                options: {
                    viewOn: "src",
                    pipeline: [{ $match: { a: 1 } }],
                    collation: { locale: "en", strength: 2, version: "57.1" },
                },
            },
        ]);

        const found = await findNamespace(provider(listCollections), { database: "db", name: "v" });

        expect(found).toEqual({
            type: "view",
            viewOn: "src",
            pipeline: [{ $match: { a: 1 } }],
            collation: { locale: "en", strength: 2 },
        });
        expect(listCollections).toHaveBeenCalledWith("db", { name: "v" });
    });

    it("returns a collection without view fields", async () => {
        const listCollections = vi.fn().mockResolvedValue([{ name: "c", type: "collection", options: {} }]);

        const found = await findNamespace(provider(listCollections), { database: "db", name: "c" });

        expect(found).toEqual({ type: "collection" });
        expect(found).not.toHaveProperty("viewOn", expect.anything());
    });

    it("returns null when no namespace has that name", async () => {
        const listCollections = vi.fn().mockResolvedValue([]);
        expect(await findNamespace(provider(listCollections), { database: "db", name: "x" })).toBeNull();
    });

    it("returns undefined when the lookup fails, and passes the options on", async () => {
        const listCollections = vi.fn().mockRejectedValue(new Error("not authorized"));
        const { signal } = new AbortController();

        expect(
            await findNamespace(provider(listCollections), { database: "db", name: "x", options: { signal } })
        ).toBeUndefined();
        expect(listCollections).toHaveBeenCalledWith("db", { name: "x" }, { signal });
    });
});

describe("parseNamespaceEntry", () => {
    it("ignores options of the wrong shape", () => {
        expect(parseNamespaceEntry({ type: 1, options: { viewOn: 2, pipeline: "x", collation: "en" } })).toEqual({});
    });
});

describe("checkSourceExists", () => {
    it("reports whether the source exists, and undefined when the check fails", async () => {
        const { signal } = new AbortController();
        const args = { database: "db", source: "s", options: { signal } };
        expect(await checkSourceExists(provider(vi.fn().mockResolvedValue([{ name: "s" }])), args)).toBe(true);
        expect(await checkSourceExists(provider(vi.fn().mockResolvedValue([])), args)).toBe(false);
        expect(await checkSourceExists(provider(vi.fn().mockRejectedValue(new Error("no"))), args)).toBeUndefined();
    });

    it("rethrows when the request was cancelled after a lookup that succeeded", async () => {
        const controller = new AbortController();
        const listCollections = vi.fn().mockImplementation(() => {
            controller.abort();
            return Promise.resolve([{ name: "s" }]);
        });

        await expect(
            checkSourceExists(provider(listCollections), {
                database: "db",
                source: "s",
                options: { signal: controller.signal },
            })
        ).rejects.toBeDefined();
    });

    it("rethrows when the request was cancelled", async () => {
        const controller = new AbortController();
        const listCollections = vi.fn().mockImplementation(() => {
            controller.abort();
            return Promise.reject(new Error("aborted"));
        });

        await expect(
            checkSourceExists(provider(listCollections), {
                database: "db",
                source: "s",
                options: { signal: controller.signal },
            })
        ).rejects.toBeDefined();
    });
});
