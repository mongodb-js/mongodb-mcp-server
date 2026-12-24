import { z } from "zod";
import { StreamsToolBase } from "../../streams/streamsToolBase.js";
import type { IAtlasConfig } from "../../atlasTool.js";
import type {
    CallToolResult,
    OperationType,
    ToolExecutionContext,
    ToolRequest,
    ElicitRequestSchema,
} from "@mongodb-js/mcp-types";
import type { ToolArgs, InputRequiredResult } from "@mongodb-js/mcp-core";
import { ConfirmationDeclinedError } from "@mongodb-js/mcp-core";
import { AtlasArgs } from "../../args.js";
import {
    ConnectionConfig,
    DATA_CATALOG_CONFIG,
    DataCatalogProvider,
    dataCatalogUrlValidationError,
    PrivateLinkConfig,
    StreamsArgs,
    StreamsAutoscaling,
    StreamsConnectionConfig,
    StreamsPrivateLinkAccessType,
    StreamsPipeline,
    StreamsTier,
    lowercaseAzureStorageAccountName,
    tierExceeds,
} from "../../streams/streamsArgs.js";
import { StreamsInvalidArgumentError } from "../../streams/errors.js";

const BuildResource = z.enum(["workspace", "connection", "processor", "privatelink"]);

/** Vendors whose connections read PrivateLink settings from publicPrivateNetworking. */
const PUBLIC_PRIVATE_NETWORKING_VENDORS = new Set(["PUBSUB", "AZURE_BLOB_STORAGE", "LAMBDA"]);

/** Fields required by the API for an AZURE_BLOB_STORAGE PrivateLink endpoint. */
const AZURE_BLOB_STORAGE_REQUIRED_FIELDS = ["region", "serviceEndpointId", "dnsDomain"] as const;

/** System variables that are not available in streaming requests. */
const UNSUPPORTED_STREAM_VARIABLES = ["$$NOW", "$$CURRENT"] as const;

const ConnectionType = z.enum([
    "Kafka",
    "Cluster",
    "S3",
    "Https",
    "AWSKinesisDataStreams",
    "AWSLambda",
    "SchemaRegistry",
    "GCPPubSub",
    "AzureBlobStorage",
    "Sample",
    "DataCatalog",
]);

interface FieldSchema {
    title: string;
    description: string;
    /** True for credentials the agent must never collect from the user in chat. */
    secret?: boolean;
    /** Fixed choices; the client renders these as a picker instead of free text. */
    enum?: readonly string[];
}

const asString = (value: unknown): string => (typeof value === "string" ? value : "");

type MissingField = FieldSchema & { key: string; default?: string };

type MissingFieldsParams = {
    connectionType: string;
    missingFields: MissingField[];
    additionalNote?: string;
};

const KAFKA_FIELDS = {
    bootstrapServers: {
        title: "Bootstrap Servers",
        description: "Comma-separated broker addresses (e.g. 'broker1:9092,broker2:9092')",
    },
    mechanism: {
        title: "Authentication Mechanism",
        description: "SASL mechanism: 'PLAIN', 'SCRAM-256', 'SCRAM-512', 'OAUTHBEARER', or 'AWS_MSK_IAM'",
    },
    roleArn: {
        title: "AWS IAM Role ARN",
        description:
            "IAM role ARN registered in this Atlas project via Cloud Provider Access. Required for AWS_MSK_IAM authentication.",
    },
    username: {
        title: "Username",
        description: "SASL username for Kafka authentication",
    },
    password: {
        title: "Password",
        secret: true,
        description: "SASL password for Kafka authentication",
    },
    protocol: {
        title: "Security Protocol",
        description: "Security protocol: 'SASL_SSL', 'SASL_PLAINTEXT', or 'SSL'",
    },
} as const satisfies Record<string, FieldSchema>;

// The only built-in roles Streams authorizes for Cluster connections'
// dbRoleToExecute; the backend's access validator rejects every other
// built-in role regardless of the caller's privileges.
const STREAMS_BUILTIN_CLUSTER_ROLES = ["atlasAdmin", "readAnyDatabase", "readWriteAnyDatabase"] as const;

// The picker value that means "the user wants a CUSTOM role": choosing it
// asks a second round for the role name.
const STREAMS_CLUSTER_CUSTOM_SENTINEL = "CUSTOM";

const CLUSTER_FIELDS = {
    clusterName: {
        title: "Cluster Name",
        description: "Name of an Atlas cluster in this project (use `atlas-list-clusters` to see available clusters)",
    },
    dbRole: {
        title: "Database Role",
        description: "Built-in role to execute with, or pick CUSTOM to enter a custom role name.",
        enum: [...STREAMS_BUILTIN_CLUSTER_ROLES, STREAMS_CLUSTER_CUSTOM_SENTINEL],
    },
    dbRoleCustom: {
        title: "Database Role",
        description: "Custom role name to execute with (must exist in this Atlas project; applied as type CUSTOM).",
    },
} as const satisfies Record<string, FieldSchema>;

const AWS_FIELDS = {
    roleArn: {
        title: "AWS IAM Role ARN",
        description:
            "IAM role ARN registered in this Atlas project via Cloud Provider Access " +
            "(e.g. 'arn:aws:iam::123456789:role/my-role'). " +
            "Ask the user for this value — it can be found in: Atlas UI → Project Settings → Cloud Provider Access.",
    },
    connectionId: {
        title: "PrivateLink Connection ID",
        description:
            "24-character hex ID of an AWS Lambda PrivateLink endpoint in this project. " +
            "Use `atlas-streams-discover` with action 'get-networking' to list endpoints.",
    },
} as const satisfies Record<string, FieldSchema>;

const SCHEMA_REGISTRY_FIELDS = {
    schemaRegistryUrl: {
        title: "Schema Registry URL",
        description: "Schema Registry endpoint URL (e.g. 'https://schema-registry.example.com')",
    },
    username: {
        title: "Username",
        description: "Username for Schema Registry authentication",
    },
    password: {
        title: "Password",
        secret: true,
        description: "Password for Schema Registry authentication",
    },
} as const satisfies Record<string, FieldSchema>;

const DATA_CATALOG_FIELDS = {
    catalogUrl: {
        title: "Catalog URL",
        description:
            "HTTPS base URL only, without a REST path. Databricks: *.cloud.databricks.com or *.azuredatabricks.net. Snowflake: *.snowflakecomputing.com.",
    },
    clientId: {
        title: "Databricks Client ID",
        description: "OAuth client ID of the Databricks service principal.",
    },
    clientSecret: {
        title: "Databricks Client Secret",
        secret: true,
        description: "Sensitive OAuth client secret. It is never returned by Atlas.",
    },
    account: {
        title: "Snowflake Account",
        description: "Snowflake account identifier.",
    },
    user: {
        title: "Snowflake User",
        description: "Snowflake service user.",
    },
    role: {
        title: "Snowflake Role",
        description: "Snowflake role used for Iceberg catalog access.",
    },
    privateKey: {
        title: "Snowflake Private Key",
        secret: true,
        description: "Sensitive unencrypted PKCS#8 PEM private key. It is never returned by Atlas.",
    },
} as const satisfies Record<string, FieldSchema>;

const HTTPS_FIELDS = {
    url: {
        title: "Endpoint URL",
        description: "HTTPS endpoint URL (e.g. 'https://api.example.com/webhook')",
    },
} as const satisfies Record<string, FieldSchema>;

const AZURE_FIELDS = {
    servicePrincipalId: {
        title: "Azure Service Principal ID",
        description:
            "Unique ID of the Azure service principal that has access to the storage account. " +
            "Find it in Atlas UI → Project Settings → Integrations → Azure Service Principal Access.",
    },
    storageAccountName: {
        title: "Azure Storage Account Name",
        description: "Name of the Azure storage account to connect to (3-24 lowercase letters and numbers only).",
    },
    connectionId: {
        title: "PrivateLink Connection ID",
        description:
            "24-character hex ID of an AZURE_BLOB_STORAGE PrivateLink endpoint in this project. " +
            "Use `atlas-streams-discover` with action 'get-networking' to list endpoints.",
    },
} as const satisfies Record<string, FieldSchema>;

const GCP_FIELDS = {
    serviceAccountId: {
        title: "GCP Service Account Email",
        description:
            "Email address of the GCP service account Atlas uses to access Pub/Sub. " +
            "Find it in Atlas UI → Project Settings → Cloud Provider Access (GCP).",
    },
    connectionId: {
        title: "PrivateLink Connection ID",
        description:
            "24-character hex ID of a GCP PUBSUB PrivateLink endpoint in this project. " +
            "Use `atlas-streams-discover` with action 'get-networking' to list endpoints.",
    },
} as const satisfies Record<string, FieldSchema>;

const BuildOutputSchema = {
    resource: BuildResource.describe("Which build step completed"),
    privateLinkId: z.string().optional().describe("ID of the PrivateLink endpoint created by this step."),
};

