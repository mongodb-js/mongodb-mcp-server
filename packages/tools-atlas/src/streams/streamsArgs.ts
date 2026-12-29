import { z } from "zod";
import { AtlasArgs } from "../args.js";

const ALLOWED_STREAMS_NAME_REGEX = /^[a-zA-Z0-9_-]+$/;
const ALLOWED_STREAMS_NAME_ERROR = "Name can only contain ASCII letters, numbers, hyphens, and underscores";

export const StreamsTier = z.enum(["SP2", "SP5", "SP10", "SP30", "SP50"]);

export type StreamsTierValue = z.infer<typeof StreamsTier>;

/** True when `tier` ranks strictly above `cap` in the Streams tier ordering. */
export const tierExceeds = (tier: StreamsTierValue, cap: StreamsTierValue): boolean =>
    StreamsTier.options.indexOf(tier) > StreamsTier.options.indexOf(cap);

export const DataCatalogProvider = z.enum(["DATABRICKS_UNITY", "SNOWFLAKE_HORIZON"]);
export type DataCatalogProviderValue = z.infer<typeof DataCatalogProvider>;

const DatabricksCatalogSettings = z.strictObject({
    authentication: z
        .strictObject({
            clientId: z.string().optional().describe("Databricks service principal OAuth client ID."),
            clientSecret: z.string().optional().describe("Sensitive Databricks OAuth client secret."),
        })
        .optional(),
});

const SnowflakeCatalogSettings = z.strictObject({
    authentication: z
        .strictObject({
            account: z.string().optional().describe("Snowflake account identifier."),
            user: z.string().optional().describe("Snowflake service user."),
            role: z.string().optional().describe("Snowflake role for Iceberg catalog access."),
            privateKey: z.string().optional().describe("Sensitive unencrypted PKCS#8 PEM private key."),
        })
        .optional(),
});

const CatalogUrl = z
    .string()
    .describe(
        "Base HTTPS URL only (no REST path): Databricks *.cloud.databricks.com or *.azuredatabricks.net; Snowflake *.snowflakecomputing.com."
    );

export const DATA_CATALOG_CONFIG = {
    DATABRICKS_UNITY: {
        settingsKey: "databricks",
        secretField: "clientSecret",
        suffixes: [".cloud.databricks.com", ".azuredatabricks.net"],
        authFields: Object.keys(DatabricksCatalogSettings.shape.authentication.unwrap().shape),
        schema: z.strictObject({
            catalogProvider: z.literal("DATABRICKS_UNITY").optional(),
            catalogUrl: CatalogUrl.optional(),
            databricks: DatabricksCatalogSettings.optional(),
        }),
    },
    SNOWFLAKE_HORIZON: {
        settingsKey: "snowflake",
        secretField: "privateKey",
        suffixes: [".snowflakecomputing.com"],
        authFields: Object.keys(SnowflakeCatalogSettings.shape.authentication.unwrap().shape),
        schema: z.strictObject({
            catalogProvider: z.literal("SNOWFLAKE_HORIZON").optional(),
            catalogUrl: CatalogUrl.optional(),
            snowflake: SnowflakeCatalogSettings.optional(),
        }),
    },
} as const;

export function dataCatalogUrlValidationError(
    urlValue: string,
    provider: DataCatalogProviderValue
): string | undefined {
    let url: URL;
    try {
        url = new URL(urlValue.trim());
    } catch {
        return "catalogUrl must be a valid HTTPS base URL.";
    }
    if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        (url.pathname !== "" && url.pathname !== "/") ||
        url.search ||
        url.hash
    ) {
        return "catalogUrl must be an HTTPS account/workspace base URL only; omit credentials, query, fragment, and REST path.";
    }

    const { suffixes } = DATA_CATALOG_CONFIG[provider];
    if (!suffixes.some((suffix) => url.hostname.toLowerCase().endsWith(suffix))) {
        const hosts = suffixes.map((suffix) => `*${suffix}`).join(" or ");
        return `catalogUrl host for '${provider}' must end in ${hosts}.`;
    }
    return undefined;
}

