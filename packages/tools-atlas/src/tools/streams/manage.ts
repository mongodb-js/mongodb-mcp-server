import { z } from "zod";
import { StreamsToolBase } from "../../streams/streamsToolBase.js";
import type { IAtlasConfig } from "../../atlasTool.js";
import type { CallToolResult, OperationType, ToolExecutionContext, ToolRequest } from "@mongodb-js/mcp-types";
import { LogId, requestIdAttr, type ToolArgs } from "@mongodb-js/mcp-core";
import { AtlasArgs } from "../../args.js";
import {
    ConnectionConfig,
    DATA_CATALOG_CONFIG,
    StreamsArgs,
    StreamsAutoscaling,
    StreamsConnectionConfig,
    StreamsPipeline,
    StreamsTier,
    lowercaseAzureStorageAccountName,
    tierExceeds,
    type DataCatalogProviderValue,
    dataCatalogUrlValidationError,
    toStreamsAutoscaling,
} from "../../streams/streamsArgs.js";
import { StreamsInvalidArgumentError } from "../../streams/errors.js";

const ManageAction = z.enum([
    "start-processor",
    "stop-processor",
    "modify-processor",
    "update-workspace",
    "update-connection",
    "accept-peering",
    "reject-peering",
]);

const ProcessorState = z.enum(["STARTED", "STOPPED", "CREATED", "FAILED"]);
const ConnectionState = z.enum(["PENDING", "READY", "DELETING", "FAILED"]);
const PeeringState = z.enum(["ACCEPTED", "REJECTED"]);

// Workspace updates read the stored maxTierSize and re-send it, and
// connection updates merge stored authentication into a full PATCH
// body, so overlapping updates to the same resource can write a stale
// value back (a resurrected cap or rotated secret). Serialize them per
// resource across the process: HTTP servers construct a fresh tool per
// request, so an instance-scoped lock would never engage there.
const resourceUpdateLocks = new Map<string, Promise<void>>();

/** The lock namespace for a resource: workspace, or one connection inside it. */
const workspaceLockKey = (resource: { projectId: string; workspaceName: string; connectionName?: string }): string =>
    `${resource.projectId}/${resource.workspaceName}${resource.connectionName ? `/connection/${resource.connectionName}` : ""}`;

const ManageOutputSchema = z.object({
    processorState: ProcessorState.optional().describe("Processor state after a lifecycle action"),
    connectionState: ConnectionState.optional().describe("Connection state after an update"),
    region: z.string().optional().describe("Confirmed workspace region after an update"),
    tier: StreamsTier.optional().describe("Confirmed workspace or processor baseline tier"),
    effectiveTier: StreamsTier.optional().describe("Current effective processor tier"),
    maxTier: StreamsTier.optional().describe("Confirmed workspace max tier after an update"),
    autoscaling: StreamsAutoscaling.optional().describe("Confirmed processor autoscaling configuration"),
    peeringState: PeeringState.optional().describe("Outcome of a VPC peering accept or reject action"),
});

export type ManageOutput = z.infer<typeof ManageOutputSchema>;

