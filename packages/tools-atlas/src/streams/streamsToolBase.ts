import { z } from "zod";
import { AtlasToolBase } from "../atlasTool.js";
import { Keychain, type ToolArgs } from "@mongodb-js/mcp-core";
import type { CallToolResult } from "@mongodb-js/mcp-types";
import { ApiClientError } from "@mongodb-js/mcp-atlas-api-client";
import type { StreamsToolMetadata } from "@mongodb-js/mcp-types";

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

                // Atlas rejects $source and window-interval changes with this
                // 400; the generic hint below would send the agent nowhere,
                // so check for it first.
                if (msg.includes("resumeFromCheckpoint")) {
                    return {
                        content: [
                            {
                                type: "text",
                                text:
                                    `Bad Request: ${msg}\n\n` +
                                    `Atlas rejects changes to a processor's $source stage or window interval unless the modify sends resumeFromCheckpoint: false. ` +
                                    `If the user agrees to lose accumulated window state, retry with \`atlas-streams-manage\` action 'modify-processor' and resumeFromCheckpoint=false.`,
                            },
                        ],
                        isError: true,
                    };
                }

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
                            `1. Retry the modify or start with resumeFromCheckpoint=false after the user agrees to lose accumulated window state\n` +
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
