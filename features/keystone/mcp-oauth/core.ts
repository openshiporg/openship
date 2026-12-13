/**
 * MCP OAuth: pure helpers shared by the Keystone session strategy, the GraphQL
 * guard and the /oauth routes. Identical in every Openfront; see site.ts for the
 * only per-repo settings.
 *
 * Plain module: no 'use server', no @/ imports, no I/O at import time.
 */
import crypto from 'node:crypto'

export const MCP_SCOPES = ['mcp:read', 'mcp:write'] as const
export type McpScope = (typeof MCP_SCOPES)[number]

export const MCP_ACCESS_PREFIX = 'mcp_at_'
export const MCP_REFRESH_PREFIX = 'mcp_rt_'
export const MCP_CODE_PREFIX = 'mcp_ac_'
export const MCP_CLIENT_PREFIX = 'mcp_cl_'

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const AUTHORIZATION_CODE_TTL_MS = 5 * 60 * 1000
export const CONSENT_TICKET_TTL_MS = 10 * 60 * 1000

/** The MCP endpoint every family member serves; [transport] is always `http` for remote clients. */
export const MCP_RESOURCE_PATH = '/api/mcp-transport/http'
export const MCP_TRANSPORT_PREFIX = '/api/mcp-transport/'

/** Signs token digests and consent tickets. The same value Keystone requires for sessions. */
function secret(): string {
  const value = process.env.SESSION_SECRET
  if (!value || value.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters long')
  return value
}

export function randomToken(prefix: string, bytes = 32): string {
  return `${prefix}${crypto.randomBytes(bytes).toString('base64url')}`
}

/** Tokens, codes and client secrets are stored only as keyed digests. */
export function digestToken(token: string, purpose = 'mcp-oauth-token'): string {
  return crypto.createHmac('sha256', secret()).update(`${purpose}\0${token}`, 'utf8').digest('hex')
}

export function bearerToken(header: unknown): string | null {
  const value = Array.isArray(header) ? header[0] : header
  if (typeof value !== 'string') return null
  const match = /^Bearer\s+(\S+)\s*$/i.exec(value)
  return match ? match[1] : null
}

export function isMcpAccessToken(token: string | null | undefined): token is string {
  return typeof token === 'string' && token.startsWith(MCP_ACCESS_PREFIX) && token.length > MCP_ACCESS_PREFIX.length
}

export function pkceChallenge(verifier: string): string {
  return crypto.createHash('sha256').update(verifier).digest('base64url')
}

export function verifyPkce(verifier: unknown, challenge: unknown): boolean {
  if (typeof verifier !== 'string' || typeof challenge !== 'string') return false
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false
  const actual = Buffer.from(pkceChallenge(verifier))
  const expected = Buffer.from(challenge)
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
}

/** HTTPS callbacks, or loopback HTTP for local clients (Claude Code, Inspector). */
export function validRedirectUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false
  try {
    const url = new URL(value)
    if (url.username || url.password || url.hash) return false
    if (url.protocol === 'http:') {
      return url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]'
    }
    return url.protocol === 'https:'
  } catch {
    return false
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/**
 * Is `presented` one of the client's registered callbacks? Exact match, except a
 * registered loopback HTTP callback without a port accepts any port (RFC 8252
 * §7.3, OAuth 2.1 §8.4.2): native clients such as Claude Code bind a free port
 * at run time and publish `http://localhost/callback`.
 */
export function redirectUriAllowed(registered: readonly string[], presented: unknown): presented is string {
  if (typeof presented !== 'string' || !presented) return false
  if (registered.includes(presented)) return true
  let actual: URL
  try {
    actual = new URL(presented)
  } catch {
    return false
  }
  if (actual.protocol !== 'http:' || !LOOPBACK_HOSTS.has(actual.hostname) || actual.username || actual.password || actual.hash) {
    return false
  }
  return registered.some(uri => {
    try {
      const allowed = new URL(uri)
      return (
        allowed.protocol === 'http:' &&
        allowed.port === '' &&
        allowed.hostname === actual.hostname &&
        allowed.pathname === actual.pathname &&
        allowed.search === actual.search
      )
    } catch {
      return false
    }
  })
}

/**
 * A Client ID Metadata Document URL (draft-ietf-oauth-client-id-metadata-document §3):
 * https, no userinfo or fragment, a path other than `/`, no dot segments.
 */
export function isClientMetadataUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048 || !value.startsWith('https://')) return false
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || value.includes('#')) return false
    if (url.pathname === '/' || url.pathname === '') return false
    // The parser lowercases the host and removes dot segments (also %2e forms),
    // so only an identifier already in canonical form round-trips unchanged.
    return url.href === value
  } catch {
    return false
  }
}

