import type { Document } from "mongodb";
import { ErrorCodes, MongoDBError } from "../common/errors.js";
import { LogId } from "@mongodb-js/mcp-core";
import type { ICompositeLogger } from "@mongodb-js/mcp-types";

// Stages that indicate an index is used (including MongoDB 8.0+ stages)
const indexScanStages = new Set([
    "IXSCAN",
    "COUNT_SCAN",
    "DISTINCT_SCAN",
    "EXPRESS_IXSCAN",
    "EXPRESS_CLUSTERED_IXSCAN",
    "EXPRESS_UPDATE",
    "EXPRESS_DELETE",
    "IDHACK",
]);

const childStageKeys = ["inputStage", "innerStage", "outerStage", "thenStage", "elseStage"] as const;

type IndexUsageVerdict = "indexed" | "collection-scan" | "indeterminate";

type Evaluation =
    | { verdict: "indexed" }
    | { verdict: "collection-scan" }
    | { verdict: "indeterminate"; detail: string };

type IndexUsageFailureReason = Exclude<IndexUsageVerdict, "indexed">;

function isDocument(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function indeterminate(detail: string): Evaluation {
    return { verdict: "indeterminate", detail };
}

function combineEvaluations(evaluations: Evaluation[], emptyDetail: string): Evaluation {
    if (evaluations.length === 0) {
        return indeterminate(emptyDetail);
    }

    let firstIndeterminate: Evaluation | undefined;
    for (const evaluation of evaluations) {
        if (evaluation.verdict === "collection-scan") {
            return evaluation;
        }
        if (evaluation.verdict === "indeterminate" && !firstIndeterminate) {
            firstIndeterminate = evaluation;
        }
    }

    return firstIndeterminate ?? { verdict: "indexed" };
}

function evaluatePlanNode(plan: unknown): Evaluation {
    if (!isDocument(plan)) {
        return indeterminate("a plan node is missing or is not an object");
    }

    const stage = typeof plan.stage === "string" ? plan.stage : undefined;
    if (stage && indexScanStages.has(stage)) {
        return { verdict: "indexed" };
    }
    if (stage === "COLLSCAN") {
        return { verdict: "collection-scan" };
    }

    if (stage === "EQ_LOOKUP") {
        const strategy = typeof plan.strategy === "string" ? plan.strategy : undefined;
        if (strategy === "HashJoin") {
            // A hash join reads the foreign collection without an index lookup.
            return { verdict: "collection-scan" };
        }
        if (strategy !== "IndexedLoopJoin" || typeof plan.indexName !== "string") {
            return indeterminate(
                strategy
                    ? `the EQ_LOOKUP join strategy "${strategy}" does not prove that the foreign collection used an index`
                    : "the EQ_LOOKUP join does not report which strategy was used"
            );
        }
    }

    // Slot-based execution wraps the stage tree under queryPlan.
    if (plan.queryPlan !== undefined) {
        return evaluatePlanNode(plan.queryPlan);
    }

    // Mongos find/count/update/delete plans report one winning plan per shard.
    // Every accessed shard must use an index; an empty list proves nothing.
    if (plan.shards !== undefined) {
        if (!Array.isArray(plan.shards)) {
            return indeterminate("the sharded plan lists shards in an unrecognized format");
        }
        if (plan.shards.length === 0) {
            return indeterminate("the sharded plan contains no shard plans");
        }
        return combineEvaluations(
            plan.shards.map((shard) =>
                isDocument(shard)
                    ? evaluatePlanNode(shard.winningPlan)
                    : indeterminate("a shard entry is missing its winning plan")
            ),
            "the sharded plan contains no shard plans"
        );
    }

    const children: unknown[] = [];
    for (const key of childStageKeys) {
        if (plan[key] !== undefined) {
            children.push(plan[key]);
        }
    }
    if (plan.inputStages !== undefined) {
        if (!Array.isArray(plan.inputStages)) {
            return indeterminate("the plan lists inputStages in an unrecognized format");
        }
        if (plan.inputStages.length === 0) {
            return indeterminate("the plan contains an empty inputStages list");
        }
        const inputStages = plan.inputStages as unknown[];
        children.push(...inputStages);
    }

    if (children.length > 0) {
        return combineEvaluations(
            children.map((child) => evaluatePlanNode(child)),
            "the plan contains no child plans"
        );
    }

    return indeterminate(
        stage ? `the plan stage "${stage}" has no recognizable index scan` : "a plan node is missing its stage"
    );
}

// These stages read a second collection, but explain("queryPlanner") does not
// include the inner query plan, so their index usage cannot be verified.
const unverifiableCollectionStages = new Set(["$lookup", "$graphLookup"]);

type AggregationInspection = {
    evaluations: Evaluation[];
    unverifiableStages: Set<string>;
};

function inspectAggregationValue(value: unknown, state: AggregationInspection): void {
    if (Array.isArray(value)) {
        for (const item of value) {
            inspectAggregationValue(item, state);
        }
        return;
    }
    if (!isDocument(value)) {
        return;
    }

    for (const [key, child] of Object.entries(value)) {
        if (key === "$cursor") {
            state.evaluations.push(evaluateExplainDocument(child));
            continue;
        }
        if (unverifiableCollectionStages.has(key)) {
            state.unverifiableStages.add(key);
            inspectAggregationValue(child, state);
            continue;
        }
        if (key === "$unionWith") {
            // On mongos, a $unionWith pipeline is explained as a nested sharded
            // explain result instead of an array of stages.
            if (
                isDocument(child) &&
                isDocument(child.pipeline) &&
                (child.pipeline.queryPlanner !== undefined ||
                    child.pipeline.shards !== undefined ||
                    child.pipeline.stages !== undefined)
            ) {
                state.evaluations.push(evaluateExplainDocument(child.pipeline));
                continue;
            }

            const previousEvaluations = state.evaluations.length;
            inspectAggregationValue(child, state);
            const addedEvaluations = state.evaluations.length - previousEvaluations;
            const hasCollectionBranch =
                typeof child === "string" ||
                (isDocument(child) && (typeof child.coll === "string" || typeof child.from === "string"));
            if (hasCollectionBranch && addedEvaluations === 0) {
                state.evaluations.push(
                    indeterminate("the $unionWith stage does not include a query plan for its collection branch")
                );
            }
            continue;
        }
        inspectAggregationValue(child, state);
    }
}

function evaluateAggregationStages(stages: unknown): Evaluation {
    if (!Array.isArray(stages)) {
        return indeterminate("the aggregation stages are not an array");
    }
    if (stages.length === 0) {
        return indeterminate("the aggregation explain contains no stages");
    }

    const state: AggregationInspection = {
        evaluations: [],
        unverifiableStages: new Set(),
    };
    inspectAggregationValue(stages, state);

    if (state.unverifiableStages.size > 0) {
        const stageNames = [...state.unverifiableStages].map((name) => `"${name}"`).join(", ");
        state.evaluations.push(
            indeterminate(
                `the aggregation explain does not include a query plan for collection access through ${stageNames}`
            )
        );
    }

    if (state.evaluations.length === 0) {
        return indeterminate("the aggregation explain contains no cursor query plan");
    }
    return combineEvaluations(state.evaluations, "the aggregation explain contains no cursor query plan");
}

function evaluateShardedAggregation(shards: unknown): Evaluation {
    if (Array.isArray(shards)) {
        if (shards.length === 0) {
            return indeterminate("the sharded aggregation explain contains no shard plans");
        }
        return combineEvaluations(
            shards.map((shard) => evaluateExplainDocument(shard)),
            "the sharded aggregation explain contains no shard plans"
        );
    }
    if (isDocument(shards)) {
        const shardPlans = Object.values(shards);
        if (shardPlans.length === 0) {
            return indeterminate("the sharded aggregation explain contains no shard plans");
        }
        return combineEvaluations(
            shardPlans.map((shard) => evaluateExplainDocument(shard)),
            "the sharded aggregation explain contains no shard plans"
        );
    }
    return indeterminate("the sharded aggregation plan lists shards in an unrecognized format");
}

function evaluateExplainDocument(explainResult: unknown): Evaluation {
    if (!isDocument(explainResult)) {
        return indeterminate("the explain result is missing or is not an object");
    }

    if (explainResult.queryPlanner !== undefined) {
        if (!isDocument(explainResult.queryPlanner)) {
            return indeterminate("queryPlanner is not an object");
        }
        if (explainResult.queryPlanner.winningPlan === undefined) {
            return indeterminate("queryPlanner does not include a winningPlan");
        }
        return evaluatePlanNode(explainResult.queryPlanner.winningPlan);
    }

    // Sharded aggregation explains report one full explain result per shard
    // under a top-level shards map, with no queryPlanner at the root.
    if (explainResult.shards !== undefined) {
        return evaluateShardedAggregation(explainResult.shards);
    }

    // Unsharded aggregation explains report pipeline stages, with the
    // collection access plan nested under the cursor stage.
    if (explainResult.stages !== undefined) {
        return evaluateAggregationStages(explainResult.stages);
    }

    return indeterminate("the explain result does not include queryPlanner, shards, or stages");
}

/**
 * Check if the query plan uses an index.
 *
 * Returns true only when every accessed shard and execution branch is proven
 * to use an index. A proven COLLSCAN, an empty shard/branch list, and an
 * incomplete or unrecognized plan all return false.
 * @param explainResult The result of the explain query
 * @returns true if an index is used, false otherwise
 */
export function usesIndex(explainResult: Document): boolean {
    return evaluateExplainDocument(explainResult).verdict === "indexed";
}

/**
 * Generate an error message for index check failure
 */
export function getIndexCheckErrorMessage({
    database,
    collection,
    operation,
    reason = "collection-scan",
    detail,
}: {
    database: string;
    collection: string;
    operation: string;
    reason?: IndexUsageFailureReason;
    detail?: string;
}): string {
    if (reason === "indeterminate") {
        return `Index check failed: The ${operation} operation on "${database}.${collection}" could not be verified to use an index: ${detail ?? "the query plan was incomplete or unrecognized"}. The operation was not executed. Use 'explain' tool to inspect the query plan or 'collection-indexes' to view existing indexes. To disable this check, set MDB_MCP_INDEX_CHECK to false.`;
    }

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
        const evaluation = evaluateExplainDocument(explainResult);

        if (evaluation.verdict !== "indexed") {
            throw new MongoDBError(
                ErrorCodes.ForbiddenCollscan,
                getIndexCheckErrorMessage({
                    database,
                    collection,
                    operation,
                    reason: evaluation.verdict,
                    detail: evaluation.verdict === "indeterminate" ? evaluation.detail : undefined,
                })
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
