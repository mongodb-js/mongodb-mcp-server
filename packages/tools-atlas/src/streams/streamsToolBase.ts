import { z } from "zod";
import { AtlasToolBase } from "../atlasTool.js";
import { Keychain, ConfirmationDeclinedError, type ToolArgs, type InputRequiredResult } from "@mongodb-js/mcp-core";
import { ApiClientError } from "@mongodb-js/mcp-atlas-api-client";
import type { CallToolResult, ElicitRequestSchema, StreamsToolMetadata, ToolRequest } from "@mongodb-js/mcp-types";
import type { IAtlasConfig } from "../atlasTool.js";

/** The schema of one elicitable connection field. */
export interface FieldSchema {
    title: string;
    description: string;
}

export type MissingField = FieldSchema & { key: string };

type MissingFieldsParams = {
    connectionType: string;
    missingFields: MissingField[];
    additionalNote?: string;
    /** How the user should supply the values when elicitation is unavailable. */
    retryInstruction?: string;
};

export abstract class StreamsToolBase extends AtlasToolBase {
    private static readonly SECRET_ARGUMENT_KEYS = new Set([
        "password",
        "apikey",
        "accesstoken",
        "token",
        "clientsecret",
        "secret",
        "privatekey",
        "awssecretaccesskey",
        "oidcclientsecret",
        "sharedsecret",
    ]);

    protected static redactSubmittedSecrets(message: string, value: unknown): string {
        const secrets = new Set<string>();
        const collect = (item: unknown): void => {
            if (Array.isArray(item)) {
                item.forEach(collect);
                return;
            }
            if (item === null || typeof item !== "object") return;
            for (const [key, nested] of Object.entries(item as Record<string, unknown>)) {
                const normalizedKey = key.toLowerCase().replace(/[-_]/g, "");
                if (StreamsToolBase.SECRET_ARGUMENT_KEYS.has(normalizedKey) && typeof nested === "string" && nested) {
                    secrets.add(nested);
                    secrets.add(JSON.stringify(nested).slice(1, -1));
                } else if (normalizedKey === "headers" && nested !== null && typeof nested === "object") {
                    // HTTP header values of a connection config can be secrets
                    // (collected via `secretHeaders`); their names may be
                    // arbitrary, so redact every value and keep the names.
                    for (const headerValue of Object.values(nested as Record<string, unknown>)) {
                        if (typeof headerValue === "string" && headerValue) {
                            secrets.add(headerValue);
                            secrets.add(JSON.stringify(headerValue).slice(1, -1));
                        }
                    }
                } else {
                    collect(nested);
                }
            }
        };
        collect(value);
        if (secrets.size === 0) return message;
        const keychain = new Keychain(Object.fromEntries([...secrets].map((secret) => [secret, "password"])));
        return keychain.redact(message);
    }

    // --- Shared connection-field elicitation machinery ---

    /**
     * Identifier under which a `createConnection` elicitation's answers
     * arrive in `inputResponses` (multi-round-trip, protocol revision
     * 2026-07-28). One validator runs per connection type, so a single key
     * suffices.
     */
    protected static readonly ELICIT_INPUT_KEY = "connection-fields";