export type ClientMetadata = {
  name: string
  redirectUris: string[]
  clientUri?: string
  logoUri?: string
}

function httpsOrUndefined(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined
  try {
    return new URL(value).protocol === 'https:' ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Validate a fetched Client ID Metadata Document for a public PKCE client.
 * The document must name itself; shared secrets are forbidden (§4.1); the client
 * must be able to use `none` at the token endpoint (§5: the plural
 * token_endpoint_auth_methods_supported wins, else the singular field, else `none`),
 * so ChatGPT's ["none", "private_key_jwt"] document is accepted as a public client.
 */
export function parseClientMetadata(document: unknown, clientId: string): ClientMetadata {
  const invalid = (detail: string) => new OAuthError('invalid_client', `The app's published client details are not valid: ${detail}.`)
  if (!document || typeof document !== 'object' || Array.isArray(document)) throw invalid('not a JSON object')
  const doc = document as Record<string, unknown>
  if (doc.client_id !== clientId) throw invalid('client_id does not match its address')
  if ('client_secret' in doc || 'client_secret_expires_at' in doc) throw invalid('it contains a client secret')
  const plural = doc.token_endpoint_auth_methods_supported
  const offered = Array.isArray(plural)
    ? plural
    : typeof doc.token_endpoint_auth_method === 'string'
      ? [doc.token_endpoint_auth_method]
      : ['none']
  if (!offered.includes('none')) throw invalid('it requires client authentication this site does not support')
  if (doc.grant_types !== undefined && (!Array.isArray(doc.grant_types) || !doc.grant_types.includes('authorization_code'))) {
    throw invalid('it does not use the authorization code grant')
  }
  if (doc.response_types !== undefined && (!Array.isArray(doc.response_types) || !doc.response_types.includes('code'))) {
    throw invalid('it does not use the code response type')
  }
  const uris = Array.isArray(doc.redirect_uris) ? [...new Set(doc.redirect_uris)] : []
  if (!uris.length || uris.length > 10 || !uris.every(validRedirectUri)) {
    throw invalid('redirect_uris must be HTTPS callbacks, or loopback HTTP for local clients')
  }
  const name = typeof doc.client_name === 'string' ? doc.client_name.trim().slice(0, 120) : ''
  return {
    name: name || new URL(clientId).host,
    redirectUris: uris as string[],
    clientUri: httpsOrUndefined(doc.client_uri),
    logoUri: httpsOrUndefined(doc.logo_uri),
  }
}

/** Space- or comma-separated scopes; empty means all MCP scopes. Unknown scopes → null. */
export function parseScopes(value: unknown): McpScope[] | null {
  const requested =
    typeof value === 'string' && value.trim()
      ? [...new Set(value.trim().split(/[\s,]+/).filter(Boolean))]
      : [...MCP_SCOPES]
  if (requested.some(scope => !(MCP_SCOPES as readonly string[]).includes(scope))) return null
  return MCP_SCOPES.filter(scope => requested.includes(scope))
}

export function storedScopes(value: unknown): McpScope[] {
  return Array.isArray(value) ? MCP_SCOPES.filter(scope => value.includes(scope)) : []
}

type HeaderSource = { get(name: string): string | null }

/** The deployment's own address, when it sets one: APP_URL (or NEXT_PUBLIC_APP_URL). */
export function configuredOrigin(): string | null {
  const value = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL
  if (!value) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null
  } catch {
    return null
  }
}

/**
 * The public origin of this request: the configured app URL, else the Host header
 * the hosting edge routed on. X-Forwarded-Host and X-Forwarded-Proto are never
 * read, because any caller can send them. HTTPS everywhere except loopback hosts.
 */
export function originFromHeaders(headers: HeaderSource): string | null {
  const configured = configuredOrigin()
  if (configured) return configured
  const host = (headers.get('host') || '').trim().toLowerCase()
  if (!/^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:\d{1,5})?$/.test(host)) return null
  const hostname = host.replace(/:\d+$/, '')
  const local = hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '127.0.0.1' || hostname === '[::1]'
  return `${local ? 'http' : 'https'}://${host}`
}

