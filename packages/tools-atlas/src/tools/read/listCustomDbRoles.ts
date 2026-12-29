import { z } from "zod";
import { AtlasToolBase } from "../../atlasTool.js";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { formatUntrustedData } from "@mongodb-js/mcp-core";
import { AtlasArgs } from "../../args.js";
import { CustomRoleOutputSchema, fromAtlasActions } from "../../helpers/customDbRoles.js";

export const ListCustomDbRolesArgs = {
    projectId: AtlasArgs.projectId().describe("Atlas project ID"),
};

const ListCustomDbRolesOutputSchema = {
    projectId: z.string(),
    roles: z.array(CustomRoleOutputSchema),
    totalCount: z.number(),
};

export class ListCustomDbRolesTool extends AtlasToolBase {
    static toolName = "atlas-list-custom-db-roles";
    public description = "List the custom database roles of a MongoDB Atlas project";
    public static operationType: OperationType = "read";
    public argsShape(): typeof ListCustomDbRolesArgs {
        return ListCustomDbRolesArgs;
    }
    public override outputSchema(): typeof ListCustomDbRolesOutputSchema {
        return ListCustomDbRolesOutputSchema;
    }

    protected async execute(
        { projectId }: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const data = await this.server.apiClient.listCustomDbRoles(
            { params: { path: { groupId: projectId } } },
            request
        );

        if (!data?.length) {
            return {
                content: [{ type: "text", text: `No custom database roles found in project ${projectId}.` }],
                structuredContent: { projectId, roles: [], totalCount: 0 },
            };
        }

        const roles = data.map((role) => ({
            roleName: role.roleName,
            privileges: fromAtlasActions(role.actions),
            inheritedRoles: (role.inheritedRoles ?? []).map(({ role, db }) => ({ role, db })),
        }));

        return {
            content: formatUntrustedData(
                this.server.config,
                `Found ${roles.length} custom database roles in project ${projectId}`,
                JSON.stringify(roles)
            ),
            structuredContent: { projectId, roles, totalCount: roles.length },
        };
    }
}