    /**
     * Attempts to collect all missing required fields via elicitation. If the
     * client supports it, shows a single form with every missing field. If not
     * (or the user declines), returns a structured response listing what's needed.
     */
    protected elicitOrReportMissing({
        connectionType,
        config,
        missingFields,
        request,
        applyFields,
        additionalNote,
        retryInstruction,
        inputKey = StreamsToolBase.ELICIT_INPUT_KEY,
        inputMessage,
    }: {
        connectionType: string;
        config: Record<string, unknown>;
        missingFields: MissingField[];
        request: ToolRequest<IAtlasConfig>;
        applyFields: (fields: Record<string, string>, config: Record<string, unknown>) => void;
        additionalNote?: string;
        retryInstruction?: string;
        inputKey?: string;
        inputMessage?: string;
    }): CallToolResult | InputRequiredResult | null {
        // Clients that do not declare elicitation support cannot answer
        // embedded requests: report the missing fields instead of eliciting.
        if (!this.server.elicitation.supportsElicitation(request)) {
            return StreamsToolBase.missingFieldsResponse({
                connectionType,
                missingFields,
                additionalNote,
                retryInstruction,
            });
        }

        const schema = StreamsToolBase.buildElicitationSchema(missingFields);

        // Re-entry: apply the answers from the previous `input_required` round
        // (if any) instead of eliciting again.
        const elicited = this.server.elicitation.readInput(request.inputResponses, inputKey);
        if (elicited !== undefined) {
            if (elicited.accepted) {
                applyFields(elicited.fields, config);

                // Re-check: did the user leave any fields empty in the form?
                const stillMissing = missingFields.filter((f) => !elicited.fields[f.key]);
                if (stillMissing.length > 0) {
                    return StreamsToolBase.missingFieldsResponse({
                        connectionType,
                        missingFields: stillMissing,
                        additionalNote,
                        retryInstruction,
                    });
                }
                return null;
            }

            throw new ConfirmationDeclinedError(
                StreamsToolBase.missingFieldsMessage({
                    connectionType,
                    missingFields,
                    additionalNote,
                    retryInstruction,
                })
            );
        }

        // First entry: ask for the missing fields.
        return this.server.elicitation.inputRequired({
            key: inputKey,
            message:
                inputMessage ?? `The following information is required to create the ${connectionType} connection.`,
            schema,
        });
    }

    protected static collectMissingFields(
        checks: { key: string; present: boolean; schema: FieldSchema }[]
    ): MissingField[] {
        return checks.filter((c) => !c.present).map((c) => ({ key: c.key, ...c.schema }));
    }

    protected static buildElicitationSchema(missingFields: MissingField[]): ElicitRequestSchema {
        const properties: Record<string, { type: "string"; title: string; description: string }> = {};
        for (const field of missingFields) {
            properties[field.key] = {
                type: "string" as const,
                title: field.title,
                description: field.description,
            };
        }
        return {
            type: "object" as const,
            properties,
            required: missingFields.map((f) => f.key),
        };
    }

    protected static missingFieldsMessage({
        connectionType,
        missingFields,
        additionalNote,
        retryInstruction,
    }: MissingFieldsParams): string {
        const list = missingFields.map((f) => `  - ${f.title}: ${f.description}`).join("\n");
        const note = additionalNote ? `\n\n${additionalNote}` : "";
        const retry = retryInstruction ?? "Please ask the user to provide these values and retry";
        return (
            `Cannot create ${connectionType} connection — the following required information is missing:\n${list}\n\n` +
            `${retry}.${note}`
        );
    }

    protected static missingFieldsResponse(params: MissingFieldsParams): CallToolResult {
        return {
            content: [
                {
                    type: "text",
                    text: StreamsToolBase.missingFieldsMessage(params),
                },
            ],
            isError: true,
        };
    }