const StreamsManageArgsShape = {
    projectId: AtlasArgs.projectId().describe(
        "Atlas project ID. Use atlas-list-projects to find project IDs if not available."
    ),
    workspaceName: StreamsArgs.workspaceName().describe("Workspace name containing the resource to manage."),
    action: ManageAction.describe(
        "Action to perform. One of: " +
            "'start-processor' — begin or resume processing (requires resourceName). " +
            "'stop-processor' — pause processing (requires resourceName). " +
            "'modify-processor' — change pipeline, DLQ, name, baseline tier, or autoscaling (requires resourceName and at least one changed field; processor must be stopped first). " +
            "'update-workspace' — change workspace tier, region, or max tier (newMaxTierSize). " +
            "'update-connection' — update connection config (requires resourceName). " +
            "'accept-peering' — accept a VPC peering request (requires peeringId, requesterAccountId, requesterVpcId). " +
            "'reject-peering' — reject a VPC peering request (requires peeringId). " +
            "For peering actions, workspaceName can be any workspace in the project (peering is project-level)."
    ),
    resourceName: StreamsArgs.resourceName()
        .optional()
        .describe("Processor or connection name. Required for processor and connection actions."),

    // start-processor options
    tier: StreamsTier.optional().describe(
        "Processing tier. For 'start-processor', sets the baseline tier for this run. " +
            "For 'modify-processor', updates the persisted baseline tier. Must not exceed the workspace maximum tier."
    ),
    autoscaling: StreamsAutoscaling.optional().describe(
        "Autoscaling configuration for 'start-processor' or 'modify-processor'. " +
            "Omit to preserve persisted settings. Set enabled=false to disable and clear it. " +
            "Omitted bounds preserve persisted values or use workspace defaults when first enabling."
    ),
    resumeFromCheckpoint: z
        .boolean()
        .optional()
        .describe(
            "Resume from last checkpoint on start. Default: true. " +
                "Set false to reprocess from beginning (drops accumulated window state). Only for 'start-processor'."
        ),
    startAtOperationTime: z
        .string()
        .optional()
        .describe("ISO 8601 timestamp to resume from. Only for 'start-processor'."),

    // modify-processor options
    pipeline: StreamsPipeline.optional().describe(
        "New pipeline stages as an array of objects, e.g. " +
            "[{$source: {connectionName: 'src'}}, {$match: {status: 'active'}}, {$merge: {into: {connectionName: 'dest', db: 'db', coll: 'coll'}}}]. " +
            "Only for 'modify-processor'. Processor must be stopped first. " +
            "If changing a window stage interval, the processor must be restarted with resumeFromCheckpoint=false."
    ),
    dlq: z
        .object({
            connectionName: z.string(),
            db: z.string(),
            coll: z.string(),
        })
        .optional()
        .describe("New DLQ configuration. Only for 'modify-processor'."),
    newName: z.string().optional().describe("Rename processor. Only for 'modify-processor'."),

    // update-workspace options
    newRegion: z
        .string()
        .min(1)
        .optional()
        .describe(
            "New region for workspace. Only for 'update-workspace'. Use Atlas region names (e.g. AWS: 'VIRGINIA_USA', Azure: 'eastus2', GCP: 'US_CENTRAL1')."
        ),
    newTier: StreamsTier.optional().describe("New default tier for workspace. Only for 'update-workspace'."),
    newMaxTierSize: StreamsTier.nullable()
        .optional()
        .describe(
            "New workspace maximum tier (the cap for processor tier overrides). Only for 'update-workspace'. " +
                "Omit to keep the existing max tier unchanged; pass null to remove the cap. " +
                "The tool verifies the removal afterwards and reports if this Atlas deployment does not support clearing."
        ),

    // update-connection options
    connectionConfig: StreamsConnectionConfig.optional().describe(
        "Updated connection configuration. Only for 'update-connection'. " +
            "Provide only the fields to change. " +
            "For DataCatalog, the provider cannot change; blank/omitted secrets preserve stored credentials only when catalogUrl is unchanged. " +
            "Note: networking config and connection type cannot be modified after creation — to change these, delete and recreate the connection."
    ),

    // peering options
    peeringId: StreamsArgs.peeringId()
        .optional()
        .describe("VPC peering connection ID. Required for 'accept-peering' and 'reject-peering'."),
    requesterAccountId: z
        .string()
        .optional()
        .describe("AWS account ID of the peering requester. Required for 'accept-peering'."),
    requesterVpcId: z.string().optional().describe("VPC ID of the peering requester. Required for 'accept-peering'."),
};

export class StreamsManageTool extends StreamsToolBase {
    static toolName = "atlas-streams-manage";
    static operationType: OperationType = "update";

    public description =
        "Manage Atlas Stream Processing resources: start/stop processors, modify pipelines, update configurations. " +
        "Also use for 'change the pipeline', 'scale up my processor', or 'update my workspace tier'. " +
        "Common workflow: action='stop-processor' → action='modify-processor' → action='start-processor'. " +
        "Use `atlas-streams-discover` with action 'inspect-processor' to check state before managing.";

    public argsShape(): typeof StreamsManageArgsShape {
        return StreamsManageArgsShape;
    }

    public override outputSchema(): typeof ManageOutputSchema.shape {
        return ManageOutputSchema.shape;
    }

