import type { ElicitRequestFormParams, InputRequiredResult, InputResponses } from "@modelcontextprotocol/server";
import type { ToolRequest } from "./tool.js";

/** Values that can be read back from a retried request's `inputResponses`. */
export type ElicitationInputResponses = InputResponses | Record<string, unknown> | undefined;

/**
 * The per-request data {@link IElicitation.supportsElicitation} resolves the
 * client's declared capabilities from. A tool's `ToolRequest` satisfies it.
 */
export type ElicitationRequestContext = Pick<ToolRequest, "raw">;

export type ElicitedInputResult =
    | { accepted: true; fields: Record<string, string> }
    | { accepted: false; fields?: undefined };

/** The schema accepted by {@link IElicitation.inputRequired}. */
export type ElicitRequestSchema = ElicitRequestFormParams["requestedSchema"];

/** Parameters for {@link IElicitation.inputRequired}. */
export type ElicitInputRequiredParams = {
    /** The identifier the answers arrive under in `inputResponses`. */
    key: string;
    /** The message/title to display in the form. */
    message: string;
    /** A JSON Schema describing the fields to collect. */
    schema: ElicitRequestSchema;
};

/**
 * Elicitation service used by tools to request confirmation or structured
 * input from the user.
 *
 * Protocol revision 2026-07-28 replaced push-style server→client requests
 * with **multi-round-trip**: a handler that needs user input returns
 * `inputRequired(...)` from the request handler and the client retries the
 * original request carrying the answers (`inputResponses`). The MongoDB MCP
 * server's handlers are written in that style once and serve both eras: on
 * 2025-era connections the SDK's legacy shim turns the same `inputRequired`
 * return into real server→client requests and re-enters the handler with the
 * collected responses.
 *
 * Implementations therefore expose two complementary halves:
 * - *builders* (`confirmationRequired`, `inputRequired`) that produce the
 *   `InputRequiredResult` a handler returns when the required input has not
 *   been provided yet;
 * - *readers* (`readConfirmation`, `readInput`) that extract the answers from
 *   a retried request's `inputResponses` (resent by the client verbatim on
 *   re-entry, so they must be treated as untrusted input).
 */
export interface IElicitation {
    /**
     * Checks whether the client that issued `request` supports elicitation.
     *
     * @param request - The request being handled.
     * @returns True if the client supports elicitation, false otherwise.
     */
    supportsElicitation(request: ElicitationRequestContext): boolean;

    /**
     * Whether the client can answer a form-mode elicitation request. An empty
     * `elicitation` capability declaration means form support (legacy clients).
     */
    supportsFormElicitation(request: ElicitationRequestContext): boolean;

    /** Whether the client can answer a URL-mode elicitation request. */
    supportsUrlElicitation(request: ElicitationRequestContext): boolean;

    /**
     * Builds an `inputRequired` result with a URL-mode request (for credential entry) and,
     * optionally, a form-mode confirmation. `state` is echoed back on retry.
     */
    urlRequired(params: {
        key: string;
        url: string;
        message: string;
        state: string;
        confirmationMessage?: string;
    }): InputRequiredResult;

    /**
     * Builds the `inputRequired` result asking the user to confirm an
     * operation. The handler returns it on the first entry; on re-entry the
     * answers are read back with {@link IElicitation.readConfirmation}.
     *
     * @param message - The message to display to the user.
     * @returns The `InputRequiredResult` to return from the request handler.
     */
    confirmationRequired(message: string): InputRequiredResult;

    /**
     * Reads the user's answer to a {@link IElicitation.confirmationRequired}
     * request from a retried request's `inputResponses`.
     *
     * @returns `true` when the user confirmed, `false` when they declined, and
     * `undefined` when this round carries no answer yet (the handler should
     * return {@link IElicitation.confirmationRequired} instead).
     */
    readConfirmation(inputResponses: ElicitationInputResponses): boolean | undefined;

    /**
     * Builds the `inputRequired` result asking the user for structured input
     * via a form. The handler returns it on the first entry; on re-entry the
     * answers are read back with {@link IElicitation.readInput}.
     *
     * @param params - The identifier the answers arrive under in `inputResponses`
     * (`key`), the message/title to display in the form (`message`) and a JSON
     * Schema describing the fields to collect (`schema`).
     * @returns The `InputRequiredResult` to return from the request handler.
     */
    inputRequired(params: ElicitInputRequiredParams): InputRequiredResult;

    /**
     * Reads the accepted fields of a {@link IElicitation.inputRequired}
     * request from a retried request's `inputResponses`.
     *
     * @returns `{ accepted: true, fields }` with the user-provided values keyed
     * by field name, `{ accepted: false }` when the user declined or cancelled
     * (or the client does not support elicitation), and `undefined` when this
     * round carries no response for `key` yet (the handler should return
     * {@link IElicitation.inputRequired} again).
     */
    readInput(inputResponses: ElicitationInputResponses, key: string): ElicitedInputResult | undefined;
}
