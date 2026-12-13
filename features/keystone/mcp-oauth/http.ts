/**
 * Web-standard Request/Response helpers for the /oauth and /.well-known routes
 * and the MCP transport. Callers pass in the repo's keystoneContext.
 * Plain module: no @/ imports, no Next imports.
 */
import crypto from 'node:crypto'
import { MCP_RESOURCE_PATH, OAuthError, bearerToken, issuerFromHeaders, wwwAuthenticate } from './core'

export const SESSION_COOKIE = 'keystonejs-session'

export function issuerFromRequest(request: Request): string {
  return issuerFromHeaders(request.headers)
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version, Mcp-Method, Mcp-Name',
  'Access-Control-Max-Age': '86400',
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS, ...headers },
  })
}

export function preflight(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS })
}

export function oauthErrorJson(error: unknown): Response {
  if (error instanceof OAuthError) {
    return json({ error: error.code, error_description: error.description }, error.status)
  }
  console.error("[mcp-oauth] request failed")
  return json({ error: 'server_error', error_description: 'Internal server error' }, 500)
}

/** Form, multipart or JSON body as a flat object; never throws. */
export async function readParams(request: Request): Promise<Record<string, unknown>> {
  const type = request.headers.get('content-type') || ''
  try {
    if (type.includes('application/json')) {
      const body = await request.json()
      return body && typeof body === 'object' && !Array.isArray(body) ? body : {}
    }
    const form = await request.formData()
    const params: Record<string, unknown> = {}
    form.forEach((value, key) => {
      if (typeof value === 'string' && !(key in params)) params[key] = value
    })
    return params
  } catch {
    return {}
  }
}

/** Browser POSTs to our own pages must come from our own origin (blocks login and consent CSRF). */
export function isSameOrigin(request: Request, issuer: string): boolean {
  const origin = request.headers.get('origin')
  // Our pages send Referrer-Policy: no-referrer, so browsers serialise a same-site
  // form POST's Origin as "null"; then the browser-set Sec-Fetch-Site decides.
  if (origin && origin !== 'null') return origin === new URL(issuer).origin
  return request.headers.get('sec-fetch-site') === 'same-origin'
}

export function newNonce(): string {
  return crypto.randomBytes(16).toString('base64')
}

