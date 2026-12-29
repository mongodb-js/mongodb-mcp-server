import { afterEach, beforeEach } from "vitest";

import { startMockTelemetryServer, type MockTelemetryServer, type ReceivedTelemetryEvent } from "./telemetryServer.js";

/** Property a tool event carries when resolving the tool's telemetry metadata threw. */
const TELEMETRY_METADATA_ERROR = "telemetry_metadata_error";

/**
 * Starts a mock telemetry endpoint in `beforeEach` and closes it in `afterEach`. The returned
 * value proxies the live server, so it can be passed to `useBinaryServer` and inspected directly.
 *
 * A test fails if any event it received was emitted without its tool metadata: the server keeps
 * emitting the event (marked with `telemetry_metadata_error`) so tool outcomes are never lost,
 * but silently dropped metadata is a bug in the tool's `resolveTelemetryMetadata`.
 */
export function useMockTelemetry(): MockTelemetryServer {
    let current: MockTelemetryServer | undefined;

    const requireCurrent = (): MockTelemetryServer => {
        if (!current) {
            throw new Error("Mock telemetry server is only available during a test (started in beforeEach).");
        }
        return current;
    };

    beforeEach(async () => {
        current = await startMockTelemetryServer();
    });

    afterEach(async () => {
        const received: ReceivedTelemetryEvent[] = [...(current?.received ?? [])];
        await current?.close().catch(() => undefined);
        current = undefined;

        const withoutMetadata = received.filter(
            (event) => (event.properties as Record<string, unknown>)[TELEMETRY_METADATA_ERROR] === "true"
        );
        if (withoutMetadata.length > 0) {
            const commands = withoutMetadata.map((event) => (event.properties as Record<string, unknown>).command);
            throw new Error(
                `${withoutMetadata.length} telemetry event(s) were emitted without their tool metadata (${commands.join(", ")}). Fix the tool's resolveTelemetryMetadata.`
            );
        }
    });

    return {
        get baseUrl(): string {
            return requireCurrent().baseUrl;
        },
        get received(): ReceivedTelemetryEvent[] {
            return requireCurrent().received;
        },
        waitForEvent: (predicate, timeoutMs) => requireCurrent().waitForEvent(predicate, timeoutMs),
        close: () => requireCurrent().close(),
    };
}
