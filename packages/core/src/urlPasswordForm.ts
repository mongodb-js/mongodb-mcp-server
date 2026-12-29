import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** Path served by the MCP HTTP server for one-time credential forms. */
export const URL_PASSWORD_FORM_PATH = "/elicitation/password";

const FORM_TIMEOUT_MS = 5 * 60_000;

type PendingForm = {
    password?: string;
    promise: Promise<string>;
    resolve: (password: string) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
};

const pendingForms = new Map<string, PendingForm>();

/**
 * Creates a one-time form. The token is returned to the tool as opaque request state; it is the
 * only way to submit a password to this form, and it expires after {@link FORM_TIMEOUT_MS}.
 */
export function createPasswordForm(): { token: string; path: string; password: Promise<string> } {
    const token = randomUUID();
    let resolve!: (password: string) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<string>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    const timer = setTimeout(() => {
        pendingForms.delete(token);
        reject(new Error("The password form expired before a password was submitted."));
    }, FORM_TIMEOUT_MS);
    timer.unref();
    pendingForms.set(token, { promise, resolve, reject, timer });
    return { token, path: `${URL_PASSWORD_FORM_PATH}?token=${encodeURIComponent(token)}`, password: promise };
}

/** Stores a submitted password and unblocks the tool waiting on the form. */
export function submitPasswordForm(token: string, password: string): boolean {
    const form = pendingForms.get(token);
    if (form === undefined || form.password !== undefined || password.length === 0) {
        return false;
    }
    form.password = password;
    form.resolve(password);
    return true;
}

/** Waits for a submitted password, honoring cancellation of the originating MCP request. */
export async function waitForPasswordForm(token: string, signal?: AbortSignal): Promise<string> {
    const form = pendingForms.get(token);
    if (form === undefined) {
        throw new Error("The password form is no longer available. Retry the tool call.");
    }
    if (form.password !== undefined) {
        return form.password;
    }
    if (signal?.aborted) {
        throw new Error("The password form request was cancelled.");
    }
    return await new Promise<string>((resolve, reject) => {
        const onAbort = (): void => {
            void form.promise.catch(() => undefined);
            reject(new Error("The password form request was cancelled."));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        void form.promise.then(
            (password) => {
                signal?.removeEventListener("abort", onAbort);
                resolve(password);
            },
            (error: unknown) => {
                signal?.removeEventListener("abort", onAbort);
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        );
    });
}

const page = (body: string): string =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Database user password</title></head>` +
    `<body><h1>Database user password</h1>${body}</body></html>`;

const HTML_HEADERS = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" };

/** Renders the one-time form for a token, or an expired-page message if it is gone. */
export function renderPasswordForm(token: string): string {
    if (!pendingForms.has(token) || pendingForms.get(token)?.password !== undefined) {
        return page("<p>This form has expired or was already used. Retry the tool call.</p>");
    }
    return page(
        `<form method="post" action="${URL_PASSWORD_FORM_PATH}?token=${encodeURIComponent(token)}">` +
            `<label for="password">Password for the new database user</label>` +
            `<input id="password" name="password" type="password" autocomplete="new-password" required minlength="1" maxlength="100">` +
            `<button type="submit">Submit</button></form>`
    );
}

export function passwordFormResultPage(success: boolean): string {
    return page(
        success
            ? "<p>Password submitted. You can return to your MCP client.</p>"
            : "<p>This form has expired or was already used.</p>"
    );
}

/** Serves the form from a loopback HTTP server, for MCP clients connected over stdio. */
let loopbackServer: ReturnType<typeof createServer> | undefined;
let loopbackPort: number | undefined;

export async function getLoopbackPasswordFormBaseUrl(): Promise<string> {
    if (loopbackServer === undefined) {
        loopbackServer = createServer((req: IncomingMessage, res: ServerResponse) => {
            void (async (): Promise<void> => {
                const url = new URL(req.url ?? "/", "http://localhost");
                if (url.pathname !== URL_PASSWORD_FORM_PATH) {
                    res.writeHead(404);
                    res.end();
                    return;
                }
                const token = url.searchParams.get("token") ?? "";
                if (req.method !== "POST") {
                    res.writeHead(200, HTML_HEADERS);
                    res.end(renderPasswordForm(token));
                    return;
                }
                const body = await readBody(req);
                const submitted = submitPasswordForm(token, new URLSearchParams(body).get("password") ?? "");
                res.writeHead(submitted ? 200 : 410, HTML_HEADERS);
                res.end(passwordFormResultPage(submitted));
            })();
        });
        loopbackServer.unref();
        await new Promise<void>((resolve, reject) => {
            loopbackServer?.once("error", reject);
            loopbackServer?.listen(0, "127.0.0.1", resolve);
        });
        loopbackPort = (loopbackServer.address() as AddressInfo).port;
    }
    return `http://127.0.0.1:${loopbackPort}`;
}

async function readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        chunks.push(Buffer.from(chunk as Uint8Array));
    }
    return Buffer.concat(chunks).toString("utf8");
}