/** Networking access types supported by Kafka, S3, and Kinesis connections. */
const StreamsNetworkingAccessType = z.enum(["PUBLIC", "VPC", "PRIVATE_LINK", "TRANSIT_GATEWAY"]);

/** Networking access types supported by connections that use publicPrivateNetworking. */
export const StreamsPrivateLinkAccessType = z.enum(["PUBLIC", "PRIVATE_LINK"]);

const DBRoleType = z.enum(["BUILT_IN", "CUSTOM"]).default("BUILT_IN");

/** Typed schema for connectionConfig — all fields optional to support elicitation of partial configs. */
export const ConnectionConfig = z
    .object({
        // Kafka
        bootstrapServers: z
            .union([z.string(), z.array(z.string())])
            .transform((val) => (Array.isArray(val) ? val.join(",") : val))
            .optional()
            .describe(
                "Comma-separated Kafka broker addresses (e.g. 'broker1:9092,broker2:9092'). " +
                    "Also accepts an array of strings, which will be joined with commas."
            ),
        authentication: z
            .object({
                mechanism: z.enum(["PLAIN", "SCRAM-256", "SCRAM-512", "OAUTHBEARER", "AWS_MSK_IAM"]).optional(),
                username: z.string().optional(),
                password: z.string().optional(),
                aws: z
                    .object({
                        roleArn: z
                            .string()
                            .optional()
                            .describe("IAM role ARN registered via Atlas Cloud Provider Access."),
                    })
                    .passthrough()
                    .optional()
                    .describe("AWS configuration for AWS_MSK_IAM Kafka authentication."),
            })
            .passthrough()
            .optional()
            .describe("Kafka authentication config."),
        security: z
            .object({
                protocol: z.enum(["SASL_SSL", "SASL_PLAINTEXT", "SSL"]).optional(),
            })
            .passthrough()
            .optional()
            .describe("Kafka security config."),
        // Cluster
        clusterName: z.string().optional().describe("Atlas cluster name for Cluster connections."),
        dbRoleToExecute: z
            .object({
                role: z.string().optional(),
                type: DBRoleType.optional().describe("Optional; defaults to BUILT_IN. Pass CUSTOM for custom roles."),
            })
            .optional()
            .describe("Database role to execute with. If omitted, the tool asks for the role name."),
        // AWS (S3, Kinesis, Lambda)
        aws: z
            .object({
                roleArn: z.string().optional().describe("IAM role ARN registered via Atlas Cloud Provider Access."),
                testBucket: z.string().optional().describe("S3 test bucket name (optional, S3 only)."),
            })
            .passthrough()
            .optional()
            .describe("AWS config for S3, Kinesis, and Lambda connections."),
        // GCP (Pub/Sub)
        gcp: z
            .object({
                serviceAccountId: z
                    .string()
                    .optional()
                    .describe(
                        "Email address of the GCP service account that Atlas Streams uses to access Pub/Sub. " +
                            "Must be registered in this Atlas project via Cloud Provider Access."
                    ),
            })
            .passthrough()
            .optional()
            .describe("GCP config for Pub/Sub connections."),
        // Azure (Blob Storage)
        azure: z
            .object({
                servicePrincipalId: z
                    .string()
                    .optional()
                    .describe(
                        "Unique ID of the Azure service principal that has access to the storage account. " +
                            "Must be registered in this Atlas project via Cloud Provider Access."
                    ),
                storageAccountName: z
                    .string()
                    .optional()
                    .describe(
                        "Name of the Azure storage account to connect to. 3-24 letters and numbers only. Mixed-case input is lowercased automatically."
                    ),
                region: z
                    .string()
                    .optional()
                    .describe(
                        "Deprecated. Atlas derives the region from the storage account and overwrites this value, so omit it."
                    ),
            })
            .passthrough()
            .optional()
            .describe("Azure config for Blob Storage connections."),
        // Https
        url: z.string().optional().describe("Webhook URL for Https connections."),
        headers: z.record(z.string(), z.string()).optional().describe("HTTP headers for Https connections."),
        // SchemaRegistry
        provider: z
            .string()
            .optional()
            .describe(
                "Schema registry provider (e.g. 'CONFLUENT'). Only for SchemaRegistry connections. Defaults to 'CONFLUENT'."
            ),
        schemaRegistryUrls: z
            .union([z.array(z.string()), z.string()])
            .transform((val) => (typeof val === "string" ? val.split(",").map((s) => s.trim()) : val))
            .optional()
            .describe(
                "Schema registry URL(s) as an array of strings. " +
                    "Also accepts a single comma-separated string, which will be split into an array."
            ),
        schemaRegistryAuthentication: z
            .object({
                type: z.enum(["USER_INFO", "SASL_INHERIT"]).optional(),
                username: z.string().optional(),
                password: z.string().optional(),
            })
            .passthrough()
            .optional()
            .describe("Schema registry auth. Defaults to USER_INFO."),
        // Iceberg Data Catalog
        catalogProvider: DataCatalogProvider.optional().describe(
            "Catalog provider for a DataCatalog connection: DATABRICKS_UNITY or SNOWFLAKE_HORIZON."
        ),
        catalogUrl: CatalogUrl.optional(),
        databricks: DatabricksCatalogSettings.optional().describe(
            "Required for catalogProvider DATABRICKS_UNITY; do not combine with snowflake."
        ),
        snowflake: SnowflakeCatalogSettings.optional().describe(
            "Required for catalogProvider SNOWFLAKE_HORIZON; do not combine with databricks."
        ),
        // networking: Kafka, S3, and Kinesis (PUBLIC | VPC | PRIVATE_LINK | TRANSIT_GATEWAY)
        networking: z
            .object({
                access: z
                    .object({
                        type: StreamsNetworkingAccessType.optional(),
                        connectionId: z.string().optional(),
                    })
                    .passthrough()
                    .optional(),
            })
            .passthrough()
            .optional()
            .describe(
                "Networking access for Kafka, S3, and Kinesis connections. " +
                    "Set access.type to PUBLIC, VPC, PRIVATE_LINK, or TRANSIT_GATEWAY. " +
                    "For GCPPubSub, AzureBlobStorage, and AWSLambda connections use publicPrivateNetworking."
            ),
        // publicPrivateNetworking: AWSLambda, GCPPubSub, and AzureBlobStorage (PUBLIC | PRIVATE_LINK)
        publicPrivateNetworking: z
            .object({
                access: z
                    .object({
                        type: StreamsPrivateLinkAccessType.optional(),
                        connectionId: z
                            .string()
                            .optional()
                            .describe(
                                "PrivateLink endpoint ID (24-character hex string), as returned by atlas-streams-discover action 'get-networking'."
                            ),
                    })
                    .passthrough()
                    .optional(),
            })
            .passthrough()
            .optional()
            .describe(
                "Networking access for GCPPubSub, AzureBlobStorage, and AWSLambda connections. " +
                    "Set access.type to PUBLIC or PRIVATE_LINK. " +
                    "For private networking set access.connectionId to a PrivateLink endpoint ID."
            ),
    })
    .passthrough();

