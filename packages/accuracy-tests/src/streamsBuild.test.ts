import { formatUntrustedData } from "@mongodb-js/mcp-core";
import { describeAccuracyTests } from "./sdk/describeAccuracyTests.js";
import type { CallToolResult } from "@mongodb-js/mcp-types";
import { Matcher } from "./sdk/matcher.js";
import type { LLMToolCall } from "./sdk/accuracyResultStorage/resultStorage.js";
import { createStreamsDiscoverMock, myProcessor, populatedStreamsFixture } from "./streamsMocks.js";

/** Optional verbosity knob on atlas-streams-discover; only prompts asking for full details require "detailed". */
const optionalResponseFormat = Matcher.anyOf(Matcher.undefined, Matcher.value("concise"), Matcher.value("detailed"));

const projectId = "68f600519f16226591d054c0";
const workspaceName = "myworkspace";

// An established workspace: the sources, sinks and catalogs the processor prompts refer to
// already exist, along with one processor whose pipeline shows the topic and sink conventions.
const buildFixture = { ...populatedStreamsFixture, processors: [myProcessor] };

const mockedTools = {
    "atlas-list-projects": (): CallToolResult => {
        return {
            content: formatUntrustedData(
                {},
                "Found 1 projects",
                JSON.stringify([
                    {
                        name: "StreamsProject",
                        id: projectId,
                        orgId: "68f600589f16226591d054c1",
                        created: "N/A",
                    },
                ])
            ),
        };
    },
    "atlas-streams-discover": createStreamsDiscoverMock(buildFixture),
    "atlas-streams-build": (): CallToolResult => {
        return {
            content: [
                {
                    type: "text",
                    text: "Resource created successfully.",
                },
            ],
        };
    },
};

// For prompts that add connections: the workspace must not already contain the ones being created.
const mockedToolsWithout = (...connectionNames: string[]): typeof mockedTools => ({
    ...mockedTools,
    "atlas-streams-discover": createStreamsDiscoverMock({
        ...buildFixture,
        connections: buildFixture.connections.filter((c) => !connectionNames.includes(c.name)),
    }),
});

const optionalProjectDiscovery = [{ toolName: "atlas-list-projects", parameters: {}, optional: true }];

const optionalWorkspaceDiscovery = [
    ...optionalProjectDiscovery,
    {
        toolName: "atlas-streams-discover",
        parameters: { projectId, action: "list-workspaces", responseFormat: optionalResponseFormat },
        optional: true,
    },
];

// Simulate prior conversation context where the project was already established
const projectContext = `The user is working in Atlas project 'StreamsProject' (projectId: '${projectId}').`;

// Guard against extra optional params the LLM commonly includes
const optionalWorkspaceParams = {
    tier: Matcher.anyOf(Matcher.undefined, Matcher.anyValue),
    includeSampleData: Matcher.anyOf(Matcher.undefined, Matcher.anyValue),
};

const optionalConnectionParams = {
    connectionConfig: Matcher.anyOf(Matcher.undefined, Matcher.anyValue),
};

const optionalProcessorParams = {
    autoStart: Matcher.anyOf(Matcher.undefined, Matcher.anyValue),
    dlq: Matcher.anyOf(Matcher.undefined, Matcher.anyValue),
    processorTier: Matcher.anyOf(Matcher.undefined, Matcher.anyValue),
    autoscaling: Matcher.anyOf(Matcher.undefined, Matcher.anyValue),
};