const StreamsBuildArgsShape = {
    projectId: AtlasArgs.projectId().describe(
        "Atlas project ID. Use atlas-list-projects to find project IDs if not available."
    ),
    resource: BuildResource.describe(
        "What to create. Start with 'workspace', then 'connection', then 'processor'. " +
            "Use 'privatelink' only if connections need private networking."
    ),
    workspaceName: StreamsArgs.workspaceName()
        .optional()
        .describe(
            "Workspace name. Required for workspace, connection, and processor resources. " +
                "Not required for privatelink (which is project-level). " +
                "For 'workspace': the name to create. For others: the existing workspace to add to. " +
                "Use `atlas-streams-discover` with action 'list-workspaces' to see existing workspaces."
        ),

    // Workspace fields
    cloudProvider: AtlasArgs.cloudProvider().optional().describe("Cloud provider. Required when resource='workspace'."),
    region: AtlasArgs.region()
        .optional()
        .describe(
            "Cloud region. Required when resource='workspace'. " +
                "Use Atlas region names: AWS examples: 'VIRGINIA_USA', 'OREGON_USA', 'DUBLIN_IRL'. " +
                "Azure examples: 'eastus2', 'westeurope'. GCP examples: 'US_CENTRAL1', 'EUROPE_WEST1'."
        ),
    tier: StreamsTier.optional().describe("Processing tier. Default: SP10. Only for resource='workspace'."),
    maxTierSize: StreamsTier.optional().describe(
        "Workspace maximum tier (the cap for processor tier overrides). Only for resource='workspace'. " +
            "Omit for no cap; tier must be less than or equal to maxTierSize."
    ),
    includeSampleData: z
        .boolean()
        .optional()
        .describe(
            "Include the sample_stream_solar connection for testing. Default: true. Only for resource='workspace'."
        ),

    // Connection fields
    connectionName: StreamsArgs.connectionName()
        .optional()
        .describe("Connection name. Required when resource='connection'."),
    connectionType: ConnectionType.optional().describe(
        "Connection type. Required when resource='connection'. " +
            "Kafka: needs bootstrapServers, authentication, and security config. Use authentication.mechanism='AWS_MSK_IAM' with authentication.aws.roleArn for MSK IAM authentication. " +
            "Cluster: needs clusterName and dbRoleToExecute. " +
            "S3: needs aws.roleArn (must be registered via Atlas Cloud Provider Access). " +
            "Https: needs url. " +
            "AWSKinesisDataStreams: needs aws.roleArn (must be registered via Atlas Cloud Provider Access). " +
            "AWSLambda: needs aws.roleArn (must be registered via Atlas Cloud Provider Access). " +
            "SchemaRegistry: needs provider, schemaRegistryUrls, and authentication config. " +
            "DataCatalog: needs catalogProvider, catalogUrl, and exactly one provider config: databricks.authentication (clientId, clientSecret) or snowflake.authentication (account, user, role, privateKey). Never include token credentials or use private token endpoints. " +
            "GCPPubSub: needs gcp.serviceAccountId (registered via Atlas Cloud Provider Access). " +
            "AzureBlobStorage: needs azure.servicePrincipalId and azure.storageAccountName (servicePrincipalId registered via Atlas Cloud Provider Access)." +
            "Sample: provides sample data for testing (no config needed)."
    ),
    connectionConfig: StreamsConnectionConfig.optional().describe(
        "Type-specific connection configuration. Only for resource='connection'. " +
            "Omit entirely for connectionType='Sample' (no config needed). " +
            "You may pass a partial config — the tool uses elicitation to collect missing required fields directly from the user. For DataCatalog credentials, supply only the selected provider's authentication fields; secrets are never included in tool output."
    ),

    // Processor fields
    processorName: StreamsArgs.processorName()
        .optional()
        .describe("Processor name. Required when resource='processor'."),
    pipeline: StreamsPipeline.optional().describe(
        "Pipeline stages for the stream processor. Required when resource='processor'. " +
            "Must start with a $source stage and end with a sink stage ($merge, $emit, $iceberg, $https, or $externalFunction). " +
            "Use $merge to write to Atlas cluster collections: {$merge: {into: {connectionName, db, coll}}}. " +
            "Use $iceberg to write to Apache Iceberg tables on an S3 connection (must be the last stage): {$iceberg: {connectionName, bucket, databaseName, tableName, path}}. " +
            "The storage connectionName is the S3 connection. Optional built-in catalogs are {$iceberg: {catalog: {type: 'hadoop'}}} or {type: 'glue'} (Glue is S3-only). For DataCatalog connections, Unity uses catalog: {type: 'unity', connectionName: '<DataCatalog connection name>', warehouse: '<Unity catalog name>'}; Horizon uses {type: 'horizon', connectionName: '<DataCatalog connection name>', warehouse: '<Snowflake database>'}. Keep Hadoop/Glue as type-only catalogs. " +
            "path is required and must not end with '/'. Requires tier SP10 or higher. On non-AWS workspaces also specify region. " +
            "Use $emit to write to Kafka, Kinesis, S3, Azure Blob Storage, or GCP Pub/Sub sinks. Kafka: {$emit: {connectionName, topic}}. " +
            "Kinesis: {$emit: {connectionName, stream, partitionKey}}. " +
            "S3: {$emit: {connectionName, bucket, path, config: {outputFormat: 'basicJson'|'canonicalJson'|'relaxedJson', compression: 'none'|'gzip'|'snappy'}}}. " +
            "Azure Blob Storage: {$emit: {connectionName, container, path, config: {outputFormat: 'basicJson'|'canonicalJson'|'relaxedJson', compression: 'none'|'gzip'|'snappy'}}}. " +
            "GCP Pub/Sub: {$emit: {connectionName, topic, projectId, region}}. " +
            "Kafka/Kinesis/S3/Azure Blob $emit accept config.outputFormat; S3/Azure Blob also accept config.compression. " +
            "S3 uses path (not prefix); there is no top-level format field. " +
            "$emit does not work with Https connections — use $https instead. " +
            "Use $throttle to rate-limit the pipeline: {$throttle: {messagesPerSec: <int>, bytesPerSec: <int>}} — at least one of the two limits is required and each must be a positive integer. " +
            "$throttle can appear anywhere after $source in the main pipeline (it cannot be nested inside another stage), and you may use multiple $throttle stages. " +
            "Use $throttle when a downstream system enforces rate limits; a limit below the source's sustained rate makes the processor fall behind and lag grow. " +
            "Use $https to POST data to an Https connection: {$https: {connectionName}}. " +
            "Use $externalFunction for Lambda: {$externalFunction: {connectionName, functionName, execution: 'async', as: 'result'}}. Lambda does NOT use $emit — use $externalFunction with execution='async' as a sink stage or execution='sync' for mid-pipeline enrichment. " +
            "By default $https.onError is 'dlq', which requires a DLQ (see dlq parameter). Set {$https: {connectionName, onError: 'ignore'}} to skip DLQ. " +
            "For Kafka $emit with Schema Registry: {$emit: {connectionName, topic, schemaRegistry: {connectionName: '<sr-connection>', valueSchema: {type: 'avro', schema: {<avro-schema>}, options: {subjectNameStrategy: 'TopicNameStrategy', autoRegisterSchemas: true}}}}}. " +
            "Note: valueSchema.type must be lowercase 'avro'. valueSchema.schema (Avro schema definition) is always required even with autoRegisterSchemas. " +
            "Kafka/Kinesis $source must include a 'topic'/'stream' field. Cluster $source must include db and coll: {$source: {connectionName, db, coll}}. " +
            "$$NOW and $$CURRENT are not available in streaming request. " +
            "Connections referenced in $source/$merge/$emit/$iceberg/$https/$externalFunction must already exist in the workspace."
    ),
    dlq: z
        .object({
            connectionName: z.string().describe("Atlas connection name for DLQ output"),
            db: z.string().describe("Database name for DLQ collection"),
            coll: z.string().describe("Collection name for DLQ documents"),
        })
        .optional()
        .describe(
            "Dead letter queue configuration. Only for resource='processor'. " +
                "Only include when the user explicitly requests a DLQ, or when the pipeline uses $https with default onError='dlq'. " +
                "The DLQ connection must already exist in the workspace."
        ),
    processorTier: StreamsTier.optional().describe(
        "Baseline processing tier. Only for resource='processor'. Defaults to the workspace tier when omitted. " +
            "If deployment fails with a tier error, the error names the minimum required tier — redeploy with processorTier set to that tier or higher."
    ),
    autoscaling: StreamsAutoscaling.optional().describe(
        "Autoscaling configuration. Only for resource='processor'. " +
            "Set enabled=true to enable it; omitted means disabled at creation. " +
            "minTier and maxTier default to workspace bounds when enabled."
    ),
    autoStart: z
        .boolean()
        .optional()
        .describe(
            "Start the processor immediately after creation. Default: false. Only for resource='processor'. " +
                "Omit unless the user explicitly asks to start the processor right away."
        ),

    // PrivateLink fields
    privateLinkConfig: PrivateLinkConfig.optional().describe(
        "PrivateLink configuration including provider and provider-specific fields. Required when resource='privatelink'."
    ),
};

export class StreamsBuildTool extends StreamsToolBase {
    static toolName = "atlas-streams-build";
    static operationType: OperationType = "create";

