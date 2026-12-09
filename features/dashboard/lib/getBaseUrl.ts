import { headers } from "next/headers";
import {
  appOriginFromHeaders,
  configuredAppOrigin,
  internalOriginHeaders,
  loopbackOrigin,
} from "@/features/keystone/lib/appOrigin";

/**
 * Public base URL of the application (OAuth redirect URIs, redirects, links).
 * APP_URL / NEXT_PUBLIC_APP_URL when set, otherwise the request Host.
 * X-Forwarded-Host and X-Forwarded-Proto are never read.
 */
export async function getBaseUrl(): Promise<string> {
  // Client-side: use window.location
  if (typeof window !== 'undefined') {
    return window.location.origin;
  }

  const configured = configuredAppOrigin();
  if (configured) return configured;

  try {
    const headersList = await headers();
    return appOriginFromHeaders((name) => headersList.get(name)) || '';
  } catch (e) {
    // headers() is not available outside a request
    return '';
  }
}

/**
 * Base URL for calls this server makes to itself (GraphQL, MCP): loopback,
 * so no request header can redirect them. In the browser it is the page origin.
 */
export async function getInternalBaseUrl(): Promise<string> {
  if (typeof window !== 'undefined') {
    return window.location.origin;
  }
  return loopbackOrigin() ?? await getBaseUrl();
}

/**
 * Headers to add to a loopback call so the handler still knows the public origin.
 */
export async function getInternalRequestHeaders(): Promise<Record<string, string>> {
  if (typeof window !== 'undefined') return {};
  return internalOriginHeaders(await getBaseUrl());
}

/**
 * Get the GraphQL endpoint URL
 */
export async function getGraphQLEndpoint(): Promise<string> {
  return `${await getInternalBaseUrl()}/api/graphql`;
}
