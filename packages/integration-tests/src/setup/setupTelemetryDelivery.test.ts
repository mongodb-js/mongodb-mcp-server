import { Keychain } from "@mongodb-js/mcp-core";
import { SetupTelemetry } from "@mongodb-js/mcp-setup";
import { useMockTelemetry } from "@mongodb-js/mcp-test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SERVER_METADATA = { mcpServerName: "setup-telemetry-delivery-test", version: "1.0.0" };
const EVENT_TIMEOUT_MS = 10_000;

/**
 * Setup events are built by `SetupTelemetry`, which no longer sets a `source`:
 * the `AtlasTelemetry` it owns stamps one when the event is emitted. These tests
 * run a real `SetupTelemetry.create` (real `AtlasTelemetry` and `ApiClient`)
 * against a mock endpoint to prove the stamped value reaches the wire.
 */
describe("setup telemetry delivery", () => {
    const telemetryServer = useMockTelemetry();

    beforeEach(() => {
        // `AtlasTelemetry` skips sending when DO_NOT_TRACK is present in the environment
        // (even if empty), so make sure it is removed rather than blanked.
        vi.stubEnv("DO_NOT_TRACK", undefined);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it("delivers setup events stamped with the default source", async () => {
        const setupTelemetry = SetupTelemetry.create({
            config: { apiBaseUrl: telemetryServer.baseUrl, telemetry: "enabled" },
            keychain: new Keychain(),
            serverMetadata: SERVER_METADATA,
        });

        setupTelemetry.emitStarted();
        setupTelemetry.emitCompleted();
        await setupTelemetry.flush();

        const started = await telemetryServer.waitForEvent(
            (event) => event.properties.component === "setup",
            EVENT_TIMEOUT_MS
        );
        expect(started.source).toBe("mdbmcp");
        expect(started.properties.category).toBe("setup");

        const setupEvents = telemetryServer.received.filter((event) => event.properties.component === "setup");
        expect(setupEvents.length).toBeGreaterThanOrEqual(1);
        expect(setupEvents.map((event) => event.source)).toEqual(setupEvents.map(() => "mdbmcp"));
    });
});