export function issuerFromHeaders(headers: HeaderSource): string {
  return originFromHeaders(headers) || 'http://localhost'
}

export function resourceFor(issuer: string): string {
  return `${issuer}${MCP_RESOURCE_PATH}`
}

/** RFC 8707: a resource, when sent, must be one of this deployment's MCP endpoints. */
export function validResource(resource: unknown, issuer: string): resource is string {
  if (typeof resource !== 'string') return false
  try {
    const url = new URL(resource)
    const origin = new URL(issuer)
    return (
      url.origin === origin.origin &&
      url.pathname.startsWith(MCP_TRANSPORT_PREFIX) &&
      url.pathname.length > MCP_TRANSPORT_PREFIX.length &&
      !url.search &&
      !url.hash
    )
  } catch {
    return false
  }
}

export function protectedResourceMetadata(issuer: string, resource = resourceFor(issuer)) {
  return {
    resource,
    authorization_servers: [issuer],
    scopes_supported: [...MCP_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: new URL(issuer).host,
  }
}

export function authorizationServerMetadata(issuer: string) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: [...MCP_SCOPES],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
  }
}

/** RFC 6750 / RFC 9728 challenge pointing clients at this resource's metadata. */
export function wwwAuthenticate(
  issuer: string,
  error?: 'invalid_request' | 'invalid_token' | 'insufficient_scope',
  resourcePath = MCP_RESOURCE_PATH
): string {
  const parts: string[] = []
  if (error === 'invalid_token') {
    parts.push('error="invalid_token"', 'error_description="The access token is invalid, expired or revoked"')
  } else if (error) {
    parts.push(`error="${error}"`)
  }
  parts.push(`resource_metadata="${issuer}/.well-known/oauth-protected-resource${resourcePath}"`)
  parts.push(`scope="${MCP_SCOPES.join(' ')}"`)
  return `Bearer ${parts.join(', ')}`
}

export type ConsentTicket = {
  clientId: string
  redirectUri: string
  state: string
  codeChallenge: string
  scopes: McpScope[]
  resource: string
  userId: string
  expiresAt: number
}

function ticketKey(): Buffer {
  return crypto.createHash('sha256').update(`openfront:mcp-oauth-consent:${secret()}`).digest()
}

/** AES-256-GCM, so the consent form cannot be edited or replayed for another user. */
export function sealTicket(ticket: ConsentTicket): string {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', ticketKey(), iv)
  const body = Buffer.concat([cipher.update(JSON.stringify(ticket), 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url')
}

export function openTicket(value: unknown, now = Date.now()): ConsentTicket | null {
  if (typeof value !== 'string' || value.length > 8192) return null
  try {
    const packed = Buffer.from(value, 'base64url')
    if (packed.length < 29) return null
    const decipher = crypto.createDecipheriv('aes-256-gcm', ticketKey(), packed.subarray(0, 12))
    decipher.setAuthTag(packed.subarray(12, 28))
    const ticket = JSON.parse(
      Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString('utf8')
    ) as ConsentTicket
    if (!ticket || typeof ticket.expiresAt !== 'number' || ticket.expiresAt <= now) return null
    if (!ticket.clientId || !ticket.redirectUri || !ticket.userId || !ticket.codeChallenge) return null
    if (!Array.isArray(ticket.scopes)) return null
    return ticket
  } catch {
    return null
  }
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]!)
}

export class OAuthError extends Error {
  constructor(
    readonly code: string,
    readonly description: string,
    readonly status = 400
  ) {
    super(description)
  }
}
