import { z } from "zod";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { AtlasToolBase } from "../../atlasTool.js";
import { AtlasArgs } from "../../args.js";
import {
    CustomRoleDefinitionArgs,
    CustomRoleNameArg,
    CustomRoleOutputSchema,
    renderRoleDefinition,
    toAtlasActions,
    toAtlasInheritedRoles,
    toCustomRoleOutput,
    validateRoleDefinition,
} from "../../helpers/customDbRoles.js";
import { escapeMarkdown } from "../../helpers/escapeMarkdown.js";

export const CreateCustomDbRoleArgs = {
    projectId: AtlasArgs.projectId().describe("Atlas project ID"),
    roleName: CustomRoleNameArg.describe("Name of the new custom role"),
    ...CustomRoleDefinitionArgs,
};

const CreateCustomDbRoleOutputSchema = {
    projectId: z.string(),
    roleName: z.string(),
    role: CustomRoleOutputSchema,
};

export class CreateCustomDbRoleTool extends AtlasToolBase {
    static toolName = "atlas-create-custom-db-role";
    public description =
        "Create a custom database role in a MongoDB Atlas project. Assign it to users with atlas-create-db-user or atlas-update-db-user.";
    static operationType: OperationType = "create";
    public argsShape(): typeof CreateCustomDbRoleArgs {
        return CreateCustomDbRoleArgs;
    }
    public override outputSchema(): typeof CreateCustomDbRoleOutputSchema {
        return CreateCustomDbRoleOutputSchema;
    }

    protected async execute(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        validateRoleDefinition(args);
        const { projectId, roleName, privileges, inheritedRoles } = args;

        const role = await this.server.apiClient.createCustomDbRole(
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

        return {
            content: [{ type: "text", text: `Custom role "${roleName}" created in project ${projectId}.` }],
            structuredContent: { projectId, roleName, role: toCustomRoleOutput(role) },
        };
    }

    protected getConfirmationMessage(args: ToolArgs<ReturnType<typeof this.argsShape>>): string {
        validateRoleDefinition(args);
        return (
            `You are about to create custom database role ${escapeMarkdown(args.roleName)} in Atlas project \`${args.projectId}\`:\n\n` +
            renderRoleDefinition(args, false) +
            "\n\n**Do you confirm the execution of the action?**"
        );
    }
}
