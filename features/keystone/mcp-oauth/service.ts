/**
 * MCP OAuth authorization server flows against a Keystone context: Client ID
 * Metadata Documents and dynamic client registration, consent → authorization code, code and refresh grants,
 * revocation and the user's connected-apps list.
 *
 * Reuses the OAuthApp / OAuthToken lists. Every token row stores only a digest.
 * Plain module: no @/ imports.
 */
import dns from 'node:dns'
import https from 'node:https'
import net from 'node:net'
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTHORIZATION_CODE_TTL_MS,
  CONSENT_TICKET_TTL_MS,
  MCP_ACCESS_PREFIX,
  MCP_CLIENT_PREFIX,
  MCP_CODE_PREFIX,
  MCP_REFRESH_PREFIX,
  MCP_SCOPES,
  OAuthError,
  REFRESH_TOKEN_TTL_MS,
  digestToken,
  isClientMetadataUrl,
  parseClientMetadata,
  parseScopes,
  redirectUriAllowed,
  randomToken,
  resourceFor,
  sealTicket,
  storedScopes,
  validRedirectUri,
  validResource,
  verifyPkce,
  type ConsentTicket,
  type McpScope,
} from './core'

const MAX_REDIRECT_URIS = 10
const PUBLIC_METHOD = 'none'

type Params = Record<string, unknown>

function text(value: unknown, max = 2048): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function prismaOf(context: any): any {
  return context.sudo().prisma
}

function httpsUrl(value: unknown): string | undefined {
  const candidate = text(value)
  if (!candidate) return undefined
  try {
    return new URL(candidate).protocol === 'https:' ? candidate : undefined
  } catch {
    return undefined
  }
}

export type McpClient = {
  id: string
  clientId: string
  name: string
  redirectUris: string[]
  scopes: McpScope[]
}

/* ---------------------------------------------------------------------------
 * Client ID Metadata Documents (draft-ietf-oauth-client-id-metadata-document).
 * A URL client_id is fetched once, validated, and kept as an OAuthApp row whose
 * clientId is that URL, so tokens, revocation and the connections page work the
 * same as for registered clients. An admin can still suspend the row.
 * ------------------------------------------------------------------------- */

const METADATA_MAX_BYTES = 16 * 1024
const METADATA_TIMEOUT_MS = 5000
const METADATA_MIN_TTL_MS = 5 * 60 * 1000
const METADATA_DEFAULT_TTL_MS = 60 * 60 * 1000
const METADATA_MAX_TTL_MS = 24 * 60 * 60 * 1000

function ipv4Public(address: string): boolean {
  const [a, b, c] = address.split('.').map(Number)
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 168) return false
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false
  if (a === 203 && b === 0 && c === 113) return false
  return true
}

/** Only public unicast addresses: the metadata fetch must never reach this host or its network. */
export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address)
  if (family === 4) return ipv4Public(address)
  if (family !== 6) return false
  const lower = address.toLowerCase()
  const mapped = /^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(lower)
  if (mapped) return ipv4Public(mapped[1])
  if (/^::ffff:|^64:ff9b:|^::/.test(lower) || lower === '::') return false
  const first = parseInt(lower.split(':')[0] || '0', 16)
  if ((first & 0xfe00) === 0xfc00) return false // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return false // fe80::/10 link local
  if ((first & 0xff00) === 0xff00) return false // multicast
  if (lower.startsWith('2001:db8:') || lower.startsWith('2001:0db8:')) return false
  return (first & 0xe000) === 0x2000 // 2000::/3 global unicast
}

/** dns.lookup for https.request that refuses non-public answers, so rebinding cannot slip past. */
function publicLookup(hostname: string, options: any, callback: any) {
  const done = typeof options === 'function' ? options : callback
  const wantAll = typeof options === 'object' && options?.all
  dns.lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
    if (error) return done(error)
    const list = (addresses as dns.LookupAddress[]) || []
    if (!list.length || list.some(entry => !isPublicAddress(entry.address))) {
      return done(Object.assign(new Error('Client metadata host is not a public address'), { code: 'ENOTPUBLIC' }))
    }
    if (wantAll) return done(null, list)
    return done(null, list[0].address, list[0].family)
  })
}

