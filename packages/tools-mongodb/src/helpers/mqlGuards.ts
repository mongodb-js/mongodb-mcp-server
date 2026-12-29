import { ErrorCodes, MongoDBError } from "../common/errors.js";
import { isRecord } from "./isRecord.js";

/**
 * Operators that execute server-side JavaScript. These can be used to run
 * arbitrary code on the MongoDB server and are therefore disallowed by default.
 *
 * The internal operators that `$function`, `$accumulator` and mapReduce are
 * desugared into server-side (`$_internalJsEmit` and `$_internalJsReduce`)
 * are not listed here: they are rejected unconditionally by
 * {@link assertNoInternalOperators}, which matches every operator whose name
 * starts with `$_internal`.
 */
const SERVER_SIDE_JS_OPERATORS = ["$where", "$function", "$accumulator"] as const;

/**
 * Prefix shared by all internal aggregation stages and MQL operators, such as
 * `$_internalJsEmit`, `$_internalJsReduce` or `$_internalInhibitOptimization`.
 * These are implementation details of MongoDB — they are undocumented, carry
 * no compatibility guarantees and may change between server versions — so
 * clients must not specify them directly.
 */
const INTERNAL_OPERATOR_PREFIX = "$_internal";

/**
 * Expression operators whose argument the server returns verbatim instead of
 * evaluating it, so any operator-looking keys inside it are plain data.
 */
const LITERAL_OPERATORS = ["$literal", "$const"];

/**
 * Recursively scans an arbitrary value (typically an aggregation pipeline or a
 * query filter) for the presence of an operator matching the given predicate.
 *
 * Object keys are inspected at every nesting depth, so this covers both
 * aggregation stage names (the top-level keys of a pipeline stage) and MQL
 * operators nested inside query filters, projections and expressions. The only
 * exception is the argument of a `$literal` or `$const` expression, which is
 * never evaluated. In query filters, where neither is an operator, the server
 * either rejects them or compares them as plain values, so nothing inside them
 * is executed there either.
 *
 * @returns the name of the first matching operator found, or `undefined` if
 * none are present.
 */
function findOperator(value: unknown, isForbidden: (key: string) => boolean): string | undefined {
    if (Array.isArray(value)) {
        return value.map((item) => findOperator(item, isForbidden)).find((operator) => operator !== undefined);
    }

    if (value !== null && typeof value === "object") {
        for (const [key, nested] of Object.entries(value)) {
            if (isForbidden(key)) {
                return key;
            }

            if (LITERAL_OPERATORS.includes(key)) {
                continue;
            }

            const found = findOperator(nested, isForbidden);
            if (found) {
                return found;
            }
        }
    }

    return undefined;
}

/**
 * Throws a {@link MongoDBError} when the provided value contains any server-side
 * JavaScript operator. Use this to guard aggregate and export operations when
 * the `disableServerSideJs` configuration option is enabled.
 */
export function assertNoServerSideJS(value: unknown): void {
    const operator = findOperator(value, (key) =>
        SERVER_SIDE_JS_OPERATORS.includes(key as (typeof SERVER_SIDE_JS_OPERATORS)[number])
    );
    if (operator) {
        throw new MongoDBError(
            ErrorCodes.ForbiddenServerSideJS,
            `The use of server-side JavaScript operators (such as ${SERVER_SIDE_JS_OPERATORS.join(
                ", "
            )}) is disabled. The "${operator}" operator is not allowed. To enable it, set the "disableServerSideJs" configuration option to false.`
        );
    }
}

/**
 * Throws a {@link MongoDBError} when the provided value contains any internal
 * operator, i.e. any aggregation stage or MQL operator whose name starts with
 * `$_internal`.
 *
 * Unlike {@link assertNoServerSideJS}, this check is unconditional: internal
 * operators are not part of MongoDB's public API, so they are rejected
 * regardless of the `disableServerSideJs` configuration option.
 */
export function assertNoInternalOperators(value: unknown): void {
    const operator = findOperator(value, (key) => key.startsWith(INTERNAL_OPERATOR_PREFIX));
    if (operator) {
        throw new MongoDBError(
            ErrorCodes.ForbiddenInternalOperator,
            `The "${operator}" operator is not allowed. Aggregation stages and MQL operators starting with "${INTERNAL_OPERATOR_PREFIX}" are internal to MongoDB and not part of the public API, so they cannot be used directly.`
        );
    }
}

