import { formatUntrustedData } from "@mongodb-js/mcp-core";
import type { CallToolResult } from "@mongodb-js/mcp-types";

const streamsProjectId = "68f600519f16226591d054c0";
const streamsWorkspaceName = "myworkspace";
const streamsProcessorName = "myprocessor";

type StreamsConnectionFixture = Record<string, unknown> & { name: string; type: string; state: string };

type StreamsProcessorFixture = {
    _id: string;
    name: string;
    state: "STARTED" | "STOPPED" | "CREATED" | "FAILED";
    tier?: string;
    effectiveTier?: string;
    pipeline: Record<string, unknown>[];
    options?: {
        dlq?: { connectionName: string; db: string; coll: string };
        autoscaling?: { enabled: boolean; minTier: string; maxTier: string };
    };
    stats?: Record<string, unknown>;
};

type StreamsPrivateLinkFixture = Record<string, unknown> & { _id: string };

type StreamsDiscoverFixture = {
    workspaceName: string;
    connections: StreamsConnectionFixture[];
    processors: StreamsProcessorFixture[];
    privateLinks: StreamsPrivateLinkFixture[];
};

const kafkaEvents: StreamsConnectionFixture = {
    name: "events",
    type: "Kafka",
    state: "READY",
    bootstrapServers: "broker.example.com:9092",
    authentication: { mechanism: "PLAIN", username: "user1" },
    security: { protocol: "SASL_SSL" },
    networking: { access: { type: "PUBLIC" } },
    config: { "auto.offset.reset": "earliest" },
};

const sampleSolar: StreamsConnectionFixture = {
    name: "sample_stream_solar",
    type: "Sample",
    state: "READY",
};

const clusterConnection = (name: string, clusterName: string): StreamsConnectionFixture => ({
    name,
    type: "Cluster",
    state: "READY",
    clusterName,
    clusterGroupId: streamsProjectId,
    dbRoleToExecute: { role: "readWriteAnyDatabase", type: "BUILT_IN" },
});

const s3Archive: StreamsConnectionFixture = {
    name: "archive",
    type: "S3",
    state: "READY",
    aws: { roleArn: "arn:aws:iam::123456789012:role/my-s3-role", testBucket: "acme-lakehouse" },
    networking: { access: { type: "PUBLIC" } },
};

const unityCatalog: StreamsConnectionFixture = {
    name: "unity_catalog",
    type: "DataCatalog",
    state: "READY",
    catalogProvider: "DATABRICKS",
    catalogUrl: "https://dbc-1234abcd-5678.cloud.databricks.com/api/2.1/unity-catalog/iceberg-rest",
    databricks: { authentication: { clientId: "8f1c2e7a-0000-4b6d-9c3e-1a2b3c4d5e6f" } },
};

const httpsAlerts: StreamsConnectionFixture = {
    name: "alerts",
    type: "Https",
    state: "READY",
    url: "https://hooks.example.com/webhook",
    headers: {},
};

const gcpPubSub: StreamsConnectionFixture = {
    name: "pubsub-pl",
    type: "GCPPubSub",
    state: "READY",
    gcp: { serviceAccountId: "atlas-streams@my-project.iam.gserviceaccount.com" },
    publicPrivateNetworking: { access: { type: "PRIVATE_LINK", connectionId: "64b7e9f1a2c3d4e5f6a7b8c9" } },
};

/** The connections of a workspace that already has its sources, sinks, catalogs and DLQ cluster set up. */
const populatedStreamsConnections: StreamsConnectionFixture[] = [
    sampleSolar,
    kafkaEvents,
    clusterConnection("mycluster", "mycluster"),
    clusterConnection("output", "mycluster"),
    clusterConnection("dlq-cluster", "mycluster"),
    s3Archive,
    unityCatalog,
    httpsAlerts,
    gcpPubSub,
];

const eventsSource = { $source: { connectionName: "events", topic: "events" } };

export const myProcessor: StreamsProcessorFixture = {
    _id: "6820f1a2b3c4d5e6f7a8b9c0",
    name: streamsProcessorName,
    state: "STOPPED",
    tier: "SP10",
    effectiveTier: "SP10",
    pipeline: [
        eventsSource,
        { $addFields: { ingestedAt: "$_ts" } },
        { $merge: { into: { connectionName: "output", db: "analytics", coll: "events" } } },
    ],
    options: { dlq: { connectionName: "dlq-cluster", db: "errors", coll: "myprocessor_dlq" } },
    stats: {
        stateChangedAt: "2026-12-07T21:14:03Z",
        inputMessageCount: 182340,
        outputMessageCount: 182211,
        dlqMessageCount: 129,
        inputMessageSize: 91170000,
        outputMessageSize: 95810000,
        dlqMessageSize: 64500,
    },
};

