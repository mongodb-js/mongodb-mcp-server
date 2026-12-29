import type { NodeDriverServiceProvider } from "@mongosh/service-provider-node-driver";
import { z } from "zod";
import { bsonToJson } from "./bsonToJson.js";

/** Rules for a view's pipeline, shared by the tools that create or change a view. */
export const viewPipelineRules =
    "$out and $merge are not allowed. If the view will back a Search or Vector Search index, use only $addFields, $set and $match (with $expr). The definition is visible to anyone who can list collections.";

/** Keys MongoDB accepts in a collation document. Used only to make a printed collation reusable as input. */
const COLLATION_KEYS = [
    "locale",
    "caseLevel",
    "caseFirst",
    "strength",
    "numericOrdering",
    "alternate",
    "maxVariable",
    "backwards",
    "normalization",
];

/**
 * Guidance for the collation argument. The argument itself is an open object that is passed to MongoDB
 * as is, so MongoDB reports invalid keys and values.
 */
export const collationKeyGuidance = `\
Keys:
- locale (required): the ICU locale, e.g. "en" or "fr".
- strength: 1 ignores case and diacritics, 2 ignores case, 3 (default) compares both.
- caseLevel: boolean, whether to compare case at strength 1 or 2.
- caseFirst: "upper", "lower" or "off".
- numericOrdering: boolean, if true "10" sorts after "9".
- alternate: "non-ignorable" or "shifted".
- maxVariable: "punct" or "space".
- backwards: boolean, compare secondary differences from the end of the string.
- normalization: boolean.`;

export type Provider = Pick<NodeDriverServiceProvider, "listCollections">;

/** The driver operation options these lookups take: the request's abort signal and server-side time limit. */
export type LookupOptions = { signal?: AbortSignal; maxTimeMS?: number };

export type NamespaceInfo = {
    type?: string;
    viewOn?: string;
    pipeline?: unknown[];
    collation?: Record<string, unknown>;
};

// A field of the wrong type is read as absent. The pipeline holds BSON values, so its stages are not validated.
const NamespaceEntrySchema = z
    .object({
        type: z.string().optional().catch(undefined),
        options: z
            .object({
                viewOn: z.string().optional().catch(undefined),
                pipeline: z.array(z.unknown()).optional().catch(undefined),
                collation: z.record(z.string(), z.unknown()).optional().catch(undefined),
            })
            .optional()
            .catch(undefined),
    })
    .catch({ type: undefined, options: undefined });

/**
 * Reads what the listCollections output says about a namespace. The one place where the options of a
 * collection or view are parsed: the pipeline is converted to JSON, and the collation is reduced to the
 * keys MongoDB accepts as collation input (server-generated keys such as `version` are dropped).
 */
export function parseNamespaceEntry(entry: unknown): NamespaceInfo {
    const { type, options } = NamespaceEntrySchema.parse(entry);
    return {
        type,
        viewOn: options?.viewOn,
        pipeline: options?.pipeline ? bsonToJson(options.pipeline) : undefined,
        collation: options?.collation ? toCollationInput(bsonToJson(options.collation)) : undefined,
    };
}

/**
 * Looks a namespace up by name. Returns undefined when the lookup itself failed (e.g. the user lacks the
 * listCollections privilege, or the request was cancelled), null when no namespace has that name, and
 * otherwise what is known about it. Callers decide what a failure means, including what to do when the
 * request was cancelled.
 */
export async function findNamespace(
    provider: Provider,
    { database, name, options = {} }: { database: string; name: string; options?: LookupOptions }
): Promise<NamespaceInfo | null | undefined> {
    try {
        const [found] = await provider.listCollections(database, { name }, options);
        return found ? parseNamespaceEntry(found) : null;
    } catch {
        return undefined;
    }
}

/**
 * Best-effort check that a view's source exists. Returns undefined when the check could not be
 * performed (e.g. the user lacks the listCollections privilege, or the request was cancelled, which
 * stops the lookup). It never throws: a cancelled request is handled by `withSourceCheck`.
 */
export async function checkSourceExists(
    provider: Provider,
    { database, source, options = {} }: { database: string; source: string; options?: LookupOptions }
): Promise<boolean | undefined> {
    const found = await findNamespace(provider, { database, name: source, options });
    return found === undefined ? undefined : found !== null;
}

/**
 * Runs a write that defines a view while checking in parallel that its source exists. A request that was
 * cancelled before this call never starts the write. The check cannot fail the write: when it could not be
 * made, including when the request was cancelled while the write was running, sourceExists is undefined and
 * the write is reported as done.
 */
export async function withSourceCheck<T>(
    provider: Provider,
    { write, ...lookup }: { database: string; source: string; options?: LookupOptions; write: () => Promise<T> }
): Promise<{ result: T; sourceExists: boolean | undefined }> {
    lookup.options?.signal?.throwIfAborted();
    const [sourceExists, result] = await Promise.all([checkSourceExists(provider, lookup), write()]);
    return { result, sourceExists };
}

export function missingSourceNote(source: string, database: string): string {
    return `Note: source "${source}" does not exist in database "${database}".`;
}

/**
 * The server stores collations expanded and adds server-generated fields (e.g. `version`). Keep only
 * the keys MongoDB accepts as collation input, so that a printed collation can be passed back as is.
 */
function toCollationInput(collation: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(collation).filter(([key]) => COLLATION_KEYS.includes(key)));
}
