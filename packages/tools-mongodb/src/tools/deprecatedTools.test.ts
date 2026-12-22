import { describe, expect, it } from "vitest";
import { DeprecatedMongoDBTools, migrateDeprecatedToolNames } from "./deprecatedTools.js";
import { RenameCollectionTool } from "./update/renameCollection.js";
import * as tools from "./tools.js";
import { MongoDBTools } from "../index.js";

const hasDeprecatedReplacement = (value: unknown): value is { toolName: string; deprecatedReplacement: unknown } =>
    typeof value === "function" && "deprecatedReplacement" in value;

describe("DeprecatedMongoDBTools", () => {
    it("takes the redirect of each tool from its class", () => {
        expect(DeprecatedMongoDBTools["rename-collection"]).toBe(RenameCollectionTool.deprecatedReplacement);
    });

    it("has no prototype, so inherited names are not found", () => {
        expect(Object.getPrototypeOf(DeprecatedMongoDBTools)).toBeNull();
        expect(DeprecatedMongoDBTools["constructor"]).toBeUndefined();
        expect(DeprecatedMongoDBTools["rename-collection"]?.replacement).toBe("update-collection");
    });
});

describe("deprecated tool classes", () => {
    it("lists every exported tool class that has a deprecatedReplacement, with the same redirect", () => {
        const deprecated = (Object.values(tools) as unknown[]).filter(hasDeprecatedReplacement);

        expect(deprecated.length).toBeGreaterThan(0);
        for (const tool of deprecated) {
            expect(DeprecatedMongoDBTools[tool.toolName]).toBe(tool.deprecatedReplacement);
        }
    });

    it("does not register a class that has a deprecatedReplacement", () => {
        expect(MongoDBTools.length).toBeGreaterThan(0);
        expect((MongoDBTools as unknown[]).filter(hasDeprecatedReplacement).map((tool) => tool.toolName)).toEqual([]);
    });
});

describe("migrateDeprecatedToolNames", () => {
    it("keeps a removed tool name and adds its replacement right after it", () => {
        expect(migrateDeprecatedToolNames(["find", "rename-collection"])).toEqual([
            "find",
            "rename-collection",
            "update-collection",
        ]);
    });

    it("drops duplicates", () => {
        expect(migrateDeprecatedToolNames(["find", "rename-collection", "update-collection"])).toEqual([
            "find",
            "rename-collection",
            "update-collection",
        ]);
        expect(migrateDeprecatedToolNames(["update-collection", "rename-collection", "rename-collection"])).toEqual([
            "update-collection",
            "rename-collection",
        ]);
    });

    it("leaves names inherited from Object.prototype alone", () => {
        expect(migrateDeprecatedToolNames(["constructor", "toString", "__proto__"])).toEqual([
            "constructor",
            "toString",
            "__proto__",
        ]);
    });
});
