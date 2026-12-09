import crypto from "crypto";

/**
 * Where this Openship lives, without trusting X-Forwarded-* request headers.
 *
 * Public URLs (OAuth redirect URIs, webhook endpoints, redirects) use APP_URL
 * (or NEXT_PUBLIC_APP_URL) when it is set. When it is not set they fall back
 * to the Host header, which a hosting edge routes on and so cannot be replaced
 * by a visitor the way X-Forwarded-Host can.
 *
 * Server-to-server calls (GraphQL, MCP) go to this process over loopback, so
 * no request header can choose where the server sends a session cookie.
 */

const ORIGIN_HEADER = "x-openship-origin";

type HeaderValue = string | string[] | null | undefined;
type HeaderReader = (name: string) => HeaderValue;

export function configuredAppOrigin(): string | null {
  const value = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL;
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}

/** http://127.0.0.1:<PORT> of this process, or null when the port is unknown. */
export function loopbackOrigin(port: string | undefined = process.env.PORT): string | null {
  const value = String(port ?? "").trim();
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) return null;
  return `http://127.0.0.1:${value}`;
}

function originFromHost(value: HeaderValue): string | null {
  const host = String((Array.isArray(value) ? value[0] : value) || "").trim().toLowerCase();
  if (!/^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:\d{1,5})?$/.test(host)) return null;
  const name = host.replace(/:\d+$/, "");
  const local =
    name === "localhost" || name.endsWith(".localhost") || name === "127.0.0.1" || name === "[::1]";
  return `${local ? "http" : "https"}://${host}`;
}

function signOrigin(origin: string): string | null {
  const secret = process.env.SESSION_SECRET;
  if (!secret) return null;
  return crypto.createHmac("sha256", secret).update(`app-origin:${origin}`).digest("hex");
}

/**
 * Header for a loopback call, so the receiving handler still knows the public
 * origin of the request it is serving (its own Host is 127.0.0.1). Signed with
 * SESSION_SECRET: only this server can produce it.
 */
export function internalOriginHeaders(origin: string | null): Record<string, string> {
  const signature = origin ? signOrigin(origin) : null;
  return origin && signature ? { [ORIGIN_HEADER]: `${origin} ${signature}` } : {};
}

function signedOrigin(value: HeaderValue): string | null {
  const [origin, signature] = String((Array.isArray(value) ? value[0] : value) || "").split(" ");
  const expected = origin && signature ? signOrigin(origin) : null;
  if (!expected) return null;
  const supplied = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  return supplied.length === wanted.length && crypto.timingSafeEqual(supplied, wanted) ? origin : null;
}

/** Public origin for a request: APP_URL, else our own signed loopback header, else Host. */
export function appOriginFromHeaders(get: HeaderReader): string | null {
  return configuredAppOrigin() || signedOrigin(get(ORIGIN_HEADER)) || originFromHost(get("host"));
}

/** Same, for a Keystone context (Node request headers). */
export function appOriginFromContext(context: any): string | null {
  const headers = context?.req?.headers || {};
  return appOriginFromHeaders((name) => headers[name]);
}
