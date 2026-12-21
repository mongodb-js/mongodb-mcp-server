import { z } from "zod";
import type { InputRequiredResult, ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import { ConfirmationDeclinedError, Elicitation } from "@mongodb-js/mcp-core";
import type { ElicitRequestSchema, OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { AtlasToolBase } from "../../atlasTool.js";
import type { CloudDatabaseUser, DatabaseUserRole } from "@mongodb-js/mcp-atlas-api-client";
import { escapeMarkdown } from "../../helpers/escapeMarkdown.js";
import { ensureCurrentIpInAccessList, getAccessListNote } from "../../helpers/accessListUtils.js";
import { ALPHANUMERIC_DASH_UNDERSCORE_REGEX, AtlasArgs, CommonArgs } from "../../args.js";
import { BUILT_IN_DB_USER_ROLES } from "../../helpers/roles.js";
import { generateSecurePassword } from "../../helpers/generatePassword.js";

export const CreateDBUserArgs = {
    projectId: AtlasArgs.projectId().describe("Atlas project ID"),
    username: AtlasArgs.username().describe("Username for the new user"),
    // Models will generate overly simplistic passwords like SecurePassword123 or
    // AtlasPassword123, which are easily guessable and exploitable. We're instructing
    // the model not to try and generate anything and instead leave the field unset.
    password: AtlasArgs.password()
        .optional()
        .describe(
            "Password for the new user. IMPORTANT: If the user hasn't supplied an explicit password, leave it unset and under no circumstances try to generate a random one. When it is left unset, the server asks the user for it in a secure prompt; clients that cannot do that get a generated password that must be changed."
        ),
    roles: z
        .array(
            z.object({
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
                    .describe("Role name"),
                databaseName: CommonArgs.asciiOnlyString().describe("Database name").default("admin"),
                collectionName: CommonArgs.asciiOnlyString().describe("Collection name").optional(),
            })
        )
        .describe("Roles for the new user"),
    clusters: z
        .array(AtlasArgs.clusterName())
        .describe("Clusters to assign the user to, leave empty for access to all clusters")
        .optional(),
};

const CreateDBUserOutputSchema = {
    username: z.string(),
};

export class CreateDBUserTool extends AtlasToolBase {
    static toolName = "atlas-create-db-user";
    public description = "Create an MongoDB Atlas database user";
    static operationType: OperationType = "create";

    /** The identifier the answers to the tool's form arrive under in `inputResponses`. */
    static readonly ELICIT_INPUT_KEY = "createDbUser";

    public argsShape(): typeof CreateDBUserArgs {
        return CreateDBUserArgs;
    }
    public override outputSchema(): typeof CreateDBUserOutputSchema {
        return CreateDBUserOutputSchema;
    }

    /**
     * The generic confirmation round in {@link ToolBase.invoke} is not used by this tool: it asks
     * the user for the confirmation and the password in a single form instead. A retry carries
     * only the latest round's answers, so a separate confirmation round would lose its answer
     * when the password is asked for in the next round.
     */
    public override requiresConfirmation(): boolean {
        return false;
    }

    protected async execute(
        { projectId, username, password, roles, clusters }: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>> | InputRequiredResult> {
        // A password the caller supplied is the caller's own secret and is never echoed back.
        //
        // When none is supplied the server does not generate one: a tool result travels into client
        // logs, conversation history and monitoring surfaces, so a generated password returned inline
        // spreads a live credential to every one of them (SECBUG-4951). The password is asked of the
        // user instead, so it travels user -> client -> server and never enters the model's context.
        // Clients that cannot elicit a password are the exception: they get a generated password with
        // an explicit instruction to change it, since refusing to create the user is not useful.
        const needsPassword = password === undefined;
        const needsConfirmation = this.server.config.confirmationRequiredTools.includes(this.name);
        const supportsElicitation = this.server.elicitation.supportsElicitation(request);
        let generatedPasswordFallback = false;

        if (needsPassword && !supportsElicitation) {
            password = await generateSecurePassword();
            generatedPasswordFallback = true;
        }

        let effectivePassword = password;
        if (supportsElicitation && (needsPassword || needsConfirmation)) {
            const elicited = this.server.elicitation.readInput(
                request.inputResponses,
                CreateDBUserTool.ELICIT_INPUT_KEY
            );
            if (elicited === undefined) {
                // First round: ask the user to confirm and to provide the password.
                return this.server.elicitation.inputRequired({
                    key: CreateDBUserTool.ELICIT_INPUT_KEY,
                    message: this.getConfirmationMessage({
                        projectId,
                        username,
                        password,
                        roles,
                        clusters,
                    }),
                    schema: CreateDBUserTool.buildFormSchema({ needsPassword, needsConfirmation }),
                });
            }
            if (!elicited.accepted) {
                throw new ConfirmationDeclinedError(
                    "The database user was not created because the user declined to confirm the action."
                );
            }
            if (needsConfirmation && elicited.fields.confirmation !== "Yes") {
                throw new ConfirmationDeclinedError(
                    "The database user was not created because the user did not confirm the action."
                );
            }
            if (needsPassword) {
                effectivePassword = elicited.fields.password;
                if (!effectivePassword) {
                    // The form marks the password as required, so an accepted answer without one is
                    // an incomplete answer rather than a password. Fail with an actionable message
                    // instead of asking again: an unanswered field would otherwise loop.
                    throw new Error(
                        "No password was provided for the database user, so it was not created. " +
                            "Ask the user to provide a password, or use a client that supports elicitation."
                    );
                }
                const parsed = AtlasArgs.password().safeParse(effectivePassword);
                if (!parsed.success) {
                    throw new Error(
                        `The password provided for the database user is not valid: ${parsed.error.issues[0]?.message ?? "invalid password"}.`
                    );
                }
            }
        }

        const ipAccessListResult = await ensureCurrentIpInAccessList({
            apiClient: this.server.apiClient,
            projectId,
            context: request,
        });

        const input = {
            groupId: projectId,
            awsIAMType: "NONE",
            databaseName: "admin",
            ldapAuthType: "NONE",
            oidcAuthType: "NONE",
            x509Type: "NONE",
            username,
            password: effectivePassword,
            roles: roles as unknown as DatabaseUserRole[],
            scopes: clusters?.length
                ? clusters.map((cluster) => ({
                      type: "CLUSTER",
                      name: cluster,
                  }))
                : undefined,
        } as CloudDatabaseUser;

        await this.server.apiClient.createDatabaseUser(
            {
                params: {
                    path: {
                        groupId: projectId,
                    },
                },
                body: input,
            },
            request
        );

        const ipAccessListNote = getAccessListNote(ipAccessListResult);

        return {
            content: [
                {
                    type: "text",
                    text: `User "${username}" created successfully${generatedPasswordFallback ? ` with password: \`${effectivePassword}\`` : ""}.`,
                },
                ...(generatedPasswordFallback
                    ? [
                          {
                              type: "text" as const,
                              text: "IMPORTANT: This password was generated by the server and included in this tool result because the client cannot collect a password securely. It may have been stored in conversation history and client logs. Change this database user's password in Atlas as soon as possible.",
                          },
                      ]
                    : []),
                ...(ipAccessListNote ? [{ type: "text" as const, text: ipAccessListNote }] : []),
            ],
            structuredContent: {
                username,
            },
        };
    }

    /**
     * The schema of the form the user answers: the confirmation and, when the caller did not
     * supply one, the password. The password is a plain string field - the form is shown to the
     * user, and its answer never reaches the model.
     */
    private static buildFormSchema({
        needsPassword,
        needsConfirmation,
    }: {
        needsPassword: boolean;
        needsConfirmation: boolean;
    }): ElicitRequestSchema {
        const properties: Record<string, { type: "string"; title: string; description: string; enum?: string[] }> = {};
        if (needsConfirmation) {
            properties.confirmation = Elicitation.CONFIRMATION_SCHEMA.properties.confirmation;
        }
        if (needsPassword) {
            properties.password = {
                type: "string",
                title: "Password",
                description: "Password for the new database user",
            };
        }
        return {
            type: "object" as const,
            properties,
            required: Object.keys(properties),
        };
    }

    protected getConfirmationMessage({
        projectId,
        username,
        password,
        roles,
        clusters,
    }: ToolArgs<ReturnType<typeof this.argsShape>>): string {
        return (
            `You are about to create a database user in Atlas project \`${projectId}\`:\n\n` +
            `**Username**: \`${username}\`\n\n` +
            `**Password**: ${password ? "(User-provided password)" : "(Enter it in the form below)"}\n\n` +
            `**Roles**: ${roles
                .map((role) => {
                    const target = role.collectionName
                        ? `${escapeMarkdown(role.databaseName)}.${escapeMarkdown(role.collectionName)}`
                        : escapeMarkdown(role.databaseName);
                    return `${escapeMarkdown(role.roleName)} on ${target}`;
                })
                .join(", ")}\n\n` +
            `**Cluster Access**: ${clusters?.length ? clusters.join(", ") : "All clusters in the project"}\n\n` +
            "This will create a new database user with the specified permissions. " +
            "**Do you confirm the execution of the action?**"
        );
    }
}
