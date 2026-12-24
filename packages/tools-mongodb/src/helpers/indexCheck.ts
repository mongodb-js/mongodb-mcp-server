import type { Document } from "mongodb";
import { ErrorCodes, MongoDBError } from "../common/errors.js";
import { LogId } from "@mongodb-js/mcp-core";
import type { ICompositeLogger } from "@mongodb-js/mcp-types";

/**
 * Check if the query plan uses an index
 * @param explainResult The result of the explain query
 * @returns true if an index is used, false if it's a full collection scan
 */
export function usesIndex(explainResult: Document): boolean {
    const queryPlanner = explainResult?.queryPlanner as Document | undefined;
    const winningPlan = queryPlanner?.winningPlan as Document | undefined;
    const queryPlan = winningPlan?.queryPlan as Document | undefined;
    const shards = winningPlan?.shards as Document[] | undefined;

    // Slot-based execution wraps the same query plan under queryPlan.
    if (queryPlan) {
        return usesIndex({ queryPlanner: { winningPlan: queryPlan } });
    }

    // Mongos reports a winning plan per shard, rather than an inputStage.
    // Every accessed shard must be indexed; an empty list proves nothing.
    if (Array.isArray(shards)) {
        return (
            shards.length > 0 &&
            shards.every((shard) =>
                usesIndex({ queryPlanner: { winningPlan: shard?.winningPlan as Document | undefined } })
            )
        );
    }

    const stage = winningPlan?.stage as string | undefined;
    const inputStage = winningPlan?.inputStage as Document | undefined;

    // Check for index scan stages (including MongoDB 8.0+ stages)
    const indexScanStages = [
        "IXSCAN",
        "COUNT_SCAN",
        "EXPRESS_IXSCAN",
        "EXPRESS_CLUSTERED_IXSCAN",
        "EXPRESS_UPDATE",
        "EXPRESS_DELETE",
        "IDHACK",
    ];

    if (stage && indexScanStages.includes(stage)) {
        return true;
    }

    if (inputStage && inputStage.stage && indexScanStages.includes(inputStage.stage as string)) {
        return true;
    }

    // On sharded clusters (mongos), the real plan is nested under
    // `shards[i].winningPlan` (e.g. SINGLE_SHARD, SHARD_MERGE). An index is
    // only used if every shard uses one.
    const shards = winningPlan?.shards as Document[] | undefined;
    if (Array.isArray(shards)) {
        return (
            shards.length > 0 &&
            shards.every((shard) => usesIndex({ queryPlanner: { winningPlan: shard.winningPlan as Document } }))
        );
    }

    // Recursively check deeper stages
    if (inputStage && inputStage.inputStage) {
        return usesIndex({ queryPlanner: { winningPlan: inputStage } });
    }

    if (stage === "COLLSCAN") {
        return false;
    }

    // Default to false (conservative approach)
    return false;
}

/**
 * Generate an error message for index check failure
 */
export function getIndexCheckErrorMessage({
    database,
    collection,
    operation,
}: {
    database: string;
    collection: string;
    operation: string;
}): string {
    return `Index check failed: The ${operation} operation on "${database}.${collection}" performs a collection scan (COLLSCAN) instead of using an index. Consider adding an index for better performance. Use 'explain' tool for query plan analysis or 'collection-indexes' to view existing indexes. To disable this check, set MDB_MCP_INDEX_CHECK to false.`;
}

/**
 * Generic function to perform index usage check
 */
export async function checkIndexUsage({
    database,
    collection,
    operation,
    explainCallback,
    logger,
}: {
    database: string;
    collection: string;
    operation: string;
    explainCallback: () => Promise<Document>;
    logger: ICompositeLogger;
}): Promise<void> {
    try {
        const explainResult = await explainCallback();

        if (!usesIndex(explainResult)) {
            throw new MongoDBError(
                ErrorCodes.ForbiddenCollscan,
                getIndexCheckErrorMessage({ database, collection, operation })
            );
        }
    } catch (error) {
        if (error instanceof MongoDBError && error.code === ErrorCodes.ForbiddenCollscan) {
            throw error;
        }

        // If explain itself fails, log but do not prevent query execution
        // This avoids blocking normal queries in special cases (e.g., permission issues)
        logger.warning({
            id: LogId.mongodbIndexCheckFailure,
            context: "Index Usage Check",
            message: `Index check failed to execute explain for ${operation} on ${database}.${collection}: ${error instanceof Error ? error.message : String(error)}`,
        });
    }
}