    public title = "Create Atlas Stream Processing Resources";
    public description =
        "Create Atlas Stream Processing resources. " +
        "Use this tool for 'set up a Kafka pipeline', 'create a workspace', 'add a connection', or 'deploy a processor'. " +
        "Use resource='workspace' to create a new workspace (specify cloud provider, region, and tier). " +
        "Use resource='connection' to add a data source or sink to an existing workspace, including a Unity or Horizon DataCatalog for Iceberg. " +
        "Use resource='processor' to deploy a stream processor with a pipeline. " +
        "Use resource='privatelink' to set up private networking. " +
        "Typical workflow: create workspace → add connections → deploy processor. For Unity/Horizon Iceberg sinks, set $iceberg.catalog with type, catalog connectionName, and warehouse; Hadoop/Glue remain type-only.";

    public argsShape(): typeof StreamsBuildArgsShape {
        return StreamsBuildArgsShape;
    }

    public override outputSchema(): typeof BuildOutputSchema {
        return BuildOutputSchema;
    }

    protected async execute(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext
    ): Promise<CallToolResult | InputRequiredResult> {
        switch (args.resource) {
            case "workspace":
                return this.createWorkspace(args, request);
            case "connection":
                return this.createConnection(args, request);
            case "processor":
                return this.createProcessor(args, request);
            case "privatelink":
                return this.createPrivateLink(args, request);
            default:
                return {
                    content: [{ type: "text", text: `Unknown resource type: ${args.resource as string}` }],
                    isError: true,
                };
        }
    }

    private requireWorkspaceName(args: ToolArgs<ReturnType<typeof this.argsShape>>): string {
        if (!args.workspaceName) {
            throw new StreamsInvalidArgumentError("workspaceName is required for this resource type.");
        }
        return args.workspaceName;
    }

    private async createWorkspace(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        request: ToolRequest<IAtlasConfig>
    ): Promise<CallToolResult> {
        const workspaceName = this.requireWorkspaceName(args);
        if (!args.cloudProvider) {
            throw new StreamsInvalidArgumentError(
                "cloudProvider is required when creating a workspace. Choose from: AWS, AZURE, GCP."
            );
        }
        if (!args.region) {
            throw new StreamsInvalidArgumentError(
                "region is required when creating a workspace (e.g. 'VIRGINIA_USA', 'eastus2', 'US_CENTRAL1')."
            );
        }

        const tier = args.tier ?? "SP10";
        // Reject a cap below the tier with an actionable error
        // instead of the API's raw "Tier must be less than or equal to max
        // tier size" 400.
        if (args.maxTierSize && tierExceeds(tier, args.maxTierSize)) {
            throw new StreamsInvalidArgumentError(
                `tier '${tier}' exceeds maxTierSize '${args.maxTierSize}'. ` +
                    `Use a tier ≤ ${args.maxTierSize} or raise maxTierSize.`
            );
        }
        const body = {
            name: workspaceName,
            dataProcessRegion: {
                cloudProvider: args.cloudProvider,
                region: args.region,
            },
            streamConfig: {
                tier,
                ...(args.maxTierSize !== undefined && { maxTierSize: args.maxTierSize }),
            },
        };

        const useSample = args.includeSampleData !== false;
        if (useSample) {
            await this.server.apiClient.withStreamSampleConnections(
                {
                    params: { path: { groupId: args.projectId } },
                    body: body as never,
                },
                request
            );
        } else {
            await this.server.apiClient.createStreamWorkspace(
                {
                    params: { path: { groupId: args.projectId } },
                    body: body as never,
                },
                request
            );
        }

        const sampleNote = useSample ? " Includes sample_stream_solar connection for testing." : "";

        return {
            content: [
                {
                    type: "text",
                    text:
                        `Workspace '${workspaceName}' created in ${args.cloudProvider}/${args.region} (${args.tier ?? "SP10"}).${sampleNote}\n\n` +
                        `Next: Add data source/sink connections with \`atlas-streams-build\` resource='connection', ` +
                        `then deploy a processor with resource='processor'.`,
                },
            ],
            structuredContent: { resource: "workspace" },
        };
    }

    private async createConnection(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        request: ToolRequest<IAtlasConfig>
    ): Promise<CallToolResult | InputRequiredResult> {
        const workspaceName = this.requireWorkspaceName(args);
        if (!args.connectionName) {
            throw new StreamsInvalidArgumentError("connectionName is required when adding a connection.");
        }
        if (!args.connectionType) {
            throw new StreamsInvalidArgumentError(
                `connectionType is required. Choose from: ${ConnectionType.options.join(", ")}.`
            );
        }

        let config = { ...ConnectionConfig.parse(args.connectionConfig ?? {}) };
        const networkingField = StreamsBuildTool.networkingFieldForConnectionType(args.connectionType);
        if (networkingField) {
            config = StreamsBuildTool.normalizeNetworkingField(config, networkingField);
        }
        if (args.connectionType === "AzureBlobStorage") {
            config = lowercaseAzureStorageAccountName(config);
        }

        const missingInfo = this.normalizeAndValidateConnectionConfig({
            config,
            connectionType: args.connectionType,
            request,
        });
        if (missingInfo) {
            return missingInfo;
        }

        const body: Record<string, unknown> = {
            ...config,
            name: args.connectionName,
            type: args.connectionType,
        };

        try {
            await this.server.apiClient.createStreamConnection(
                {
                    params: { path: { groupId: args.projectId, tenantName: workspaceName } },
                    body: body as never,
                },
                request
            );
        } catch (error) {
            if (error instanceof Error) {
                error.message = StreamsToolBase.redactSubmittedSecrets(error.message, config);
            }
            throw error;
        }

        const networking = config.networking as { access?: { type?: string } } | undefined;
        const publicPrivateNetworking = config.publicPrivateNetworking as { access?: { type?: string } } | undefined;
        const usesPrivateLink =
            networking?.access?.type === "PRIVATE_LINK" || publicPrivateNetworking?.access?.type === "PRIVATE_LINK";
        const privateLinkWarning = usesPrivateLink
            ? `\n\nNote: This connection uses PrivateLink and will start in PENDING state. It may take a few minutes to provision. Use \`atlas-streams-discover\` with action 'inspect-connection' to check when it becomes READY.`
            : "";
        const nextStep =
            args.connectionType === "DataCatalog"
                ? `For an Iceberg processor, use this name in $iceberg.catalog.connectionName with type 'unity' or 'horizon' and provide the matching warehouse.`
                : `Reference this connection as '${args.connectionName}' in your processor pipeline's $source, $merge, $emit, or $iceberg stages.`;

        return {
            content: [
                {
                    type: "text",
                    text:
                        `Connection '${args.connectionName}' (${args.connectionType}) added to workspace '${workspaceName}'.${privateLinkWarning}\n\n` +
                        `Next: Add more connections or deploy a processor with \`atlas-streams-build\` resource='processor'. ${nextStep}`,
                },
            ],
            structuredContent: { resource: "connection" },
        };
    }

    /**
     * Validates and normalizes connectionConfig for the given type. Applies sensible
     * defaults, fixes common format mismatches, and uses elicitation to collect
     * missing sensitive fields (like passwords) directly from the user when supported.
     *
     * @returns null if config is valid and ready to send, or a CallToolResult
     *          describing what information is still needed.
     */
    private normalizeAndValidateConnectionConfig({
        config,
        connectionType,
        request,
    }: {
        config: Record<string, unknown>;
        connectionType: string;
        request: ToolRequest<IAtlasConfig>;
    }): CallToolResult | InputRequiredResult | null {
        switch (connectionType) {
            case "Kafka":
                return this.validateKafkaConfig(config, request);
            case "Cluster":
                return this.validateClusterConfig(config, request);
            case "S3":
            case "AWSKinesisDataStreams":
            case "AWSLambda":
                return this.validateAwsConfig({ config, connectionType, request });
            case "SchemaRegistry":
                return this.validateSchemaRegistryConfig(config, request);
            case "DataCatalog":
                return this.validateDataCatalogConfig(config, request);
            case "Https":
                return this.validateHttpsConfig(config, request);
            case "GCPPubSub":
                return this.validateGcpPubSubConfig(config, request);
            case "AzureBlobStorage":
                return this.validateAzureBlobStorageConfig(config, request);
            default:
                return null;
        }
    }