function cacheLifetime(cacheControl: string | undefined): number {
  const maxAge = /(?:^|,)\s*(?:s-)?max-age\s*=\s*"?(\d+)/i.exec(cacheControl || '')
  const ms = maxAge ? Number(maxAge[1]) * 1000 : METADATA_DEFAULT_TTL_MS
  return Math.min(METADATA_MAX_TTL_MS, Math.max(METADATA_MIN_TTL_MS, ms))
}

/**
 * GET the document: https only, public addresses only, no redirects, 16 KiB and
 * 5 seconds at most. Resolves to the parsed JSON and how long to keep it.
 */
export function fetchClientMetadataDocument(url: string): Promise<{ document: unknown; ttlMs: number }> {
  return new Promise((resolve, reject) => {
    const fail = (detail: string) => reject(new OAuthError('invalid_client', `This app's published client details could not be loaded (${detail}).`))
    let target: URL
    try {
      target = new URL(url)
    } catch {
      return fail('bad address')
    }
    const literal = target.hostname.replace(/^\[|\]$/g, '')
    if (target.protocol !== 'https:' || (net.isIP(literal) && !isPublicAddress(literal))) return fail('address not allowed')
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    const request = https.request(
      target,
      {
        method: 'GET',
        headers: { accept: 'application/json', 'user-agent': 'openfront-mcp-oauth' },
        lookup: publicLookup as any,
      },
      response => {
        if (response.statusCode !== 200) {
          response.resume()
          return finish(() => fail(`HTTP ${response.statusCode}`))
        }
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > METADATA_MAX_BYTES) {
            request.destroy()
            finish(() => fail('document too large'))
          } else chunks.push(chunk)
        })
        response.on('end', () =>
          finish(() => {
            try {
              const document = JSON.parse(Buffer.concat(chunks).toString('utf8'))
              const cacheControl = response.headers['cache-control']
              resolve({ document, ttlMs: cacheLifetime(Array.isArray(cacheControl) ? cacheControl.join(',') : cacheControl) })
            } catch {
              fail('not JSON')
            }
          })
        )
        response.on('error', () => finish(() => fail('connection failed')))
      }
    )
    const timer = setTimeout(() => {
      request.destroy()
      finish(() => fail('timed out'))
    }, METADATA_TIMEOUT_MS)
    request.on('error', (error: any) => finish(() => fail(error?.code === 'ENOTPUBLIC' ? 'address not allowed' : 'connection failed')))
    request.end()
  })
}

/** Shown on consent and connections: the self-asserted name plus the host that vouches for it. */
function metadataClientName(name: string, clientId: string): string {
  const host = new URL(clientId).host
  return name.toLowerCase().includes(host.toLowerCase()) ? name : `${name} (${host})`
}

async function metadataDocumentApp(context: any, clientId: string): Promise<any | null> {
  const prisma = prismaOf(context)
  const existing = await prisma.oAuthApp.findUnique({ where: { clientId } })
  if (existing && existing.status !== 'active') return existing
  const refreshAfter = Date.parse(existing?.metadata?.refreshAfter ?? '')
  if (existing && refreshAfter > Date.now()) return existing

  let fetched: { document: unknown; ttlMs: number }
  try {
    fetched = await fetchClientMetadataDocument(clientId)
  } catch (error) {
    // The client's host is briefly unreachable: keep the copy we validated last time.
    if (existing) return existing
    throw error
  }
  const { document, ttlMs } = fetched
  const parsed = parseClientMetadata(document, clientId)
  const data = {
    name: metadataClientName(parsed.name, clientId),
    redirectUris: parsed.redirectUris,
    tokenEndpointAuthMethod: PUBLIC_METHOD,
    metadata: {
      registration: 'client_id_metadata_document',
      clientUri: parsed.clientUri,
      logoUri: parsed.logoUri,
      fetchedAt: new Date().toISOString(),
      refreshAfter: new Date(Date.now() + ttlMs).toISOString(),
    },
  }
  if (existing) return prisma.oAuthApp.update({ where: { id: existing.id }, data })
  try {
    return await prisma.oAuthApp.create({
      data: {
        ...data,
        clientId,
        scopes: [...MCP_SCOPES],
        status: 'active',
        description: 'Identified by its Client ID Metadata Document.',
      },
    })
  } catch {
    // Two first requests at once: the other one created it.
    return prisma.oAuthApp.findUnique({ where: { clientId } })
  }
}

