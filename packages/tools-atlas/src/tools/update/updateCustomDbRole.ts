import { z } from "zod";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { AtlasToolBase } from "../../atlasTool.js";
import { AtlasArgs } from "../../args.js";
import {
    CustomRoleDefinitionArgs,
    CustomRoleNameArg,
    CustomRoleOutputSchema,
    fromAtlasActions,
    renderRoleDefinition,
    toAtlasActions,
    toAtlasInheritedRoles,
    toCustomRoleOutput,
    validateRoleDefinition,
} from "../../helpers/customDbRoles.js";
import { escapeMarkdown } from "../../helpers/escapeMarkdown.js";

export const UpdateCustomDbRoleArgs = {
    projectId: AtlasArgs.projectId().describe("Atlas project ID"),
    roleName: CustomRoleNameArg.describe("Name of the custom role to update"),
    privileges: CustomRoleDefinitionArgs.privileges.describe(
        "Replaces all current privileges. One entry per action and resource; repeat the action for more resources"
    ),
    inheritedRoles: CustomRoleDefinitionArgs.inheritedRoles.describe("Replaces all current inherited roles"),
};

const UpdateCustomDbRoleOutputSchema = {
    projectId: z.string(),
    roleName: z.string(),
    role: CustomRoleOutputSchema,
};

export class UpdateCustomDbRoleTool extends AtlasToolBase {
    static toolName = "atlas-update-custom-db-role";
    public description =
        "Replace the privileges or inherited roles of a custom database role in a MongoDB Atlas project. Whichever of the two is omitted is left unchanged; read the current values with atlas-list-custom-db-roles.";
    static operationType: OperationType = "update";
    public argsShape(): typeof UpdateCustomDbRoleArgs {
        return UpdateCustomDbRoleArgs;
    }
    public override outputSchema(): typeof UpdateCustomDbRoleOutputSchema {
        return UpdateCustomDbRoleOutputSchema;
    }

    protected async execute(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        validateRoleDefinition(args);
        const { projectId, roleName, privileges, inheritedRoles } = args;
        const path = { groupId: projectId, roleName };

        // Atlas replaces both arrays on PATCH and clears the one left out, so the current role is read first
        // to keep whichever field the caller did not pass.
        const current = await this.server.apiClient.getCustomDbRole({ params: { path } }, request);
        const role = await this.server.apiClient.updateCustomDbRole(
            {
                params: { path },
                body: {
                    actions: toAtlasActions(privileges ?? fromAtlasActions(current.actions)),
                    inheritedRoles: inheritedRoles
                        ? toAtlasInheritedRoles(inheritedRoles)
                        : (current.inheritedRoles ?? []),
                },
            },
            request
        );

        return {
            content: [{ type: "text", text: `Custom role "${roleName}" updated in project ${projectId}.` }],
            structuredContent: { projectId, roleName, role: toCustomRoleOutput(role) },
        };
    }

    protected getConfirmationMessage(args: ToolArgs<ReturnType<typeof this.argsShape>>): string {
        validateRoleDefinition(args);
        return (
            `You are about to update custom database role ${escapeMarkdown(args.roleName)} in Atlas project \`${args.projectId}\`:\n\n` +
            renderRoleDefinition(args, true) +
            "\n\n**Do you confirm the execution of the action?**"
        );
    }
}
