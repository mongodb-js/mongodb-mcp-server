import { describe, expect, it } from "vitest";
import { UserConfigSchema } from "./userConfig.js";

describe("deprecated tool names in the config", () => {
    it.each(["disabledTools", "confirmationRequiredTools"] as const)(
        "%s: update-collection is added next to rename-collection",
        (key) => {
            expect(UserConfigSchema.parse({ [key]: ["rename-collection", "find"] })[key]).toEqual([
                "rename-collection",
                "update-collection",
                "find",
            ]);
        }
    );

    it("migrates a comma-separated value", () => {
        expect(UserConfigSchema.parse({ disabledTools: "find, rename-collection" }).disabledTools).toEqual([
            "find",
            "rename-collection",
            "update-collection",
        ]);
    });

    it("does not list update-collection twice", () => {
        expect(
            UserConfigSchema.parse({ disabledTools: ["rename-collection", "update-collection"] }).disabledTools
        ).toEqual(["rename-collection", "update-collection"]);
    });

    it("leaves other names, and the defaults, alone", () => {
        const config = UserConfigSchema.parse({ disabledTools: ["find", "constructor"] });
        expect(config.disabledTools).toEqual(["find", "constructor"]);
        expect(config.confirmationRequiredTools).toContain("drop-collection");
        expect(UserConfigSchema.parse({}).disabledTools).toEqual([]);
    });

    it.each(["disabledTools", "confirmationRequiredTools"] as const)(
        "%s: an array with an element that is not a string fails validation without throwing",
        (key) => {
            for (const value of [[["rename-collection"]], [{ toString: null }], ["find", 1]]) {
                expect(() => UserConfigSchema.safeParse({ [key]: value })).not.toThrow();
                expect(UserConfigSchema.safeParse({ [key]: value }).success).toBe(false);
            }
        }
    );

    it.each(["disabledTools", "confirmationRequiredTools"] as const)(
        "%s: a value that is not a string or an array fails validation without throwing",
        (key) => {
            for (const value of [42, {}, true]) {
                expect(() => UserConfigSchema.safeParse({ [key]: value })).not.toThrow();
                expect(UserConfigSchema.safeParse({ [key]: value }).success).toBe(false);
            }
        }
    );
});