/** An active public (PKCE) client. Confidential Openship apps never match. */
export async function findPublicClient(context: any, clientId: unknown): Promise<McpClient | null> {
  const id = text(clientId, 2048)
  if (!id) return null
  const app = isClientMetadataUrl(id)
    ? await metadataDocumentApp(context, id)
    : await prismaOf(context).oAuthApp.findUnique({ where: { clientId: id } })
  if (!app || app.status !== 'active' || app.tokenEndpointAuthMethod !== PUBLIC_METHOD) return null
  const scopes = storedScopes(app.scopes)
  if (!scopes.length) return null
  return {
    id: app.id,
    clientId: app.clientId,
    name: app.name || 'An app',
    redirectUris: Array.isArray(app.redirectUris) ? app.redirectUris.filter((uri: unknown) => typeof uri === 'string') : [],
    scopes,
  }
}

/** RFC 7591 registration for public clients; the same name and callbacks get the same client back. */
export async function registerClient(context: any, body: Params) {
  const redirectUris = Array.isArray(body.redirect_uris) ? [...new Set(body.redirect_uris)] : []
  if (!redirectUris.length || redirectUris.length > MAX_REDIRECT_URIS || !redirectUris.every(validRedirectUri)) {
    throw new OAuthError('invalid_redirect_uri', 'redirect_uris must be HTTPS callbacks, or loopback HTTP for local clients')
  }
  const method = body.token_endpoint_auth_method ?? PUBLIC_METHOD
  if (method !== PUBLIC_METHOD) {
    throw new OAuthError('invalid_client_metadata', 'Only public clients using PKCE are supported (token_endpoint_auth_method "none")')
  }
  const grantTypes = Array.isArray(body.grant_types) ? body.grant_types : ['authorization_code', 'refresh_token']
  if (grantTypes.some(grant => grant !== 'authorization_code' && grant !== 'refresh_token')) {
    throw new OAuthError('invalid_client_metadata', 'Only authorization_code and refresh_token grants are supported')
  }
  const responseTypes = Array.isArray(body.response_types) ? body.response_types : ['code']
  if (responseTypes.some(type => type !== 'code')) {
    throw new OAuthError('invalid_client_metadata', 'Only the code response type is supported')
  }

  const sortedUris = [...redirectUris].sort()
  const name = text(body.client_name, 120) || new URL(sortedUris[0]).host
  const prisma = prismaOf(context)
  const candidates = await prisma.oAuthApp.findMany({
    where: { name, tokenEndpointAuthMethod: PUBLIC_METHOD, status: 'active' },
    take: 50,
  })
  const existing = candidates.find((app: any) => {
    const uris = Array.isArray(app.redirectUris) ? [...app.redirectUris].sort() : []
    return uris.length === sortedUris.length && uris.every((uri: string, index: number) => uri === sortedUris[index])
  })
  const app =
    existing ??
    (await prisma.oAuthApp.create({
      data: {
        name,
        clientId: randomToken(MCP_CLIENT_PREFIX, 18),
        redirectUris: sortedUris,
        scopes: [...MCP_SCOPES],
        status: 'active',
        tokenEndpointAuthMethod: PUBLIC_METHOD,
        description: 'Connected through MCP dynamic client registration.',
        metadata: {
          registration: 'dynamic',
          clientUri: httpsUrl(body.client_uri),
          logoUri: httpsUrl(body.logo_uri),
          softwareId: text(body.software_id, 200) || undefined,
          softwareVersion: text(body.software_version, 100) || undefined,
        },
      },
    }))

  return {
    client_id: app.clientId,
    client_id_issued_at: Math.floor(new Date(app.createdAt ?? Date.now()).getTime() / 1000),
    client_name: app.name,
    redirect_uris: Array.isArray(app.redirectUris) ? app.redirectUris : sortedUris,
    token_endpoint_auth_method: PUBLIC_METHOD,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    scope: MCP_SCOPES.join(' '),
  }
}

export type AuthorizationRequest = Omit<ConsentTicket, 'userId' | 'expiresAt'>

/**
 * Validate an /oauth/authorize request. Errors are shown on our own page; we
 * never redirect to a callback that has not been matched to a registration.
 */
