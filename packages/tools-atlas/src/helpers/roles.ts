import { ApiClientError, type DatabaseUserRole } from "@mongodb-js/mcp-atlas-api-client";
import type { CallToolResult } from "@mongodb-js/mcp-types";
import { z } from "zod";
import type { IAtlasConfig } from "../atlasTool.js";
import { ALPHANUMERIC_DASH_UNDERSCORE_REGEX, CommonArgs } from "../args.js";
import { escapeMarkdown } from "./escapeMarkdown.js";

/**
 * The built-in Atlas database user roles, per the Atlas Admin API
 * (DatabaseUserRole.roleName). Any value outside this set must be a
 * project-scoped custom role.
 * https://www.mongodb.com/docs/atlas/mongodb-users-roles-and-privileges/
 */
const BUILT_IN_DB_USER_ROLES = [
    "atlasAdmin",
    "backup",
    "clusterMonitor",
    "dbAdmin",
    "dbAdminAnyDatabase",
    "enableSharding",
    "read",
    "readAnyDatabase",
    "readWrite",
    "readWriteAnyDatabase",
] as const;

export const DbUserRoleArgs = z.object({
    roleName: z
        .union([
            z.enum(BUILT_IN_DB_USER_ROLES),
            z
                .string()
                .regex(
                    ALPHANUMERIC_DASH_UNDERSCORE_REGEX,
                    "Custom role names can only contain letters, numbers, hyphens, and underscores"
                ),
        ])
        .describe("Built-in role, or the name of a custom role (see atlas-list-custom-db-roles)"),
    databaseName: CommonArgs.asciiOnlyString().describe("Database name").default("admin"),
    collectionName: CommonArgs.asciiOnlyString().describe("Collection name").optional(),
});

export function toAtlasDbUserRoles(roles: z.infer<typeof DbUserRoleArgs>[]): DatabaseUserRole[] {
    // The API spec types roleName as an enum of built-in roles plus the placeholder "<a custom role name>",
    // so a custom role name can only be passed through a cast.
    return roles as DatabaseUserRole[];
}

export function renderRoles(roles: z.infer<typeof DbUserRoleArgs>[]): string {
    return roles
        .map((role) => {
            const target = role.collectionName
                ? `${escapeMarkdown(role.databaseName)}.${escapeMarkdown(role.collectionName)}`
                : escapeMarkdown(role.databaseName);
            return `${escapeMarkdown(role.roleName)} on ${target}`;
        })
        .join(", ");
}

export const AuthDatabaseArg = z
    .enum(["admin", "$external"])
    .default("admin")
    .describe(
        "Authentication database of the user: admin for password (SCRAM) and OIDC Workforce users, $external for X.509, LDAP, AWS IAM and OIDC Workload users"
    );

const readWriteRole: DatabaseUserRole = {
    roleName: "readWriteAnyDatabase",
    databaseName: "admin",
};

const readOnlyRole: DatabaseUserRole = {
    roleName: "readAnyDatabase",
    databaseName: "admin",
};

/**
 * Get the default role name for the database user based on the Atlas Admin API
 * https://www.mongodb.com/docs/atlas/mongodb-users-roles-and-privileges/
 */
export function getDefaultRoleFromConfig(config: IAtlasConfig): DatabaseUserRole {
    if (config.readOnly) {
        return readOnlyRole;
    }

    // If any of the write tools are enabled, use readWriteAnyDatabase
    if (
        !config.disabledTools.includes("create") ||
        !config.disabledTools.includes("update") ||
        !config.disabledTools.includes("delete")
    ) {
        return readWriteRole;
    }

    return readOnlyRole;
}

const AUTH_DATABASE_NOT_FOUND_HINT =
    'Hint: check authDatabase. Users that authenticate via X.509, LDAP, AWS IAM or OIDC Workload are listed by atlas-list-db-users with authDatabase "$external"; SCRAM and OIDC Workforce users with "admin".';

export function addAuthDatabaseHint(error: unknown, result: CallToolResult): CallToolResult {
    if (!(error instanceof ApiClientError) || error.response.status !== 404) {
        return result;
    }
    return { ...result, content: [...result.content, { type: "text", text: AUTH_DATABASE_NOT_FOUND_HINT }] };
}