    private validateKafkaConfig(
        config: Record<string, unknown>,
        request: ToolRequest<IAtlasConfig>
    ): CallToolResult | InputRequiredResult | null {
        // The required authentication fields depend on the mechanism, so Kafka
        // is elicited in two rounds, each under its own key. A multi round-trip
        // retry carries only the latest round's answers, so round 2 is
        // self-contained: it repeats the (non-secret) round 1 fields with
        // defaults, and is read first so round 1 is never re-asked.
        const credentials = this.server.elicitation.readInput(
            request.inputResponses,
            StreamsBuildTool.KAFKA_CREDENTIALS_KEY
        );
        if (credentials?.accepted === false) {
            // Without this, the empty config would send the user back to round 1
            // after they explicitly declined round 2.
            throw new ConfirmationDeclinedError(
                "Cannot create Kafka connection — the user declined to provide the Kafka credentials. " +
                    "Do not ask for them in chat; they can create the connection in the Atlas UI or a client that supports elicitation."
            );
        }
        // What the caller supplied before round 2's answers were merged in: the
        // fields round 2's form actually asks for, so an incomplete answer can
        // re-ask the whole form instead of just the leftover fields.
        const suppliedConfig = structuredClone(config);
        if (credentials) {
            StreamsBuildTool.applyKafkaFields(credentials.fields, config);
        }
        const auth = config.authentication as Record<string, unknown> | undefined;
        const security = config.security as Record<string, unknown> | undefined;

        // A round-2 answer that cleared the mechanism is an incomplete round-2
        // response, not a reason to restart at round 1: the fallback would drop
        // the other answers the user just gave, and a retry carries only the
        // latest round. Fall through to the round-2 prompt, which re-asks the
        // whole form.
        if (!auth?.mechanism && !credentials) {
            const mechanismFields = StreamsBuildTool.collectMissingFields([
                { key: "bootstrapServers", present: !!config.bootstrapServers, schema: KAFKA_FIELDS.bootstrapServers },
                { key: "mechanism", present: false, schema: KAFKA_FIELDS.mechanism },
                { key: "protocol", present: !!security?.protocol, schema: KAFKA_FIELDS.protocol },
            ]);
            const result = this.elicitOrReportMissing({
                connectionType: "Kafka",
                config,
                missingFields: mechanismFields,
                request,
                key: StreamsBuildTool.ELICIT_INPUT_KEY,
                applyFields: StreamsBuildTool.applyKafkaFields,
            });
            return result ?? this.validateKafkaConfig(config, request);
        }

        const isMskIam = auth?.mechanism === "AWS_MSK_IAM";
        if (isMskIam && auth) {
            // SASL credentials do not apply to MSK IAM and must not be sent to Atlas.
            delete auth.username;
            delete auth.password;
        }

        // Round 2: repeat the non-secret round 1 answers so this round is
        // self-contained, defaulting them to what the user already chose.
        const contextFields: MissingField[] = [
            {
                key: "bootstrapServers",
                ...KAFKA_FIELDS.bootstrapServers,
                default: asString(config.bootstrapServers),
            },
            { key: "mechanism", ...KAFKA_FIELDS.mechanism, default: asString(auth?.mechanism) },
            { key: "protocol", ...KAFKA_FIELDS.protocol, default: asString(security?.protocol) },
        ].filter((f) => f.default);

        // An explicit empty answer to a repeated field is a cleared value, not
        // a keep-the-default: it makes the answer incomplete, so the form is
        // re-asked instead of silently keeping the original value. The keys to
        // check are exactly the repeated fields the form shows.
        const clearedKeys = credentials
            ? StreamsBuildTool.clearedFieldKeys(
                  credentials.fields,
                  contextFields.map((c) => c.key)
              )
            : [];
        const missingFields = StreamsBuildTool.collectMissingFields(
            StreamsBuildTool.kafkaFieldChecks(config, isMskIam)
        );
        const formFields = StreamsBuildTool.collectMissingFields(
            StreamsBuildTool.kafkaFieldChecks(suppliedConfig, isMskIam)
        );

        if (missingFields.length === 0 && clearedKeys.length === 0) {
            return null;
        }

        return this.elicitOrReportMissing({
            connectionType: "Kafka",
            config,
            missingFields,
            formFields,
            contextFields,
            request,
            key: StreamsBuildTool.KAFKA_CREDENTIALS_KEY,
            applyFields: StreamsBuildTool.applyKafkaFields,
        });
    }

    private static kafkaFieldChecks(
        cfg: Record<string, unknown>,
        isMskIam: boolean
    ): { key: string; present: boolean; schema: FieldSchema }[] {
        const auth = cfg.authentication as Record<string, unknown> | undefined;
        const security = cfg.security as Record<string, unknown> | undefined;
        const awsAuth = auth?.aws as Record<string, unknown> | undefined;
        return [
            { key: "bootstrapServers", present: !!cfg.bootstrapServers, schema: KAFKA_FIELDS.bootstrapServers },
            // Included so a round-2 answer that cleared the mechanism is
            // re-asked (with the rest of the form) instead of slipped through
            // or sent to Atlas without one.
            { key: "mechanism", present: !!auth?.mechanism, schema: KAFKA_FIELDS.mechanism },
            { key: "roleArn", present: !isMskIam || !!awsAuth?.roleArn, schema: KAFKA_FIELDS.roleArn },
            { key: "username", present: isMskIam || !!auth?.username, schema: KAFKA_FIELDS.username },
            { key: "password", present: isMskIam || !!auth?.password, schema: KAFKA_FIELDS.password },
            { key: "protocol", present: !!security?.protocol, schema: KAFKA_FIELDS.protocol },
        ];
    }

    private static applyKafkaFields(this: void, fields: Record<string, string>, cfg: Record<string, unknown>): void {
        if (fields.bootstrapServers) cfg.bootstrapServers = fields.bootstrapServers;
        if (!cfg.authentication) cfg.authentication = {};
        const authObj = cfg.authentication as Record<string, unknown>;
        if (fields.mechanism) authObj.mechanism = fields.mechanism;
        if (fields.username) authObj.username = fields.username;
        if (fields.password) authObj.password = fields.password;
        if (fields.roleArn) {
            if (!authObj.aws) authObj.aws = {};
            (authObj.aws as Record<string, unknown>).roleArn = fields.roleArn;
        }
        if (!cfg.security) cfg.security = {};
        const secObj = cfg.security as Record<string, unknown>;
        if (fields.protocol) secObj.protocol = fields.protocol;
    }

    private validateClusterConfig(
        config: Record<string, unknown>,
        request: ToolRequest<IAtlasConfig>
    ): CallToolResult | InputRequiredResult | null {
        // The role is a privilege grant, so it is never defaulted; it is
        // elicited like any other missing field. The form offers the three
        // built-ins plus a CUSTOM sentinel, which asks a second round for the
        // role name. Round 2 is read first and is self-contained, because a
        // retry carries only the latest round's answers.
        const customRole = this.server.elicitation.readInput(
            request.inputResponses,
            StreamsBuildTool.CLUSTER_CUSTOM_ROLE_KEY
        );
        if (customRole?.accepted === false) {
            throw new ConfirmationDeclinedError(
                "Cannot create Cluster connection — the user declined to provide the custom role name. " +
                    "Do not ask for it in chat; they can create the connection in the Atlas UI or a client that supports elicitation."
            );
        }
        if (customRole) {
            StreamsBuildTool.applyClusterFields(customRole.fields, config);
        }

        const dbRoleToExecute = config.dbRoleToExecute as { role?: unknown; type?: unknown } | undefined;
        const hasDbRole = typeof dbRoleToExecute?.role === "string" && dbRoleToExecute.role.length > 0;

        // Round-1 retry that picked the CUSTOM sentinel: ask for the role name.
        const elicited = this.server.elicitation.readInput(request.inputResponses, StreamsBuildTool.ELICIT_INPUT_KEY);
        if (elicited?.accepted && elicited.fields.dbRole === StreamsBuildTool.CLUSTER_CUSTOM_SENTINEL && !customRole) {
            if (asString(elicited.fields.clusterName)) config.clusterName = elicited.fields.clusterName;
            return this.elicitOrReportMissing({
                connectionType: "Cluster",
                config,
                missingFields: StreamsBuildTool.collectMissingFields([
                    { key: "clusterName", present: !!config.clusterName, schema: CLUSTER_FIELDS.clusterName },
                    { key: "dbRoleCustom", present: false, schema: CLUSTER_FIELDS.dbRoleCustom },
                ]),
                request,
                key: StreamsBuildTool.CLUSTER_CUSTOM_ROLE_KEY,
                contextFields: config.clusterName
                    ? [{ key: "clusterName", ...CLUSTER_FIELDS.clusterName, default: asString(config.clusterName) }]
                    : [],
                applyFields: StreamsBuildTool.applyClusterFields,
            });
        }

        // The elicited role must be described honestly: when the caller already
        // typed the role as CUSTOM, the answer is applied as a custom role.
        const dbRoleField = dbRoleToExecute?.type === "CUSTOM" ? CLUSTER_FIELDS.dbRoleCustom : CLUSTER_FIELDS.dbRole;
        const missingFields = StreamsBuildTool.collectMissingFields([
            { key: "clusterName", present: !!config.clusterName, schema: CLUSTER_FIELDS.clusterName },
            { key: "dbRole", present: hasDbRole, schema: dbRoleField },
        ]);

        if (missingFields.length === 0) {
            return null;
        }

        return this.elicitOrReportMissing({
            connectionType: "Cluster",
            config,
            missingFields,
            request,
            applyFields: (fields, cfg) => {
                if (fields.clusterName) cfg.clusterName = fields.clusterName;
                if (fields.dbRole && fields.dbRole !== StreamsBuildTool.CLUSTER_CUSTOM_SENTINEL) {
                    // Complete a partially-filled dbRoleToExecute without
                    // silently changing an explicit CUSTOM type.
                    const type = dbRoleToExecute?.type === "CUSTOM" ? "CUSTOM" : "BUILT_IN";
                    cfg.dbRoleToExecute = { role: fields.dbRole, type };
                }
            },
        });
    }

