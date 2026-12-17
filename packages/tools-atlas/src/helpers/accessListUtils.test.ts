import { describe, it, expect, vi } from "vitest";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { ensureCurrentIpInAccessList, DEFAULT_ACCESS_LIST_COMMENT } from "./accessListUtils.js";
import { ApiClientError } from "@mongodb-js/mcp-atlas-api-client";
import type { LoggerBase } from "@mongodb-js/mcp-core";

type ExistingEntry = { ipAddress: string; comment?: string; deleteAfterDate?: string };

type MockApiClient = {
    supportsCurrentIpLookup: boolean;
    getIpInfo: ReturnType<typeof vi.fn>;
    getAccessListEntry: ReturnType<typeof vi.fn>;
    createAccessListEntry: ReturnType<typeof vi.fn>;
    logger: { debug: ReturnType<typeof vi.fn>; warning: ReturnType<typeof vi.fn> };
};

const notFound = (): ApiClientError =>
    ApiClientError.fromError({
        response: { status: 404, statusText: "Not Found" } as Response,
        error: { message: "Not Found" } as never,
    });

function makeApiClient({
    existing,
    create = "resolve",
}: {
    existing?: ExistingEntry | Error;
    create?: "resolve" | "error";
} = {}): MockApiClient {
    const logger = { debug: vi.fn(), warning: vi.fn() } as unknown as LoggerBase;
    const getAccessListEntry =
        existing instanceof Error
            ? vi.fn().mockRejectedValue(existing)
            : existing
              ? vi.fn().mockResolvedValue({ groupId: "projectId", ...existing })
              : vi.fn().mockRejectedValue(notFound());
    return {
        supportsCurrentIpLookup: true,
        getIpInfo: vi.fn().mockResolvedValue({ currentIpv4Address: "127.0.0.1" }),
        getAccessListEntry,
        createAccessListEntry:
            create === "resolve"
                ? vi.fn().mockResolvedValue(undefined)
                : vi.fn().mockRejectedValue(new Error("network error")),
        logger,
    } as unknown as MockApiClient;
}

const ensure = (
    apiClient: MockApiClient,
    args: Omit<Parameters<typeof ensureCurrentIpInAccessList>[0], "apiClient" | "projectId"> = {}
): ReturnType<typeof ensureCurrentIpInAccessList> =>
    ensureCurrentIpInAccessList({ apiClient: apiClient as unknown as ApiClient, projectId: "projectId", ...args });

const expectCreated = (apiClient: MockApiClient, entry: Record<string, unknown>): void => {
    expect(apiClient.createAccessListEntry).toHaveBeenCalledWith(
        {
            params: { path: { groupId: "projectId" } },
            body: [{ groupId: "projectId", ipAddress: "127.0.0.1", ...entry }],
        },
        undefined
    );
};

