import { describe, it, expect } from "vitest";
import {
    CustomRoleNameArg,
    InheritedRoleArgs,
    PrivilegeArgs,
    describePrivilege,
    fromAtlasActions,
    toAtlasActions,
    validatePrivileges,
    validateRoleDefinition,
} from "./customDbRoles.js";

describe("customDbRoles helpers", () => {
    describe("CustomRoleNameArg", () => {
        it.each(["my-role_1", "a"])("accepts %s", (name) => {
            expect(CustomRoleNameArg.safeParse(name).success).toBe(true);
        });

        it.each(["", "bad role!", "x".repeat(65)])("rejects %j", (name) => {
            expect(CustomRoleNameArg.safeParse(name).success).toBe(false);
        });
    });

    describe("PrivilegeArgs", () => {
        it("accepts Atlas-form actions and rejects other forms", () => {
            expect(PrivilegeArgs.safeParse({ action: "LIST_COLLECTIONS", db: "app" }).success).toBe(true);
            expect(PrivilegeArgs.safeParse({ action: "find", db: "app" }).success).toBe(false);
        });
    });

    describe("InheritedRoleArgs", () => {
        it("defaults db to admin", () => {
            expect(InheritedRoleArgs.parse({ role: "read" })).toEqual({ role: "read", db: "admin" });
        });
    });

    describe("validatePrivileges", () => {
        it("rejects cluster together with db", () => {
            expect(() => validatePrivileges([{ action: "FIND", cluster: true, db: "app" }])).toThrow(
                "db and collection must be omitted"
            );
        });

        it("rejects cluster together with collection", () => {
            expect(() => validatePrivileges([{ action: "FIND", cluster: true, collection: "c" }])).toThrow(
                "db and collection must be omitted"
            );
        });

        it("rejects a privilege without db and without cluster", () => {
            expect(() => validatePrivileges([{ action: "FIND" }])).toThrow("provide db");
        });

        it("accepts valid privileges", () => {
            expect(() =>
                validatePrivileges([
                    { action: "FIND", db: "app" },
                    { action: "FIND", db: "app", collection: "c" },
                    { action: "LIST_DATABASES", cluster: true },
                    { action: "FIND", db: "x", cluster: false },
                ])
            ).not.toThrow();
        });
    });

    describe("toAtlasActions", () => {
        it("groups privileges with the same action into one action with several resources", () => {
            expect(
                toAtlasActions([
                    { action: "FIND", db: "a", collection: "c1" },
                    { action: "INSERT", db: "a" },
                    { action: "FIND", db: "b" },
                ])
            ).toEqual([
                {
                    action: "FIND",
                    resources: [
                        { db: "a", collection: "c1", cluster: false },
                        { db: "b", collection: "", cluster: false },
                    ],
                },
                { action: "INSERT", resources: [{ db: "a", collection: "", cluster: false }] },
            ]);
        });

        it("maps the cluster resource", () => {
            expect(toAtlasActions([{ action: "LIST_DATABASES", cluster: true }])).toEqual([
                { action: "LIST_DATABASES", resources: [{ cluster: true, db: "", collection: "" }] },
            ]);
        });
    });

    describe("fromAtlasActions", () => {
        it("flattens actions and drops empty fields", () => {
            expect(
                fromAtlasActions([
                    {
                        action: "FIND",
                        resources: [
                            { db: "a", collection: "c1", cluster: false },
                            { db: "b", collection: "", cluster: false },
                        ],
                    },
                    { action: "LIST_DATABASES", resources: [{ db: "", collection: "", cluster: true }] },
                ] as never)
            ).toEqual([
                { action: "FIND", db: "a", collection: "c1" },
                { action: "FIND", db: "b" },
                { action: "LIST_DATABASES", cluster: true },
            ]);
        });

        it("keeps an empty db, which means all databases", () => {
            expect(
                fromAtlasActions([
                    { action: "FIND", resources: [{ db: "", collection: "", cluster: false }] },
                    { action: "INSERT", resources: [{ db: "", collection: "logs", cluster: false }] },
                ] as never)
            ).toEqual([
                { action: "FIND", db: "" },
                { action: "INSERT", db: "", collection: "logs" },
            ]);
        });

        it("returns an empty list for undefined", () => {
            expect(fromAtlasActions(undefined)).toEqual([]);
        });

        it("round trips through toAtlasActions", () => {
            const privileges = [
                { action: "FIND", db: "a", collection: "c1" },
                { action: "FIND", db: "b" },
                { action: "INSERT", db: "" },
                { action: "LIST_DATABASES", cluster: true },
            ];
            expect(fromAtlasActions(toAtlasActions(privileges))).toEqual(privileges);
            expect(() => validatePrivileges(fromAtlasActions(toAtlasActions(privileges)))).not.toThrow();
        });
    });

    describe("describePrivilege", () => {
        it("renders database, collection and cluster resources", () => {
            expect(describePrivilege({ action: "FIND", db: "a", collection: "c" })).toBe("FIND on a.c");
            expect(describePrivilege({ action: "FIND", db: "a" })).toBe("FIND on a");
            expect(describePrivilege({ action: "LIST_DATABASES", cluster: true })).toBe("LIST_DATABASES on cluster");
        });

        it("renders an empty db as all databases", () => {
            expect(describePrivilege({ action: "FIND", db: "" })).toBe("FIND on all databases");
            expect(describePrivilege({ action: "FIND", db: "", collection: "c" })).toBe(
                "FIND on collection c in all databases"
            );
        });
    });

    describe("validateRoleDefinition", () => {
        it("requires privileges or inheritedRoles", () => {
            expect(() => validateRoleDefinition({})).toThrow("privileges or inheritedRoles");
        });

        it("accepts explicit empty arrays", () => {
            expect(() => validateRoleDefinition({ inheritedRoles: [] })).not.toThrow();
        });

        it("validates privileges", () => {
            expect(() => validateRoleDefinition({ privileges: [{ action: "FIND" }] })).toThrow("provide db");
        });
    });
});
