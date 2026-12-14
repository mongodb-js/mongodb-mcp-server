import { z } from "zod";
import { type ToolArgs, type ToolResult, ToolArgumentValidationError } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import type { UserCustomDBRole } from "@mongodb-js/mcp-atlas-api-client";
import { AtlasToolBase } from "../../atlasTool.js";
import { AtlasArgs } from "../../args.js";
import {
    CustomRoleNameArg,
    CustomRoleOutputSchema,
    InheritedRoleArgs,
    PrivilegeArgs,
    describePrivilege,
    fromAtlasActions,
    toAtlasActions,
    toAtlasInheritedRoles,
    validatePrivileges,
} from "../../helpers/customDbRoles.js";
import { escapeMarkdown } from "../../helpers/escapeMarkdown.js";

export const ManageCustomDbRoleArgs = {
    projectId: AtlasArgs.projectId().describe("Atlas project ID"),
    action: z.enum(["create", "update", "delete"]).describe("Operation to perform"),
    roleName: CustomRoleNameArg.describe("Custom role name"),
    privileges: z
        .array(PrivilegeArgs)
        .describe("One entry per action and resource; repeat the action for more resources. On update, replaces all")
        .optional(),
    inheritedRoles: z.array(InheritedRoleArgs).describe("Roles to inherit. On update, replaces all").optional(),
};

const ManageCustomDbRoleOutputSchema = {
    projectId: z.string(),
    action: z.enum(["create", "update", "delete"]),
    roleName: z.string(),
    role: CustomRoleOutputSchema.optional(),
};

type ManageArgs = ToolArgs<typeof ManageCustomDbRoleArgs>;

const PAST_TENSE = { create: "created", update: "updated", delete: "deleted" } as const;

export class ManageCustomDbRoleTool extends AtlasToolBase {
    static toolName = "atlas-manage-custom-db-role";
    public description =
        "Create, update or delete a custom database role in a MongoDB Atlas project. Assign it to users with atlas-create-db-user or atlas-update-db-user; remove it from all users before deleting it.";
    static operationType: OperationType = "update";
    public argsShape(): typeof ManageCustomDbRoleArgs {
        return ManageCustomDbRoleArgs;
    }
    public override outputSchema(): typeof ManageCustomDbRoleOutputSchema {
        return ManageCustomDbRoleOutputSchema;
    }

    private validate({ action, privileges, inheritedRoles }: ManageArgs): void {
        if (action === "delete") {
            if (this.server.config.disabledTools.includes("delete")) {
                throw new ToolArgumentValidationError(
                    "Deleting a custom role is not allowed because 'delete' operations are disabled."
                );
            }
            if (privileges !== undefined || inheritedRoles !== undefined) {
                throw new ToolArgumentValidationError(
                    "privileges and inheritedRoles must not be provided when action is delete."
                );
            }
            return;
        }
        if (privileges === undefined && inheritedRoles === undefined) {
            throw new ToolArgumentValidationError(
                `Provide at least one of privileges or inheritedRoles when action is ${action}.`
            );
        }
        validatePrivileges(privileges ?? []);
    }

    protected async execute(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        this.validate(args);
        const { projectId, action, roleName, privileges, inheritedRoles } = args;
        const path = { groupId: projectId, roleName };

        let role: UserCustomDBRole | undefined;
        if (action === "create") {
            role = await this.server.apiClient.createCustomDbRole(
                {
                    params: { path: { groupId: projectId } },
                    body: {
                        roleName,
                        actions: toAtlasActions(privileges ?? []),
                        inheritedRoles: toAtlasInheritedRoles(inheritedRoles),
                    },
                },
                request
            );
        } else if (action === "update") {
            const current = await this.server.apiClient.getCustomDbRole({ params: { path } }, request);
            role = await this.server.apiClient.updateCustomDbRole(
                {
                    params: { path },
                    body: {
                        actions: privileges
                            ? toAtlasActions(privileges)
                            : toAtlasActions(fromAtlasActions(current.actions)),
                        inheritedRoles: inheritedRoles
                            ? toAtlasInheritedRoles(inheritedRoles)
                            : (current.inheritedRoles ?? []),
                    },
                },
                request
            );
        } else {
            await this.server.apiClient.deleteCustomDbRole({ params: { path } }, request);
        }

        return {
            content: [
                {
                    type: "text",
                    text: `Custom role "${roleName}" ${PAST_TENSE[action]} in project ${projectId}.`,
                },
            ],
            structuredContent: {
                projectId,
                action,
                roleName,
                ...(role && {
                    role: {
                        roleName: role.roleName,
                        privileges: fromAtlasActions(role.actions),
                        inheritedRoles: (role.inheritedRoles ?? []).map(({ role, db }) => ({ role, db })),
                    },
                }),
            },
        };
    }

    protected getConfirmationMessage(args: ToolArgs<ReturnType<typeof this.argsShape>>): string {
        this.validate(args);
        const { projectId, action, roleName, privileges, inheritedRoles } = args;
        const header = `You are about to ${action} custom database role ${escapeMarkdown(roleName)} in Atlas project \`${projectId}\``;
        const footer = "\n\n**Do you confirm the execution of the action?**";

        if (action === "delete") {
            return `${header}. Atlas rejects the deletion while any database user is still assigned this role.${footer}`;
        }

        const details: string[] = [];
        if (privileges) {
            details.push(
                `**Privileges**${action === "update" ? " (replaces all current privileges)" : ""}:\n` +
                    (privileges.length
                        ? privileges.map((p) => `- ${escapeMarkdown(describePrivilege(p))}`).join("\n")
                        : "- none")
            );
        } else if (action === "update") {
            details.push("**Privileges**: unchanged");
        }
        if (inheritedRoles) {
            details.push(
                `**Inherited roles**${action === "update" ? " (replaces all current inherited roles)" : ""}:\n` +
                    (inheritedRoles.length
                        ? inheritedRoles.map((r) => `- ${escapeMarkdown(r.role)} on ${escapeMarkdown(r.db)}`).join("\n")
                        : "- none")
            );
        } else if (action === "update") {
            details.push("**Inherited roles**: unchanged");
        }

        return `${header}:\n\n${details.join("\n\n")}${footer}`;
    }
}