describe("accessListUtils", () => {
    const deleteAfterDate = new Date(Date.now() + 4 * 60 * 60 * 1000);

    it("looks up the current IP in the project's access list", async () => {
        const apiClient = makeApiClient();
        await ensure(apiClient);
        expect(apiClient.getAccessListEntry).toHaveBeenCalledWith(
            { params: { path: { groupId: "projectId", entryValue: "127.0.0.1" } } },
            undefined
        );
    });

    it("adds a permanent entry when the IP is missing and no expiry is given", async () => {
        const apiClient = makeApiClient();
        await expect(ensure(apiClient)).resolves.toBe("added");
        expectCreated(apiClient, { comment: DEFAULT_ACCESS_LIST_COMMENT });
    });

    it("adds a temporary entry when the IP is missing and an expiry is given", async () => {
        const apiClient = makeApiClient();
        await expect(ensure(apiClient, { deleteAfterDate })).resolves.toBe("added");
        expectCreated(apiClient, {
            comment: DEFAULT_ACCESS_LIST_COMMENT,
            deleteAfterDate: deleteAfterDate.toISOString(),
        });
    });

    it("leaves a permanent entry untouched even when an expiry is given", async () => {
        const apiClient = makeApiClient({ existing: { ipAddress: "127.0.0.1", comment: "office" } });
        await expect(ensure(apiClient, { deleteAfterDate })).resolves.toBe("already-present");
        expect(apiClient.createAccessListEntry).not.toHaveBeenCalled();
    });

    it("leaves a temporary entry untouched when it outlives the requested expiry", async () => {
        const apiClient = makeApiClient({
            existing: {
                ipAddress: "127.0.0.1",
                deleteAfterDate: new Date(deleteAfterDate.getTime() + 60_000).toISOString(),
            },
        });
        await expect(ensure(apiClient, { deleteAfterDate })).resolves.toBe("already-present");
        expect(apiClient.createAccessListEntry).not.toHaveBeenCalled();
    });

    it("extends a temporary entry that expires before the requested expiry, keeping its comment", async () => {
        const apiClient = makeApiClient({
            existing: {
                ipAddress: "127.0.0.1",
                comment: "my laptop",
                deleteAfterDate: new Date(deleteAfterDate.getTime() - 60_000).toISOString(),
            },
        });
        await expect(ensure(apiClient, { deleteAfterDate })).resolves.toBe("already-present");
        expectCreated(apiClient, { comment: "my laptop", deleteAfterDate: deleteAfterDate.toISOString() });
    });

    it("leaves an existing entry untouched when no expiry is given", async () => {
        const apiClient = makeApiClient({
            existing: { ipAddress: "127.0.0.1", deleteAfterDate: new Date(Date.now() + 60_000).toISOString() },
        });
        await expect(ensure(apiClient)).resolves.toBe("already-present");
        expect(apiClient.createAccessListEntry).not.toHaveBeenCalled();
    });

    it("fails without creating an entry when the lookup fails for a reason other than 404", async () => {
        const apiClient = makeApiClient({ existing: new Error("forbidden") });
        await expect(ensure(apiClient, { deleteAfterDate })).resolves.toBe("failed");
        expect(apiClient.createAccessListEntry).not.toHaveBeenCalled();
        expect(apiClient.logger.warning).toHaveBeenCalled();
    });

    it("does not fail when the current IP cannot be determined", async () => {
        const apiClient = makeApiClient();
        apiClient.getIpInfo.mockRejectedValue(notFound());
        await expect(ensure(apiClient)).resolves.toBe("failed");
        expect(apiClient.getAccessListEntry).not.toHaveBeenCalled();
        expect(apiClient.createAccessListEntry).not.toHaveBeenCalled();
        expect(apiClient.logger.warning).toHaveBeenCalled();
    });

    it("skips the IP lookup entirely when the api client does not support it", async () => {
        const apiClient = makeApiClient();
        apiClient.supportsCurrentIpLookup = false;
        await expect(ensure(apiClient)).resolves.toBe("skipped");
        expect(apiClient.getIpInfo).not.toHaveBeenCalled();
        expect(apiClient.createAccessListEntry).not.toHaveBeenCalled();
    });

    describe("request id logging", () => {
        const context = { headers: { "x-request-id": "req-access-1" } };
        const withRequestId = expect.objectContaining({
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
            attributes: expect.objectContaining({ "x-request-id": "req-access-1" }),
        }) as unknown;

        it("includes x-request-id in the lookup and debug log when the IP is added", async () => {
            const apiClient = makeApiClient();
            await ensure(apiClient, { context });
            expect(apiClient.getAccessListEntry).toHaveBeenCalledWith(expect.anything(), context);
            expect(apiClient.logger.debug).toHaveBeenCalledWith(withRequestId);
        });

        it("includes x-request-id in the debug log when the IP is already present", async () => {
            const apiClient = makeApiClient({ existing: { ipAddress: "127.0.0.1" } });
            await ensure(apiClient, { context });
            expect(apiClient.logger.debug).toHaveBeenCalledWith(withRequestId);
        });

        it("includes x-request-id in the warning log when the add fails", async () => {
            const apiClient = makeApiClient({ create: "error" });
            await ensure(apiClient, { context });
            expect(apiClient.logger.warning).toHaveBeenCalledWith(withRequestId);
        });
    });
});