export function html(
  body: string,
  { nonce, formTargets = [], status = 200, headers = {} }: { nonce: string; formTargets?: string[]; status?: number; headers?: Record<string, string> }
): Response {
  const targets = [...new Set(formTargets.filter(Boolean))].join(' ')
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src 'self' data:; form-action 'self'${targets ? ` ${targets}` : ''}; base-uri 'none'; frame-ancestors 'none'`,
      ...headers,
    },
  })
}

export function redirect(location: string, headers: Headers | Record<string, string> = {}): Response {
  const response = new Response(null, { status: 303, headers: { Location: location, 'Cache-Control': 'no-store' } })
  new Headers(headers).forEach((value, key) => response.headers.append(key, value))
  return response
}

function nodeRequest(headers: Record<string, string>, url: string) {
  return { headers, method: 'POST', url } as any
}

/** Keystone context for a browser page: the session cookie only, never a bearer token. */
export async function cookieContext(keystoneContext: any, request: Request) {
  const cookie = request.headers.get('cookie') || ''
  return keystoneContext.withRequest(nodeRequest(cookie ? { cookie } : {}, new URL(request.url).pathname))
}

const SIGN_IN_FAILED = 'Unable to sign in. Check your email and password and try again.'

/**
 * Run the site's own authenticateUserWithPassword in-process and hand back the
 * Set-Cookie header Keystone's session strategy produced.
 */
export async function signInWithPassword(
  keystoneContext: any,
  email: string,
  password: string
): Promise<{ setCookie: string } | { error: string }> {
  const captured: Record<string, string> = {}
  const response = {
    setHeader(name: string, value: string | string[]) {
      captured[name.toLowerCase()] = Array.isArray(value) ? value[0] : value
    },
    getHeader(name: string) {
      return captured[name.toLowerCase()]
    },
  }
  try {
    const context = await keystoneContext.withRequest(nodeRequest({}, '/oauth/authorize'), response)
    const result = await context.graphql.raw({
      query: `mutation($email: String!, $password: String!) {
        authenticate: authenticateUserWithPassword(email: $email, password: $password) {
          ... on UserAuthenticationWithPasswordSuccess { sessionToken }
          ... on UserAuthenticationWithPasswordFailure { message }
        }
      }`,
      variables: { email, password },
    })
    const token = result?.data?.authenticate?.sessionToken
    if (result?.errors?.length || !token) return { error: SIGN_IN_FAILED }
    const setCookie =
      captured['set-cookie'] ||
      `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`
    return { setCookie }
  } catch {
    console.error('[mcp-oauth] sign-in failed')
    return { error: SIGN_IN_FAILED }
  }
}

/** Create an account through the public createUser mutation, so the list's own access rules decide. */
export async function createAccount(
  keystoneContext: any,
  { name, email, password }: { name: string; email: string; password: string }
): Promise<{ ok: true } | { error: string }> {
  try {
    const context = await keystoneContext.withRequest(nodeRequest({}, '/oauth/authorize'))
    const result = await context.graphql.raw({
      query: `mutation($data: UserCreateInput!) { createUser(data: $data) { id } }`,
      variables: { data: { name: name || email.split('@')[0], email, password } },
    })
    if (!result?.errors?.length && result?.data?.createUser?.id) return { ok: true }
    const error = result?.errors?.[0]
    const message = typeof error?.message === 'string' ? error.message : ''
    const code = error?.extensions?.code
    if (/unique constraint/i.test(message)) return { error: 'An account with this email already exists. Sign in instead.' }
    if (code === 'KS_ACCESS_DENIED') return { error: 'New accounts cannot be created here. Sign in with an existing account.' }
    if (code === 'KS_VALIDATION_FAILURE') {
      const detail = message.replace(/^[\s\S]*?:\s*-\s*\w+\.\w+:\s*/m, '').split('\n')[0].trim()
      if (detail && detail.length < 200 && !/prisma|invocation/i.test(detail)) return { error: detail }
    }
    return { error: 'Unable to create the account. Please try again.' }
  } catch {
    console.error('[mcp-oauth] account creation failed')
    return { error: 'Unable to create the account. Please try again.' }
  }
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`
}

/* ---------------------------------------------------------------------------
 * MCP protocol versions. The route is dual-era (spec 2026-07-28, Versioning):
 * - modern clients skip the handshake and put the version in every request's
 *   `params._meta` (and the MCP-Protocol-Version header);
 * - legacy clients send `initialize` first, then the header (2025-06-18+) or
 *   nothing (2024-11-05, 2025-03-26).
 * ------------------------------------------------------------------------- */

export const MCP_PROTOCOL_VERSION = '2026-07-28'
export const MCP_SUPPORTED_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const MODERN_VERSIONS = new Set(['2026-07-28'])
const META_VERSION = 'io.modelcontextprotocol/protocolVersion'
const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo'

export type McpProtocol = { version: string; modern: boolean }

function rpcError(id: unknown, code: number, message: string, status: number, data?: unknown): Response {
  return json({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } }, status)
}

function unsupportedVersion(id: unknown, requested: unknown): Response {
  return rpcError(id, -32022, 'Unsupported protocol version', 400, { supported: MCP_SUPPORTED_VERSIONS, requested })
}

/**
 * Which protocol this request speaks, or the 400 the spec requires: an unknown
 * version (UnsupportedProtocolVersionError, -32022) or mirrored headers that
 * disagree with the body (HeaderMismatch, -32020). Missing headers are allowed.
 */
