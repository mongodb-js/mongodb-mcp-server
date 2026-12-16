import { describe, it, expect, vi } from "vitest";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { ensureCurrentIpInAccessList, DEFAULT_ACCESS_LIST_COMMENT } from "./accessListUtils.js";
import { ApiClientError } from "@mongodb-js/mcp-atlas-api-client";
import { NoopLogger, type LoggerBase } from "@mongodb-js/mcp-core";

describe("accessListUtils", () => {
    it("should add the current IP to the access list", async () => {
        const apiClient = {
            supportsCurrentIpLookup: true,
            getIpInfo: vi.fn().mockResolvedValue({ currentIpv4Address: "127.0.0.1" }),
            createAccessListEntry: vi.fn().mockResolvedValue(undefined),
            logger: new NoopLogger(),
        } as unknown as ApiClient;
        await expect(ensureCurrentIpInAccessList({ apiClient, projectId: "projectId" })).resolves.toBe("added");
        // eslint-disable-next-line @typescript-eslint/unbound-method
        expect(apiClient.createAccessListEntry).toHaveBeenCalledWith(
            {
                params: { path: { groupId: "projectId" } },
                body: [{ groupId: "projectId", ipAddress: "127.0.0.1", comment: DEFAULT_ACCESS_LIST_COMMENT }],
            },
            undefined
        );
    });

    it("should create a temporary entry when deleteAfterDate is provided", async () => {
        const apiClient = {
            supportsCurrentIpLookup: true,
            getIpInfo: vi.fn().mockResolvedValue({ currentIpv4Address: "127.0.0.1" }),
            createAccessListEntry: vi.fn().mockResolvedValue(undefined),
            logger: new NoopLogger(),
        } as unknown as ApiClient;
        const deleteAfterDate = new Date("2030-01-01T04:00:00.000Z");
        await expect(ensureCurrentIpInAccessList({ apiClient, projectId: "projectId", deleteAfterDate })).resolves.toBe(
            "added"
        );
        // eslint-disable-next-line @typescript-eslint/unbound-method
        expect(apiClient.createAccessListEntry).toHaveBeenCalledWith(
            {
                params: { path: { groupId: "projectId" } },
                body: [
                    {
                        groupId: "projectId",
                        ipAddress: "127.0.0.1",
                        comment: DEFAULT_ACCESS_LIST_COMMENT,
                        deleteAfterDate: "2030-01-01T04:00:00.000Z",
                    },
                ],
            },
            undefined
        );
    });

    it("should not fail if the current IP is already in the access list", async () => {
        const apiClient = {
            supportsCurrentIpLookup: true,
            getIpInfo: vi.fn().mockResolvedValue({ currentIpv4Address: "127.0.0.1" }),
            createAccessListEntry: vi.fn().mockRejectedValue(
                ApiClientError.fromError({
                    response: { status: 409, statusText: "Conflict" } as Response,
                    error: { message: "Conflict" } as never,
                })
            ),
            logger: new NoopLogger(),
        } as unknown as ApiClient;
        await expect(ensureCurrentIpInAccessList({ apiClient, projectId: "projectId" })).resolves.toBe(
            "already-present"
        );
        // eslint-disable-next-line @typescript-eslint/unbound-method
        expect(apiClient.createAccessListEntry).toHaveBeenCalledWith(
            {
                params: { path: { groupId: "projectId" } },
                body: [{ groupId: "projectId", ipAddress: "127.0.0.1", comment: DEFAULT_ACCESS_LIST_COMMENT }],
            },
            undefined
        );
    });

    it("does not fail when the current IP cannot be determined", async () => {
        const logger = { debug: vi.fn(), warning: vi.fn() } as unknown as LoggerBase;
        const apiClient = {
            supportsCurrentIpLookup: true,
            getIpInfo: vi.fn().mockRejectedValue(
                ApiClientError.fromError({
                    response: { status: 404, statusText: "Not Found" } as Response,
                    error: { message: "Not Found" } as never,
                })
            ),
            createAccessListEntry: vi.fn(),
            logger,
        } as unknown as ApiClient;
        await expect(ensureCurrentIpInAccessList({ apiClient, projectId: "projectId" })).resolves.toBe("failed");
        // eslint-disable-next-line @typescript-eslint/unbound-method
        expect(apiClient.createAccessListEntry).not.toHaveBeenCalled();
        expect((logger as unknown as { warning: ReturnType<typeof vi.fn> }).warning).toHaveBeenCalled();
    });

    it("skips the IP lookup entirely when the api client does not support it", async () => {
        const apiClient = {
            supportsCurrentIpLookup: false,
            getIpInfo: vi.fn(),
            createAccessListEntry: vi.fn(),
            logger: new NoopLogger(),
        } as unknown as ApiClient;
        await expect(ensureCurrentIpInAccessList({ apiClient, projectId: "projectId" })).resolves.toBe("skipped");
        // eslint-disable-next-line @typescript-eslint/unbound-method
        expect(apiClient.getIpInfo).not.toHaveBeenCalled();
        // eslint-disable-next-line @typescript-eslint/unbound-method
        expect(apiClient.createAccessListEntry).not.toHaveBeenCalled();
    });

    const context = { headers: { "x-request-id": "req-access-1" } };

    function makeSpyApiClient(createResult: "resolve" | "conflict" | "error"): ApiClient & {
        logger: { debug: ReturnType<typeof vi.fn>; warning: ReturnType<typeof vi.fn> };
    } {
        const logger = { debug: vi.fn(), warning: vi.fn() } as unknown as LoggerBase;
        let createMock: ReturnType<typeof vi.fn>;
        if (createResult === "resolve") {
            createMock = vi.fn().mockResolvedValue(undefined);
        } else if (createResult === "conflict") {
            createMock = vi.fn().mockRejectedValue(
                ApiClientError.fromError({
                    response: { status: 409, statusText: "Conflict" } as Response,
                    error: {
                        message: "Conflict",
                    } as never,
                })
            );
        } else {
            createMock = vi.fn().mockRejectedValue(new Error("network error"));
        }
        return {
            supportsCurrentIpLookup: true,
            getIpInfo: vi.fn().mockResolvedValue({ currentIpv4Address: "1.2.3.4" }),
            createAccessListEntry: createMock,
            logger,
        } as unknown as ApiClient & { logger: { debug: ReturnType<typeof vi.fn>; warning: ReturnType<typeof vi.fn> } };
    }

    it("includes x-request-id in debug log when IP is added", async () => {
        const apiClient = makeSpyApiClient("resolve");
        // eslint-disable-next-line @typescript-eslint/unbound-method -- vitest mock, no this semantics
        const { debug } = apiClient.logger;
        await ensureCurrentIpInAccessList({ apiClient, projectId: "proj1", context });
        expect(debug).toHaveBeenCalledWith(
            expect.objectContaining({
                // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
                attributes: expect.objectContaining({ "x-request-id": "req-access-1" }),
            })
        );
    });

    it("includes x-request-id in debug log when IP is already present (409)", async () => {
        const apiClient = makeSpyApiClient("conflict");
        // eslint-disable-next-line @typescript-eslint/unbound-method -- vitest mock, no this semantics
        const { debug } = apiClient.logger;
        await ensureCurrentIpInAccessList({ apiClient, projectId: "proj1", context });
        expect(debug).toHaveBeenCalledWith(
            expect.objectContaining({
                // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
                attributes: expect.objectContaining({ "x-request-id": "req-access-1" }),
            })
        );
    });

    it("includes x-request-id in warning log when add fails with non-409 error", async () => {
        const apiClient = makeSpyApiClient("error");
        // eslint-disable-next-line @typescript-eslint/unbound-method -- vitest mock, no this semantics
        const { warning } = apiClient.logger;
        await ensureCurrentIpInAccessList({ apiClient, projectId: "proj1", context });
        expect(warning).toHaveBeenCalledWith(
            expect.objectContaining({
                // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
                attributes: expect.objectContaining({ "x-request-id": "req-access-1" }),
            })
        );
    });
});
