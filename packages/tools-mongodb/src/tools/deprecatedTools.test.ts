import { describe, expect, it } from "vitest";
import { migrateDeprecatedToolNames } from "./deprecatedTools.js";

describe("migrateDeprecatedToolNames", () => {
    it("replaces removed tool names and drops duplicates", () => {
        expect(migrateDeprecatedToolNames(["find", "rename-collection", "update-collection"])).toEqual([
            "find",
            "update-collection",
        ]);
    });

    it("keeps undefined as undefined", () => {
        expect(migrateDeprecatedToolNames(undefined)).toBeUndefined();
    });

    it("leaves names inherited from Object.prototype alone", () => {
        expect(migrateDeprecatedToolNames(["constructor"])).toEqual(["constructor"]);
    });
});