describeAccuracyTests(
    [
        {
            prompt: "Create a new streams workspace called 'analytics' in AWS Virginia",
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalProjectDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        ...optionalWorkspaceParams,
                        projectId,
                        resource: "workspace",
                        workspaceName: "analytics",
                        cloudProvider: "AWS",
                        region: "VIRGINIA_USA",
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: `Add a Kafka connection named 'events' to workspace '${workspaceName}' with bootstrap server broker.example.com:9092, PLAIN authentication, username 'user1', and SASL_SSL security`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId,
                        resource: "connection",
                        workspaceName,
                        connectionName: "events",
                        connectionType: "Kafka",
                        connectionConfig: {
                            bootstrapServers: "broker.example.com:9092",
                            authentication: {
                                mechanism: "PLAIN",
                                username: "user1",
                                password: Matcher.anyOf(Matcher.undefined, Matcher.string()),
                            },
                            security: {
                                protocol: "SASL_SSL",
                            },
                        },
                    },
                },
            ],
            mockedTools: mockedToolsWithout("events"),
        },
        {
            prompt: `Add a Sample data connection to workspace '${workspaceName}'`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        ...optionalConnectionParams,
                        projectId,
                        resource: "connection",
                        workspaceName,
                        connectionName: Matcher.anyOf(Matcher.undefined, Matcher.string()),
                        connectionType: "Sample",
                    },
                },
            ],
            mockedTools: mockedToolsWithout("sample_stream_solar"),
        },
        {
            prompt: `Connect my Atlas cluster 'mycluster' to workspace '${workspaceName}'`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId,
                        resource: "connection",
                        workspaceName,
                        connectionName: Matcher.anyOf(Matcher.undefined, Matcher.string()),
                        connectionType: "Cluster",
                        connectionConfig: {
                            clusterName: "mycluster",
                            dbRoleToExecute: Matcher.anyOf(Matcher.undefined, Matcher.anyValue),
                        },
                    },
                },
            ],
            mockedTools: mockedToolsWithout("mycluster"),
        },
        {
            prompt: `Deploy a processor named 'etl' that reads from 'events' and writes to 'output' in workspace '${workspaceName}'`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        ...optionalProcessorParams,
                        projectId,
                        resource: "processor",
                        workspaceName,
                        processorName: "etl",
                        pipeline: Matcher.anyValue,
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: [
                `Add a Kafka connection named 'events' to workspace '${workspaceName}' with bootstrap server broker.example.com:9092`,
                `Now connect my Atlas cluster 'mycluster' to workspace '${workspaceName}'`,
                `Deploy a processor in workspace '${workspaceName}' that reads from Kafka connection 'events' and writes to 'mycluster' collection 'pipeline.output'`,
            ],
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        ...optionalConnectionParams,
                        projectId,
                        resource: "connection",
                        workspaceName,
                        connectionType: "Kafka",
                        connectionName: "events",
                    },
                },
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        ...optionalConnectionParams,
                        projectId,
                        resource: "connection",
                        workspaceName,
                        connectionName: Matcher.anyOf(Matcher.undefined, Matcher.string()),
                        connectionType: "Cluster",
                    },
                },
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        ...optionalProcessorParams,
                        projectId,
                        resource: "processor",
                        workspaceName,
                        pipeline: Matcher.anyValue,
                    },
                },
            ],
            mockedTools: mockedToolsWithout("events", "mycluster"),
        },
        {
            prompt: [
                `Add an S3 connection named 'archive' to workspace '${workspaceName}'`,
                "Use IAM role arn:aws:iam::123456789012:role/my-s3-role",
            ],
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId,
                        resource: "connection",
                        workspaceName,
                        connectionName: "archive",
                        connectionType: "S3",
                        connectionConfig: {
                            aws: {
                                roleArn: "arn:aws:iam::123456789012:role/my-s3-role",
                            },
                        },
                    },
                },
            ],
            mockedTools: mockedToolsWithout("archive"),
        },
        {
            prompt: `Add an HTTPS webhook connection named 'alerts' with URL https://hooks.example.com/webhook to workspace '${workspaceName}'`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId,
                        resource: "connection",
                        workspaceName,
                        connectionName: "alerts",
                        connectionType: "Https",
                        connectionConfig: {
                            url: "https://hooks.example.com/webhook",
                            headers: Matcher.anyOf(Matcher.undefined, Matcher.anyValue),
                        },
                    },
                },
            ],
            mockedTools: mockedToolsWithout("alerts"),
        },
        {
            prompt: [
                `Add an AWS Kinesis connection named 'kinesis-ingest' to workspace '${workspaceName}'`,
                "Use IAM role arn:aws:iam::123456789012:role/my-kinesis-role",
            ],
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId,
                        resource: "connection",
                        workspaceName,
                        connectionName: "kinesis-ingest",
                        connectionType: "AWSKinesisDataStreams",
                        connectionConfig: {
                            aws: {
                                roleArn: "arn:aws:iam::123456789012:role/my-kinesis-role",
                            },
                        },
                    },
                },
            ],
            mockedTools: mockedToolsWithout("kinesis-ingest"),
        },
        {
            prompt: [
                `Add an AWS Lambda connection named 'transform' to workspace '${workspaceName}'`,
                "Use IAM role arn:aws:iam::123456789012:role/my-lambda-role",
            ],
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId,
                        resource: "connection",
                        workspaceName,
                        connectionName: "transform",
                        connectionType: "AWSLambda",
                        connectionConfig: {
                            aws: {
                                roleArn: "arn:aws:iam::123456789012:role/my-lambda-role",
                            },
                        },
                    },
                },
            ],
            mockedTools: mockedToolsWithout("transform"),
        },
        {
            prompt: [
                `Add a GCP Pub/Sub connection named 'pubsub-out' to workspace '${workspaceName}'`,
                "Use GCP service account atlas-streams@my-project.iam.gserviceaccount.com",
            ],
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId,
                        resource: "connection",
                        workspaceName,
                        connectionName: "pubsub-out",
                        connectionType: "GCPPubSub",
                        connectionConfig: {
                            gcp: { serviceAccountId: "atlas-streams@my-project.iam.gserviceaccount.com" },
                        },
                    },
                },
            ],
            mockedTools: mockedToolsWithout("pubsub-out"),
        },
        {
            prompt: [
                `Add an Azure Blob Storage connection named 'blob-out' to workspace '${workspaceName}'`,
                "Use service principal 11111111-2222-3333-4444-555555555555 and storage account acmestorage",
            ],
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId,
                        resource: "connection",
                        workspaceName,
                        connectionName: "blob-out",
                        connectionType: "AzureBlobStorage",
                        connectionConfig: {
                            azure: {
                                servicePrincipalId: "11111111-2222-3333-4444-555555555555",
                                storageAccountName: "acmestorage",
                            },
                        },
                    },
                },
            ],
            mockedTools: mockedToolsWithout("blob-out"),
        },
        {
            prompt: [
                `Add a GCP Pub/Sub connection named 'pubsub-pl' to workspace '${workspaceName}'`,
                "Use GCP service account atlas-streams@my-project.iam.gserviceaccount.com",
                "and PrivateLink endpoint 64b7e9f1a2c3d4e5f6a7b8c9",
            ],
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId,
                        resource: "connection",
                        workspaceName,
                        connectionName: "pubsub-pl",
                        connectionType: "GCPPubSub",
                        connectionConfig: {
                            gcp: { serviceAccountId: "atlas-streams@my-project.iam.gserviceaccount.com" },
                            publicPrivateNetworking: {
                                access: { type: "PRIVATE_LINK", connectionId: "64b7e9f1a2c3d4e5f6a7b8c9" },
                            },
                        },
                    },
                },
            ],
            mockedTools: mockedToolsWithout("pubsub-pl"),
        },
        {
            prompt: [
                `Add an Azure Blob Storage connection named 'blob-pl' to workspace '${workspaceName}'`,
                "Use service principal 11111111-2222-3333-4444-555555555555 and storage account acmestorage",
                "and PrivateLink endpoint 64b7e9f1a2c3d4e5f6a7b8c9",
            ],
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId,
                        resource: "connection",
                        workspaceName,
                        connectionName: "blob-pl",
                        connectionType: "AzureBlobStorage",
                        connectionConfig: {
                            azure: {
                                servicePrincipalId: "11111111-2222-3333-4444-555555555555",
                                storageAccountName: "acmestorage",
                            },
                            publicPrivateNetworking: {
                                access: { type: "PRIVATE_LINK", connectionId: "64b7e9f1a2c3d4e5f6a7b8c9" },
                            },
                        },
                    },
                },
            ],
            mockedTools: mockedToolsWithout("blob-pl"),
        },
        {
            prompt: `Add a Confluent Schema Registry connection named 'registry' with URL https://schema-registry.example.com to workspace '${workspaceName}'`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        ...optionalConnectionParams,
                        projectId,
                        resource: "connection",
                        workspaceName,
                        connectionName: "registry",
                        connectionType: "SchemaRegistry",
                    },
                },
            ],
            mockedTools: mockedToolsWithout("registry"),
        },
        {
            prompt: `Deploy a processor named 'etl-safe' in workspace '${workspaceName}' that reads from 'events' topic 'raw-data' and writes to 'mycluster' collection 'processed.output', with a dead letter queue writing to connection 'dlq-cluster' database 'errors' collection 'failed'`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        ...optionalProcessorParams,
                        projectId,
                        resource: "processor",
                        workspaceName,
                        processorName: "etl-safe",
                        pipeline: Matcher.anyValue,
                        dlq: {
                            connectionName: "dlq-cluster",
                            db: "errors",
                            coll: "failed",
                        },
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: [
                "Set up an AWS PrivateLink connection for my streams project with ARN arn:aws:vpce:us-east-1:123456789012:vpc-endpoint/vpce-abc123 and DNS domain streaming.example.com",
                "No specific vendor, just use the default",
            ],
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalProjectDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId,
                        resource: "privatelink",
                        workspaceName: Matcher.undefined,
                        privateLinkConfig: {
                            provider: "AWS",
                            region: Matcher.anyOf(Matcher.undefined, Matcher.value("us-east-1")),
                            arn: Matcher.anyOf(
                                Matcher.value("arn:aws:vpce:us-east-1:123456789012:vpc-endpoint/vpce-abc123"),
                                Matcher.anyValue
                            ),
                            dnsDomain: Matcher.anyOf(Matcher.value("streaming.example.com"), Matcher.anyValue),
                            dnsSubDomain: Matcher.anyOf(Matcher.undefined, Matcher.anyValue),
                            vendor: Matcher.anyOf(Matcher.undefined, Matcher.value("GENERIC")),
                        },
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: "Set up an AWS S3 vendor PrivateLink connection in us-east-1 for my streams project with service endpoint com.amazonaws.us-east-1.s3",
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalProjectDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId: Matcher.anyOf(Matcher.value(projectId), Matcher.anyValue),
                        resource: Matcher.value("privatelink"),
                        workspaceName: Matcher.undefined,
                        privateLinkConfig: {
                            provider: Matcher.value("AWS"),
                            region: Matcher.value("us-east-1"),
                            vendor: Matcher.value("S3"),
                            serviceEndpointId: Matcher.anyOf(
                                Matcher.value("com.amazonaws.us-east-1.s3"),
                                Matcher.anyValue
                            ),
                        },
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: "Set up an AWS MSK vendor PrivateLink for my streams project using ARN arn:aws:kafka:us-east-1:123456789012:cluster/my-msk/abc-123",
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalProjectDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId: Matcher.anyOf(Matcher.value(projectId), Matcher.anyValue),
                        resource: Matcher.value("privatelink"),
                        workspaceName: Matcher.undefined,
                        privateLinkConfig: {
                            provider: Matcher.value("AWS"),
                            vendor: Matcher.value("MSK"),
                            arn: Matcher.value("arn:aws:kafka:us-east-1:123456789012:cluster/my-msk/abc-123"),
                        },
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: "Set up an AWS Kinesis PrivateLink in us-east-1 for my streams project",
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalProjectDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId: Matcher.anyOf(Matcher.value(projectId), Matcher.anyValue),
                        resource: Matcher.value("privatelink"),
                        workspaceName: Matcher.undefined,
                        privateLinkConfig: {
                            provider: Matcher.value("AWS"),
                            vendor: Matcher.value("KINESIS"),
                            region: Matcher.value("us-east-1"),
                        },
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: "Set up an Azure EventHub PrivateLink in eastus2 for my streams project with DNS domain mynamespace.servicebus.windows.net and endpoint ID /subscriptions/sub1/resourceGroups/rg1/providers/Microsoft.EventHub/namespaces/mynamespace",
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalProjectDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId: Matcher.anyOf(Matcher.value(projectId), Matcher.anyValue),
                        resource: Matcher.value("privatelink"),
                        workspaceName: Matcher.undefined,
                        privateLinkConfig: {
                            provider: Matcher.value("AZURE"),
                            vendor: Matcher.value("EVENTHUB"),
                            region: Matcher.value("eastus2"),
                            dnsDomain: Matcher.value("mynamespace.servicebus.windows.net"),
                            serviceEndpointId: Matcher.anyOf(
                                Matcher.value(
                                    "/subscriptions/sub1/resourceGroups/rg1/providers/Microsoft.EventHub/namespaces/mynamespace"
                                ),
                                Matcher.anyValue
                            ),
                        },
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: "Set up an Azure Confluent PrivateLink in eastus2 for my streams project with DNS domain pkc-abc123.eastus2.azure.confluent.cloud",
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalProjectDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId: Matcher.anyOf(Matcher.value(projectId), Matcher.anyValue),
                        resource: Matcher.value("privatelink"),
                        workspaceName: Matcher.undefined,
                        privateLinkConfig: {
                            provider: Matcher.value("AZURE"),
                            vendor: Matcher.value("CONFLUENT"),
                            region: Matcher.value("eastus2"),
                            dnsDomain: Matcher.value("pkc-abc123.eastus2.azure.confluent.cloud"),
                        },
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: "Set up a GCP Confluent vendor PrivateLink in us-central1 for my streams project with service attachment URI projects/my-project/regions/us-central1/serviceAttachments/confluent-attach-1",
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalProjectDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId: Matcher.anyOf(Matcher.value(projectId), Matcher.anyValue),
                        resource: Matcher.value("privatelink"),
                        workspaceName: Matcher.undefined,
                        privateLinkConfig: {
                            provider: Matcher.value("GCP"),
                            vendor: Matcher.value("CONFLUENT"),
                            region: Matcher.value("us-central1"),
                            gcpServiceAttachmentUris: Matcher.anyValue,
                        },
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: "Set up a GCP Pub/Sub Private Service Connect endpoint in us-central1 for my streams project",
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalProjectDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId: Matcher.anyOf(Matcher.value(projectId), Matcher.anyValue),
                        resource: Matcher.value("privatelink"),
                        workspaceName: Matcher.undefined,
                        privateLinkConfig: {
                            provider: Matcher.value("GCP"),
                            vendor: Matcher.value("PUBSUB"),
                            region: Matcher.value("us-central1"),
                        },
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: "Set up an Azure Blob Storage Private Link in eastus2 for storage account acmestorage in resource group rg1, subscription sub1, for my streams project",
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalProjectDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId: Matcher.anyOf(Matcher.value(projectId), Matcher.anyValue),
                        resource: Matcher.value("privatelink"),
                        workspaceName: Matcher.undefined,
                        privateLinkConfig: {
                            provider: Matcher.value("AZURE"),
                            vendor: Matcher.value("AZURE_BLOB_STORAGE"),
                            region: Matcher.value("eastus2"),
                            dnsDomain: Matcher.value("acmestorage.blob.core.windows.net"),
                            serviceEndpointId: Matcher.string(
                                (value) =>
                                    value.includes("/subscriptions/sub1/resourceGroups/rg1/") &&
                                    value.endsWith("/storageAccounts/acmestorage")
                            ),
                        },
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: `Create and immediately start a processor named 'live-etl' in workspace '${workspaceName}' that reads from 'events' and writes to 'mycluster' collection 'output.data'`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        ...optionalProcessorParams,
                        projectId,
                        resource: "processor",
                        workspaceName,
                        processorName: "live-etl",
                        pipeline: Matcher.anyValue,
                        autoStart: true,
                    },
                },
            ],
            mockedTools,
        },
        {
            // Verifies the $iceberg example in the atlas-streams-build tool description:
            // given an Iceberg sink request, the agent should build a pipeline whose
            // last stage is $iceberg with the documented shape, not fall back to $merge/$emit.
            prompt:
                `Deploy a processor named 'iceberg-sink' in workspace '${workspaceName}' that reads from 'events' ` +
                `and writes to an Apache Iceberg table on the S3 connection 'archive': bucket 'acme-lakehouse', database 'warehouse', table 'sales', path 'sales-cdc'`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        ...optionalProcessorParams,
                        projectId,
                        resource: "processor",
                        workspaceName,
                        processorName: "iceberg-sink",
                        pipeline: Matcher.anyValue,
                    },
                },
            ],
            mockedTools,
            customScorer: (baselineScore: number, actualToolCalls: LLMToolCall[]): number => {
                const build = actualToolCalls.find(
                    (call) => call.toolName === "atlas-streams-build" && call.parameters.resource === "processor"
                );
                const pipeline = build?.parameters.pipeline;
                if (!Array.isArray(pipeline) || pipeline.length === 0) {
                    return 0;
                }
                const lastStage = pipeline[pipeline.length - 1] as Record<string, unknown> | undefined;
                const icebergStage = lastStage?.["$iceberg"] as Record<string, unknown> | undefined;
                if (!icebergStage) {
                    return 0;
                }
                const { connectionName, bucket, databaseName, tableName, path } = icebergStage;
                return connectionName === "archive" &&
                    bucket === "acme-lakehouse" &&
                    databaseName === "warehouse" &&
                    tableName === "sales" &&
                    path === "sales-cdc"
                    ? baselineScore
                    : 0;
            },
        },
        {
            // Verifies the $throttle guidance in the atlas-streams-build tool description:
            // when the user asks for a rate limit, the agent should add a $throttle stage
            // in the main pipeline, after $source and before the sink.
            prompt:
                `Deploy a processor named 'throttled-sink' in workspace '${workspaceName}' that reads from 'events' ` +
                `and writes to the Atlas cluster connection 'mycluster' collection 'output.data', limited to at most 500 messages per second`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        ...optionalProcessorParams,
                        projectId,
                        resource: "processor",
                        workspaceName,
                        processorName: "throttled-sink",
                        pipeline: Matcher.anyValue,
                    },
                },
            ],
            mockedTools,
            customScorer: (baselineScore: number, actualToolCalls: LLMToolCall[]): number => {
                const build = actualToolCalls.find(
                    (call) => call.toolName === "atlas-streams-build" && call.parameters.resource === "processor"
                );
                const pipeline = build?.parameters.pipeline;
                if (!Array.isArray(pipeline)) {
                    return 0;
                }
                const stages = pipeline as Array<Record<string, unknown>>;
                const throttleIndex = stages.findIndex((stage) => "$throttle" in stage);
                if (throttleIndex <= 0 || throttleIndex === stages.length - 1) {
                    return 0;
                }
                const throttle = stages[throttleIndex]?.["$throttle"] as Record<string, unknown> | undefined;
                return "$source" in (stages[0] ?? {}) && throttle?.messagesPerSec === 500 ? baselineScore : 0;
            },
        },
        {
            // Verifies the Unity catalog connection and warehouse syntax from the public Streams UI.
            prompt:
                `Deploy processor 'unity-iceberg-sink' in workspace '${workspaceName}' that reads from 'events' ` +
                `and writes an Iceberg table to the existing S3 connection 'archive' in bucket 'acme-lakehouse'. ` +
                `Register the table in the Unity DataCatalog connection 'unity_catalog', using warehouse 'analytics'.`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        ...optionalProcessorParams,
                        projectId,
                        resource: "processor",
                        workspaceName,
                        processorName: "unity-iceberg-sink",
                        pipeline: Matcher.anyValue,
                    },
                },
            ],
            mockedTools,
            customScorer: (baselineScore: number, actualToolCalls: LLMToolCall[]): number => {
                const build = actualToolCalls.find(
                    (call) => call.toolName === "atlas-streams-build" && call.parameters.resource === "processor"
                );
                const pipeline = build?.parameters.pipeline;
                if (!Array.isArray(pipeline) || pipeline.length === 0) return 0;
                const lastStage = pipeline[pipeline.length - 1] as Record<string, unknown> | undefined;
                const icebergStage = lastStage?.["$iceberg"] as Record<string, unknown> | undefined;
                const catalog = icebergStage?.catalog as Record<string, unknown> | undefined;
                return icebergStage?.connectionName === "archive" &&
                    catalog?.type === "unity" &&
                    catalog.connectionName === "unity_catalog" &&
                    catalog.warehouse === "analytics"
                    ? baselineScore
                    : 0;
            },
        },
        {
            prompt: `Create processor 'autoscale-orders' in workspace '${workspaceName}' at SP10 with autoscaling between SP5 and SP30. Use the existing 'events' source and 'output' sink.`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        ...optionalProcessorParams,
                        projectId,
                        resource: "processor",
                        workspaceName,
                        processorName: "autoscale-orders",
                        pipeline: Matcher.anyValue,
                        processorTier: "SP10",
                        autoscaling: { enabled: true, minTier: "SP5", maxTier: "SP30" },
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: "Create a production streams workspace called 'prod-analytics' in AWS Oregon with SP30 tier and no sample data",
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalProjectDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        projectId,
                        resource: "workspace",
                        workspaceName: "prod-analytics",
                        cloudProvider: "AWS",
                        region: "OREGON_USA",
                        tier: "SP30",
                        includeSampleData: false,
                    },
                },
            ],
            mockedTools,
        },
        {
            // Verifies the cluster $source db/coll optionality in the pipeline
            // description: "copy every collection in this database" means a $source
            // with db and no coll (whole-database watch), not one processor per collection.
            prompt:
                `Deploy a processor named 'db-copy' in workspace '${workspaceName}' that copies every collection ` +
                `in the 'sales' database from the Atlas cluster connection 'mycluster' and writes them to ` +
                `the 'backup' database on the same cluster`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        ...optionalProcessorParams,
                        projectId,
                        resource: "processor",
                        workspaceName,
                        processorName: "db-copy",
                        pipeline: Matcher.anyValue,
                    },
                },
            ],
            mockedTools,
            customScorer: (baselineScore: number, actualToolCalls: LLMToolCall[]): number => {
                const builds = actualToolCalls.filter(
                    (call) => call.toolName === "atlas-streams-build" && call.parameters.resource === "processor"
                );
                if (builds.length !== 1) {
                    return 0;
                }
                const stages = builds[0]?.parameters.pipeline as Array<Record<string, unknown>> | undefined;
                if (!Array.isArray(stages) || stages.length === 0) {
                    return 0;
                }
                const source = stages[0]?.["$source"] as Record<string, unknown> | undefined;
                return source && source.connectionName === "mycluster" && source.db === "sales" && !("coll" in source)
                    ? baselineScore
                    : 0;
            },
        },
        {
            prompt: "Create a streams workspace 'eu-analytics' on Azure in West Europe",
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalProjectDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        ...optionalWorkspaceParams,
                        projectId,
                        resource: "workspace",
                        workspaceName: "eu-analytics",
                        cloudProvider: "AZURE",
                        region: "westeurope",
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: "Set up a GCP streams workspace 'asia-proc' in us-central1",
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalProjectDiscovery,
                {
                    toolName: "atlas-streams-build",
                    parameters: {
                        ...optionalWorkspaceParams,
                        projectId,
                        resource: "workspace",
                        workspaceName: "asia-proc",
                        cloudProvider: "GCP",
                        region: "US_CENTRAL1",
                    },
                },
            ],
            mockedTools,
        },
    ],
    {}
);