const etlProcessor: StreamsProcessorFixture = {
    _id: "6820f1a2b3c4d5e6f7a8b9c1",
    name: "etl",
    state: "STARTED",
    tier: "SP10",
    effectiveTier: "SP10",
    pipeline: [
        eventsSource,
        { $match: { type: { $exists: true } } },
        { $merge: { into: { connectionName: "mycluster", db: "pipeline", coll: "output" } } },
    ],
    stats: {
        stateChangedAt: "2026-12-01T09:00:00Z",
        inputMessageCount: 5401234,
        outputMessageCount: 5399870,
        dlqMessageCount: 0,
        inputMessageSize: 2700617000,
        outputMessageSize: 2810000000,
        dlqMessageSize: 0,
        latency: { p50: 2400, p99: 18750, unit: "ms" },
    },
};

const rollupProcessor: StreamsProcessorFixture = {
    _id: "6820f1a2b3c4d5e6f7a8b9c2",
    name: "rollup",
    state: "STARTED",
    tier: "SP30",
    effectiveTier: "SP30",
    pipeline: [
        eventsSource,
        {
            $tumblingWindow: {
                interval: { size: 1, unit: "hour" },
                pipeline: [{ $group: { _id: "$deviceId", count: { $sum: 1 }, avgValue: { $avg: "$value" } } }],
            },
        },
        { $merge: { into: { connectionName: "mycluster", db: "analytics", coll: "hourly_rollup" } } },
    ],
    stats: {
        stateChangedAt: "2026-11-20T12:30:00Z",
        inputMessageCount: 12904411,
        outputMessageCount: 48210,
        dlqMessageCount: 0,
    },
};

const populatedStreamsProcessors: StreamsProcessorFixture[] = [myProcessor, etlProcessor, rollupProcessor];

const streamsPrivateLinks: StreamsPrivateLinkFixture[] = [
    {
        _id: "pl-abc123",
        provider: "AWS",
        region: "us-east-1",
        vendor: "GENERIC",
        state: "DONE",
        dnsDomain: "streaming.example.com",
        interfaceEndpointId: "vpce-0a1b2c3d4e5f67890",
        providerAccountId: "123456789012",
    },
    {
        _id: "64b7e9f1a2c3d4e5f6a7b8c9",
        provider: "GCP",
        region: "us-central1",
        vendor: "PUBSUB",
        state: "DONE",
        serviceEndpointId: "projects/atlas-streams-psc/regions/us-central1/serviceAttachments/pubsub",
    },
];

const accountDetailsByProvider: Record<string, Record<string, unknown>> = {
    AWS: {
        cloudProvider: "AWS",
        awsAccountId: "123456789012",
        cidrBlock: "192.168.248.0/21",
        vpcId: "vpc-0f2e9c1d8b7a6e5d4",
    },
    AZURE: {
        cloudProvider: "AZURE",
        azureSubscriptionId: "3f2b9a1c-7d6e-4c5b-8a9f-0e1d2c3b4a59",
        cidrBlock: "192.168.248.0/21",
        virtualNetworkName: "atlas-streams-vnet",
    },
    GCP: {
        cloudProvider: "GCP",
        gcpProjectId: "p-atlas-streams-4f2a",
        cidrBlock: "192.168.248.0/21",
        vpcNetworkName: "atlas-streams-network",
    },
};

export const populatedStreamsFixture: StreamsDiscoverFixture = {
    workspaceName: streamsWorkspaceName,
    connections: populatedStreamsConnections,
    processors: populatedStreamsProcessors,
    privateLinks: streamsPrivateLinks,
};

/** Returns a copy of `processors` with each processor named in `states` moved to the given state. */
export function withProcessorStates(
    processors: StreamsProcessorFixture[],
    states: Record<string, StreamsProcessorFixture["state"]>
): StreamsProcessorFixture[] {
    return processors.map((p) => ({ ...p, state: states[p.name] ?? p.state }));
}

