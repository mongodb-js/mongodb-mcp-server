/**
 * Options for configuring the HTTP server (host, port, etc).
 */
export type HttpServerOptions = {
    /** Host to bind the HTTP server to */
    host: string;
    /** Port to bind the HTTP server to */
    port: number;
    /** Maximum HTTP body size in bytes */
    bodyLimit?: number;
    /** Headers to validate */
    headers?: Record<string, string>;
    /** Response type: 'sse' for Server-Sent Events, 'json' for JSON responses */
    responseType?: "sse" | "json";
    /**
     * When true, permits binding to a non-loopback host (e.g. `0.0.0.0`, `::`,
     * a LAN IP, or an empty host meaning "all interfaces"). Defaults to a strict
     * loopback-only policy that throws when the host is not loopback. Set this
     * explicitly only when the server is intentionally exposed to the network.
     */
    dangerousHostBinding?: boolean;
    /**
     * Hostnames (without port) accepted in the `Host` header of incoming
     * requests. Protects against DNS rebinding attacks. For IPv6, include
     * brackets (e.g. `[::1]`). When unset and the server is bound to a loopback
     * host, defaults to `localhost`, `127.0.0.1` and `[::1]`. When unset and
     * the server is bound to a non-loopback host, the `Host` header is not
     * validated.
     */
    allowedHosts?: string[];
    /**
     * Hostnames (without scheme or port) accepted in the `Origin` header of
     * incoming requests. Requests without an `Origin` header (non-browser
     * clients) are always accepted. When unset and the server is bound to a
     * loopback host, defaults to `localhost`, `127.0.0.1` and `[::1]`. When
     * unset and the server is bound to a non-loopback host, the `Origin`
     * header is not validated.
     */
    allowedOrigins?: string[];
};

/**
 * Options for transport runners.
 */
export type TransportRunnerOptions = {
    /** Server name */
    name: string;
    /** Server version */
    version: string;
};