    protected async execute(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext
    ): Promise<CallToolResult> {
        switch (args.action) {
            case "start-processor":
                return this.startProcessor(args, request);
            case "stop-processor":
                return this.stopProcessor(args, request);
            case "modify-processor":
                return this.modifyProcessor(args, request);
            case "update-workspace":
                return this.withResourceLock(
                    workspaceLockKey({ projectId: args.projectId, workspaceName: args.workspaceName }),
                    () => this.updateWorkspace(args, request)
                );
            case "update-connection":
                return this.withResourceLock(
                    workspaceLockKey({
                        projectId: args.projectId,
                        workspaceName: args.workspaceName,
                        connectionName: args.resourceName,
                    }),
                    () => this.updateConnection(args, request)
                );
            case "accept-peering":
                return this.acceptPeering(args, request);
            case "reject-peering":
                return this.rejectPeering(args, request);
            default:
                return {
                    content: [{ type: "text", text: `Unknown action: ${args.action as string}` }],
                    isError: true,
                };
        }
    }

    protected override getConfirmationMessage(args: ToolArgs<ReturnType<typeof this.argsShape>>): string {
        switch (args.action) {
            case "start-processor": {
                const name = this.requireResourceName(args.resourceName, "start-processor");
                const checkpointWarning =
                    args.resumeFromCheckpoint === false
                        ? ` WARNING: resumeFromCheckpoint is false — all accumulated window state will be permanently lost.`
                        : "";
                return (
                    `You are about to start processor '${name}' in workspace '${args.workspaceName}'. ` +
                    `Starting a processor will begin billing for stream processing usage based on the workspace tier.${checkpointWarning} Proceed?`
                );
            }
            case "stop-processor": {
                const name = this.requireResourceName(args.resourceName, "stop-processor");
                return `You are about to stop processor '${name}' in workspace '${args.workspaceName}'. In-flight data will complete processing. Proceed?`;
            }
            case "modify-processor": {
                const name = this.requireResourceName(args.resourceName, "modify-processor");
                return `You are about to modify processor '${name}' in workspace '${args.workspaceName}'. This may affect pipeline behavior. Proceed?`;
            }
            case "update-workspace":
                return `You are about to update workspace '${args.workspaceName}'. Proceed?`;
            case "update-connection": {
                const name = this.requireResourceName(args.resourceName, "update-connection");
                return `You are about to update connection '${name}' in workspace '${args.workspaceName}'. Proceed?`;
            }
            case "accept-peering": {
                if (!args.peeringId)
                    throw new StreamsInvalidArgumentError("peeringId is required for 'accept-peering'.");
                return `You are about to accept VPC peering connection '${args.peeringId}'. Proceed?`;
            }
            case "reject-peering": {
                if (!args.peeringId)
                    throw new StreamsInvalidArgumentError("peeringId is required for 'reject-peering'.");
                return `You are about to reject VPC peering connection '${args.peeringId}'. This cannot be undone. Proceed?`;
            }
        }
    }

    private requireResourceName(resourceName: string | undefined, context: string): string {
        if (!resourceName) {
            throw new StreamsInvalidArgumentError(`resourceName is required for '${context}'.`);
        }
        return resourceName;
    }

    private static mapUpdateWorkspaceStructuredContent(
        updated: {
            dataProcessRegion?: { cloudProvider?: string; region?: string };
            streamConfig?: {
                tier?: z.infer<typeof StreamsTier>;
                maxTierSize?: z.infer<typeof StreamsTier>;
            } | null;
        },
        options: {
            includeRegion: boolean;
            includeTier: boolean;
            includeMaxTier: boolean;
            requestedMaxTierSize?: z.infer<typeof StreamsTier>;
        }
    ): ManageOutput {
        const structuredContent: ManageOutput = {};
        if (options.includeRegion && updated.dataProcessRegion?.cloudProvider && updated.dataProcessRegion.region) {
            structuredContent.region = `${updated.dataProcessRegion.cloudProvider}/${updated.dataProcessRegion.region}`;
        }
        if (options.includeTier && updated.streamConfig?.tier) {
            structuredContent.tier = updated.streamConfig.tier;
        }
        // Echo the cap the response confirms, falling back to the value the
        // tool just sent if the response omits it.
        if (options.includeMaxTier) {
            const confirmed = updated.streamConfig?.maxTierSize ?? options.requestedMaxTierSize;
            if (confirmed) {
                structuredContent.maxTier = confirmed;
            }
        }
        return structuredContent;
    }

