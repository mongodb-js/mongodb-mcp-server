import { describe, expect, it } from "vitest";
import { UserConfigSchema } from "./userConfig.js";

describe("deprecated tool names in the config", () => {
    it.each(["disabledTools", "confirmationRequiredTools"] as const)(
        "%s: rename-collection becomes update-collection",
        (key) => {
            expect(UserConfigSchema.parse({ [key]: ["rename-collection", "find"] })[key]).toEqual([
                "update-collection",
                "find",
            ]);
        }
    );

    it("migrates a comma-separated value", () => {
        expect(UserConfigSchema.parse({ disabledTools: "find, rename-collection" }).disabledTools).toEqual([
            "find",
            "update-collection",
        ]);
    });

    it("does not list update-collection twice", () => {
        expect(
            UserConfigSchema.parse({ disabledTools: ["rename-collection", "update-collection"] }).disabledTools
        ).toEqual(["update-collection"]);
    });

    it("leaves other names, and the defaults, alone", () => {
        const config = UserConfigSchema.parse({ disabledTools: ["find", "constructor"] });
        expect(config.disabledTools).toEqual(["find", "constructor"]);
        expect(config.confirmationRequiredTools).toContain("drop-collection");
        expect(UserConfigSchema.parse({}).disabledTools).toEqual([]);
    });
});
