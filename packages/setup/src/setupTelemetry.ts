import { randomUUID } from "crypto";
import { ApiClient, type HttpClient, userAgentFromServerMetadata } from "@mongodb-js/mcp-atlas-api-client";
import { getDefaultHttpClient } from "@mongodb-js/mcp-fetch";
import type { Keychain } from "@mongodb-js/mcp-core";
import { NoopLogger } from "@mongodb-js/mcp-core";
import { DeviceId } from "@mongodb-js/mcp-tools-mongodb";
import { AtlasTelemetry } from "@mongodb-js/mcp-atlas-telemetry";
import type { ITelemetry, ServerMetadata } from "@mongodb-js/mcp-types";
import type { SkillsInstallOutcome } from "./installSkills.js";
import type {
    TelemetrySetupStage,
    TelemetrySetupEvent,
    TelemetrySetupEventProperties,
    TelemetryBoolSet,
    TelemetryResult,
} from "@mongodb-js/mcp-atlas-telemetry";

/**
 * Context accumulated as the user progresses through the setup wizard. Each
 * step adds to it, and every emitted event carries the full context so each
 * event is independently queryable downstream.
 */
export type SetupTelemetryContext = Omit<
    TelemetrySetupEventProperties,
    "stage" | "setup_session_id" | "last_step" | "error_type" | "total_duration_ms"
>;

export const toBoolSet = (value: boolean | undefined): TelemetryBoolSet | undefined => {
    if (value === undefined) {
        return undefined;
    }

    return value ? "true" : "false";
};

/**
 * Per-run helper that owns the setup telemetry session: assigns the
 * `setup_session_id`, tracks wall-clock durations, and
 * accumulates context so every event carries the full set of known flags.
 *
 * One instance is constructed per `runSetup` invocation. Callers emit typed
 * events at each logical step and call {@link flush} before the process
 * exits so buffered events are best-effort sent.
 */
export class SetupTelemetry {
    private readonly setupSessionId: string = randomUUID();
    private readonly startedAt: number = Date.now();
    private stepStartedAt: number = this.startedAt;
    private lastStep: TelemetrySetupStage | undefined;
    private context: SetupTelemetryContext = {};

    /**
     * Builds a fully-wired {@link SetupTelemetry} for the setup CLI: a silent
     * logger (so telemetry's internal logging doesn't leak into the
     * interactive wizard), a fresh {@link DeviceId}, an unauthenticated
     * {@link ApiClient}, and an {@link AtlasTelemetry} instance.
     */
    public static create({
        config,
        keychain,
        serverMetadata,
    }: {
        config: { apiBaseUrl: string; telemetry: "enabled" | "disabled"; telemetrySource?: string };
        keychain: Keychain;
        serverMetadata: ServerMetadata;
    }): SetupTelemetry {
        const logger = new NoopLogger();
        const deviceId = DeviceId.create(logger);
        // Shared, memoized proxy-aware fetch (see @mongodb-js/mcp-fetch).
        const httpClient: HttpClient = getDefaultHttpClient();
        // Anonymous telemetry setup: no Atlas API credentials, so the client is
        // unauthenticated (telemetry is sent over the unauth endpoint).
        const apiClient = new ApiClient({
            options: {
                baseUrl: config.apiBaseUrl,
                userAgent: userAgentFromServerMetadata(serverMetadata),
                httpClient,
            },
            logger,
        });
        const telemetry = AtlasTelemetry.create({
            logger,
            deviceId,
            apiClient,
            keychain,
            enabled: config.telemetry === "enabled",
            serverMetadata,
        });
        return new SetupTelemetry({ telemetry, deviceId, source: config.telemetrySource });
    }

    private readonly telemetry: ITelemetry;
    private readonly deviceId: DeviceId;
    private readonly source: string;

    /**
     * Direct construction is primarily for tests that want to inject a mock
     * telemetry pipeline. Production code should use {@link SetupTelemetry.create}.
     * `source` is the value of the telemetry events' `source` field (default `"mdbmcp"`).
     */
    public constructor({
        telemetry,
        deviceId,
        source,
    }: {
        telemetry: ITelemetry;
        deviceId: DeviceId;
        source?: string;
    }) {
        this.telemetry = telemetry;
        this.deviceId = deviceId;
        this.source = source ?? "mdbmcp";
    }

    /**
     * Merges new context values into the accumulated context. Subsequent
     * events will automatically carry the updated values.
     */
    public updateContext(patch: Partial<SetupTelemetryContext>): void {
        this.context = { ...this.context, ...patch };
    }

    /**
     * Emits a single setup event. `duration_ms` is computed from the time
     * elapsed since the previous step (or setup start), and `result`
     * defaults to "success" — callers pass "failure" only when the step's
     * own code path failed (e.g. writing the editor config threw).
     */
    private emit({
        stage,
        extra = {},
        result = "success",
    }: {
        stage: TelemetrySetupStage;
        extra?: Partial<TelemetrySetupEventProperties>;
        result?: TelemetryResult;
    }): void {
        const now = Date.now();
        const event: TelemetrySetupEvent = {
            timestamp: new Date(now).toISOString(),
            source: this.source,
            properties: {
                component: "setup",
                category: "setup",
                duration_ms: now - this.stepStartedAt,
                result,
                stage,
                setup_session_id: this.setupSessionId,
                ...this.context,
                ...extra,
            },
        };

        this.telemetry.emitEvents([event]);

        this.stepStartedAt = now;
        this.lastStep = stage;
    }