    private async startProcessor(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        request: ToolRequest<IAtlasConfig>
    ): Promise<CallToolResult> {
        const name = this.requireResourceName(args.resourceName, "start-processor");

        const processor = await this.server.apiClient.getStreamProcessor(
            {
                params: { path: { groupId: args.projectId, tenantName: args.workspaceName, processorName: name } },
            },
            request
        );
        if (processor?.state === "STARTED") {
            return {
                content: [
                    {
                        type: "text",
                        text: `Processor '${name}' is already running. Use action 'stop-processor' first if you want to restart it.`,
                    },
                ],
                isError: true,
            };
        }

        if (args.tier) {
            try {
                const ws = await this.server.apiClient.getStreamWorkspace(
                    {
                        params: { path: { groupId: args.projectId, tenantName: args.workspaceName } },
                    },
                    request
                );
                const maxTier = ws?.streamConfig?.maxTierSize;
                if (maxTier && tierExceeds(args.tier, maxTier)) {
                    return {
                        content: [
                            {
                                type: "text",
                                text:
                                    `Cannot start processor with tier '${args.tier}' — workspace '${args.workspaceName}' has a maximum tier of '${maxTier}'.\n\n` +
                                    `Options:\n` +
                                    `1. Use a tier ≤ ${maxTier}\n` +
                                    `2. Raise the workspace max tier first with \`atlas-streams-manage\` action='update-workspace' newMaxTierSize='${args.tier}'`,
                            },
                        ],
                        isError: true,
                    };
                }
            } catch {
                // Soft check — proceed anyway if we can't fetch workspace
            }
        }

        const hasStartOptions =
            args.tier !== undefined ||
            args.autoscaling !== undefined ||
            args.resumeFromCheckpoint !== undefined ||
            args.startAtOperationTime !== undefined;

        if (hasStartOptions) {
            const startBody: Record<string, unknown> = {};
            if (args.tier !== undefined) startBody.tier = args.tier;
            if (args.autoscaling !== undefined) startBody.autoscaling = args.autoscaling;
            if (args.resumeFromCheckpoint !== undefined) startBody.resumeFromCheckpoint = args.resumeFromCheckpoint;
            if (args.startAtOperationTime !== undefined) startBody.startAtOperationTime = args.startAtOperationTime;

            await this.server.apiClient.startStreamProcessorWith(
                {
                    params: { path: { groupId: args.projectId, tenantName: args.workspaceName, processorName: name } },
                    body: startBody,
                },
                request
            );
        } else {
            await this.server.apiClient.startStreamProcessor(
                {
                    params: { path: { groupId: args.projectId, tenantName: args.workspaceName, processorName: name } },
                },
                request
            );
        }

        const checkpointNote =
            args.resumeFromCheckpoint === false
                ? " Starting from the beginning (no checkpoint resume)."
                : " Resuming from last checkpoint.";

        return {
            content: [
                {
                    type: "text",
                    text:
                        `Processor '${name}' started in workspace '${args.workspaceName}'.${checkpointNote}\n\n` +
                        `Note: Billing for stream processing usage is now active for this processor.\n\n` +
                        `Use \`atlas-streams-discover\` with action 'diagnose-processor' to monitor health. ` +
                        `Use \`atlas-streams-manage\` with action 'stop-processor' to stop billing.`,
                },
            ],
            structuredContent: { processorState: "STARTED" },
        };
    }