export function mcpProtocol(request: Request, body: any): McpProtocol | Response {
  const id = body?.id
  const header = request.headers.get('mcp-protocol-version')?.trim() || null
  const metaVersion = body?.params?._meta?.[META_VERSION]
  const method = request.headers.get('mcp-method')
  if (method !== null && method !== body?.method) return rpcError(id, -32020, 'Header mismatch: Mcp-Method does not match the request body', 400)
  const name = request.headers.get('mcp-name')
  const target = body?.params?.name ?? body?.params?.uri
  if (name !== null && !name.startsWith('=?base64?') && typeof target === 'string' && name !== target) {
    return rpcError(id, -32020, 'Header mismatch: Mcp-Name does not match the request body', 400)
  }
  if (body?.method === 'initialize') return { version: initializeVersion(body), modern: false }
  if (metaVersion !== undefined) {
    if (header !== null && header !== metaVersion) {
      return rpcError(id, -32020, 'Header mismatch: MCP-Protocol-Version does not match _meta', 400)
    }
    if (typeof metaVersion !== 'string' || !MCP_SUPPORTED_VERSIONS.includes(metaVersion)) return unsupportedVersion(id, metaVersion)
    return { version: metaVersion, modern: MODERN_VERSIONS.has(metaVersion) }
  }
  if (header !== null) {
    if (!MCP_SUPPORTED_VERSIONS.includes(header)) return unsupportedVersion(id, header)
    return { version: header, modern: MODERN_VERSIONS.has(header) }
  }
  // No header and no _meta: a client from before 2025-06-18 (spec allows assuming 2025-03-26).
  return { version: '2025-03-26', modern: false }
}

/** The legacy handshake: echo a version we support, otherwise offer the current revision. */
function initializeVersion(body: any): string {
  const requested = body?.params?.protocolVersion
  return typeof requested === 'string' && MCP_SUPPORTED_VERSIONS.includes(requested) ? requested : MCP_PROTOCOL_VERSION
}

type ServerInfo = { name: string; version: string }

export function mcpInitializeResult(body: any, serverInfo: ServerInfo, capabilities: Record<string, unknown>) {
  return {
    protocolVersion: initializeVersion(body),
    capabilities,
    serverInfo,
    _meta: { 'io.modelcontextprotocol/supportedVersions': MCP_SUPPORTED_VERSIONS },
  }
}

/** `server/discover` (required by 2026-07-28; answered for any caller that asks). */
export function mcpDiscoverResult(serverInfo: ServerInfo, capabilities: Record<string, unknown>) {
  return {
    resultType: 'complete',
    supportedVersions: MCP_SUPPORTED_VERSIONS,
    capabilities,
    _meta: { [META_SERVER_INFO]: serverInfo },
    ttlMs: 5 * 60 * 1000,
    cacheScope: 'private',
  }
}

/**
 * Shape a result for the caller's era. Modern results carry `resultType` and the
 * server identity; list results also carry cache hints (private: behind sign-in).
 */
export function mcpResult(
  protocol: McpProtocol,
  result: Record<string, any>,
  serverInfo: ServerInfo,
  { cacheable = false }: { cacheable?: boolean } = {}
) {
  if (!protocol.modern) return result
  return {
    resultType: 'complete',
    ...result,
    ...(cacheable ? { ttlMs: 5 * 60 * 1000, cacheScope: 'private' } : {}),
    _meta: { ...(result._meta || {}), [META_SERVER_INFO]: serverInfo },
  }
}

/** Unknown method: modern Streamable HTTP wants 404 with -32601; legacy clients got 200. */
export function mcpMethodNotFound(protocol: McpProtocol, id: unknown): Response {
  return rpcError(id, -32601, 'Method not found', protocol.modern ? 404 : 200)
}

export type McpServerDescription = { serverInfo: ServerInfo; capabilities: Record<string, unknown> }