export async function validateAuthorization(
  context: any,
  params: Params,
  issuer: string
): Promise<{ client: McpClient; request: AuthorizationRequest }> {
  const client = await findPublicClient(context, params.client_id)
  if (!client) throw new OAuthError('invalid_client', 'This app is not registered here, or it has been turned off.')
  const redirectUri = text(params.redirect_uri)
  if (!redirectUriAllowed(client.redirectUris, redirectUri)) {
    throw new OAuthError('invalid_request', 'The return address for this app does not match its registration.')
  }
  if (params.response_type !== 'code') {
    throw new OAuthError('unsupported_response_type', 'Only the authorization code flow is supported.')
  }
  const codeChallenge = text(params.code_challenge, 128)
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(codeChallenge) || params.code_challenge_method !== 'S256') {
    throw new OAuthError('invalid_request', 'PKCE with S256 is required.')
  }
  const requested = parseScopes(params.scope)
  const scopes = requested?.filter(scope => client.scopes.includes(scope))
  if (!scopes?.length) throw new OAuthError('invalid_scope', 'The app asked for permissions this site does not offer.')
  const resource = params.resource === undefined || params.resource === '' ? resourceFor(issuer) : params.resource
  if (!validResource(resource, issuer)) throw new OAuthError('invalid_target', 'The app asked for a different server.')
  return {
    client,
    request: {
      clientId: client.clientId,
      redirectUri,
      state: text(params.state, 1024),
      codeChallenge,
      scopes,
      resource,
    },
  }
}

export function consentTicket(request: AuthorizationRequest, userId: string): string {
  return sealTicket({ ...request, userId, expiresAt: Date.now() + CONSENT_TICKET_TTL_MS })
}

function callback(redirectUri: string, values: Record<string, string>, issuer: string): string {
  const target = new URL(redirectUri)
  for (const [key, value] of Object.entries(values)) if (value) target.searchParams.set(key, value)
  target.searchParams.set('iss', issuer)
  return target.toString()
}

/** Approve: store a single-use authorization code for the signed-in user. */
export async function approveAuthorization(
  context: any,
  ticket: ConsentTicket,
  { allowWrite, issuer }: { allowWrite: boolean; issuer: string }
): Promise<string> {
  const client = await findPublicClient(context, ticket.clientId)
  if (!client || !redirectUriAllowed(client.redirectUris, ticket.redirectUri)) {
    throw new OAuthError('invalid_client', 'This app is no longer registered here.')
  }
  const scopes = ticket.scopes.filter(
    scope => client.scopes.includes(scope) && (scope !== 'mcp:write' || allowWrite)
  )
  if (!scopes.includes('mcp:read') && client.scopes.includes('mcp:read')) scopes.unshift('mcp:read')
  const code = randomToken(MCP_CODE_PREFIX)
  await prismaOf(context).oAuthToken.create({
    data: {
      tokenType: 'authorization_code',
      token: digestToken(code),
      clientId: client.clientId,
      userId: ticket.userId,
      scopes,
      redirectUri: ticket.redirectUri,
      resource: ticket.resource,
      expiresAt: new Date(Date.now() + AUTHORIZATION_CODE_TTL_MS),
      isRevoked: 'false',
      codeChallenge: ticket.codeChallenge,
      codeChallengeMethod: 'S256',
    },
  })
  return callback(ticket.redirectUri, { code, state: ticket.state }, issuer)
}

export function denyAuthorization(ticket: ConsentTicket, issuer: string): string {
  return callback(ticket.redirectUri, { error: 'access_denied', state: ticket.state }, issuer)
}

type Grant = { clientId: string; userId: string; scopes: McpScope[]; resource: string; authorizationCode?: string }

