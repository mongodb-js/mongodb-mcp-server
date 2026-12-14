import type { NodeDriverServiceProvider } from "@mongosh/service-provider-node-driver";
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

/**
 * Reads what the listCollections output says about a namespace. The one place where the options of a
 * collection or view are parsed: the pipeline is converted to JSON, and the collation is reduced to the
 * keys that create-collection accepts.
 */
export function parseNamespaceEntry(entry: { type?: unknown; options?: unknown }): NamespaceInfo {
    const options = entry.options as { viewOn?: unknown; pipeline?: unknown; collation?: unknown } | undefined;
    return {
        type: typeof entry.type === "string" ? entry.type : undefined,
        viewOn: typeof options?.viewOn === "string" ? options.viewOn : undefined,
        pipeline: Array.isArray(options?.pipeline) ? bsonToJson(options.pipeline as unknown[]) : undefined,
        collation:
            options?.collation && typeof options.collation === "object"
                ? toCollationInput(bsonToJson(options.collation) as Record<string, unknown>)
                : undefined,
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
        const [found] = await (Object.keys(options).length > 0
            ? provider.listCollections(database, { name }, options)
            : provider.listCollections(database, { name }));
        return found ? parseNamespaceEntry(found) : null;
    } catch {
        return undefined;
    }
}

/**
 * Best-effort check that a view's source exists. Returns undefined when the check could not be
 * performed (e.g. the user lacks the listCollections privilege), but rethrows when the request was
 * cancelled, so that a cancelled request never goes on to change anything.
 */
export async function checkSourceExists(
    provider: Provider,
    { database, source, options = {} }: { database: string; source: string; options?: LookupOptions }
): Promise<boolean | undefined> {
    const found = await findNamespace(provider, { database, name: source, options });
    if (found === undefined) {
        options.signal?.throwIfAborted();
        return undefined;
    }
    return found !== null;
}

export function missingSourceNote(source: string, database: string): string {
    return `Note: source "${source}" does not exist in database "${database}", so the view will return no documents until it is created.`;
}

/**
 * The server stores collations expanded and adds server-generated fields (e.g. `version`). Keep only
 * the keys the collation schema accepts, so that a printed collation can be passed back as is.
 */
export function toCollationInput(collation: Record<string, unknown>): Record<string, unknown> {
    const accepted = new Set(COLLATION_KEYS);
    return Object.fromEntries(Object.entries(collation).filter(([key]) => accepted.has(key)));
}