    private validateAwsConfig({
        config,
        connectionType,
        request,
    }: {
        config: Record<string, unknown>;
        connectionType: string;
        request: ToolRequest<IAtlasConfig>;
    }): CallToolResult | InputRequiredResult | null {
        const aws = config.aws as Record<string, unknown> | undefined;
        const access =
            connectionType === "AWSLambda"
                ? ((config.publicPrivateNetworking as Record<string, unknown> | undefined)?.access as
                      | Record<string, unknown>
                      | undefined)
                : undefined;
        const usesPrivateLink = access?.type === "PRIVATE_LINK";

        const missingFields = StreamsBuildTool.collectMissingFields([
            { key: "roleArn", present: !!aws?.roleArn, schema: AWS_FIELDS.roleArn },
            {
                key: "connectionId",
                present: !usesPrivateLink || !!access?.connectionId,
                schema: AWS_FIELDS.connectionId,
            },
        ]);

        if (missingFields.length === 0) {
            return null;
        }

        return this.elicitOrReportMissing({
            connectionType,
            config,
            missingFields,
            request,
            applyFields: (fields, cfg) => {
                if (fields.roleArn) {
                    if (!cfg.aws) cfg.aws = {};
                    (cfg.aws as Record<string, unknown>).roleArn = fields.roleArn;
                }
                if (fields.connectionId) {
                    if (!cfg.publicPrivateNetworking) cfg.publicPrivateNetworking = {};
                    const networking = cfg.publicPrivateNetworking as Record<string, unknown>;
                    if (!networking.access) networking.access = {};
                    (networking.access as Record<string, unknown>).connectionId = fields.connectionId;
                }
            },
            additionalNote: [
                `Note: The IAM role ARN must first be registered in the Atlas project via Cloud Provider Access.`,
                `To find available ARNs: Atlas UI → Project Settings → Cloud Provider Access.`,
                `To register a new one: Atlas UI → Project Settings → Cloud Provider Access → Authorize an AWS IAM role.`,
                ...(usesPrivateLink
                    ? [`For PrivateLink, create the AWS LAMBDA endpoint first with resource='privatelink'.`]
                    : []),
            ].join("\n"),
        });
    }

    private validateSchemaRegistryConfig(
        config: Record<string, unknown>,
        request: ToolRequest<IAtlasConfig>
    ): CallToolResult | InputRequiredResult | null {
        // Normalize common alternative key names for schemaRegistryUrls
        if (!config.schemaRegistryUrls) {
            const alt = config.url || config.urls || config.endpoint || config.schemaRegistryUrl;
            if (alt) {
                config.schemaRegistryUrls = Array.isArray(alt) ? alt : [alt];
                delete config.url;
                delete config.urls;
                delete config.endpoint;
                delete config.schemaRegistryUrl;
            }
        }

        // Normalize common alternative key names for authentication
        if (!config.schemaRegistryAuthentication && (config.username || config.authentication)) {
            const authSource = (config.authentication as Record<string, unknown>) || {};
            config.schemaRegistryAuthentication = {
                type: "USER_INFO",
                username: config.username || authSource.username,
                password: config.password || authSource.password,
            };
            delete config.username;
            delete config.password;
            delete config.authentication;
        }

        // Default provider to CONFLUENT — currently the only supported value
        if (!config.provider) {
            config.provider = "CONFLUENT";
        }

        // Default auth type to USER_INFO when credentials are provided
        if (!config.schemaRegistryAuthentication) {
            config.schemaRegistryAuthentication = {};
        }
        const auth = config.schemaRegistryAuthentication as Record<string, unknown>;
        if (!auth.type) {
            auth.type = "USER_INFO";
        }

        const requiresCredentials = auth.type !== "SASL_INHERIT";
        const missingFields = StreamsBuildTool.collectMissingFields([
            {
                key: "schemaRegistryUrl",
                present: Array.isArray(config.schemaRegistryUrls) && config.schemaRegistryUrls.length > 0,
                schema: SCHEMA_REGISTRY_FIELDS.schemaRegistryUrl,
            },
            {
                key: "username",
                present: !requiresCredentials || !!auth.username,
                schema: SCHEMA_REGISTRY_FIELDS.username,
            },
            {
                key: "password",
                present: !requiresCredentials || !!auth.password,
                schema: SCHEMA_REGISTRY_FIELDS.password,
            },
        ]);

        if (missingFields.length === 0) {
            return null;
        }

        return this.elicitOrReportMissing({
            connectionType: "SchemaRegistry",
            config,
            missingFields,
            request,
            applyFields: (fields, cfg) => {
                if (fields.schemaRegistryUrl) {
                    cfg.schemaRegistryUrls = [fields.schemaRegistryUrl];
                }
                const authObj = cfg.schemaRegistryAuthentication as Record<string, unknown>;
                if (fields.username) authObj.username = fields.username;
                if (fields.password) authObj.password = fields.password;
            },
        });
    }

    private validateDataCatalogConfig(
        config: Record<string, unknown>,
        request: ToolRequest<IAtlasConfig>
    ): CallToolResult | InputRequiredResult | null {
        const providerResult = DataCatalogProvider.safeParse(config.catalogProvider);
        if (!providerResult.success) {
            throw new StreamsInvalidArgumentError(
                "catalogProvider is required for DataCatalog and must be DATABRICKS_UNITY or SNOWFLAKE_HORIZON."
            );
        }

        const provider = providerResult.data;
        const { settingsKey, secretField, authFields, schema } = DATA_CATALOG_CONFIG[provider];
        const parsed = schema.safeParse(config);
        if (!parsed.success) {
            throw new StreamsInvalidArgumentError(
                `Invalid ${provider} connectionConfig: ${z.prettifyError(parsed.error)}`
            );
        }
        const settings = config[settingsKey] as Record<string, unknown> | undefined;
        const authentication = settings?.authentication as Record<string, unknown> | undefined;

        if (typeof config.catalogUrl === "string" && config.catalogUrl.trim()) {
            const urlError = dataCatalogUrlValidationError(config.catalogUrl, provider);
            if (urlError) throw new StreamsInvalidArgumentError(urlError);
            config.catalogUrl = config.catalogUrl.trim();
        }

        const keys = ["catalogUrl", ...authFields];
        const missingFields = StreamsBuildTool.collectMissingFields(
            keys.map((key) => ({
                key,
                present:
                    key === "catalogUrl"
                        ? typeof config.catalogUrl === "string" && !!config.catalogUrl.trim()
                        : typeof authentication?.[key] === "string" && !!authentication[key]?.trim(),
                schema: DATA_CATALOG_FIELDS[key as keyof typeof DATA_CATALOG_FIELDS],
            }))
        );

        if (missingFields.length > 0) {
            const result = this.elicitOrReportMissing({
                connectionType: "DataCatalog",
                config,
                missingFields,
                request,
                applyFields: (elicitedFields, cfg) => {
                    if (elicitedFields.catalogUrl) cfg.catalogUrl = elicitedFields.catalogUrl.trim();
                    const providerSettings = (cfg[settingsKey] as Record<string, unknown> | undefined) ?? {};
                    const auth = (providerSettings.authentication as Record<string, unknown> | undefined) ?? {};
                    for (const key of keys) {
                        if (key !== "catalogUrl" && elicitedFields[key]) auth[key] = elicitedFields[key];
                    }
                    providerSettings.authentication = auth;
                    cfg[settingsKey] = providerSettings;
                },
            });
            if (result) return result;

            const completedAuthentication = (
                config[settingsKey] as { authentication?: Record<string, unknown> } | undefined
            )?.authentication;
            for (const key of keys) {
                const value = key === "catalogUrl" ? config.catalogUrl : completedAuthentication?.[key];
                if (typeof value !== "string" || !value.trim()) {
                    throw new StreamsInvalidArgumentError(`DataCatalog field '${key}' must not be blank.`);
                }
            }
            return this.validateDataCatalogConfig(config, request);
        }

        if (secretField === "privateKey") {
            const privateKey = authentication?.[secretField] as string;
            if (!privateKey.trim().startsWith("-----BEGIN PRIVATE KEY-----")) {
                throw new StreamsInvalidArgumentError(
                    "snowflake.authentication.privateKey must be an unencrypted PKCS#8 PEM key beginning with '-----BEGIN PRIVATE KEY-----'."
                );
            }
        }

        return null;
    }

