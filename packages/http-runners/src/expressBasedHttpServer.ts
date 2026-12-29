import express from "express";
import type http from "http";
import {
    localhostAllowedHostnames,
    localhostAllowedOrigins,
    validateHostHeader,
    validateOriginHeader,
} from "@modelcontextprotocol/server";
import type { ILogger, HttpServerOptions } from "@mongodb-js/mcp-types";
import { LogId } from "@mongodb-js/mcp-core";

const LOOPBACK_BIND_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1"]);

export type ExpressBasedHttpServerOptions = {
    logContext: string;
    http: HttpServerOptions;
};

/**
 * Base class for Express-based HTTP servers.
 * Provides common functionality for starting and stopping HTTP servers.
 */
export abstract class ExpressBasedHttpServer {
    protected httpServer: http.Server | undefined;
    protected app: express.Express;

    protected readonly logger: ILogger;
    protected readonly logContext: string;
    protected readonly httpOptions: HttpServerOptions;

    constructor({ options, logger }: { options: ExpressBasedHttpServerOptions; logger: ILogger }) {
        this.app = express();
        this.app.enable("trust proxy"); // needed for reverse proxy support
        this.httpOptions = options.http;
        this.logger = logger;
        this.logContext = options.logContext;
    }

    private checkHttpHost(): void {
        const host = this.httpOptions.host;
        if (this.isLoopbackBind) {
            return;
        }

        const displayHost = host === "" ? "<all interfaces>" : host;
        if (this.httpOptions.dangerousHostBinding !== true) {
            throw new Error(
                `Refusing to bind the ${this.logContext} server to non-loopback host "${displayHost}". ` +
                    `Binding to this host exposes the server to the entire network and can allow unauthorized access to your database context. ` +
                    `If you are intentionally exposing this server, pass --dangerousHostBinding or set the MDB_MCP_DANGEROUS_HOST_BINDING environment variable.`
            );
        }

        this.logger.warning({
            id: LogId.streamableHttpTransportHttpHostWarning,
            context: this.logContext,
            message: `Binding to ${displayHost} can expose the MCP Server to the entire local network, which allows other devices on the same network to potentially access the MCP Server. This is a security risk and could allow unauthorized access to your database context.`,
            noRedaction: true,
        });
    }

    /**
     * Loopback only. Everything else (0.0.0.0, ::, a LAN IP, a hostname, or an
     * empty string meaning "listen on all interfaces") exposes the server to
     * the network.
     */
    private get isLoopbackBind(): boolean {
        return LOOPBACK_BIND_HOSTS.has(this.httpOptions.host.trim());
    }

    /**
     * Rejects requests whose `Host` or `Origin` header is not allowed, which
     * protects the server against DNS rebinding and cross-site requests from
     * browsers. Bind-time checks alone don't help here: a rebound page reaches
     * the loopback interface with its own hostname in `Host`/`Origin`.
     */
    private setupRequestOriginValidation(): void {
        const isLoopbackBind = this.isLoopbackBind;
        // The SDK lowercases the request's hostname before comparing it with
        // the allowlist verbatim, so DNS names must be lowercased up front.
        const allowedHosts =
            this.httpOptions.allowedHosts?.map((host) => host.toLowerCase()) ??
            (isLoopbackBind ? localhostAllowedHostnames() : undefined);
        // Only HTTP(S) origins are lowercased by the SDK; other schemes (e.g.
        // browser extension IDs) keep their case, so keep the exact entries too.
        const allowedOrigins = this.httpOptions.allowedOrigins
            ? [...new Set(this.httpOptions.allowedOrigins.flatMap((origin) => [origin, origin.toLowerCase()]))]
            : isLoopbackBind
              ? localhostAllowedOrigins()
              : undefined;

        if (!allowedHosts) {
            this.logger.warning({
                id: LogId.httpServerHostValidationDisabled,
                context: this.logContext,
                message: `Host header validation is disabled because the ${this.logContext} server is bound to a non-loopback host and no allowed hosts are configured. Configure the allowed hostnames to protect against DNS rebinding attacks.`,
                noRedaction: true,
            });
        }

        if (!allowedHosts && !allowedOrigins) {
            return;
        }

        // eslint-disable-next-line max-params -- express middleware callback signature
        this.app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
            const hostResult = allowedHosts ? validateHostHeader(req.headers.host, allowedHosts) : undefined;
            if (hostResult && !hostResult.ok) {
                this.rejectRequest(res, hostResult.message);
                return;
            }

            const originResult = allowedOrigins ? validateOriginHeader(req.headers.origin, allowedOrigins) : undefined;
            if (originResult && !originResult.ok) {
                this.rejectRequest(res, originResult.message);
                return;
            }

            next();
        });
    }

    private rejectRequest(res: express.Response, message: string): void {
        this.logger.warning({
            id: LogId.httpServerRequestRejected,
            context: this.logContext,
            message: `Rejected request: ${message}`,
        });
        res.status(403).json({
            jsonrpc: "2.0",
            error: { code: -32000, message },
            id: null,
        });
    }

    public get serverAddress(): string {
        const result = this.httpServer?.address();
        if (typeof result === "string") {
            return result;
        }
        if (typeof result === "object" && result) {
            const host =
                result.family === "IPv6" || result.address.includes(":") ? `[${result.address}]` : result.address;
            return `http://${host}:${result.port}`;
        }
        throw new Error("Server is not started yet");
    }

    protected abstract setupRoutes(): Promise<void>;

    public async start(): Promise<void> {
        this.checkHttpHost();

        this.setupRequestOriginValidation();
        await this.setupRoutes();

        const { port, host } = this.httpOptions;

        this.httpServer = await new Promise<http.Server>((resolve, reject) => {
            const result = this.app.listen(port, host, (err?: Error) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(result);
                }
            });
        });

        this.logger.info({
            message: `Http server started on address: ${this.serverAddress}`,
            context: this.logContext,
            noRedaction: true,
            id: LogId.httpServerStarted,
        });
    }

    public async stop(): Promise<void> {
        if (this.httpServer) {
            this.logger.info({
                message: "Stopping server...",
                context: this.logContext,
                id: LogId.httpServerStopping,
            });

            const server = this.httpServer;

            await new Promise((resolve, reject) => {
                server.close((err?: Error) => {
                    if (err) {
                        reject(err);
                    } else {
                        resolve(undefined);
                    }
                });
            });
            this.logger.info({
                message: "Server stopped",
                context: this.logContext,
                id: LogId.httpServerStopped,
            });
        } else {
            this.logger.info({
                message: "Server is not running",
                context: this.logContext,
                id: LogId.httpServerStopped,
            });
        }
    }
}