    public emitStarted(): void {
        this.emit({ stage: "started" });
    }

    public emitPrerequisitesChecked(props: { nodeVersionOk: boolean; hasDocker?: boolean }): void {
        this.updateContext({
            node_version_ok: toBoolSet(props.nodeVersionOk),
            has_docker: toBoolSet(props.hasDocker),
        });
        this.emit({ stage: "prerequisites_checked" });
    }

    public emitAiToolSelected(aiTool: string): void {
        this.updateContext({ ai_tool: aiTool });
        this.emit({ stage: "ai_tool_selected" });
    }

    public emitReadOnlySelected(isReadOnly: boolean): void {
        this.updateContext({ read_only_mode: toBoolSet(isReadOnly) });
        this.emit({ stage: "read_only_selected" });
    }

    public emitConnectionStringEntered(props: {
        provided: boolean;
        tested: boolean;
        attempts: number;
        testResult?: TelemetryResult;
    }): void {
        this.updateContext({
            connection_string_provided: toBoolSet(props.provided),
            connection_string_tested: toBoolSet(props.tested),
            connection_test_attempts: props.attempts,
        });
        // If the user tested their connection string, surface the final
        // test result on this step event (success/failure). If they skipped
        // the test, the step itself still "succeeded" — the user chose not
        // to validate — so we default to success.
        this.emit({ stage: "connection_string_entered", extra: {}, result: props.testResult ?? "success" });
    }

    public emitServiceAccountIdEntered(provided: boolean): void {
        this.updateContext({ service_account_id_provided: toBoolSet(provided) });
        this.emit({ stage: "service_account_id_entered" });
    }

    public emitServiceAccountSecretEntered(provided: boolean): void {
        this.updateContext({ service_account_secret_provided: toBoolSet(provided) });
        this.emit({ stage: "service_account_secret_entered" });
    }

    public emitCredentialsValidated(): void {
        this.emit({ stage: "credentials_validated" });
    }

    public emitEditorConfigured(props: {
        usedDefaultConfigPath: boolean;
        result: TelemetryResult;
        error?: unknown;
    }): void {
        this.updateContext({
            used_default_config_path: toBoolSet(props.usedDefaultConfigPath),
        });
        this.emit({
            stage: "editor_configured",
            extra: props.error ? { error_type: errorName(props.error) } : {},
            result: props.result,
        });
    }

    public emitSkillsInstallPrompted(outcome: SkillsInstallOutcome): void {
        const patch: Partial<TelemetrySetupEventProperties> = { skills_install_status: outcome.status };
        if (outcome.status === "skipped") {
            patch.skills_skip_reason = outcome.reason;
        } else if (outcome.status === "failed") {
            patch.skills_install_exit_code = outcome.exitCode;
        }
        this.updateContext(patch);
        this.emit({ stage: "skills_install_prompted" });
    }

    public emitOpenConfigPrompted(props: { opened: boolean; result: TelemetryResult; error?: unknown }): void {
        this.updateContext({ opened_config_file: toBoolSet(props.opened) });
        this.emit({
            stage: "open_config_prompted",
            extra: props.error ? { error_type: errorName(props.error) } : {},
            result: props.result,
        });
    }

    public emitCompleted(): void {
        this.emit({ stage: "completed", extra: { total_duration_ms: Date.now() - this.startedAt } });
    }

    /**
     * Emits a cancellation event (e.g. the user hit Ctrl+C). The `result` is
     * "success" because the cancellation itself was handled gracefully — the
     * distinct `stage: "cancelled"` is what analytics use to separate
     * abandoned runs from completed ones.
     */
    public emitCancelled(): void {
        this.emit({
            stage: "cancelled",
            extra: {
                last_stage: this.lastStep,
                total_duration_ms: Date.now() - this.startedAt,
            },
        });
    }

    public emitFailed(error: unknown): void {
        this.emit({
            stage: "failed",
            extra: {
                last_stage: this.lastStep,
                error_type: errorName(error),
                total_duration_ms: Date.now() - this.startedAt,
            },
            result: "failure",
        });
    }

    /**
     * Best-effort flush of any buffered events before the process exits. Also
     * closes the owned {@link DeviceId}.
     */
    public async flush(): Promise<void> {
        try {
            await this.telemetry.close();
        } catch {
            // Ignore errors from telemetry.close()
        } finally {
            try {
                this.deviceId.close();
            } catch {
                // Ignore errors - it's best-effort
            }
        }
    }
}

const errorName = (error: unknown): string => {
    if (error && typeof error === "object" && "name" in error && typeof error.name === "string") {
        return error.name;
    }
    return "unknown";
};