    private validateGcpPubSubConfig(
        config: Record<string, unknown>,
        request: ToolRequest<IAtlasConfig>
    ): CallToolResult | InputRequiredResult | null {
        const gcp = config.gcp as Record<string, unknown> | undefined;
        const access = (config.publicPrivateNetworking as Record<string, unknown> | undefined)?.access as
            | Record<string, unknown>
            | undefined;
        const usesPrivateLink = access?.type === "PRIVATE_LINK";

        const missingFields = StreamsBuildTool.collectMissingFields([
            {
                key: "serviceAccountId",
                present: !!gcp?.serviceAccountId,
                schema: GCP_FIELDS.serviceAccountId,
            },
            {
                key: "connectionId",
                present: !usesPrivateLink || !!access?.connectionId,
                schema: GCP_FIELDS.connectionId,
            },
        ]);

        if (missingFields.length === 0) {
            return null;
        }

        return this.elicitOrReportMissing({
            connectionType: "GCPPubSub",
            config,
            missingFields,
            request,
            applyFields: (fields, cfg) => {
                if (fields.serviceAccountId) {
                    if (!cfg.gcp) cfg.gcp = {};
                    (cfg.gcp as Record<string, unknown>).serviceAccountId = fields.serviceAccountId;
                }
                if (fields.connectionId) {
                    if (!cfg.publicPrivateNetworking) cfg.publicPrivateNetworking = {};
                    const networking = cfg.publicPrivateNetworking as Record<string, unknown>;
                    if (!networking.access) networking.access = {};
                    (networking.access as Record<string, unknown>).connectionId = fields.connectionId;
                }
            },
            additionalNote: [
                "The GCP service account must first be registered in the Atlas project via Cloud Provider Access.",
                ...(usesPrivateLink
                    ? [
                          "For PrivateLink, create the GCP PUBSUB endpoint first with resource='privatelink', then wait " +
                              "until atlas-streams-discover action 'get-networking' reports state DONE. The workspace must " +
                              "be in GCP and needs a GCP cluster or network peering in the endpoint's region.",
                      ]
                    : []),
            ].join("\n"),
        });
    }

    private validateAzureBlobStorageConfig(
        config: Record<string, unknown>,
        request: ToolRequest<IAtlasConfig>
    ): CallToolResult | InputRequiredResult | null {
        const azure = config.azure as Record<string, unknown> | undefined;

        const access = (config.publicPrivateNetworking as Record<string, unknown> | undefined)?.access as
            | Record<string, unknown>
            | undefined;
        const usesPrivateLink = access?.type === "PRIVATE_LINK";

        const missingFields = StreamsBuildTool.collectMissingFields([
            {
                key: "servicePrincipalId",
                present: !!azure?.servicePrincipalId,
                schema: AZURE_FIELDS.servicePrincipalId,
            },
            {
                key: "storageAccountName",
                present: !!azure?.storageAccountName,
                schema: AZURE_FIELDS.storageAccountName,
            },
            {
                key: "connectionId",
                present: !usesPrivateLink || !!access?.connectionId,
                schema: AZURE_FIELDS.connectionId,
            },
        ]);

        return missingFields.length === 0
            ? null
            : this.elicitOrReportMissing({
                  connectionType: "AzureBlobStorage",
                  config,
                  missingFields,
                  request,
                  applyFields: (fields, cfg) => {
                      if (fields.servicePrincipalId || fields.storageAccountName) {
                          if (!cfg.azure) cfg.azure = {};
                          const azureConfig = cfg.azure as Record<string, unknown>;
                          if (fields.servicePrincipalId) azureConfig.servicePrincipalId = fields.servicePrincipalId;
                          if (fields.storageAccountName) {
                              azureConfig.storageAccountName = fields.storageAccountName.toLowerCase();
                          }
                      }
                      if (fields.connectionId) {
                          if (!cfg.publicPrivateNetworking) cfg.publicPrivateNetworking = {};
                          const networking = cfg.publicPrivateNetworking as Record<string, unknown>;
                          if (!networking.access) networking.access = {};
                          (networking.access as Record<string, unknown>).connectionId = fields.connectionId;
                      }
                  },
                  additionalNote: [
                      "The Azure service principal must first be registered in the Atlas project via Cloud Provider Access, " +
                          "with the Reader role on the subscription that contains the storage account.",
                      ...(usesPrivateLink
                          ? [
                                "For PrivateLink, create the AZURE_BLOB_STORAGE endpoint first with resource='privatelink', " +
                                    "then wait until atlas-streams-discover action 'get-networking' reports state DONE. " +
                                    "The workspace must be in AZURE.",
                            ]
                          : []),
                  ].join("\n"),
              });
    }

    private validateHttpsConfig(
        config: Record<string, unknown>,
        request: ToolRequest<IAtlasConfig>
    ): CallToolResult | InputRequiredResult | null {
        const missingFields = StreamsBuildTool.collectMissingFields([
            { key: "url", present: !!config.url, schema: HTTPS_FIELDS.url },
        ]);

        if (missingFields.length === 0) {
            return null;
        }

        return this.elicitOrReportMissing({
            connectionType: "Https",
            config,
            missingFields,
            request,
            applyFields: (fields, cfg) => {
                if (fields.url) cfg.url = fields.url;
            },
        });
    }

    // --- Shared elicitation helpers ---

    /**
     * Attempts to collect all missing required fields via elicitation. If the
     * client supports it, shows a single form with every missing field. If not
     * (or the user declines), returns a structured response listing what's needed.
     */
    /**
     * Identifier under which a `createConnection` elicitation's answers
     * arrive in `inputResponses` (multi-round-trip, protocol revision
     * 2026-07-28). One validator runs per connection type, so a single key
     * suffices.
     */
    private static readonly ELICIT_INPUT_KEY = "connection-fields";

    /** Kafka round 1 uses ELICIT_INPUT_KEY (mechanism); round 2 asks for mechanism-specific credentials. */
    private static readonly KAFKA_CREDENTIALS_KEY = "kafka-credentials";

    /** Cluster round 1 offers built-ins plus the CUSTOM sentinel; round 2 asks for the custom role name. */
    private static readonly CLUSTER_CUSTOM_ROLE_KEY = "cluster-custom-role";
    private static readonly CLUSTER_CUSTOM_SENTINEL = STREAMS_CLUSTER_CUSTOM_SENTINEL;

    /** Applies Cluster connection answers: the role name arrives as a built-in choice, a sentinel, or a custom name. */
    private static applyClusterFields(this: void, fields: Record<string, string>, cfg: Record<string, unknown>): void {
        if (fields.clusterName) cfg.clusterName = fields.clusterName;
        if (fields.dbRole && fields.dbRole !== STREAMS_CLUSTER_CUSTOM_SENTINEL) {
            cfg.dbRoleToExecute = { role: fields.dbRole, type: "BUILT_IN" };
        }
        if (fields.dbRoleCustom) {
            cfg.dbRoleToExecute = { role: fields.dbRoleCustom, type: "CUSTOM" };
        }
    }

    private elicitOrReportMissing({
        connectionType,
        config,
        missingFields,
        request,
        applyFields,
        additionalNote,
        key = StreamsBuildTool.ELICIT_INPUT_KEY,
        formFields = missingFields,
        contextFields = [],
    }: {
        connectionType: string;
        config: Record<string, unknown>;
        missingFields: MissingField[];
        request: ToolRequest<IAtlasConfig>;
        /** Identifier the answers arrive under; one key per round of a multi-round flow. */
        key?: string;
        /**
         * Every field this round's form asks for, when that is wider than
         * `missingFields` (which can shrink once earlier answers are merged
         * into `config`). Defaults to `missingFields`.
         */
        formFields?: MissingField[];
        /** Already-known, non-secret fields repeated in the prompt so the round is self-contained. */
        contextFields?: MissingField[];
        applyFields: (fields: Record<string, string>, config: Record<string, unknown>) => void;
        additionalNote?: string;
    }): CallToolResult | InputRequiredResult | null {
        // Clients that do not declare elicitation support cannot answer
        // embedded requests: report the missing fields instead of eliciting.
        if (!this.server.elicitation.supportsElicitation(request)) {
            return StreamsBuildTool.missingFieldsResponse({ connectionType, missingFields, additionalNote });
        }

        const buildPrompt = (fields: MissingField[]): InputRequiredResult =>
            this.server.elicitation.inputRequired({
                key,
                message: `The following information is required to create the ${connectionType} connection.`,
                schema: StreamsBuildTool.buildElicitationSchema(connectionType, [
                    ...contextFields.filter((c) => !fields.some((f) => f.key === c.key)),
                    ...fields,
                ]),
            });

        // Re-entry: apply the answers from the previous `input_required` round
        // (if any) instead of eliciting again.
        const elicited = this.server.elicitation.readInput(request.inputResponses, key);
        if (elicited !== undefined) {
            if (elicited.accepted) {
                applyFields(elicited.fields, config);

                // Re-check: did the user leave any fields empty in the form?
                // An empty answer to a prefilled context field is a cleared
                // value, not a keep-the-default: the caller supplied it, so
                // the answer is incomplete and round 2 must re-ask it.
                const clearedKeys = new Set(
                    StreamsBuildTool.clearedFieldKeys(
                        elicited.fields,
                        contextFields.map((c) => c.key)
                    )
                );
                const clearedFields = contextFields.filter((c) => clearedKeys.has(c.key));
                const stillMissing = formFields.filter((f) => !elicited.fields[f.key]);
                if (stillMissing.length > 0 || clearedFields.length > 0) {
                    // Ask again rather than failing, as the multi round-trip
                    // spec recommends for incomplete answers. A retry carries
                    // only the latest answers, so re-ask the whole form and
                    // prefill what was already entered. Secrets are never
                    // echoed back, so those are asked for again.
                    return buildPrompt([
                        ...formFields.map((f) => {
                            const answered = elicited.fields[f.key];
                            return answered && !f.secret ? { ...f, default: answered } : f;
                        }),
                        // Cleared context fields come back as required form
                        // fields without defaults, so they must be answered.
                        ...clearedFields.map(({ key, title, description }) => ({ key, title, description })),
                    ]);
                }
                return null;
            }

            throw new ConfirmationDeclinedError(
                StreamsBuildTool.missingFieldsMessage({ connectionType, missingFields, additionalNote })
            );
        }

        // First entry: ask for the missing fields.
        return buildPrompt(missingFields);
    }