const workspace = (fixture: StreamsDiscoverFixture): Record<string, unknown> => ({
    _id: "6820e0a1b2c3d4e5f6a7b8c9",
    name: fixture.workspaceName,
    groupId: streamsProjectId,
    hostnames: [`atlas-stream-6820e0a1b2c3d4e5f6a7b8c9-abcde.virginia-usa.a.query.mongodb.net`],
    dataProcessRegion: { cloudProvider: "AWS", region: "VIRGINIA_USA" },
    streamConfig: { tier: "SP10", maxTierSize: "SP50" },
});

const untrusted = (header: string, data: unknown): CallToolResult => ({
    content: formatUntrustedData({}, header, typeof data === "string" ? data : JSON.stringify(data, null, 2)),
});

const errorResult = (text: string): CallToolResult => ({ content: [{ type: "text", text }], isError: true });

const connectionSummary = (c: StreamsConnectionFixture): Record<string, unknown> => ({
    name: c.name,
    type: c.type,
    ...(typeof c.catalogProvider === "string" && { catalogProvider: c.catalogProvider }),
    state: c.state,
});

/**
 * Builds an `atlas-streams-discover` mock that answers every action from `fixture`,
 * mirroring the headers and shapes the real tool returns.
 */
export function createStreamsDiscoverMock(
    fixture: StreamsDiscoverFixture = populatedStreamsFixture
): (params: Record<string, unknown>) => CallToolResult {
    return (params) => {
        const action = params.action as string | undefined;
        const workspaceName = params.workspaceName as string | undefined;
        const resourceName = params.resourceName as string | undefined;
        const responseFormat = params.responseFormat as string | undefined;
        const pageNum = (params.pageNum as number | undefined) ?? 1;
        const page = <T>(items: T[]): T[] => (pageNum > 1 ? [] : items);

        if (action !== "list-workspaces" && action !== "get-networking") {
            if (!workspaceName) {
                return errorResult(
                    "workspaceName is required for this action. Use action 'list-workspaces' to see available workspaces."
                );
            }
            if (workspaceName !== fixture.workspaceName) {
                return errorResult(`Workspace '${workspaceName}' not found.`);
            }
        }

        const findProcessor = (): StreamsProcessorFixture | CallToolResult => {
            if (!resourceName) {
                return errorResult(
                    "resourceName is required to inspect a processor. Use 'list-processors' action to see available processors."
                );
            }
            return (
                fixture.processors.find((p) => p.name === resourceName) ??
                errorResult(`Stream processor '${resourceName}' not found in workspace '${workspaceName}'.`)
            );
        };

        switch (action) {
            case "list-workspaces": {
                const ws = workspace(fixture);
                const concise = {
                    name: fixture.workspaceName,
                    region: "AWS/VIRGINIA_USA",
                    tier: "SP10",
                    maxTier: "SP50",
                };
                return untrusted(
                    "Found 1 workspace(s) (total: 1):",
                    page([(responseFormat ?? "concise") === "concise" ? concise : ws])
                );
            }
            case "inspect-workspace": {
                if (responseFormat === "concise") {
                    return untrusted("Details for the requested workspace:", {
                        name: fixture.workspaceName,
                        region: "AWS/VIRGINIA_USA",
                        tier: "SP10",
                        maxTier: "SP50",
                        connectionCount: fixture.connections.length,
                    });
                }
                return untrusted("Details for the requested workspace:", {
                    ...workspace(fixture),
                    connections: fixture.connections,
                });
            }
            case "list-connections": {
                const connections = page(fixture.connections);
                if (connections.length === 0) {
                    return {
                        content: [
                            {
                                type: "text",
                                text: `No connections found in workspace '${workspaceName}'. Use \`atlas-streams-build\` with resource='connection' to add one.`,
                            },
                        ],
                    };
                }
                return untrusted(
                    `Found ${connections.length} connection(s) in the requested workspace:`,
                    (responseFormat ?? "concise") === "concise" ? connections.map(connectionSummary) : connections
                );
            }
            case "inspect-connection": {
                if (!resourceName) {
                    return errorResult(
                        "resourceName is required to inspect a connection. Use 'list-connections' action to see available connections."
                    );
                }
                const connection = fixture.connections.find((c) => c.name === resourceName);
                if (!connection) {
                    return errorResult(`Connection '${resourceName}' not found in workspace '${workspaceName}'.`);
                }
                let header = "Details for the requested connection:";
                if (connection.type === "Cluster" && connection.clusterName !== connection.name) {
                    header +=
                        "\n\nNote: This connection's name differs from its target cluster name. " +
                        "Use the connection name (not the cluster name) when referencing it in pipeline stages.";
                }
                return untrusted(header, connection);
            }
            case "list-processors": {
                const processors = page(fixture.processors);
                if (processors.length === 0) {
                    return {
                        content: [
                            {
                                type: "text",
                                text: `No processors found in workspace '${workspaceName}'. Use \`atlas-streams-build\` with resource='processor' to deploy one.`,
                            },
                        ],
                    };
                }
                return untrusted(
                    `Found ${processors.length} processor(s) in the requested workspace:`,
                    (responseFormat ?? "concise") === "concise"
                        ? processors.map((p) => ({
                              name: p.name,
                              state: p.state,
                              tier: p.tier,
                              effectiveTier: p.effectiveTier,
                              ...(p.options?.autoscaling && { autoscaling: p.options.autoscaling }),
                          }))
                        : processors
                );
            }
            case "inspect-processor": {
                const processor = findProcessor();
                return "content" in processor
                    ? processor
                    : untrusted("Details for the requested processor:", processor);
            }
            case "diagnose-processor": {
                const processor = findProcessor();
                if ("content" in processor) {
                    return processor;
                }
                const sections = [
                    `## Processor State\n- Name: ${processor.name}\n- State: ${processor.state}\n- Baseline Tier: ${processor.tier ?? "default"}\n- Effective Tier: ${processor.effectiveTier ?? processor.tier ?? "default"}`,
                ];
                if (processor.options?.autoscaling) {
                    sections.push(`## Autoscaling\n${JSON.stringify(processor.options.autoscaling, null, 2)}`);
                }
                if (processor.stats) {
                    sections.push(`## Processor Stats\n${JSON.stringify(processor.stats, null, 2)}`);
                }
                if (processor.options?.dlq) {
                    const { connectionName, db, coll } = processor.options.dlq;
                    sections.push(
                        `## Dead Letter Queue Config\n- Connection: ${connectionName}\n- Database: ${db}\n- Collection: ${coll}`
                    );
                }
                sections.push(`## Pipeline\n${JSON.stringify(processor.pipeline, null, 2)}`);
                if (fixture.connections.length > 0) {
                    sections.push(
                        `## Connection Health\n${fixture.connections.map((c) => `- ${c.name} (${c.type}): ${c.state}`).join("\n")}`
                    );
                }
                if (processor.state === "FAILED") {
                    sections.push(
                        "## Recommended Actions\n" +
                            "- Check the Dead Letter Queue for failed documents\n" +
                            "- Use `atlas-streams-manage` with action 'modify-processor' to fix pipeline issues (processor must be stopped)\n" +
                            "- Use `atlas-streams-manage` with action 'modify-processor' and resumeFromCheckpoint=false when Atlas rejects a pipeline change (checkpointed source position and window state are discarded, only summary stats are kept; where the source restarts depends on its type: for example a Kafka source resumes from its consumer group's committed offsets if any, a change stream starts from its current position)"
                    );
                } else if (processor.state === "STOPPED") {
                    sections.push(
                        "## Recommended Actions\n- Use `atlas-streams-manage` with action 'start-processor' to resume processing"
                    );
                }
                return untrusted("Diagnostic report for the requested processor:", sections.join("\n\n"));
            }
            case "get-networking": {
                const cloudProvider = params.cloudProvider as string | undefined;
                const region = params.region as string | undefined;
                const sections: string[] = [];
                if (cloudProvider && region) {
                    const details = accountDetailsByProvider[cloudProvider.toUpperCase()];
                    sections.push(
                        details
                            ? `## Account Details (${cloudProvider}/${region})\n${JSON.stringify(details, null, 2)}`
                            : `## Account Details\nCould not fetch account details for ${cloudProvider}/${region}.`
                    );
                }
                sections.push(
                    fixture.privateLinks.length > 0
                        ? `## PrivateLink Connections\n${JSON.stringify(
                              fixture.privateLinks.map((pl) => ({
                                  id: pl._id,
                                  ...Object.fromEntries(Object.entries(pl).filter(([key]) => key !== "_id")),
                              })),
                              null,
                              2
                          )}`
                        : "## PrivateLink Connections\nNo PrivateLink connections found."
                );
                return untrusted("Streams networking details:", sections.join("\n\n"));
            }
            default:
                return errorResult(`Unknown action: ${String(action)}`);
        }
    };
}
