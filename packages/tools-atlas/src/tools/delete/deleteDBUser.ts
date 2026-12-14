import { z } from "zod";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { CallToolResult, OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { AtlasToolBase } from "../../atlasTool.js";
import { AtlasArgs } from "../../args.js";
import { AuthDatabaseArg, addAuthDatabaseHint } from "../../helpers/roles.js";
import { escapeMarkdown } from "../../helpers/escapeMarkdown.js";

export const DeleteDBUserArgs = {
    projectId: AtlasArgs.projectId().describe("Atlas project ID"),
    username: AtlasArgs.existingUsername(),
    authDatabase: AuthDatabaseArg,
};

const DeleteDBUserOutputSchema = {
    projectId: z.string(),
    authDatabase: z.string(),
    username: z.string(),
    deleted: z.literal(true),
};

export class DeleteDBUserTool extends AtlasToolBase {
    static toolName = "atlas-delete-db-user";
    public description = "Delete a MongoDB Atlas database user. Applications using it lose access immediately.";
    static operationType: OperationType = "delete";
    public argsShape(): typeof DeleteDBUserArgs {
        return DeleteDBUserArgs;
    }
    public override outputSchema(): typeof DeleteDBUserOutputSchema {
        return DeleteDBUserOutputSchema;
    }

    protected override async handleError(
        error: unknown,
        args: ToolArgs<ReturnType<typeof this.argsShape>>
    ): Promise<CallToolResult> {
        return addAuthDatabaseHint(error, await super.handleError(error, args));
    }

    protected async execute(
        { projectId, username, authDatabase }: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        await this.server.apiClient.deleteDatabaseUser(
            { params: { path: { groupId: projectId, databaseName: authDatabase, username } } },
            request
        );

        return {
            content: [{ type: "text", text: `User "${username}" deleted from project ${projectId}.` }],
            structuredContent: { projectId, authDatabase, username, deleted: true },
        };
    }

    protected getConfirmationMessage({
        projectId,
        username,
        authDatabase,
    }: ToolArgs<ReturnType<typeof this.argsShape>>): string {
        return (
            `You are about to delete a database user from Atlas project \`${projectId}\`:\n\n` +
            `**Username**: ${escapeMarkdown(username)}\n\n` +
            `**Authentication database**: \`${authDatabase}\`\n\n` +
            "This is irreversible, and any application connected as this user will lose access immediately. " +
            "**Do you confirm the execution of the action?**"
        );
    }
}