    private async stopProcessor(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        request: ToolRequest<IAtlasConfig>
    ): Promise<CallToolResult> {
        const name = this.requireResourceName(args.resourceName, "stop-processor");

        try {
            const processor = await this.server.apiClient.getStreamProcessor(
                {
                    params: { path: { groupId: args.projectId, tenantName: args.workspaceName, processorName: name } },
                },
                request
            );
            if (processor?.state === "STOPPED" || processor?.state === "CREATED") {
                return {
                    content: [
                        {
                            type: "text",
                            text: `Processor '${name}' is not running (state: ${processor.state}). No action needed.`,
                        },
                    ],
                    structuredContent: { processorState: processor.state },
                };
            }
        } catch (error: unknown) {
            // Processor may be in error state — proceed with stop attempt
            this.server.logger.debug({
                id: LogId.streamsProcessorStateLookupFailure,
                context: "streams-manage",
                message: `Failed to get processor state before stop: ${error instanceof Error ? error.message : String(error)}`,
                attributes: { ...requestIdAttr(request?.headers) },
            });
        }

        await this.server.apiClient.stopStreamProcessor(
            {
                params: { path: { groupId: args.projectId, tenantName: args.workspaceName, processorName: name } },
            },
            request
        );

        return {
            content: [
                {
                    type: "text",
                    text:
                        `Processor '${name}' stopped. State preserved for 45 days.\n\n` +
                        `Use action 'modify-processor' to change its pipeline, or action 'start-processor' to resume.`,
                },
            ],
            structuredContent: { processorState: "STOPPED" },
        };
    }

    private async modifyProcessor(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        request: ToolRequest<IAtlasConfig>
    ): Promise<CallToolResult> {
        const name = this.requireResourceName(args.resourceName, "modify-processor");

        const processor = await this.server.apiClient.getStreamProcessor(
            {
                params: { path: { groupId: args.projectId, tenantName: args.workspaceName, processorName: name } },
            },
            request
        );
        if (processor?.state === "STARTED") {
            return {
                content: [
                    {
                        type: "text",
                        text: `Processor '${name}' must be stopped before modifying. Use action 'stop-processor' first.`,
                    },
                ],
                isError: true,
            };
        }

        const body: Record<string, unknown> = {};
        if (args.pipeline) body.pipeline = args.pipeline;
        if (args.newName) body.name = args.newName;
        if (args.tier) body.tier = args.tier;
        const options = {
            ...(args.dlq !== undefined && { dlq: args.dlq }),
            ...(args.autoscaling !== undefined && { autoscaling: args.autoscaling }),
        };
        if (Object.keys(options).length > 0) body.options = options;

        if (Object.keys(body).length === 0) {
            return {
                content: [
                    {
                        type: "text",
                        text: "No modifications specified. Provide at least one of: pipeline, dlq, newName, tier, or autoscaling.",
                    },
                ],
                isError: true,
            };
        }

        const updated = await this.server.apiClient.updateStreamProcessor(
            {
                params: { path: { groupId: args.projectId, tenantName: args.workspaceName, processorName: name } },
                body: body,
            },
            request
        );

        const structuredContent: ManageOutput = { processorState: "STOPPED" };
        if (args.tier !== undefined && updated.tier !== undefined) structuredContent.tier = updated.tier;
        if ((args.tier !== undefined || args.autoscaling !== undefined) && updated.effectiveTier !== undefined) {
            structuredContent.effectiveTier = updated.effectiveTier;
        }
        if (args.autoscaling !== undefined) {
            const autoscaling = toStreamsAutoscaling(updated.options?.autoscaling);
            if (autoscaling !== undefined) structuredContent.autoscaling = autoscaling;
        }

        const changes = Object.keys(body).join(", ");
        return {
            content: [
                {
                    type: "text",
                    text:
                        `Processor '${name}' modified (changed: ${changes}).\n\n` +
                        `Use action 'start-processor' to resume processing with the updated configuration.`,
                },
            ],
            structuredContent,
        };
    }

