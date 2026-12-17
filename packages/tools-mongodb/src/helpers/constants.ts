import { z } from "zod";

/**
 * A cap for the timeout used for FindCursor.countDocuments when config.queryCountTimeoutMs is unset.
 *
 * The number is relatively smaller because we expect the count documents query
 * to be finished sooner if not by the time the batch of documents is retrieved
 * so that count documents query don't hold the final response back.
 */
export const QUERY_COUNT_MAX_TIME_MS_CAP: number = 10_000;

/**
 * A cap for the timeout used for counting resulting documents of an
 * aggregation when config.aggregationCountTimeoutMs is unset.
 */
export const AGG_COUNT_MAX_TIME_MS_CAP: number = 60_000;

/**
 * Default server-side time limit (`maxTimeMS`) tools apply to their operations
 * when neither the `timeoutMs` config nor the connection's own driver options
 * specify one. Bounds runaway operations (e.g. unindexed `$lookup`
 * aggregations) that would otherwise keep executing on the server after the
 * client has given up. Set `timeoutMs` to `0` to disable.
 */
export const DEFAULT_OPERATION_TIMEOUT_MS: number = 120_000;

export const ONE_MB: number = 1 * 1024 * 1024;

/**
 * The name of the `export` tool. Defined here (rather than referenced from the
 * `ExportTool` class) so tools such as `find`/`aggregate` can check for the
 * export tool's availability without importing `ExportTool`, which would create
 * a circular import (`export.ts` imports `MongoDBToolBase`, `FindArgs` and
 * `NestedAggregateArgs`).
 */
export const EXPORT_TOOL_NAME = "export";

/**
 * The name of the `aggregate` tool. Defined here so `MongoDBToolBase` can check
 * whether it is disabled without importing `AggregateTool`.
 */
export const AGGREGATE_TOOL_NAME = "aggregate";

export const CURSOR_LIMIT_KEYS = z.enum([
    "config.maxDocumentsPerQuery",
    "config.maxBytesPerQuery",
    "tool.responseBytesLimit",
]);
export type CursorLimitKey = z.infer<typeof CURSOR_LIMIT_KEYS>;

/**
 * A map of applied limit on cursors to a human-readable description that is
 * returned to the model.
 */
export const CURSOR_LIMITS_TO_LLM_TEXT = {
    "config.maxDocumentsPerQuery": "the server's configured maximum number of documents",
    "config.maxBytesPerQuery": "the server's configured maximum response size",
    "tool.responseBytesLimit": "the responseBytesLimit parameter",
} as const satisfies Record<CursorLimitKey, string>;
