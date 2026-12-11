import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { z } from "zod";
import { type ToolArgs, type ToolResult, formatUntrustedData } from "@mongodb-js/mcp-core";
import { AtlasToolBase } from "../../atlasTool.js";
import { AtlasArgs } from "../../args.js";

export const ListEventsArgs = {
    projectId: AtlasArgs.projectId().describe("Atlas project ID to list events for"),
    eventTypes: z
        .array(z.string())
        .optional()
        .describe("Only return events of these types, for example CLUSTER_CREATED or HOST_DOWN."),
    clusterNames: z.array(z.string()).optional().describe("Only return events for these clusters."),
    minDate: AtlasArgs.isoTimestamp().optional().describe("Only return events at or after this ISO 8601 timestamp."),
    maxDate: AtlasArgs.isoTimestamp().optional().describe("Only return events at or before this ISO 8601 timestamp."),
    limit: z.number().int().min(1).max(500).default(50).describe("Max results per page."),
    pageNum: z.number().int().min(1).default(1).describe("Page number."),
};

const ListEventsOutputSchema = {
    projectId: z.string(),
    events: z.array(
        z.object({
            id: z.string().optional(),
            created: z.string().optional(),
            eventTypeName: z.string().optional(),
            clusterName: z.string().optional(),
            username: z.string().optional(),
            targetUsername: z.string().optional(),
            remoteAddress: z.string().optional(),
        })
    ),
};

type EventFields = {
    id?: string;
    created?: string;
    eventTypeName?: string;
    clusterName?: string;
    username?: string;
    targetUsername?: string;
    remoteAddress?: string;
};

function pickEvent(event: EventFields): EventFields {
    const { id, created, eventTypeName, clusterName, username, targetUsername, remoteAddress } = event;
    return {
        id,
        created,
        eventTypeName,
        ...(clusterName && { clusterName }),
        ...(username && { username }),
        ...(targetUsername && { targetUsername }),
        ...(remoteAddress && { remoteAddress }),
    };
}

export class ListEventsTool extends AtlasToolBase {
    static toolName = "atlas-list-events";
    public description =
        "List the activity feed (events) of an Atlas project: cluster changes, user and access changes, alerts, maintenance, and more. Filter by event type, cluster, or date range.";
    static operationType: OperationType = "read";
    public argsShape(): typeof ListEventsArgs {
        return ListEventsArgs;
    }
    public override outputSchema(): typeof ListEventsOutputSchema {
        return ListEventsOutputSchema;
    }

    protected async execute(
        {
            projectId,
            eventTypes,
            clusterNames,
            minDate,
            maxDate,
            limit,
            pageNum,
        }: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const data = await this.server.apiClient.listGroupEvents(
            {
                params: {
                    path: { groupId: projectId },
                    query: {
                        ...(eventTypes?.length && { eventType: eventTypes as never }),
                        ...(clusterNames?.length && { clusterNames }),
                        ...(minDate && { minDate }),
                        ...(maxDate && { maxDate }),
                        itemsPerPage: limit,
                        pageNum,
                        includeRaw: false,
                    },
                },
            },
            request
        );

        const events = (data?.results ?? []).map((event) => pickEvent(event as EventFields));

        if (!events.length) {
            return {
                content: [{ type: "text", text: `No events found in your MongoDB Atlas project ${projectId}.` }],
                structuredContent: { projectId, events: [] },
            };
        }

        const paginationText =
            events.length === limit ? ". Use pagination arguments if more results are expected." : "";

        return {
            content: formatUntrustedData(
                this.server.config,
                `Found ${events.length} events in project ${projectId}${paginationText}`,
                JSON.stringify(events)
            ),
            structuredContent: { projectId, events },
        };
    }
}
