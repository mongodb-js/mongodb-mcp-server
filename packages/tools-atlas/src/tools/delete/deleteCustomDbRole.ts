import { z } from "zod";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { AtlasToolBase } from "../../atlasTool.js";
import { AtlasArgs } from "../../args.js";
import { CustomRoleNameArg } from "../../helpers/customDbRoles.js";
import { escapeMarkdown } from "../../helpers/escapeMarkdown.js";

export const DeleteCustomDbRoleArgs = {
    projectId: AtlasArgs.projectId().describe("Atlas project ID"),
    roleName: CustomRoleNameArg.describe("Name of the custom role to delete"),
};

const DeleteCustomDbRoleOutputSchema = {
    projectId: z.string(),
    roleName: z.string(),
    deleted: z.literal(true),
};

export class DeleteCustomDbRoleTool extends AtlasToolBase {
    static toolName = "atlas-delete-custom-db-role";
    public description =
        "Delete a custom database role from a MongoDB Atlas project. Atlas rejects the deletion while any database user is assigned the role (remove it first with atlas-update-db-user) or if a custom role inheriting it would be left without privileges.";
    static operationType: OperationType = "delete";
    public argsShape(): typeof DeleteCustomDbRoleArgs {
        return DeleteCustomDbRoleArgs;
    }
    public override outputSchema(): typeof DeleteCustomDbRoleOutputSchema {
        return DeleteCustomDbRoleOutputSchema;
    }

    protected async execute(
        { projectId, roleName }: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        await this.server.apiClient.deleteCustomDbRole({ params: { path: { groupId: projectId, roleName } } }, request);

        return {
            content: [{ type: "text", text: `Custom role "${roleName}" deleted from project ${projectId}.` }],
            structuredContent: { projectId, roleName, deleted: true },
        };
    }

    protected getConfirmationMessage({ projectId, roleName }: ToolArgs<ReturnType<typeof this.argsShape>>): string {
        return (
            `You are about to delete custom database role ${escapeMarkdown(roleName)} from Atlas project \`${projectId}\`. ` +
            "Atlas rejects the deletion while any database user is still assigned this role, or if a custom role inheriting it would be left without privileges." +
            "\n\n**Do you confirm the execution of the action?**"
        );
    }
}
