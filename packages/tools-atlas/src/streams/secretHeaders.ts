import { StreamsInvalidArgumentError } from "./errors.js";

/**
 * Helpers for the `secretHeaders` argument of the streams connection tools
 * (STREAMS-2749): the agent passes header *names* whose values must be
 * collected as secrets directly from the user via elicitation, so the values
 * never travel through the chat or the tool call.
 */

/**
 * The `secretHeaders` argument description shared by the build and manage
 * tools; each tool prepends the sentence naming its scope.
 */
export const SECRET_HEADERS_ARG_DESCRIPTION =
    "Pass only the header names — never the values. Each named header becomes a required form field; " +
    "the value is collected directly from the user, is never shown to the model, and is redacted in tool output. " +
    "Non-secret headers stay in connectionConfig.headers.";

/** The message shown when the agent smuggles a secret header value through the chat. */
function valuesPassedAsHeadersMessage(leaked: string[]): string {
    return (
        `Do not pass values for secret header(s) ${leaked.map((n) => `'${n}'`).join(", ")} in ` +
        "connectionConfig.headers — a value that travelled through the chat is not a secret. " +
        "Remove them from connectionConfig.headers and list only their names in secretHeaders; " +
        "the tool collects the values directly from the user."
    );
}

/** Normalizes a `secretHeaders` argument: trims names, drops empties, dedupes. */
export function normalizeSecretHeaderNames(names: string[] | undefined): string[] {
    if (!names) {
        return [];
    }
    const seen = new Set<string>();
    for (const raw of names) {
        const name = raw.trim();
        if (name) {
            seen.add(name);
        }
    }
    return [...seen];
}

/** The elicitation form field for one secret header. The model only knows the name. */
export function secretHeaderField(name: string): { title: string; description: string } {
    return {
        title: name,
        description: `Value for the HTTP header '${name}'. Sensitive: it is stored by Atlas and never included in tool output.`,
    };
}

/**
 * The form key for one secret header. Namespaced so a header named like a
 * connection field (e.g. 'url') cannot collide with it in the form schema or
 * overwrite an already supplied value when the answers are applied.
 */
export function secretHeaderFormKey(name: string): string {
    return `secret-header:${name}`;
}

/**
 * The retry instruction for a client without elicitation support: the generic
 * "ask the user and retry" guidance would route secrets back through the
 * chat, which this feature exists to prevent.
 */
export const SECRET_HEADERS_FALLBACK_INSTRUCTION =
    "Secret header values must not be sent through the chat. Retry with a client that supports elicitation, " +
    "or manage the headers in the Atlas UI (Stream Processing connection registry).";

/**
 * Secret header names the caller already passed a value for in
 * `connectionConfig.headers`. HTTP header names are case-insensitive, so the
 * comparison is too. A value that travelled through the chat defeats the
 * purpose of `secretHeaders`, so callers reject these.
 */
export function secretHeadersPassedAsValues(config: Record<string, unknown>, names: string[]): string[] {
    const headers = config.headers as Record<string, unknown> | undefined;
    if (!headers) {
        return [];
    }
    const lowerCased = new Set(Object.keys(headers).map((key) => key.toLowerCase()));
    return names.filter((name) => lowerCased.has(name.toLowerCase()));
}

/**
 * Rejects a `secretHeaders` argument whose values the agent already passed
 * through `connectionConfig.headers`. Throws, since a value that travelled
 * through the chat is not a secret.
 */
export function rejectValuesPassedAsHeaders(config: Record<string, unknown>, names: string[]): void {
    const passedAsValues = secretHeadersPassedAsValues(config, names);
    if (passedAsValues.length > 0) {
        throw new StreamsInvalidArgumentError(valuesPassedAsHeadersMessage(passedAsValues));
    }
}

/** Rejects `secretHeaders` used with any connection type other than Https. */
export function rejectSecretHeadersForNonHttps(connectionType: string | undefined): void {
    if (connectionType !== "Https") {
        throw new StreamsInvalidArgumentError(
            `secretHeaders is only supported for connectionType='Https'${connectionType ? `, not '${connectionType}'` : ""}. ` +
                "For secret connection settings of other types, ask the user to add them in the Atlas UI."
        );
    }
}

/**
 * Applies elicited secret header values into `config.headers`, keeping any
 * non-secret headers the caller passed alongside them.
 */
export function applySecretHeaderFields({
    fields,
    config,
    names,
}: {
    fields: Record<string, string>;
    config: Record<string, unknown>;
    names: string[];
}): void {
    for (const name of names) {
        const value = fields[secretHeaderFormKey(name)];
        if (value) {
            if (!config.headers) config.headers = {};
            (config.headers as Record<string, string>)[name] = value;
        }
    }
}
