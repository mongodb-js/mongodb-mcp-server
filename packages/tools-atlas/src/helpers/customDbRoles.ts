import { z } from "zod";
import type {
    DatabasePrivilegeAction,
    DatabaseInheritedRole,
    UserCustomDBRole,
} from "@mongodb-js/mcp-atlas-api-client";
import { ToolArgumentValidationError } from "@mongodb-js/mcp-core";
import { escapeMarkdown } from "./escapeMarkdown.js";
import {
    ALPHANUMERIC_DASH_UNDERSCORE_REGEX,
    NO_CONTROL_CHARACTERS_ERROR,
    NO_CONTROL_CHARACTERS_REGEX,
} from "../args.js";

export const CustomRoleNameArg = z
    .string()
    .min(1)
    .max(64)
    .regex(
        ALPHANUMERIC_DASH_UNDERSCORE_REGEX,
        "Role names can only contain letters, numbers, hyphens, and underscores"
    );

export const PrivilegeArgs = z.object({
    action: z
        .string()
        .regex(/^[A-Z][A-Z0-9_]*$/)
        .describe("Privilege action in Atlas form, e.g. FIND, INSERT, UPDATE, REMOVE, LIST_COLLECTIONS, COLL_STATS"),
    db: z
        .string()
        .regex(NO_CONTROL_CHARACTERS_REGEX, NO_CONTROL_CHARACTERS_ERROR)
        .optional()
        .describe("Database name, or an empty string for all databases; required unless cluster is true"),
    collection: z
        .string()
        .regex(NO_CONTROL_CHARACTERS_REGEX, NO_CONTROL_CHARACTERS_ERROR)
        .optional()
        .describe("Collection; omit for all collections in db"),
    cluster: z.boolean().optional().describe("Grant on the cluster resource; db and collection must be omitted"),
});

export const InheritedRoleArgs = z.object({
    role: z.string().min(1).describe("Name of the inherited role"),
    db: z
        .string()
        .default("admin")
        .describe("Database of the inherited role; admin except for read/readWrite on a specific db"),
});

export type Privilege = z.infer<typeof PrivilegeArgs>;
export type PrivilegeOutput = { action: string; db?: string; collection?: string; cluster?: boolean };

const PrivilegeOutputSchema = z.object({
    action: z.string(),
    db: z.string().optional(),
    collection: z.string().optional(),
    cluster: z.boolean().optional(),
});

const InheritedRoleOutputSchema = z.object({ role: z.string(), db: z.string() });

export const CustomRoleOutputSchema = z.object({
    roleName: z.string(),
    privileges: z.array(PrivilegeOutputSchema),
    inheritedRoles: z.array(InheritedRoleOutputSchema),
});

export const CustomRoleDefinitionArgs = {
    privileges: z
        .array(PrivilegeArgs)
        .describe("One entry per action and resource; repeat the action for more resources")
        .optional(),
    inheritedRoles: z.array(InheritedRoleArgs).describe("Roles to inherit").optional(),
};

type RoleDefinition = {
    privileges?: Privilege[];
    inheritedRoles?: { role: string; db: string }[];
};

export function validateRoleDefinition({ privileges, inheritedRoles }: RoleDefinition): void {
    if (privileges === undefined && inheritedRoles === undefined) {
        throw new ToolArgumentValidationError("Provide at least one of privileges or inheritedRoles.");
    }
    validatePrivileges(privileges ?? []);
}

export function validatePrivileges(privileges: Privilege[]): void {
    for (const { action, db, collection, cluster } of privileges) {
        if (cluster) {
            if (db !== undefined || collection !== undefined) {
                throw new ToolArgumentValidationError(
                    `Privilege ${action}: db and collection must be omitted when cluster is true.`
                );
            }
        } else if (db === undefined) {
            throw new ToolArgumentValidationError(`Privilege ${action}: provide db, or set cluster to true.`);
        }
    }
}

export function toAtlasActions(privileges: Privilege[]): DatabasePrivilegeAction[] {
    const byAction = new Map<string, DatabasePrivilegeAction["resources"]>();
    for (const { action, db, collection, cluster } of privileges) {
        const resources = byAction.get(action) ?? [];
        resources.push({ db: db ?? "", collection: collection ?? "", cluster: cluster ?? false });
        byAction.set(action, resources);
    }
    return [...byAction.entries()].map(([action, resources]) => ({
        action: action as DatabasePrivilegeAction["action"],
        resources,
    }));
}

export function fromAtlasActions(actions: DatabasePrivilegeAction[] | undefined): PrivilegeOutput[] {
    return (actions ?? []).flatMap(({ action, resources }) =>
        (resources ?? []).map((resource) =>
            resource.cluster
                ? { action, cluster: true }
                : {
                      action,
                      db: resource.db ?? "",
                      ...(resource.collection && { collection: resource.collection }),
                  }
        )
    );
}

export function toCustomRoleOutput(role: UserCustomDBRole): z.infer<typeof CustomRoleOutputSchema> {
    return {
        roleName: role.roleName,
        privileges: fromAtlasActions(role.actions),
        inheritedRoles: (role.inheritedRoles ?? []).map(({ role, db }) => ({ role, db })),
    };
}

export function toAtlasInheritedRoles(
    inheritedRoles: { role: string; db: string }[] | undefined
): DatabaseInheritedRole[] {
    return (inheritedRoles ?? []).map(({ role, db }) => ({ role, db }));
}

export function describePrivilege({ action, db, collection, cluster }: PrivilegeOutput): string {
    if (cluster) return `${action} on cluster`;
    if (!collection) return `${action} on ${db || "all databases"}`;
    return db ? `${action} on ${db}.${collection}` : `${action} on collection ${collection} in all databases`;
}

export function renderRoleDefinition({ privileges, inheritedRoles }: RoleDefinition, replaces: boolean): string {
    const details: string[] = [];
    if (privileges) {
        details.push(
            `**Privileges**${replaces ? " (replaces all current privileges)" : ""}:\n` +
                (privileges.length
                    ? privileges.map((p) => `- ${escapeMarkdown(describePrivilege(p))}`).join("\n")
                    : "- none")
        );
    } else if (replaces) {
        details.push("**Privileges**: unchanged");
    }
    if (inheritedRoles) {
        details.push(
            `**Inherited roles**${replaces ? " (replaces all current inherited roles)" : ""}:\n` +
                (inheritedRoles.length
                    ? inheritedRoles.map((r) => `- ${escapeMarkdown(r.role)} on ${escapeMarkdown(r.db)}`).join("\n")
                    : "- none")
        );
    } else if (replaces) {
        details.push("**Inherited roles**: unchanged");
    }
    return details.join("\n\n");
}