/**
 * Run one authorized JSON-RPC request through the era rules. Answers the
 * protocol methods itself (initialize, server/discover, ping, notifications)
 * and hands everything else to the route's own `handle`, whose JSON result is
 * reshaped for modern callers. Call it after authorizeMcpRequest.
 */
export async function serveMcp(
  request: Request,
  body: any,
  server: McpServerDescription,
  handle: () => Promise<Response>
): Promise<Response> {
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
    return rpcError(body?.id, -32600, 'Invalid Request: send one JSON-RPC 2.0 request per POST', 400)
  }
  const protocol = mcpProtocol(request, body)
  if (protocol instanceof Response) return protocol
  const reply = (result: Record<string, any>) => json({ jsonrpc: '2.0', id: body.id, result })

  // Notifications (no id) have no response body: 202 Accepted.
  if (body.method.startsWith('notifications/') || !('id' in body)) return new Response(null, { status: 202 })
  if (body.method === 'initialize') return reply(mcpInitializeResult(body, server.serverInfo, server.capabilities))
  if (body.method === 'server/discover') return reply(mcpDiscoverResult(server.serverInfo, server.capabilities))
  if (body.method === 'ping') return reply(mcpResult(protocol, {}, server.serverInfo))

  const response = await handle()
  if (!protocol.modern || !(response.headers.get('content-type') || '').includes('application/json')) return response
  let payload: any
  try {
    payload = await response.clone().json()
  } catch {
    return response
  }
  if (payload?.error?.code === -32601) return mcpMethodNotFound(protocol, body.id)
  if (!payload || typeof payload.result !== 'object' || payload.result === null) return response
  const cacheable = /\/list$/.test(body.method)
  return json({ ...payload, result: mcpResult(protocol, payload.result, server.serverInfo, { cacheable }) }, response.status)
}

/**
 * MCP transport gate. A request is served when it carries a session: an MCP
 * bearer token (forwarded alone) or the browser's cookie (the built-in
 * assistant, forwarded as before). Anything else gets the OAuth challenge that
 * makes ChatGPT and Claude start sign-in.
 */
export async function authorizeMcpRequest(
  keystoneContext: any,
  request: Request,
  body: any
): Promise<{ forwardHeaders: Record<string, string> } | Response> {
  const token = bearerToken(request.headers.get('authorization'))
  const cookie = request.headers.get('cookie') || ''
  const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : cookie ? { cookie } : {}
  let signedIn = false
  try {
    const context = await keystoneContext.withRequest(nodeRequest(headers, new URL(request.url).pathname))
    signedIn = Boolean(context.session?.itemId)
  } catch {
    signedIn = false
  }
  if (signedIn) return { forwardHeaders: token ? { Authorization: `Bearer ${token}` } : { Cookie: cookie } }

  const issuer = issuerFromRequest(request)
  const path = new URL(request.url).pathname || MCP_RESOURCE_PATH
  const message = token ? 'Access token is invalid, expired or revoked; reconnect the app' : 'Sign in required'
  const id = body && typeof body === 'object' && 'id' in body ? body.id : null
  if (body?.method === 'tools/call') {
    // ChatGPT links tools from a successful transport response whose result
    // carries the challenge (the shape VibeGhost uses); keep 401 for the rest.
    return json({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: message }],
        isError: true,
        _meta: { 'mcp/www_authenticate': [wwwAuthenticate(issuer, token ? 'invalid_token' : 'invalid_request', path)] },
      },
    })
  }
  const challenge = wwwAuthenticate(issuer, token ? 'invalid_token' : undefined, path)
  return json(
    { jsonrpc: '2.0', id, error: { code: -32001, message }, _meta: { 'mcp/www_authenticate': [challenge] } },
    401,
    { 'WWW-Authenticate': challenge, 'Access-Control-Expose-Headers': 'WWW-Authenticate' }
  )
}