/**
 * The write operator of an aggregation stage, or `undefined` when the stage
 * does not write to a collection.
 */
function writeStageOperator(stage: Record<string, unknown>): "$out" | "$merge" | undefined {
    if ("$out" in stage) {
        return "$out";
    }

    if ("$merge" in stage) {
        return "$merge";
    }

    return undefined;
}

/**
 * Returns true when the given aggregation stage writes data to a collection,
 * i.e. it is a `$out` or `$merge` stage.
 */
export function isWriteStage(stage: Record<string, unknown>): boolean {
    return writeStageOperator(stage) !== undefined;
}

/**
 * Throws a {@link MongoDBError} with the given message when any top-level stage
 * of the pipeline writes to a collection. Only top-level stages are inspected,
 * matching {@link isWriteStage}.
 *
 * The message is supplied by the caller because the reason a write stage is
 * forbidden differs per call site (read-only mode, disabled write operations, or
 * a tool that never permits them).
 */
export function assertNoWriteStages(pipeline: Record<string, unknown>[], message: string): void {
    for (const stage of pipeline) {
        if (isWriteStage(stage)) {
            throw new MongoDBError(ErrorCodes.ForbiddenWriteOperation, message);
        }
    }
}

/** The collection a write stage targets, along with how it will write to it. */
export type WriteStageTarget = { namespace: string | undefined } & (
    | { operator: "$out" }
    | {
          operator: "$merge";
          /** The `whenMatched` mode, when the stage names one of the documented modes. */
          whenMatched?: string;
          /** The `whenNotMatched` mode, when the stage names one of the documented modes. */
          whenNotMatched?: string;
      }
);

/**
 * Describes the collections that the write stages of a pipeline target, so that
 * the user can be told what a `$out` or `$merge` is about to affect before it
 * runs.
 *
 * Only top-level stages are inspected, matching {@link isWriteStage}: `$out` and
 * `$merge` are not permitted inside sub-pipelines. MongoDB also requires them to
 * be the last stage, so in practice at most one target is returned; the array
 * shape means a malformed pipeline is still described in full rather than
 * partially.
 *
 * @param pipeline - The aggregation pipeline to inspect.
 * @param defaultDatabase - The database the aggregation runs against, used to
 * qualify stages that name only a collection.
 */
export function getWriteStageTargets(pipeline: Record<string, unknown>[], defaultDatabase: string): WriteStageTarget[] {
    const targets: WriteStageTarget[] = [];

    for (const stage of pipeline) {
        switch (writeStageOperator(stage)) {
            case "$out":
                targets.push({ operator: "$out", namespace: resolveNamespace(stage.$out, defaultDatabase) });
                break;
            case "$merge": {
                // The stage is either the target itself (`$merge: "coll"`) or a
                // document describing it. `whenMatched` also accepts a custom
                // update pipeline, which has no concise description, so only the
                // documented string modes are reported.
                const spec = isRecord(stage.$merge) ? stage.$merge : undefined;
                targets.push({
                    operator: "$merge",
                    namespace: resolveNamespace(spec ? spec.into : stage.$merge, defaultDatabase),
                    ...(typeof spec?.whenMatched === "string" ? { whenMatched: spec.whenMatched } : {}),
                    ...(typeof spec?.whenNotMatched === "string" ? { whenNotMatched: spec.whenNotMatched } : {}),
                });
                break;
            }
            case undefined:
                break;
        }
    }

    return targets;
}

/**
 * Resolves the target of a `$out` stage or the `into` of a `$merge` stage to a
 * fully qualified namespace. Returns `undefined` for any other shape, such as
 * the `{ s3: ... }` target supported by Atlas Data Federation.
 */
function resolveNamespace(target: unknown, defaultDatabase: string): string | undefined {
    if (typeof target === "string") {
        return `${defaultDatabase}.${target}`;
    }

    if (isRecord(target) && typeof target.coll === "string") {
        const database = typeof target.db === "string" ? target.db : defaultDatabase;
        return `${database}.${target.coll}`;
    }

    return undefined;
}
