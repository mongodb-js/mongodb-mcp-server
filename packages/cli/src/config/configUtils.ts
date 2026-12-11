import path from "path";
import os from "os";

/// Custom logic function to apply the override value.
/// Returns the value to use (which may be transformed from newValue).
/// Should throw an error if the override cannot be applied.
export type CustomOverrideLogic = (oldValue: unknown, newValue: unknown) => unknown;

/**
 * Defines how a config field can be overridden via HTTP headers or query parameters.
 */
export type OverrideBehavior =
    /// Cannot be overridden via request
    | "not-allowed"
    /// Can be completely replaced
    | "override"
    /// Values are merged (for arrays)
    | "merge"
    | CustomOverrideLogic;

/**
 * Metadata for config schema fields.
 */
export type ConfigFieldMeta = {
    /**
     * Custom description for the default value, used when generating documentation.
     */
    defaultValueDescription?: string;
    /**
     * Marks the field as containing sensitive/secret information, used for MCP Registry.
     * Secret fields will be marked as secret in environment variable definitions.
     */
    isSecret?: boolean;
    /**
     * Defines how this config field can be overridden via HTTP headers or query parameters.
     * Defaults to "not-allowed" for security.
     */
    overrideBehavior?: OverrideBehavior;
    /**
     * Set to `false` for options that are only accepted from environment variables
     * and config files, not as command line arguments. Defaults to `true`.
     */
    cliArgument?: boolean;
    [key: string]: unknown;
};

export function getLocalDataPath(): string {
    return process.platform === "win32"
        ? path.join(process.env.LOCALAPPDATA || process.env.APPDATA || os.homedir(), "mongodb")
        : path.join(os.homedir(), ".mongodb");
}

export function getLogPath(): string {
    const logPath = path.join(getLocalDataPath(), "mongodb-mcp", ".app-logs");
    return logPath;
}

export function getExportsPath(): string {
    return path.join(getLocalDataPath(), "mongodb-mcp", "exports");
}

export function commaSeparatedToArray<T extends string[]>(str: string | string[] | undefined): T | undefined {
    if (typeof str === "string") {
        return splitCommaSeparated(str) as T;
    }

    // Values that aren't strings or string arrays (e.g. `null` or numbers from a
    // config file) are passed through untouched so the schema reports them.
    if (!Array.isArray(str) || !str.every((e) => typeof e === "string")) {
        return str as T | undefined;
    }

    const [only] = str;
    if (str.length === 1 && only !== undefined) {
        return splitCommaSeparated(only) as T;
    }

    return str as T;
}

function splitCommaSeparated(str: string): string[] {
    return str
        .split(",")
        .map((e) => e.trim())
        .filter((e) => e.length > 0);
}

/**
 * A `z.preprocess` callback that attempts to parse a string value as JSON, for
 * object-valued options set through environment variables (which can only carry
 * strings); non-string values, e.g. from a config file, pass through unchanged.
 * Invalid JSON is reported as a validation issue on `ctx` rather than thrown, so
 * the error names the option without echoing the value, which may carry credentials.
 */
export function tryParseJsonInZodPreprocess(val: unknown, ctx: { issues: unknown[] }): unknown {
    if (typeof val !== "string") {
        return val;
    }
    try {
        return JSON.parse(val) as unknown;
    } catch {
        ctx.issues.push({
            code: "custom",
            message: "Expected a JSON object mapping connection names to connection strings",
            input: "<redacted>",
        });
        return val;
    }
}

/**
 * Preprocessor for boolean values that handles string "false"/"0" correctly.
 * Zod's coerce.boolean() treats any non-empty string as true, which is not what we want.
 */
export function parseBoolean(val: unknown): unknown {
    if (val === undefined) {
        return undefined;
    }
    if (typeof val === "string") {
        if (val === "false") {
            return false;
        }
        if (val === "true") {
            return true;
        }
        throw new Error(`Invalid boolean value: ${val}`);
    }
    if (typeof val === "boolean") {
        return val;
    }
    if (typeof val === "number") {
        return val !== 0;
    }
    return !!val;
}

/** Allow overriding only to the allowed value */
export function oneWayOverride<T>(allowedValue: T): CustomOverrideLogic {
    return (oldValue, newValue) => {
        // Only allow override if setting to allowed value or current value
        if (newValue === oldValue) {
            return newValue;
        }
        if (newValue === allowedValue) {
            return newValue;
        }
        throw new Error(`Can only set to ${String(allowedValue)}`);
    };
}

/**
 * Allow overriding only to a positive value lower than the base value. Zero
 * usually means "disabled" or "no limit", and negative values are invalid, so
 * a request can only tighten the base limit, never remove it.
 */
export function onlyLowerThanBaseValueOverride(): CustomOverrideLogic {
    return (oldValue, newValue) => {
        if (typeof oldValue !== "number") {
            throw new Error(`Unsupported type for base value for override: ${typeof oldValue}`);
        }
        if (typeof newValue !== "number") {
            throw new Error(`Unsupported type for new value for override: ${typeof newValue}`);
        }
        if (newValue <= 0) {
            throw new Error(`Can only set to a positive value`);
        }
        if (newValue >= oldValue) {
            throw new Error(`Can only set to a value lower than the base value`);
        }
        return newValue;
    };
}

/**
 * Allow overriding a log level only to a stricter (higher severity) value.
 * The ordered list must go from least to most severe.
 */
export function onlyStricterLogLevelOverride(orderedLevels: readonly string[]): CustomOverrideLogic {
    return (oldValue, newValue) => {
        if (typeof oldValue !== "string" || typeof newValue !== "string") {
            throw new Error(`Expected string log level values`);
        }
        const oldIdx = orderedLevels.indexOf(oldValue);
        const newIdx = orderedLevels.indexOf(newValue);
        if (oldIdx === -1 || newIdx === -1) {
            throw new Error(`Unknown log level`);
        }
        if (newIdx < oldIdx) {
            throw new Error(`Can only override to a stricter (higher severity) log level`);
        }
        return newValue;
    };
}

/** Allow overriding only to a subset of an array but not a superset */
export function onlySubsetOfBaseValueOverride(): CustomOverrideLogic {
    return (oldValue, newValue) => {
        if (!Array.isArray(oldValue)) {
            throw new Error(`Unsupported type for base value for override: ${typeof oldValue}`);
        }
        if (!Array.isArray(newValue)) {
            throw new Error(`Unsupported type for new value for override: ${typeof newValue}`);
        }
        if (newValue.length > oldValue.length) {
            throw new Error(`Can only override to a subset of the base value`);
        }
        if (!newValue.every((value) => oldValue.includes(value))) {
            throw new Error(`Can only override to a subset of the base value`);
        }
        return newValue as unknown;
    };
}