    private withResourceLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
        const previous = (resourceUpdateLocks.get(key) ?? Promise.resolve()).catch(() => {});
        const current = previous.then(operation);
        const tail = current.then(
            () => undefined,
            () => undefined
        );
        resourceUpdateLocks.set(key, tail);
        void tail.then(() => {
            if (resourceUpdateLocks.get(key) === tail) {
                resourceUpdateLocks.delete(key);
            }
        });
        return current;
    }

    private async updateWorkspace(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        request: ToolRequest<IAtlasConfig>
    ): Promise<CallToolResult> {
        // `newMaxTierSize: null` means "remove the cap"; undefined means
        // "keep it", so the null check must come before any ?? coalescing.
        if (!args.newRegion && !args.newTier && args.newMaxTierSize === undefined) {
            return {
                content: [
                    {
                        type: "text",
                        text: "No updates specified. Provide at least one of: newRegion, newTier, or newMaxTierSize.",
                    },
                ],
                isError: true,
            };
        }
        const clearMaxTierSize = args.newMaxTierSize === null;
        const body: Record<string, unknown> = {};
        // The update endpoint treats an omitted maxTierSize as "clear it", so re-send
        // the stored cap unless the caller overrides it with newMaxTierSize.
        type WorkspaceResponse = Awaited<ReturnType<typeof this.server.apiClient.getStreamWorkspace>>;
        let currentWorkspacePromise: Promise<WorkspaceResponse | undefined> | undefined;
        const getCurrentWorkspace = (): Promise<WorkspaceResponse | undefined> => {
            currentWorkspacePromise ??= this.server.apiClient.getStreamWorkspace(
                {
                    params: { path: { groupId: args.projectId, tenantName: args.workspaceName } },
                },
                request
            );
            return currentWorkspacePromise;
        };
        if (args.newRegion) {
            // The Atlas API requires cloudProvider alongside region in the update request body.
            const workspace = await getCurrentWorkspace();
            const cloudProvider = workspace?.dataProcessRegion?.cloudProvider;
            if (!cloudProvider) {
                return {
                    content: [
                        {
                            type: "text",
                            text:
                                "Unable to update workspace region: the current workspace does not specify a cloud provider. " +
                                "The Atlas API requires cloudProvider when updating region. Inspect the workspace in Atlas and try again.",
                        },
                    ],
                    isError: true,
                };
            }
            body.cloudProvider = cloudProvider;
            body.region = args.newRegion;
        }
        const storedMaxTierSize =
            args.newMaxTierSize !== undefined && args.newMaxTierSize !== null
                ? undefined
                : (await getCurrentWorkspace())?.streamConfig?.maxTierSize;
        const maxTierSize = clearMaxTierSize ? undefined : (args.newMaxTierSize ?? storedMaxTierSize);
        if (clearMaxTierSize) {
            // A clear attempt sends an explicit null on the wire. Today's API
            // deserializes it like an omitted field, which clears; if the
            // backend later distinguishes an explicit null ("clear") from an
            // omission ("preserve"), this same body already speaks that
            // dialect. The verification after the write reports the truth
            // either way.
            const storedTier = args.newTier ?? (await getCurrentWorkspace())?.streamConfig?.tier;
            body.streamConfig = {
                ...(storedTier !== undefined && { tier: storedTier }),
                maxTierSize: null,
            };
        } else if (args.newTier || maxTierSize !== undefined) {
            body.streamConfig = {
                ...(args.newTier !== undefined && { tier: args.newTier }),
                ...(maxTierSize !== undefined && { maxTierSize }),
            };
        }
        // Reject a tier/cap mismatch with an actionable error instead of the API's
        // raw "Tier must be less than or equal to max tier size" 400. Only checks
        // when both sides are known without extra reads; the API validates the rest.
        const effectiveTier = args.newTier ?? (await currentWorkspacePromise)?.streamConfig?.tier;
        if (effectiveTier && maxTierSize && tierExceeds(effectiveTier, maxTierSize)) {
            return {
                content: [
                    {
                        type: "text",
                        text:
                            `Cannot update workspace tier to '${effectiveTier}' — workspace '${args.workspaceName}' has a maximum tier of '${maxTierSize}'.\n\n` +
                            `Options:\n` +
                            `1. Use a tier ≤ ${maxTierSize}\n` +
                            `2. Raise the workspace max tier first with \`atlas-streams-manage\` action='update-workspace' newMaxTierSize='${effectiveTier}'`,
                    },
                ],
                isError: true,
            };
        }

        const updated = await this.server.apiClient.updateStreamWorkspace(
            {
                params: { path: { groupId: args.projectId, tenantName: args.workspaceName } },
                body: body,
            },
            request
        );

        const updatedRegion = updated?.dataProcessRegion?.region;
        if (
            args.newRegion &&
            updatedRegion !== undefined &&
            updatedRegion !== null &&
            updatedRegion !== args.newRegion
        ) {
            return {
                content: [
                    {
                        type: "text",
                        text:
                            `Failed to update workspace region to '${args.newRegion}'. ` +
                            `Current region is '${updatedRegion}'. ` +
                            `Verify the region name is valid for the workspace's cloud provider.`,
                    },
                ],
                isError: true,
            };
        }

        if (clearMaxTierSize) {
            // Read the workspace back: omitting the cap only clears on
            // deployments that still read an omitted maxTierSize as "clear
            // it" — the backend fix makes omission a preserve, so the tool
            // verifies instead of trusting the write.
            const after = await this.server.apiClient.getStreamWorkspace(
                {
                    params: { path: { groupId: args.projectId, tenantName: args.workspaceName } },
                },
                request
            );
            const remainingCap = after?.streamConfig?.maxTierSize;
            if (remainingCap) {
                return {
                    content: [
                        {
                            type: "text",
                            text:
                                `Workspace '${args.workspaceName}' still has a maximum tier of '${remainingCap}': ` +
                                `this Atlas deployment does not support removing the cap. ` +
                                `Lower it with newMaxTierSize instead.` +
                                (args.newRegion || args.newTier ? ` The other requested updates were applied.` : ``),
                        },
                    ],
                    isError: true,
                };
            }
            if (after === undefined) {
                // The write went through but the read-back failed, so the cap
                // state is unknown; neither claim success nor failure.
                return {
                    content: [
                        {
                            type: "text",
                            text:
                                `Could not confirm whether the maximum tier cap was removed from ` +
                                `workspace '${args.workspaceName}' (the workspace read failed). ` +
                                `Use \`atlas-streams-discover\` with action 'inspect-workspace' to check.`,
                        },
                    ],
                    isError: true,
                };
            }
            return {
                content: [
                    {
                        type: "text",
                        text: `Maximum tier cap removed from workspace '${args.workspaceName}'.`,
                    },
                ],
                structuredContent: StreamsManageTool.mapUpdateWorkspaceStructuredContent(after ?? {}, {
                    includeRegion: args.newRegion !== undefined,
                    includeTier: args.newTier !== undefined,
                    includeMaxTier: false,
                }),
            };
        }

        return {
            content: [
                {
                    type: "text",
                    text: `Workspace '${args.workspaceName}' updated. Use \`atlas-streams-discover\` with action 'inspect-workspace' to verify changes.`,
                },
            ],
            structuredContent: StreamsManageTool.mapUpdateWorkspaceStructuredContent(updated ?? {}, {
                includeRegion: args.newRegion !== undefined,
                includeTier: args.newTier !== undefined,
                includeMaxTier: maxTierSize !== undefined,
                requestedMaxTierSize: maxTierSize,
            }),
        };
    }

    private async updateConnection(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        request: ToolRequest<IAtlasConfig>
    ): Promise<CallToolResult> {
        const name = this.requireResourceName(args.resourceName, "update-connection");

        if (!args.connectionConfig) {
            throw new StreamsInvalidArgumentError("connectionConfig is required to update a connection.");
        }

        const connection = (await this.server.apiClient.getStreamConnection(
            {
                params: { path: { groupId: args.projectId, tenantName: args.workspaceName, connectionName: name } },
            },
            request
        )) as {
            type?: string;
            state?: string;
            catalogProvider?: DataCatalogProviderValue;
            catalogUrl?: string;
            databricks?: { authentication?: { clientId?: string } };
            snowflake?: { authentication?: { account?: string; user?: string; role?: string } };
        };

        const parsedConfig = ConnectionConfig.parse(args.connectionConfig);
        const normalizedConfig =
            connection.type === "AzureBlobStorage" ? lowercaseAzureStorageAccountName(parsedConfig) : parsedConfig;
        let updateConfig: Record<string, unknown> = normalizedConfig;
        if (connection.type === "DataCatalog") {
            const provider = connection.catalogProvider;
            if (!provider) {
                throw new StreamsInvalidArgumentError(
                    "Atlas did not return catalogProvider for this DataCatalog connection; inspect it and retry."
                );
            }
            if (normalizedConfig.catalogProvider !== undefined && normalizedConfig.catalogProvider !== provider) {
                throw new StreamsInvalidArgumentError(
                    `Catalog provider is immutable. This connection uses '${provider}' and cannot be changed.`
                );
            }

            const { settingsKey, secretField, schema } = DATA_CATALOG_CONFIG[provider];
            const parsed = schema.safeParse(normalizedConfig);
            if (!parsed.success) {
                throw new StreamsInvalidArgumentError(
                    `Invalid ${provider} connectionConfig: ${z.prettifyError(parsed.error)}`
                );
            }

            const currentSettings = connection[settingsKey];
            const currentAuthentication = currentSettings?.authentication ?? {};
            const incomingAuthentication: Record<string, string | undefined> =
                normalizedConfig[settingsKey]?.authentication ?? {};
            const catalogUrl = normalizedConfig.catalogUrl ?? connection.catalogUrl;
            const catalogUrlChanged =
                typeof normalizedConfig.catalogUrl === "string" &&
                normalizedConfig.catalogUrl !== connection.catalogUrl;
            if (catalogUrlChanged) {
                const urlError = dataCatalogUrlValidationError(normalizedConfig.catalogUrl as string, provider);
                if (urlError) throw new StreamsInvalidArgumentError(urlError);
            }
            const incomingSecret = incomingAuthentication[secretField];
            if (catalogUrlChanged && (!incomingSecret || !incomingSecret.trim())) {
                throw new StreamsInvalidArgumentError(
                    `Changing catalogUrl requires a new ${settingsKey}.authentication.${secretField}; Atlas will not reuse credentials for a different URL.`
                );
            }

            const authentication = {
                ...currentAuthentication,
                ...incomingAuthentication,
                [secretField]: incomingSecret ?? "",
            };
            updateConfig = {
                ...normalizedConfig,
                catalogProvider: provider,
                ...(catalogUrl !== undefined && { catalogUrl }),
                [settingsKey]: { authentication },
            };
        }

        const body = {
            ...updateConfig,
            ...(connection.type !== undefined ? { type: connection.type } : {}),
            name,
        };
        let updated: { state?: string } | undefined;
        try {
            updated = (await this.server.apiClient.updateStreamConnection(
                {
                    params: { path: { groupId: args.projectId, tenantName: args.workspaceName, connectionName: name } },
                    body: body as never,
                },
                request
            )) as { state?: string } | undefined;
        } catch (error) {
            if (error instanceof Error) {
                error.message = StreamsToolBase.redactSubmittedSecrets(error.message, body);
            }
            throw error;
        }

        const connectionState = updated?.state ?? connection.state;
        const parsedConnectionState = ConnectionState.safeParse(connectionState);
        const structuredContent: ManageOutput = parsedConnectionState.success
            ? { connectionState: parsedConnectionState.data }
            : {};

        return {
            content: [
                {
                    type: "text",
                    text: `Connection '${name}' updated in workspace '${args.workspaceName}'.`,
                },
            ],
            structuredContent,
        };
    }

    private async acceptPeering(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        request: ToolRequest<IAtlasConfig>
    ): Promise<CallToolResult> {
        if (!args.peeringId)
            throw new StreamsInvalidArgumentError("peeringId is required to accept a VPC peering connection.");
        if (!args.requesterAccountId)
            throw new StreamsInvalidArgumentError("requesterAccountId is required to accept VPC peering.");
        if (!args.requesterVpcId)
            throw new StreamsInvalidArgumentError("requesterVpcId is required to accept VPC peering.");

        const peeringId = args.peeringId;
        const requesterAccountId = args.requesterAccountId;
        const requesterVpcId = args.requesterVpcId;

        await this.server.apiClient.acceptVpcPeeringConnection(
            {
                params: { path: { groupId: args.projectId, id: peeringId } },
                body: {
                    requesterAccountId,
                    requesterVpcId,
                },
            },
            request
        );

        return {
            content: [
                {
                    type: "text",
                    text: `VPC peering connection '${args.peeringId}' accepted. It may take a few minutes to become active.`,
                },
            ],
            structuredContent: { peeringState: "ACCEPTED" },
        };
    }

    private async rejectPeering(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        request: ToolRequest<IAtlasConfig>
    ): Promise<CallToolResult> {
        if (!args.peeringId)
            throw new StreamsInvalidArgumentError("peeringId is required to reject a VPC peering connection.");

        await this.server.apiClient.rejectVpcPeeringConnection(
            {
                params: { path: { groupId: args.projectId, id: args.peeringId } },
            },
            request
        );

        return {
            content: [
                {
                    type: "text",
                    text: `VPC peering connection '${args.peeringId}' rejected.`,
                },
            ],
            structuredContent: { peeringState: "REJECTED" },
        };
    }
}
