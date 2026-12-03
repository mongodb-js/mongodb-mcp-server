import { isAtlas, isLocalhost } from "@mongodb-js/mongodb-build-info";
import type { MongoClientOptions } from "mongodb";
import { ConnectionString } from "mongodb-connection-string-url";
import type { AtlasClusterConnectionInfo } from "@mongodb-js/mcp-types";
export type { AtlasClusterConnectionInfo };

/**
 * Minimum fields needed for OIDC auth-type inference when resolving connection metadata.
 * Callers may pass a superset (e.g. full `UserConfig`) as long as these are present.
 */
export interface ConnectionInfo {
    transport: "stdio" | "http";
    httpHost: string;
    browser?: string | false;
}

/**
 * The host type of the connection string. Some values (e.g. local) are not yet supported, tools mostly
 * will return "unknown" for these values.
 */
export type ConnectionStringHostType = "local" | "atlas" | "atlas_local" | "unknown";

export type OIDCConnectionAuthType = "oidc-auth-flow" | "oidc-device-flow";
export type ConnectionStringAuthType = "scram" | "ldap" | "kerberos" | OIDCConnectionAuthType | "x.509";

/**
 * ConnectionStringInfo contains connection string metadata
 * without keeping the full connection string.
 */
export interface ConnectionStringInfo {
    authType: ConnectionStringAuthType;
    hostType: ConnectionStringHostType;
    /** The first host of the connection string. Only set for Atlas connection strings. */
    hostname?: string;
}

/**
 * Get metadata about the connection string including authentication type and host type.
 * @param connectionString - The connection string to analyze.
 * @param connectionInfo - Transport / browser hints used to determine auth type.
 * @param hostType - Overrides the host type inferred from the connection string
 *   (e.g. `"atlas"` for a cluster reached through a private or mesh address).
 * @returns The connection string metadata.
 */
export function getConnectionStringInfo({
    connectionString,
    connectionInfo,
    hostType,
}: {
    connectionString: string;
    connectionInfo: ConnectionInfo;
    hostType?: ConnectionStringHostType;
}): ConnectionStringInfo {
    return {
        authType: getAuthType(connectionInfo, connectionString),
        hostType: hostType ?? getHostType(connectionString),
        // Like Compass, only report hostnames for connection strings that point at Atlas domains. The type
        // inferred from the connection string is used (not the override), so non-Atlas addresses (e.g. a
        // custom DNS name for a private endpoint) are never reported. Atlas-managed hostnames, including
        // private endpoint ones under mongodb.net, are reported.
        hostname: getHostType(connectionString) === "atlas" ? getHostname(connectionString) : undefined,
    };
}

function getHostname(connectionString: string): string | undefined {
    try {
        const host = new ConnectionString(connectionString).hosts[0];
        // Unix domain sockets are filesystem paths, not hostnames (same check as the driver).
        if (host === undefined || host.endsWith(".sock")) {
            return undefined;
        }

        // Use URL normalization to extract the hostname without the port. DNS names are case-insensitive,
        // so lowercase them to group events for the same host.
        return new URL(`mongodb://${host}`).hostname.toLowerCase();
    } catch {
        // Let the driver report malformed URIs (e.g. invalid ports).
        return undefined;
    }
}

/**
 * Get the host type from the connection string.
 * @param connectionString - The connection string to get the host type from.
 * @returns The host type.
 */
export function getHostType(connectionString: string): ConnectionStringHostType {
    if (isAtlas(connectionString)) {
        return "atlas";
    }

    if (isLocalhost(connectionString)) {
        return "local";
    }

    return "unknown";
}

/**
 * Infer the authentication type from the connection string and options.
 * @param connectionInfo - Transport / browser hints.
 * @param connectionString - The connection string to infer the auth type from.
 * @returns The inferred authentication type.
 */
export function getAuthType(connectionInfo: ConnectionInfo, connectionString: string): ConnectionStringAuthType {
    const connString = new ConnectionString(connectionString);
    const searchParams = connString.typedSearchParams<MongoClientOptions>();

    switch (searchParams.get("authMechanism")) {
        case "MONGODB-OIDC": {
            if (connectionInfo.transport === "stdio" && connectionInfo.browser) {
                return "oidc-auth-flow";
            }

            if (
                connectionInfo.transport === "http" &&
                (connectionInfo.httpHost === "127.0.0.1" || connectionInfo.httpHost === "localhost") &&
                connectionInfo.browser
            ) {
                return "oidc-auth-flow";
            }

            return "oidc-device-flow";
        }
        case "MONGODB-X509":
            return "x.509";
        case "GSSAPI":
            return "kerberos";
        case "PLAIN":
            if (searchParams.get("authSource") === "$external") {
                return "ldap";
            }
            return "scram";
        // default should catch also null, but eslint complains
        // about it.
        case null:
        default:
            return "scram";
    }
}