export const StreamsConnectionConfig = z.union([
    DATA_CATALOG_CONFIG.DATABRICKS_UNITY.schema,
    DATA_CATALOG_CONFIG.SNOWFLAKE_HORIZON.schema,
    ConnectionConfig.extend({
        catalogProvider: z.never().optional(),
        catalogUrl: z.never().optional(),
        databricks: z.never().optional(),
        snowflake: z.never().optional(),
    }),
]);

const IcebergCatalog = z.discriminatedUnion("type", [
    z.looseObject({ type: z.enum(["hadoop", "glue"]) }),
    ...(["unity", "horizon"] as const).map((type) => {
        const connectionError = `Catalog connectionName is required for '${type}'. Create or inspect a DataCatalog connection first.`;
        const warehouseError = `Catalog warehouse is required for '${type}' (Unity catalog name or Snowflake database).`;
        return z.looseObject({
            type: z.literal(type),
            connectionName: z.string(connectionError).trim().min(1, connectionError),
            warehouse: z.string(warehouseError).trim().min(1, warehouseError),
        });
    }),
]);

const IcebergStage = z.looseObject({ catalog: IcebergCatalog.optional() });

export const StreamsPipeline = z.array(z.record(z.string(), z.unknown())).superRefine((pipeline, context) => {
    pipeline.forEach((stage, stageIndex) => {
        if (stage.$iceberg === undefined) return;
        const parsed = IcebergStage.safeParse(stage.$iceberg);
        if (parsed.success) return;
        for (const issue of parsed.error.issues) {
            context.addIssue({
                code: "custom",
                path: [stageIndex, "$iceberg", ...issue.path],
                message:
                    issue.code === "invalid_union"
                        ? "Catalog type must be hadoop, glue, unity, or horizon."
                        : issue.message,
            });
        }
    });
});

