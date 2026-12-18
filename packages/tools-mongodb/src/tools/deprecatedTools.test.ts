import { describe, expect, it } from "vitest";
import { DeprecatedMongoDBTools, migrateDeprecatedToolNames } from "./deprecatedTools.js";
import { RenameCollectionTool } from "./update/renameCollection.js";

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

describe("migrateDeprecatedToolNames", () => {
    it("replaces removed tool names and drops duplicates", () => {
        expect(migrateDeprecatedToolNames(["find", "rename-collection", "update-collection"])).toEqual([
            "find",
            "update-collection",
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
