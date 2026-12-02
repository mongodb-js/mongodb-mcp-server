import type { Document } from "mongodb";
import { ErrorCodes, MongoDBError } from "../common/errors.js";
import { LogId } from "@mongodb-js/mcp-core";
import type { ICompositeLogger } from "@mongodb-js/mcp-types";

// Stages that indicate an index is used (including MongoDB 8.0+ stages)
const indexScanStages = [
    "IXSCAN",
    "COUNT_SCAN",
    "EXPRESS_IXSCAN",
    "EXPRESS_CLUSTERED_IXSCAN",
    "EXPRESS_UPDATE",
    "EXPRESS_DELETE",
    "IDHACK",
];

function planUsesIndex(plan: Document | undefined): boolean {
    if (!plan) {
        return false;
    }

    const stage = plan.stage as string | undefined;
    if (stage && indexScanStages.includes(stage)) {
        return true;
    }

    // On sharded clusters (mongos), the real plan is nested under
    // `shards[i].winningPlan` (e.g. SINGLE_SHARD, SHARD_MERGE) rather than
    // under `inputStage`. An index is only used if every shard uses one.
    const shards = plan.shards as Document[] | undefined;
    if (Array.isArray(shards)) {
        return shards.length > 0 && shards.every((shard) => planUsesIndex(shard?.winningPlan as Document | undefined));
    }

    // Recursively check deeper stages. A COLLSCAN or an unknown stage with no
    // inputStage falls through to false (conservative approach).
    return planUsesIndex(plan.inputStage as Document | undefined);
}

/**
 * Check if the query plan uses an index
 * @param explainResult The result of the explain query
 * @returns true if an index is used, false if it's a full collection scan
 */
export function usesIndex(explainResult: Document): boolean {
    const queryPlanner = explainResult?.queryPlanner as Document | undefined;
    return planUsesIndex(queryPlanner?.winningPlan as Document | undefined);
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