async function issueTokens(tx: any, grant: Grant) {
  const accessToken = randomToken(MCP_ACCESS_PREFIX)
  const refreshToken = randomToken(MCP_REFRESH_PREFIX)
  const now = Date.now()
  const shared = {
    clientId: grant.clientId,
    userId: grant.userId,
    scopes: grant.scopes,
    resource: grant.resource,
    isRevoked: 'false',
  }
  await tx.oAuthToken.create({
    data: {
      ...shared,
      tokenType: 'access_token',
      token: digestToken(accessToken),
      refreshToken: digestToken(refreshToken),
      authorizationCode: grant.authorizationCode ?? '',
      expiresAt: new Date(now + ACCESS_TOKEN_TTL_SECONDS * 1000),
    },
  })
  await tx.oAuthToken.create({
    data: {
      ...shared,
      tokenType: 'refresh_token',
      token: digestToken(refreshToken),
      accessToken: digestToken(accessToken),
      authorizationCode: grant.authorizationCode ?? '',
      expiresAt: new Date(now + REFRESH_TOKEN_TTL_MS),
    },
  })
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refreshToken,
    scope: grant.scopes.join(' '),
  }
}

async function revokeGrant(context: any, userId: string, clientId: string): Promise<number> {
  const result = await prismaOf(context).oAuthToken.updateMany({
    where: { userId, clientId, isRevoked: 'false' },
    data: { isRevoked: 'true' },
  })
  return result.count
}

async function requireClient(context: any, body: Params): Promise<McpClient> {
  const client = await findPublicClient(context, body.client_id)
  if (!client) throw new OAuthError('invalid_client', 'Unknown or inactive client', 401)
  // A metadata-document client is public here ("none"); client authentication must be refused (CIMD §5).
  if (isClientMetadataUrl(client.clientId) && (text(body.client_secret) || text(body.client_assertion))) {
    throw new OAuthError('invalid_client', 'This client is public here; send no client authentication', 401)
  }
  return client
}

function invalidGrant(description: string): never {
  throw new OAuthError('invalid_grant', description)
}

export async function exchangeAuthorizationCode(context: any, body: Params, issuer: string) {
  const client = await requireClient(context, body)
  const code = text(body.code, 512)
  if (!code) throw new OAuthError('invalid_request', 'Missing code')
  const prisma = prismaOf(context)
  const digest = digestToken(code)
  const record = await prisma.oAuthToken.findUnique({ where: { token: digest } })
  if (!record || record.tokenType !== 'authorization_code' || record.clientId !== client.clientId) {
    invalidGrant('Invalid authorization code')
  }
  if (record.isRevoked !== 'false') {
    // A replayed code means it leaked: revoke what it issued (RFC 6749 §4.1.2).
    await prisma.oAuthToken.updateMany({
      where: { authorizationCode: digest, isRevoked: 'false' },
      data: { isRevoked: 'true' },
    })
    invalidGrant('Authorization code has already been used')
  }
  if (!record.expiresAt || new Date(record.expiresAt).getTime() <= Date.now()) invalidGrant('Authorization code expired')
  if (record.redirectUri !== text(body.redirect_uri)) invalidGrant('redirect_uri does not match the authorization request')
  if (body.resource !== undefined && body.resource !== '' && body.resource !== record.resource) {
    throw new OAuthError('invalid_target', 'resource does not match the authorization request')
  }
  if (!verifyPkce(body.code_verifier, record.codeChallenge)) invalidGrant('PKCE verification failed')
  if (!record.userId) invalidGrant('The account that approved this app no longer exists')

  return prisma.$transaction(async (tx: any) => {
    const consumed = await tx.oAuthToken.updateMany({
      where: { id: record.id, isRevoked: 'false' },
      data: { isRevoked: 'true' },
    })
    if (consumed.count !== 1) invalidGrant('Authorization code has already been used')
    return issueTokens(tx, {
      clientId: client.clientId,
      userId: record.userId,
      scopes: storedScopes(record.scopes),
      resource: record.resource || resourceFor(issuer),
      authorizationCode: digest,
    })
  })
}