    private static collectMissingFields(
        checks: { key: string; present: boolean; schema: FieldSchema }[]
    ): MissingField[] {
        return checks.filter((c) => !c.present).map((c) => ({ key: c.key, ...c.schema }));
    }

    /**
     * The keys that a form's answers filled with an explicit empty string: a
     * cleared value, not a keep-the-default. Keys the answer omits entirely
     * are not cleared answers.
     */
    private static clearedFieldKeys(fields: Record<string, string>, keys: readonly string[]): string[] {
        return keys.filter((k) => fields[k] !== undefined && !fields[k]);
    }

    private static buildElicitationSchema(_connectionType: string, missingFields: MissingField[]): ElicitRequestSchema {
        const properties: Record<
            string,
            { type: "string"; title: string; description: string; default?: string; enum?: string[] }
        > = {};
        for (const field of missingFields) {
            properties[field.key] = {
                type: "string" as const,
                title: field.title,
                description: field.description,
                ...(field.default !== undefined && { default: field.default }),
                ...(field.enum !== undefined && { enum: [...field.enum] }),
            };
        }
        return {
            type: "object" as const,
            properties,
            required: missingFields.map((f) => f.key),
        };
    }

    private static missingFieldsMessage({
        connectionType,
        missingFields,
        additionalNote,
    }: MissingFieldsParams): string {
        const list = missingFields
            .map((f) => `  - ${f.title}: ${f.description}${f.enum ? ` One of: ${f.enum.join(", ")}.` : ""}`)
            .join("\n");
        const note = additionalNote ? `\n\n${additionalNote}` : "";
        return (
            `Cannot create ${connectionType} connection — the following required information is missing:\n${list}\n\n` +
            (missingFields.some((f) => f.secret)
                ? `This includes secrets: do not ask the user to share them in chat. Ask them to create the connection in the Atlas UI, or use a client that supports elicitation.${note}`
                : `Please ask the user to provide these values and retry.${note}`)
        );
    }

    private static missingFieldsResponse(params: MissingFieldsParams): CallToolResult {
        return {
            content: [
                {
                    type: "text",
                    text: StreamsBuildTool.missingFieldsMessage(params),
                },
            ],
            isError: true,
        };
    }

    /**
     * The Atlas API uses `networking` for Kafka/S3/Kinesis connections and
     * `publicPrivateNetworking` for AWSLambda/GCPPubSub/AzureBlobStorage. Agents
     * often mirror Terraform's `networking` attribute for every type, so move
     * the value to the field the API expects. Also infer PRIVATE_LINK when a
     * connectionId is supplied without an access type, since the API would
     * otherwise default to PUBLIC and reject the connectionId.
     */
    private static networkingFieldForConnectionType(
        connectionType: string
    ): "networking" | "publicPrivateNetworking" | undefined {
        switch (connectionType) {
            case "Kafka":
            case "S3":
            case "AWSKinesisDataStreams":
                return "networking";
            case "AWSLambda":
            case "GCPPubSub":
            case "AzureBlobStorage":
                return "publicPrivateNetworking";
            default:
                return undefined;
        }
    }

    /** Access values that determine whether two networking blocks conflict. */
    private static effectiveNetworkingAccess(networking: unknown): { type: string; connectionId?: string } {
        const access =
            typeof networking === "object" && networking !== null
                ? (networking as Record<string, unknown>).access
                : undefined;
        const accessRecord =
            typeof access === "object" && access !== null ? (access as Record<string, unknown>) : undefined;
        const connectionId = typeof accessRecord?.connectionId === "string" ? accessRecord.connectionId : undefined;
        const type =
            typeof accessRecord?.type === "string"
                ? accessRecord.type
                : connectionId !== undefined
                  ? "PRIVATE_LINK"
                  : "PUBLIC";
        return { type, connectionId };
    }

    private static networkingAccessEqual(left: unknown, right: unknown): boolean {
        const a = StreamsBuildTool.effectiveNetworkingAccess(left);
        const b = StreamsBuildTool.effectiveNetworkingAccess(right);
        return a.type === b.type && a.connectionId === b.connectionId;
    }

    private static normalizeNetworkingField(
        config: Record<string, unknown>,
        field: "networking" | "publicPrivateNetworking"
    ): Record<string, unknown> {
        const normalized = { ...config };
        const otherField = field === "networking" ? "publicPrivateNetworking" : "networking";
        const isEmpty = (value: unknown): boolean =>
            value === undefined || value === null || (typeof value === "object" && Object.keys(value).length === 0);

        if (isEmpty(normalized[field])) {
            if (normalized[otherField] !== undefined) {
                normalized[field] = normalized[otherField];
            }
        } else if (
            !isEmpty(normalized[otherField]) &&
            !StreamsBuildTool.networkingAccessEqual(normalized[field], normalized[otherField])
        ) {
            throw new StreamsInvalidArgumentError(
                `Conflicting networking configuration: use only '${field}' for this connection type.`
            );
        }
        delete normalized[otherField];

        const networking = normalized[field];
        if (typeof networking !== "object" || networking === null) {
            return normalized;
        }
        const networkingRecord = { ...(networking as Record<string, unknown>) };
        const access = networkingRecord.access;
        if (typeof access === "object" && access !== null) {
            const accessRecord = { ...(access as Record<string, unknown>) };
            if (accessRecord.type === undefined && accessRecord.connectionId !== undefined) {
                accessRecord.type = "PRIVATE_LINK";
            }
            if (
                field === "publicPrivateNetworking" &&
                accessRecord.type !== undefined &&
                !StreamsPrivateLinkAccessType.safeParse(accessRecord.type).success
            ) {
                throw new StreamsInvalidArgumentError(
                    `networking.access.type ${JSON.stringify(accessRecord.type)} is not valid for this connection type. ` +
                        `Use ${StreamsPrivateLinkAccessType.options.map((type) => `'${type}'`).join(" or ")}.`
                );
            }
            networkingRecord.access = accessRecord;
        }
        normalized[field] = networkingRecord;
        return normalized;
    }

    private static validatePipelineStructure(pipeline: Record<string, unknown>[]): CallToolResult | null {
        const firstStage = pipeline[0];
        const firstStageKey = firstStage ? Object.keys(firstStage)[0] : undefined;
        if (firstStageKey !== "$source") {
            return {
                content: [
                    {
                        type: "text",
                        text:
                            `Invalid pipeline: first stage must be \`$source\`, but found \`${firstStageKey}\`.\n\n` +
                            `A streaming pipeline must start with $source to define the input data stream. ` +
                            `Example: {$source: {connectionName: "myConnection", topic: "myTopic"}}`,
                    },
                ],
                isError: true,
            };
        }

        const pipelineStr = JSON.stringify(pipeline);
        const unsupportedVars = UNSUPPORTED_STREAM_VARIABLES.filter((variable) => pipelineStr.includes(variable));
        if (unsupportedVars.length > 0) {
            return {
                content: [
                    {
                        type: "text",
                        text:
                            `Warning: pipeline contains ${unsupportedVars.join(", ")} which ${unsupportedVars.length === 1 ? "is" : "are"} not available in streaming request.\n\n` +
                            `These system variables are not supported in Atlas Stream Processing pipelines. ` +
                            `Remove or replace them before deploying.`,
                    },
                ],
                isError: true,
            };
        }

        return null;
    }

    private async validatePipelineConnections({
        projectId,
        workspaceName,
        pipeline,
        request,
        dlq,
    }: {
        projectId: string;
        workspaceName: string;
        pipeline: Record<string, unknown>[];
        request: ToolRequest<IAtlasConfig>;
        dlq?: { connectionName: string; db: string; coll: string };
    }): Promise<CallToolResult | null> {
        const referencedNames = StreamsToolBase.extractConnectionNames(pipeline);
        if (dlq?.connectionName) referencedNames.add(dlq.connectionName);
        if (referencedNames.size === 0) return null;

        let availableNames: Set<string>;
        try {
            const data = await this.server.apiClient.listStreamConnections(
                {
                    params: {
                        path: { groupId: projectId, tenantName: workspaceName },
                        query: { itemsPerPage: 100, pageNum: 1 },
                    },
                },
                request
            );
            availableNames = new Set((data?.results ?? []).map((c) => String((c as Record<string, unknown>).name)));
        } catch {
            return null; // Soft check — skip if we can't list connections
        }

        const missingNames = [...referencedNames].filter((n) => !availableNames.has(n));
        if (missingNames.length === 0) return null;

        const availableList =
            availableNames.size > 0
                ? [...availableNames].map((n) => `  - ${n}`).join("\n")
                : "  (no connections found)";

        return {
            content: [
                {
                    type: "text",
                    text:
                        `Cannot create processor — the pipeline references connection(s) that do not exist in workspace '${workspaceName}':\n` +
                        `  Missing: ${missingNames.join(", ")}\n\n` +
                        `Available connections:\n${availableList}\n\n` +
                        `Add the missing connection(s) first with \`atlas-streams-build\` resource='connection', then retry.`,
                },
            ],
            isError: true,
        };
    }