/** PrivateLink vendors accepted by the API. Input is normalized to uppercase. */
const StreamsPrivateLinkVendor = z
    .string()
    .transform((value) => value.toUpperCase())
    .pipe(
        z.enum(["CONFLUENT", "MSK", "EVENTHUB", "GENERIC", "KINESIS", "S3", "PUBSUB", "AZURE_BLOB_STORAGE", "LAMBDA"])
    );

/** Typed schema for privateLinkConfig — provider is required, all other fields optional and per-provider. */
export const PrivateLinkConfig = z
    .object({
        // Common
        provider: AtlasArgs.cloudProvider().describe("Cloud provider for the PrivateLink endpoint. Required."),
        region: z
            .string()
            .optional()
            .describe(
                "Cloud region for the PrivateLink endpoint. Required for all vendors except AWS MSK. Use cloud-native region names: AWS 'us-east-1', Azure 'eastus2', GCP 'us-central1'."
            ),
        // AWS
        vendor: StreamsPrivateLinkVendor.optional().describe(
            "PrivateLink vendor. If the user does not specify a vendor, ask them which vendor to use before proceeding. If they decline or say none, omit this field — the Atlas API will default to GENERIC. Valid values — AWS: 'CONFLUENT', 'MSK', 'KINESIS', 'S3', 'LAMBDA'. Azure: 'EVENTHUB', 'CONFLUENT', 'AZURE_BLOB_STORAGE'. GCP: 'CONFLUENT', 'PUBSUB'."
        ),
        arn: z.string().optional().describe("Amazon Resource Name (ARN). Required for AWS MSK vendor."),
        authenticationScheme: z
            .enum(["TLS", "SASL_SCRAM", "IAM"])
            .optional()
            .describe(
                "Authentication scheme for an AWS MSK PrivateLink endpoint. Use 'IAM' for MSK IAM authentication, 'SASL_SCRAM' for SCRAM, or 'TLS' for mutual TLS."
            ),
        dnsDomain: z
            .string()
            .optional()
            .describe(
                "DNS domain hostname. Required for AWS CONFLUENT, AZURE EVENTHUB, AZURE CONFLUENT, AZURE AZURE_BLOB_STORAGE ('<storageAccount>.blob.core.windows.net'), and GCP CONFLUENT. For GCP PUBSUB Atlas derives it — omit it."
            ),
        dnsSubDomain: z
            .array(z.string())
            .optional()
            .describe(
                "DNS subdomains. Each value must contain the dnsDomain. Required for AWS CONFLUENT (use [] for serverless clusters)."
            ),
        // Azure
        serviceEndpointId: z
            .string()
            .optional()
            .describe(
                "Service endpoint ID. Required for AWS CONFLUENT, AWS S3, AWS KINESIS, AWS LAMBDA ('com.amazonaws.{region}.lambda'), AZURE EVENTHUB, and AZURE AZURE_BLOB_STORAGE (Azure Resource Manager path: '/subscriptions/{subscriptionId}/resourceGroups/{resourceGroup}/providers/Microsoft.Storage/storageAccounts/{storageAccount}'). Do NOT provide for AZURE CONFLUENT, GCP CONFLUENT, or GCP PUBSUB."
            ),
        azureResourceIds: z
            .array(z.string())
            .optional()
            .describe(
                "Azure Resource IDs. Required for AZURE CONFLUENT (instead of serviceEndpointId). Do NOT provide for AZURE EVENTHUB or AZURE_BLOB_STORAGE."
            ),
        // GCP
        gcpServiceAttachmentUris: z
            .array(z.string())
            .optional()
            .describe("GCP Private Service Connect attachment URIs. Required for GCP CONFLUENT."),
    })
    .passthrough();