export async function exchangeRefreshToken(context: any, body: Params, issuer: string) {
  const client = await requireClient(context, body)
  const token = text(body.refresh_token, 512)
  if (!token) throw new OAuthError('invalid_request', 'Missing refresh_token')
  const prisma = prismaOf(context)
  const record = await prisma.oAuthToken.findUnique({ where: { token: digestToken(token) } })
  if (!record || record.tokenType !== 'refresh_token' || record.clientId !== client.clientId) {
    invalidGrant('Invalid refresh token')
  }
  if (record.isRevoked !== 'false') {
    // Refresh tokens rotate; a reused one means it was copied. End the whole connection.
    if (record.userId) await revokeGrant(context, record.userId, record.clientId)
    invalidGrant('Refresh token has already been used; reconnect the app')
  }
  if (!record.expiresAt || new Date(record.expiresAt).getTime() <= Date.now()) invalidGrant('Refresh token expired')
  if (!record.userId) invalidGrant('The account that approved this app no longer exists')
  if (body.resource !== undefined && body.resource !== '' && body.resource !== record.resource) {
    throw new OAuthError('invalid_target', 'resource does not match the original grant')
  }
  const granted = storedScopes(record.scopes)
  let scopes = granted
  if (typeof body.scope === 'string' && body.scope.trim()) {
    const requested = parseScopes(body.scope)
    if (!requested || requested.some(scope => !granted.includes(scope))) {
      throw new OAuthError('invalid_scope', 'A refresh can only keep or narrow the granted scopes')
    }
    scopes = requested
  }

  return prisma.$transaction(async (tx: any) => {
    const rotated = await tx.oAuthToken.updateMany({
      where: { id: record.id, isRevoked: 'false' },
      data: { isRevoked: 'true' },
    })
    if (rotated.count !== 1) invalidGrant('Refresh token has already been used; reconnect the app')
    if (record.accessToken) {
      await tx.oAuthToken.updateMany({
        where: { token: record.accessToken, tokenType: 'access_token', clientId: record.clientId },
        data: { isRevoked: 'true' },
      })
    }
    // Keep the table small: drop this connection's expired rows on every rotation.
    await tx.oAuthToken.deleteMany({
      where: { userId: record.userId, clientId: record.clientId, expiresAt: { lt: new Date() } },
    })
    return issueTokens(tx, {
      clientId: record.clientId,
      userId: record.userId,
      scopes,
      resource: record.resource || resourceFor(issuer),
      authorizationCode: record.authorizationCode || undefined,
    })
  })
}

/** RFC 7009. Possession of the token is the proof; always succeeds. */
export async function revokeToken(context: any, token: unknown): Promise<void> {
  const value = text(token, 512)
  if (!value) return
  const prisma = prismaOf(context)
  const record = await prisma.oAuthToken.findUnique({ where: { token: digestToken(value) } })
  if (!record || !record.resource) return
  if (record.tokenType === 'refresh_token' && record.userId) {
    await revokeGrant(context, record.userId, record.clientId)
    return
  }
  await prisma.oAuthToken.updateMany({ where: { id: record.id }, data: { isRevoked: 'true' } })
}

export type Connection = {
  clientId: string
  name: string
  callbackHost: string
  scopes: McpScope[]
  connectedAt: string | null
}

/** Apps that can still act for this user (a live refresh or access token). */
export async function listConnections(context: any, userId: string): Promise<Connection[]> {
  const prisma = prismaOf(context)
  const tokens = await prisma.oAuthToken.findMany({
    where: {
      userId,
      isRevoked: 'false',
      tokenType: { in: ['refresh_token', 'access_token'] },
      expiresAt: { gt: new Date() },
    },
    orderBy: { createdAt: 'asc' },
    take: 500,
  })
  const byClient = new Map<string, any[]>()
  for (const token of tokens) byClient.set(token.clientId, [...(byClient.get(token.clientId) ?? []), token])
  if (!byClient.size) return []
  const apps = await prisma.oAuthApp.findMany({ where: { clientId: { in: [...byClient.keys()] } } })
  return [...byClient.entries()].map(([clientId, rows]) => {
    const app = apps.find((candidate: any) => candidate.clientId === clientId)
    const uris: string[] = Array.isArray(app?.redirectUris) ? app.redirectUris : []
    let callbackHost = ''
    try {
      callbackHost = uris[0] ? new URL(uris[0]).host : ''
    } catch {}
    const scopes = storedScopes(rows.flatMap(row => (Array.isArray(row.scopes) ? row.scopes : [])))
    return {
      clientId,
      name: app?.name || 'Unknown app',
      callbackHost,
      scopes,
      connectedAt: rows[0]?.createdAt ? new Date(rows[0].createdAt).toISOString() : null,
    }
  })
}

export async function revokeConnection(context: any, userId: string, clientId: unknown): Promise<number> {
  const id = text(clientId, 2048)
  return id ? revokeGrant(context, userId, id) : 0
}
