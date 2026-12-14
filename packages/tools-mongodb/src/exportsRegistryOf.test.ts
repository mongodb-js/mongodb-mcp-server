import { describe, it, expect, vi } from "vitest";
import { exportsRegistryOf, type MongoDBToolServices } from "./mongodbTool.js";

describe("exportsRegistryOf", () => {
    const registry = { createJSONExport: vi.fn() };
    const manager = { createJSONExport: vi.fn() };

    it("uses exportsRegistry", () => {
        expect(exportsRegistryOf({ exportsRegistry: registry } as unknown as MongoDBToolServices)).toBe(registry);
    });

    it("prefers exportsRegistry over the deprecated exportsManager", () => {
        const server = { exportsRegistry: registry, exportsManager: manager } as unknown as MongoDBToolServices;
        expect(exportsRegistryOf(server)).toBe(registry);
    });

    it("falls back to the deprecated exportsManager", () => {
        expect(exportsRegistryOf({ exportsManager: manager } as unknown as MongoDBToolServices)).toBe(manager);
    });

    it("throws when the server provides neither", () => {
        expect(() => exportsRegistryOf({} as unknown as MongoDBToolServices)).toThrow(/exportsRegistry/);
    });
});