export const StreamsAutoscaling = z.object({
    enabled: z
        .boolean()
        .optional()
        .describe("Enable autoscaling. Explicit false disables autoscaling and clears its configuration."),
    minTier: StreamsTier.nullable()
        .optional()
        .describe("Autoscaling floor. Null resets the floor to the workspace default tier."),
    maxTier: StreamsTier.nullable()
        .optional()
        .describe("Autoscaling ceiling. Null resets the ceiling to the workspace maximum tier."),
});

type StreamsAutoscalingValue = z.infer<typeof StreamsAutoscaling>;

/**
 * Normalizes an Atlas `StreamsAutoscaling` response for tool structured output.
 * Atlas omits `autoscaling` when disabled/cleared (the generated client schema still
 * types it nullable), and `enabled` is always a boolean on reads; the object may also
 * carry a read-only `links` array. This projects only the declared fields
 * (enabled/minTier/maxTier) and maps null/cleared to `undefined` (omitted), so the
 * tool's non-null `StreamsAutoscaling` surface never carries null or undeclared keys.
 */
export function toStreamsAutoscaling(
    data:
        | {
              enabled?: boolean | null;
              minTier?: z.infer<typeof StreamsTier> | null;
              maxTier?: z.infer<typeof StreamsTier> | null;
          }
        | null
        | undefined
): StreamsAutoscalingValue | undefined {
    if (data === undefined) return undefined;
    if (data === null) return undefined;
    return {
        ...(data.enabled !== undefined && data.enabled !== null && { enabled: data.enabled }),
        ...(data.minTier !== undefined && { minTier: data.minTier }),
        ...(data.maxTier !== undefined && { maxTier: data.maxTier }),
    };
}

/**
 * Azure storage account names are always lowercase and the Atlas API rejects
 * mixed-case names, so normalize instead of making the user retry. Returns a new
 * config and leaves the input untouched.
 */
export function lowercaseAzureStorageAccountName<T extends object>(config: T): T {
    const azure = (config as { azure?: unknown }).azure;
    if (typeof azure !== "object" || azure === null) {
        return config;
    }
    const { storageAccountName } = azure as { storageAccountName?: unknown };
    if (typeof storageAccountName !== "string") {
        return config;
    }
    return { ...config, azure: { ...azure, storageAccountName: storageAccountName.toLowerCase() } };
}

export const StreamsArgs = {
    workspaceName: (): z.ZodString =>
        z
            .string()
            .min(1, "Workspace name is required")
            .max(64, "Workspace name must be 64 characters or less")
            .regex(ALLOWED_STREAMS_NAME_REGEX, ALLOWED_STREAMS_NAME_ERROR),

    processorName: (): z.ZodString =>
        z
            .string()
            .min(1, "Processor name is required")
            .max(64, "Processor name must be 64 characters or less")
            .regex(ALLOWED_STREAMS_NAME_REGEX, ALLOWED_STREAMS_NAME_ERROR),

    connectionName: (): z.ZodString =>
        z
            .string()
            .min(1, "Connection name is required")
            .max(64, "Connection name must be 64 characters or less")
            .regex(ALLOWED_STREAMS_NAME_REGEX, ALLOWED_STREAMS_NAME_ERROR),

    resourceName: (): z.ZodString =>
        z
            .string()
            .min(1, "Resource name is required")
            .max(64, "Resource name must be 64 characters or less")
            .regex(ALLOWED_STREAMS_NAME_REGEX, ALLOWED_STREAMS_NAME_ERROR),

    peeringId: (): z.ZodString =>
        z
            .string()
            .min(1, "Peering ID is required")
            .max(64, "Peering ID must be 64 characters or less")
            .regex(ALLOWED_STREAMS_NAME_REGEX, ALLOWED_STREAMS_NAME_ERROR),
};