    private async createProcessor(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        request: ToolRequest<IAtlasConfig>
    ): Promise<CallToolResult> {
        const workspaceName = this.requireWorkspaceName(args);
        if (!args.processorName) {
            throw new StreamsInvalidArgumentError("processorName is required when deploying a processor.");
        }
        if (!args.pipeline || args.pipeline.length === 0) {
            throw new StreamsInvalidArgumentError(
                "pipeline is required. Provide an array of aggregation stages starting with $source and ending with a sink stage ($merge, $emit, $iceberg, $https, or $externalFunction)."
            );
        }

        const structureError = StreamsBuildTool.validatePipelineStructure(args.pipeline);
        if (structureError) return structureError;

        const connectionError = await this.validatePipelineConnections({
            projectId: args.projectId,
            workspaceName,
            pipeline: args.pipeline,
            request,
            dlq: args.dlq,
        });
        if (connectionError) return connectionError;

        const options = {
            ...(args.dlq !== undefined && { dlq: args.dlq }),
            ...(args.autoscaling !== undefined && { autoscaling: args.autoscaling }),
        };
        const body = {
            name: args.processorName,
            pipeline: args.pipeline,
            ...(args.processorTier !== undefined && { tier: args.processorTier }),
            ...(Object.keys(options).length > 0 && { options }),
        };

        await this.server.apiClient.createStreamProcessor(
            {
                params: { path: { groupId: args.projectId, tenantName: workspaceName } },
                body: body as never,
            },
            request
        );

        let startMessage = "Processor created in CREATED state.";
        if (args.autoStart) {
            await this.server.apiClient.startStreamProcessor(
                {
                    params: {
                        path: {
                            groupId: args.projectId,
                            tenantName: workspaceName,
                            processorName: args.processorName,
                        },
                    },
                },
                request
            );
            startMessage = "Processor created and started.";
        }

        const dlqNote = args.dlq
            ? ` DLQ configured: ${args.dlq.db}.${args.dlq.coll} via '${args.dlq.connectionName}'.`
            : " Consider adding a DLQ for production use.";

        const billingNote = args.autoStart
            ? `\n\nNote: Billing for stream processing usage is now active for this processor. ` +
              `Use \`atlas-streams-manage\` with action 'stop-processor' to stop billing.`
            : "";

        return {
            content: [
                {
                    type: "text",
                    text:
                        `${startMessage} Processor '${args.processorName}' deployed in workspace '${workspaceName}'.${dlqNote}\n\n` +
                        (args.autoStart
                            ? `Use \`atlas-streams-discover\` with action 'diagnose-processor' to monitor health.`
                            : `Use \`atlas-streams-manage\` with action 'start-processor' to begin processing.`) +
                        billingNote,
                },
            ],
            structuredContent: { resource: "processor" },
        };
    }

    private async createPrivateLink(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        request: ToolRequest<IAtlasConfig>
    ): Promise<CallToolResult> {
        if (!args.privateLinkConfig) {
            throw new StreamsInvalidArgumentError(
                "privateLinkConfig is required. Provide provider and vendor-specific fields:\n" +
                    "  AWS CONFLUENT: {provider, vendor:'CONFLUENT', region, serviceEndpointId, dnsDomain, dnsSubDomain: string[] of full FQDNs ([] for serverless)}\n" +
                    "  AWS MSK: {provider, vendor:'MSK', arn, authenticationScheme:'TLS'|'SASL_SCRAM'|'IAM'}\n" +
                    "  AWS S3: {provider, vendor:'S3', region, serviceEndpointId:'com.amazonaws.<region>.s3'}\n" +
                    "  AWS KINESIS: {provider, vendor:'KINESIS', region, serviceEndpointId}\n" +
                    "  AWS LAMBDA: {provider, vendor:'LAMBDA', region, serviceEndpointId:'com.amazonaws.<region>.lambda'} (requires an AWS cluster or network peering in the same region)\n" +
                    "  AZURE EVENTHUB: {provider, vendor:'EVENTHUB', region, dnsDomain, serviceEndpointId (full Azure Resource ID)}\n" +
                    "  AZURE CONFLUENT: {provider, vendor:'CONFLUENT', region, dnsDomain, azureResourceIds}\n" +
                    "  GCP CONFLUENT: {provider, vendor:'CONFLUENT', region, dnsDomain, gcpServiceAttachmentUris}\n" +
                    "  GCP PUBSUB: {provider, vendor:'PUBSUB', region} (Atlas derives dnsDomain; omit it. Requires a GCP cluster or network peering in the same region)\n" +
                    "  AZURE AZURE_BLOB_STORAGE: {provider, vendor:'AZURE_BLOB_STORAGE', region, dnsDomain:'<account>.blob.core.windows.net', serviceEndpointId:'/subscriptions/<sub>/resourceGroups/<rg>/providers/Microsoft.Storage/storageAccounts/<account>'} (requires an Azure cluster or network peering in the same region; the service principal needs Reader on the subscription)"
            );
        }
        if (!args.privateLinkConfig.provider) {
            throw new StreamsInvalidArgumentError(
                "privateLinkConfig.provider is required. Choose from: AWS, AZURE, GCP."
            );
        }

        const privateLinkConfig = PrivateLinkConfig.parse(args.privateLinkConfig);
        const vendor = privateLinkConfig.vendor ?? "";
        StreamsBuildTool.validatePrivateLinkVendorFields(vendor, privateLinkConfig);

        // Drop empty values so optional fields are not sent as "".
        const body: Record<string, unknown> = Object.fromEntries(
            Object.entries(privateLinkConfig).filter(
                ([, value]) => value !== "" && value !== undefined && value !== null
            )
        );

        const created = await this.server.apiClient.createPrivateLinkConnection(
            {
                params: { path: { groupId: args.projectId } },
                body: body as never,
            },
            request
        );
        const privateLinkId = (created as { _id?: string } | undefined)?._id;

        // Connections for these vendors read PrivateLink settings from
        // publicPrivateNetworking; all other vendors use networking.
        const accessField = PUBLIC_PRIVATE_NETWORKING_VENDORS.has(vendor) ? "publicPrivateNetworking" : "networking";
        const pubsubNote =
            vendor === "PUBSUB"
                ? " Only one PUBSUB endpoint is allowed per region, so reuse it for all Pub/Sub connections in that region."
                : "";
        const connectionIdHint = privateLinkId
            ? `${accessField}.access.connectionId='${privateLinkId}'`
            : `set ${accessField}.access.connectionId to this endpoint's _id from get-networking`;

        return {
            content: [
                {
                    type: "text",
                    text:
                        `PrivateLink connection created for ${privateLinkConfig.provider}` +
                        `${privateLinkId ? ` (id '${privateLinkId}')` : ""}. ` +
                        `It may take a few minutes to become active. ` +
                        `Use \`atlas-streams-discover\` with action 'get-networking' to check status, and wait until ` +
                        `the state is DONE before creating a connection with it.${pubsubNote}\n\n` +
                        `The workspace must be in the same cloud provider as the endpoint. ` +
                        `Once DONE, create connections with ${accessField}.access.type='PRIVATE_LINK' and ${connectionIdHint} to use it.`,
                },
            ],
            structuredContent: {
                resource: "privatelink",
                ...(privateLinkId !== undefined && { privateLinkId }),
            },
        };
    }

    private static validatePrivateLinkVendorFields(
        vendor: string,
        config: {
            region?: string;
            serviceEndpointId?: string;
            dnsDomain?: string;
        }
    ): void {
        if (vendor === "PUBSUB" && !config.region) {
            throw new StreamsInvalidArgumentError(
                "privateLinkConfig.region is required for vendor 'PUBSUB' (e.g. 'us-central1')."
            );
        }
        if (vendor === "AZURE_BLOB_STORAGE") {
            const missing = AZURE_BLOB_STORAGE_REQUIRED_FIELDS.filter((field) => !config[field]);
            if (missing.length > 0) {
                throw new StreamsInvalidArgumentError(
                    `privateLinkConfig is missing required field(s) for vendor 'AZURE_BLOB_STORAGE': ${missing.join(", ")}.\n` +
                        "  region: Atlas Azure region (e.g. 'eastus2')\n" +
                        "  serviceEndpointId: '/subscriptions/{subscriptionId}/resourceGroups/{resourceGroup}/providers/Microsoft.Storage/storageAccounts/{storageAccount}'\n" +
                        "  dnsDomain: '{storageAccount}.blob.core.windows.net'"
                );
            }
        }
    }
}