    protected override handleError(
        error: unknown,
        args: ToolArgs<ReturnType<typeof this.argsShape>>
    ): Promise<CallToolResult> | CallToolResult {
        if (error instanceof Error) {
            const redactedMessage = StreamsToolBase.redactSubmittedSecrets(error.message, args);
            if (redactedMessage !== error.message) {
                error.message = redactedMessage;
            }
        }
        if (error instanceof ApiClientError) {
            const statusCode = error.response.status;

            if (statusCode === 404) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `Resource not found: ${error.message}\n\nUse \`atlas-streams-discover\` to list available workspaces, connections, and processors.`,
                        },
                    ],
                    isError: true,
                };
            }

            if (statusCode === 403 && error.message.includes("active") && error.message.includes("processor")) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `Received a Forbidden API Error: ${error.message}\n\nThis may be because the workspace has active processors. Stop all processors first with \`atlas-streams-manage\` action 'stop-processor', then retry deletion.`,
                        },
                    ],
                    isError: true,
                };
            }

            if (statusCode === 400) {
                const msg = error.message;
                let hint =
                    "This usually indicates invalid configuration or pipeline syntax. Check the request parameters and try again.";

                if (msg.includes("IDLUnknownField") && msg.includes("topic") && msg.includes("AtlasCollection")) {
                    hint =
                        "The 'topic' field is not valid inside $merge. Use $emit (not $merge) to write to Kafka: {$emit: {connectionName, topic}}.";
                } else if (msg.includes("IDLUnknownField") && msg.includes("schemaRegistryName")) {
                    hint =
                        "Use schemaRegistry: {connectionName, valueSchema: {type: 'avro', schema: {<avro-def>}}} instead of schemaRegistryName.";
                } else if (msg.includes("IDLFailedToParse") && msg.includes("valueSchema") && msg.includes("missing")) {
                    hint =
                        "schemaRegistry.valueSchema is required. Include: {type: 'avro', schema: {<avro-schema-definition>}, options: {autoRegisterSchemas: true}}.";
                } else if (msg.includes("BadValue") && msg.includes("Enumeration") && msg.includes("type")) {
                    hint = "Schema type values are case-sensitive. Use lowercase 'avro' (not 'AVRO' or 'Avro').";
                } else if (msg.includes("IDLUnknownField") && msg.includes("MergeOperatorSpec")) {
                    hint =
                        "Invalid field in $merge stage. $merge writes to Atlas clusters: {$merge: {into: {connectionName, db, coll}}}. For Kafka/external sinks, use $emit instead.";
                }

                return {
                    content: [
                        {
                            type: "text",
                            text: `Bad Request: ${msg}\n\n${hint}`,
                        },
                    ],
                    isError: true,
                };
            }

            if (statusCode === 409) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `Conflict: ${error.message}\n\nThe resource may already exist or be in a state that prevents this operation. Use \`atlas-streams-discover\` to check current state.`,
                        },
                    ],
                    isError: true,
                };
            }
        }

        if (error instanceof Error && error.message.includes("resumeFromCheckpoint")) {
            return {
                content: [
                    {
                        type: "text",
                        text:
                            `Checkpoint conflict: ${error.message}\n\n` +
                            `This typically occurs when a window stage interval was changed. Options:\n` +
                            `1. Restart with resumeFromCheckpoint=false (drops accumulated window state)\n` +
                            `2. Delete and recreate the processor if option 1 doesn't work`,
                    },
                ],
                isError: true,
            };
        }

        if (
            error instanceof Error &&
            (error.message.includes("SASL") || error.message.includes("authentication failed"))
        ) {
            return {
                content: [
                    {
                        type: "text",
                        text:
                            `Authentication failure: ${error.message}\n\n` +
                            `Check your Kafka connection credentials. Common issues:\n` +
                            `- Password may have a prefix (e.g. 'cflt/') that must be included\n` +
                            `- Mechanism mismatch (PLAIN vs SCRAM-256 vs SCRAM-512)\n` +
                            `Use \`atlas-streams-discover\` with action 'diagnose-processor' to see detailed error logs.`,
                    },
                ],
                isError: true,
            };
        }

        if (error instanceof Error && error.message.includes("INVALID_STATE")) {
            return {
                content: [
                    {
                        type: "text",
                        text: `Invalid state transition: ${error.message}\n\nUse \`atlas-streams-discover\` with action 'inspect-processor' to check the current processor state before retrying.`,
                    },
                ],
                isError: true,
            };
        }

        return super.handleError(error, args);
    }

    protected static extractConnectionNames(obj: unknown): Set<string> {
        const names = new Set<string>();
        if (Array.isArray(obj)) {
            for (const item of obj) {
                for (const name of StreamsToolBase.extractConnectionNames(item)) {
                    names.add(name);
                }
            }
        } else if (obj !== null && typeof obj === "object") {
            const record = obj as Record<string, unknown>;
            for (const key in record) {
                if (Object.prototype.hasOwnProperty.call(record, key)) {
                    const value = record[key];
                    if (key === "connectionName" && typeof value === "string") {
                        names.add(value);
                    } else {
                        for (const name of StreamsToolBase.extractConnectionNames(value)) {
                            names.add(name);
                        }
                    }
                }
            }
        }
        return names;
    }

    protected override async resolveTelemetryMetadata(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        { result }: { result: CallToolResult }
    ): Promise<StreamsToolMetadata> {
        const baseMetadata = await super.resolveTelemetryMetadata(args, { result });
        const metadata: StreamsToolMetadata = { ...baseMetadata };

        const argsShape = z.object(this.argsShape());
        const parsedResult = argsShape.safeParse(args);
        if (!parsedResult.success) {
            return metadata;
        }

        const data = parsedResult.data;

        if ("action" in data && typeof data.action === "string") {
            metadata.action = data.action;
        }
        if ("resource" in data && typeof data.resource === "string") {
            metadata.resource = data.resource;
        }

        return metadata;
    }
}
