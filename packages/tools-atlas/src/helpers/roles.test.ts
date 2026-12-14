import { describe, it, expect } from "vitest";
import { DbUserRoleArgs } from "./roles.js";

describe("DbUserRoleArgs", () => {
    it("accepts a built-in role and defaults databaseName to admin", () => {
        const result = DbUserRoleArgs.parse({ roleName: "readWrite" });
        expect(result).toEqual({ roleName: "readWrite", databaseName: "admin" });
    });

    it("accepts a custom role name", () => {
        const result = DbUserRoleArgs.parse({ roleName: "my-custom_role", databaseName: "admin" });
        expect(result).toEqual({ roleName: "my-custom_role", databaseName: "admin" });
    });

    it("rejects an invalid role name", () => {
        expect(DbUserRoleArgs.safeParse({ roleName: "bad role!" }).success).toBe(false);
    });
});
