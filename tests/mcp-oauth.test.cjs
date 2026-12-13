// MCP OAuth: Node's built-in test runner over the real TypeScript sources with an
// in-memory Prisma/Keystone stand-in. No DB, network or real env.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const REAL = new Set(['graphql', 'node:crypto', 'node:dns', 'node:net', '@keystone-6/core/access']);

function sandbox({ env = { SESSION_SECRET: 'unit-test-secret-unit-test-secret-0123'}, mocks = {}, logs = [] } = {}) {
  const cache = new Map();
  function load(relative) {
    const filename = path.resolve(root, relative);
    if (cache.has(filename)) return cache.get(filename).exports;
    const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
    } }).outputText;
    const module = { exports: {} };
    cache.set(filename, module);
    function localRequire(specifier) {
      if (Object.hasOwn(mocks, specifier)) return mocks[specifier];
      if (REAL.has(specifier)) return require(specifier);
      if (specifier.startsWith('.')) return load(`${path.resolve(path.dirname(filename), specifier)}.ts`);
      throw new Error(`Unmocked dependency: ${specifier}`);
    }
    vm.runInNewContext(output, {
      module, exports: module.exports, require: localRequire, Buffer,
      process: { env }, console: Object.fromEntries(['error', 'warn', 'log', 'info'].map(level =>
        [level, (...args) => logs.push(args)])),
      URL, URLSearchParams, Request, Response, Headers, FormData, Date, JSON, Math, Promise, Map, Set,
      Array, Object, Error, TypeError, String, Number, Boolean, RegExp, setTimeout, clearTimeout,
    }, { filename });
    return module.exports;
  }
  return { load, logs };
}

/** Just enough Prisma for the OAuth lists: equality, `in`, `gt`/`lt`, transactions. */
function fakePrisma() {
  const tables = { oAuthApp: [], oAuthToken: [] };
  const matches = (row, where = {}) => Object.entries(where).every(([key, condition]) => {
    if (condition && typeof condition === 'object' && !(condition instanceof Date)) {
      if ('in' in condition) return condition.in.includes(row[key]);
      if ('gt' in condition) return row[key] && new Date(row[key]) > condition.gt;
      if ('lt' in condition) return row[key] && new Date(row[key]) < condition.lt;
    }
    return row[key] === condition;
  });
  const model = name => ({
    async findUnique({ where }) { return tables[name].find(row => matches(row, where)) ?? null; },
    async findMany({ where, take } = {}) { return tables[name].filter(row => matches(row, where)).slice(0, take ?? Infinity); },
    async create({ data }) {
      if (data.token && tables[name].some(row => row.token === data.token)) throw new Error('unique');
      const row = { id: crypto.randomUUID(), createdAt: new Date(), isRevoked: 'false', resource: '', accessToken: '', refreshToken: '', authorizationCode: '', ...data };
      tables[name].push(row); return row;
    },
    async update({ where, data }) {
      const row = tables[name].find(r => matches(r, where)); Object.assign(row, data); return row;
    },
    async updateMany({ where, data }) {
      const rows = tables[name].filter(row => matches(row, where)); rows.forEach(row => Object.assign(row, data));
      return { count: rows.length };
    },
    async deleteMany({ where }) {
      const before = tables[name].length; tables[name] = tables[name].filter(row => !matches(row, where));
      return { count: before - tables[name].length };
    },
  });
  const prisma = { tables, oAuthApp: model('oAuthApp'), oAuthToken: model('oAuthToken') };
  prisma.$transaction = async fn => fn(prisma);
  return prisma;
}

const STAFF_ROLE = { id: 'r1', name: 'Admin', canSeeOtherUsers: true, canEditOtherUsers: true, canManageUsers: true,
  canManageRoles: true, canAccessDashboard: true, canSeeOtherOrders: true, canManageOrders: true, canProcessOrders: true };
const USERS = {
  customer: { id: 'customer', name: 'Cass Customer', email: 'cass@example.invalid', role: null },
  staff: { id: 'staff', name: 'Sam Staff', email: 'sam@example.invalid', role: STAFF_ROLE },
};

/**
 * node:https stand-in serving client metadata documents by URL. Each entry is
 * { status, body, headers } or 'hang'. Records every URL fetched.
 */
function fakeHttps(documents) {
  const { EventEmitter } = require('node:events');
  const fetched = [];
  return {
    fetched,
    request(target, options, callback) {
      const url = String(target);
      fetched.push({ url, options });
      const request = new EventEmitter();
      request.destroyed = false;
      request.destroy = () => { request.destroyed = true; };
      request.end = () => setImmediate(() => {
        const entry = documents[url];
        if (entry === 'hang') return;
        if (!entry) return request.emit('error', Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }));
        const response = new EventEmitter();
        response.statusCode = entry.status ?? 200;
        response.headers = entry.headers ?? {};
        response.resume = () => {};
        callback(response);
        const body = Buffer.from(typeof entry.body === 'string' ? entry.body : JSON.stringify(entry.body));
        for (let i = 0; i < body.length && !request.destroyed; i += 4096) response.emit('data', body.subarray(i, i + 4096));
        if (!request.destroyed) response.emit('end');
      });
      return request;
    },
  };
}

/**
 * A Keystone context stand-in: withRequest resolves the session the way
 * createAuth does (base strategy → load sessionData for itemId).
 */
function fakeKeystone(load) {
  const prisma = fakePrisma();
  const { withMcpBearerSessions } = load('features/keystone/mcp-oauth/session.ts');
  const cookieStrategy = { async get({ context }) {
    const user = /keystonejs-session=(\w+)/.exec(context.req.headers.cookie || '')?.[1];
    return user && USERS[user] ? { itemId: user, listKey: 'User' } : undefined;
  } };
  const strategy = withMcpBearerSessions(cookieStrategy);
  const db = {
    OAuthToken: { findOne: ({ where }) => prisma.oAuthToken.findUnique({ where }) },
    OAuthApp: { findOne: ({ where }) => prisma.oAuthApp.findUnique({ where }) },
  };
  const base = { prisma, db, sudo: () => base };
  const keystoneContext = {
    ...base,
    async withRequest(req) {
      const raw = await strategy.get({ context: { req, sudo: () => base } });
      const user = raw && USERS[raw.itemId];
      const session = user ? { ...raw, data: user } : undefined;
      return { ...base, session };
    },
  };
  return { keystoneContext, prisma };
}

function harness({ https } = {}) {
  const { load } = sandbox({ mocks: { 'node:https': https ?? fakeHttps({}) } });
  const { keystoneContext, prisma } = fakeKeystone(load);
  const routes = load('features/keystone/mcp-oauth/routes.ts');
  const core = load('features/keystone/mcp-oauth/core.ts');
  const guard = load('features/keystone/mcp-oauth/guard.ts');
  return { load, keystoneContext, prisma, routes, core, guard };
}

const ORIGIN = 'https://shop.example';
const CALLBACK = 'https://chatgpt.com/connector_platform_oauth_redirect';
const verifier = crypto.randomBytes(48).toString('base64url');
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

function req(pathname, { method = 'GET', cookie, form, json, headers = {} } = {}) {
  const h = new Headers({ host: 'shop.example', 'x-forwarded-proto': 'https', ...headers });
  if (cookie) h.set('cookie', `keystonejs-session=${cookie}`);
  let body;
  if (form) { body = new URLSearchParams(form); h.set('content-type', 'application/x-www-form-urlencoded'); h.set('origin', h.get('origin') || ORIGIN); }
  if (json) { body = JSON.stringify(json); h.set('content-type', 'application/json'); }
  return new Request(`${ORIGIN}${pathname}`, { method, headers: h, body });
}

async function register(routes, keystoneContext) {
  const response = await routes.registerPOST(keystoneContext, req('/oauth/register', { method: 'POST', json: {
    client_name: 'ChatGPT', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none',
  } }));
  assert.equal(response.status, 201);
  return response.json();
}

function authorizeQuery(clientId, extra = {}) {
  return new URLSearchParams({ client_id: clientId, redirect_uri: CALLBACK, response_type: 'code', state: 'st4te',
    code_challenge: challenge, code_challenge_method: 'S256', scope: 'mcp:read mcp:write', ...extra }).toString();
}

/** Full browser + client flow for one user; returns the token response. */
async function connect(h, user, { allowWrite = true } = {}) {
  const { client_id } = await register(h.routes, h.keystoneContext);
  const query = authorizeQuery(client_id);
  const page = await h.routes.authorizeGET(h.keystoneContext, req(`/oauth/authorize?${query}`, { cookie: user }));
  assert.equal(page.status, 200);
  const htmlText = await page.text();
  const ticket = /name="ticket" value="([^"]+)"/.exec(htmlText)[1];
  const form = { intent: 'approve', ticket };
  if (allowWrite) form.allow_write = '1';
  const decision = await h.routes.authorizePOST(h.keystoneContext, req(`/oauth/authorize?${query}`, { method: 'POST', cookie: user, form }));
  assert.equal(decision.status, 303);
  const location = new URL(decision.headers.get('location'));
  assert.equal(location.origin + location.pathname, CALLBACK);
  assert.equal(location.searchParams.get('state'), 'st4te');
  assert.equal(location.searchParams.get('iss'), ORIGIN);
  const tokenResponse = await h.routes.tokenPOST(h.keystoneContext, req('/oauth/token', { method: 'POST', form: {
    grant_type: 'authorization_code', client_id, code: location.searchParams.get('code'), redirect_uri: CALLBACK, code_verifier: verifier,
  } }));
  assert.equal(tokenResponse.status, 200);
  return { client_id, tokens: await tokenResponse.json(), code: location.searchParams.get('code') };
}

async function sessionFor(h, token) {
  return (await h.keystoneContext.withRequest({ headers: { authorization: `Bearer ${token}` } })).session;
}

test('discovery derives the issuer from the request host and points at /oauth endpoints', async () => {
  const { routes } = harness();
  const resource = await routes.protectedResourceGET(req('/.well-known/oauth-protected-resource/api/mcp-transport/http'), ['api', 'mcp-transport', 'http']).json();
  assert.equal(resource.resource, `${ORIGIN}/api/mcp-transport/http`);
  assert.deepEqual(resource.authorization_servers, [ORIGIN]);
  assert.equal(routes.protectedResourceGET(req('/x'), ['etc', 'passwd']).status, 404);
  // Forwarded headers are caller-supplied: they never choose the issuer.
  const server = await routes.authorizationServerGET(req('/.well-known/oauth-authorization-server', {
    headers: { 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http' } })).json();
  assert.equal(server.issuer, ORIGIN);
  assert.equal(server.token_endpoint, `${ORIGIN}/oauth/token`);
  assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(server.token_endpoint_auth_methods_supported, ['none']);
});

test('the public origin is APP_URL when set, else the Host header; loopback hosts are http', () => {
  const origin = (headers, env = {}) => sandbox({ env: { SESSION_SECRET: 's'.repeat(32), ...env } })
    .load('features/keystone/mcp-oauth/core.ts').originFromHeaders(new Headers(headers));
  assert.equal(origin({ host: 'shop.example' }), 'https://shop.example');
  assert.equal(origin({ host: 'shop.example', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http' }), 'https://shop.example');
  assert.equal(origin({ host: 'localhost:3000' }), 'http://localhost:3000');
  assert.equal(origin({ host: '127.0.0.1:4321', 'x-forwarded-proto': 'https' }), 'http://127.0.0.1:4321');
  assert.equal(origin({ host: 'evil.example/@shop.example' }), null);
  assert.equal(origin({}), null);
  assert.equal(origin({ host: 'internal:8080' }, { APP_URL: 'https://shop.example/' }), 'https://shop.example');
  assert.equal(origin({ host: 'shop.example' }, { APP_URL: 'javascript:alert(1)' }), 'https://shop.example');
});

test('SESSION_SECRET is required: no built-in fallback signs tokens or consent tickets', () => {
  for (const env of [{}, { SESSION_SECRET: 'short' }]) {
    const core = sandbox({ env }).load('features/keystone/mcp-oauth/core.ts');
    assert.throws(() => core.digestToken('mcp_at_x'), /SESSION_SECRET/);
    assert.throws(() => core.sealTicket({}), /SESSION_SECRET/);
  }
  const index = fs.readFileSync(path.join(root, 'features/keystone/index.ts'), 'utf8');
  assert.match(index, /requiredEnv\("SESSION_SECRET"\)/);
  assert.doesNotMatch(index, /should only be used in testing/);
});

test('registration accepts public HTTPS/loopback clients only, and dedupes repeat registrations', async () => {
  const { routes, keystoneContext, prisma } = harness();
  const first = await register(routes, keystoneContext);
  const second = await register(routes, keystoneContext);
  assert.equal(first.client_id, second.client_id);
  assert.equal(prisma.tables.oAuthApp.length, 1);
  assert.equal(prisma.tables.oAuthApp[0].tokenEndpointAuthMethod, 'none');
  for (const body of [
    { redirect_uris: ['http://evil.example/cb'] },
    { redirect_uris: ['https://x.example/cb#frag'] },
    { redirect_uris: [CALLBACK], token_endpoint_auth_method: 'client_secret_post' },
    { redirect_uris: [] },
  ]) {
    const response = await routes.registerPOST(keystoneContext, req('/oauth/register', { method: 'POST', json: body }));
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  const loopback = await routes.registerPOST(keystoneContext, req('/oauth/register', { method: 'POST', json: { redirect_uris: ['http://127.0.0.1:33418/callback'] } }));
  assert.equal(loopback.status, 201);
});

test('signed-out authorize shows sign-in; bad requests never redirect to the client', async () => {
  const h = harness();
  const { client_id } = await register(h.routes, h.keystoneContext);
  const signIn = await h.routes.authorizeGET(h.keystoneContext, req(`/oauth/authorize?${authorizeQuery(client_id)}`));
  assert.equal(signIn.status, 200);
  assert.match(await signIn.text(), /Sign in to connect ChatGPT/);
  assert.match(signIn.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  for (const extra of [
    { redirect_uri: 'https://evil.example/cb' }, { code_challenge_method: 'plain' }, { code_challenge: '' },
    { scope: 'admin' }, { resource: 'https://other.example/api/mcp-transport/http' }, { client_id: 'nope' },
  ]) {
    const response = await h.routes.authorizeGET(h.keystoneContext, req(`/oauth/authorize?${authorizeQuery(client_id, extra)}`, { cookie: 'customer' }));
    assert.equal(response.status, 400, JSON.stringify(extra));
    assert.equal(response.headers.get('location'), null);
  }
});

test('consent POSTs need our origin and the same signed-in user as the ticket', async () => {
  const h = harness();
  const { client_id } = await register(h.routes, h.keystoneContext);
  const query = authorizeQuery(client_id);
  const page = await (await h.routes.authorizeGET(h.keystoneContext, req(`/oauth/authorize?${query}`, { cookie: 'customer' }))).text();
  assert.match(page, /Signed in as/);
  assert.match(page, /chatgpt\.com/);
  const ticket = /name="ticket" value="([^"]+)"/.exec(page)[1];
  const crossSite = await h.routes.authorizePOST(h.keystoneContext, req(`/oauth/authorize?${query}`, {
    method: 'POST', cookie: 'customer', form: { intent: 'approve', ticket }, headers: { origin: 'https://evil.example' } }));
  assert.equal(crossSite.status, 403);
  const otherUser = await h.routes.authorizePOST(h.keystoneContext, req(`/oauth/authorize?${query}`, {
    method: 'POST', cookie: 'staff', form: { intent: 'approve', ticket } }));
  assert.equal(otherUser.status, 403);
  const tampered = await h.routes.authorizePOST(h.keystoneContext, req(`/oauth/authorize?${query}`, {
    method: 'POST', cookie: 'customer', form: { intent: 'approve', ticket: ticket.slice(0, -4) + 'AAAA' } }));
  assert.equal(tampered.status, 400);
  const deny = await h.routes.authorizePOST(h.keystoneContext, req(`/oauth/authorize?${query}`, {
    method: 'POST', cookie: 'customer', form: { intent: 'deny', ticket } }));
  assert.equal(new URL(deny.headers.get('location')).searchParams.get('error'), 'access_denied');
  assert.equal(h.prisma.tables.oAuthToken.length, 0);
});

test('a customer token is the customer: no staff role, and staff mutations are refused by their own access rules', async () => {
  const h = harness();
  const { tokens } = await connect(h, 'customer');
  assert.match(tokens.access_token, /^mcp_at_/);
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal(tokens.scope, 'mcp:read mcp:write');
  // Only digests are stored.
  assert.ok(!JSON.stringify(h.prisma.tables.oAuthToken).includes(tokens.access_token));

  const session = await sessionFor(h, tokens.access_token);
  assert.equal(session.itemId, 'customer');
  assert.equal(session.data.role, null);
  assert.deepEqual([...session.mcp.scopes], ['mcp:read', 'mcp:write']);

  // Openship's real access rules decide, exactly as for the user's cookie.
  const { load } = sandbox({ mocks: { './lib/api-key-scopes': { checkApiKeyPermission: () => false } } });
  const { permissions, rules } = load('features/keystone/access.ts');
  const { Role } = { Role: { create: permissions.canManageRoles, update: permissions.canManageRoles } };
  assert.equal(Role.create({ session }), false);
  assert.equal(permissions.canManageUsers({ session }), false);
  assert.equal(permissions.canManageOrders({ session }), false);
  assert.deepEqual(plain(rules.canReadPeople({ session })), { id: { equals: 'customer' } });
  assert.deepEqual(plain(rules.canReadOrders({ session })), { user: { id: { equals: 'customer' } } });

  const staff = await connect(h, 'staff');
  const staffSession = await sessionFor(h, staff.tokens.access_token);
  assert.equal(staffSession.itemId, 'staff');
  assert.equal(permissions.canManageUsers({ session: staffSession }), true);
  assert.equal(rules.canReadOrders({ session: staffSession }), true);
});
const plain = value => JSON.parse(JSON.stringify(value));

test('scopes only narrow: read-only tokens cannot mutate; no token can touch credentials', async () => {
  const h = harness();
  const { parse } = require('graphql');
  const problem = (source, scopes, variables) => h.guard.mcpOperationProblem({ document: parse(source), variables, scopes });
  const write = ['mcp:read', 'mcp:write'];
  assert.equal(problem('{ todos { id } }', ['mcp:read']), null);
  assert.equal(problem('mutation { createTodo(data: { label: "x" }) { id } }', ['mcp:read']), h.guard.READ_ONLY_MESSAGE);
  assert.equal(problem('mutation { createTodo(data: { label: "x" }) { id } }', write), null);
  for (const source of [
    'mutation { endSession }',
    'mutation { authenticateUserWithPassword(email: "a", password: "b") { __typename } }',
    'mutation { sendUserPasswordResetLink(email: "a") }',
    'mutation { createOAuthApp(data: {}) { id } }',
    'mutation { deleteOAuthTokens(where: []) { id } }',
    'mutation { x: updateActiveUserPassword(password: "p") }',
    'mutation { regenerateCustomerToken }',
    'mutation { createApiKey(data: {}) { id } }',
    'mutation { ...M } fragment M on Mutation { createInitialUser(data: {}) { __typename } }',
    'mutation { updateUser(where: { id: "1" }, data: { password: "new-password" }) { id } }',
    'mutation { updateUsers(data: [{ where: { id: "1" }, data: { email: "x@y.z" } }]) { id } }',
  ]) assert.equal(problem(source, write), h.guard.CREDENTIAL_MESSAGE, source);
  assert.equal(problem('mutation($d: UserUpdateInput!) { updateUser(where: { id: "1" }, data: $d) { id } }', write, { d: { password: 'x' } }), h.guard.CREDENTIAL_MESSAGE);
  assert.equal(problem('mutation { updateUser(where: { id: "1" }, data: { name: "New" }) { id } }', write), null);

  // The Yoga plugin stops execution only for MCP-token sessions.
  const run = (session, source) => {
    let stopped = null;
    h.guard.useMcpScopeGuard().onExecute({ args: { contextValue: { session }, document: parse(source) }, setResultAndStopExecution: result => { stopped = result; } });
    return stopped;
  };
  assert.equal(run({ itemId: 'staff' }, 'mutation { endSession }'), null);
  assert.match(run({ itemId: 'customer', mcp: { clientId: 'c', scopes: ['mcp:read'] } }, 'mutation { createTodo(data: {}) { id } }').errors[0].message, /read-only/);
});

test('unticking "Allow changes" grants mcp:read only', async () => {
  const h = harness();
  const { tokens } = await connect(h, 'customer', { allowWrite: false });
  assert.equal(tokens.scope, 'mcp:read');
  assert.deepEqual([...(await sessionFor(h, tokens.access_token)).mcp.scopes], ['mcp:read']);
});

test('codes are single use, PKCE is enforced, and a replayed code revokes what it issued', async () => {
  const h = harness();
  const { client_id } = await register(h.routes, h.keystoneContext);
  const query = authorizeQuery(client_id);
  const page = await (await h.routes.authorizeGET(h.keystoneContext, req(`/oauth/authorize?${query}`, { cookie: 'customer' }))).text();
  const ticket = /name="ticket" value="([^"]+)"/.exec(page)[1];
  const decision = await h.routes.authorizePOST(h.keystoneContext, req(`/oauth/authorize?${query}`, { method: 'POST', cookie: 'customer', form: { intent: 'approve', ticket, allow_write: '1' } }));
  const code = new URL(decision.headers.get('location')).searchParams.get('code');
  const exchange = extra => h.routes.tokenPOST(h.keystoneContext, req('/oauth/token', { method: 'POST', form: {
    grant_type: 'authorization_code', client_id, code, redirect_uri: CALLBACK, code_verifier: verifier, ...extra } }));
  assert.equal((await exchange({ code_verifier: 'x'.repeat(50) })).status, 400);
  assert.equal((await exchange({ redirect_uri: 'https://chatgpt.com/other' })).status, 400);
  const good = await exchange();
  assert.equal(good.status, 200);
  const { access_token } = await good.json();
  assert.ok(await sessionFor(h, access_token));
  const replay = await exchange();
  assert.equal(replay.status, 400);
  assert.equal((await replay.json()).error, 'invalid_grant');
  assert.equal(await sessionFor(h, access_token), undefined);
});

test('refresh rotates; reusing an old refresh token ends the connection', async () => {
  const h = harness();
  const { client_id, tokens } = await connect(h, 'customer');
  const refresh = token => h.routes.tokenPOST(h.keystoneContext, req('/oauth/token', { method: 'POST', form: {
    grant_type: 'refresh_token', client_id, refresh_token: token } }));
  const rotated = await (await refresh(tokens.refresh_token)).json();
  assert.match(rotated.refresh_token, /^mcp_rt_/);
  assert.notEqual(rotated.refresh_token, tokens.refresh_token);
  assert.equal(await sessionFor(h, tokens.access_token), undefined, 'old access token revoked on rotation');
  assert.equal((await sessionFor(h, rotated.access_token)).itemId, 'customer');
  const reuse = await refresh(tokens.refresh_token);
  assert.equal(reuse.status, 400);
  assert.equal(await sessionFor(h, rotated.access_token), undefined, 'reuse revokes the whole connection');
  assert.equal((await refresh(rotated.refresh_token)).status, 400);
});

test('expired, revoked, suspended-app and look-alike tokens never fall back to a cookie', async () => {
  const h = harness();
  const { client_id, tokens } = await connect(h, 'customer');
  const both = { authorization: `Bearer ${tokens.access_token}`, cookie: 'keystonejs-session=staff' };
  assert.equal((await h.keystoneContext.withRequest({ headers: both })).session.itemId, 'customer');
  const access = h.prisma.tables.oAuthToken.find(row => row.tokenType === 'access_token');
  access.expiresAt = new Date(Date.now() - 1000);
  assert.equal((await h.keystoneContext.withRequest({ headers: both })).session, undefined);
  access.expiresAt = new Date(Date.now() + 60_000);
  h.prisma.tables.oAuthApp[0].status = 'suspended';
  assert.equal(await sessionFor(h, tokens.access_token), undefined);
  h.prisma.tables.oAuthApp[0].status = 'active';
  assert.equal(await sessionFor(h, 'mcp_at_not-a-real-token'), undefined);
  assert.equal(await sessionFor(h, tokens.refresh_token), undefined, 'a refresh token is not an access token');
  // Revocation endpoint: revoking the refresh token ends the grant.
  await h.routes.revokePOST(h.keystoneContext, req('/oauth/revoke', { method: 'POST', form: { token: tokens.refresh_token, client_id } }));
  assert.equal(await sessionFor(h, tokens.access_token), undefined);
});

test('the connections page lists and disconnects only the signed-in user\'s apps', async () => {
  const h = harness();
  const customer = await connect(h, 'customer');
  const staff = await connect(h, 'staff');
  const page = await (await h.routes.connectionsGET(h.keystoneContext, req('/oauth/connections', { cookie: 'customer' }))).text();
  assert.match(page, /ChatGPT/);
  assert.match(page, /Can make changes/);
  const signedOut = await (await h.routes.connectionsGET(h.keystoneContext, req('/oauth/connections'))).text();
  assert.match(signedOut, /Sign in to/);
  const revoke = await h.routes.connectionsPOST(h.keystoneContext, req('/oauth/connections', { method: 'POST', cookie: 'customer', form: { intent: 'revoke', client_id: customer.client_id } }));
  assert.equal(revoke.status, 303);
  assert.equal(await sessionFor(h, customer.tokens.access_token), undefined);
  assert.equal((await sessionFor(h, staff.tokens.access_token)).itemId, 'staff', 'other users keep their connection');
});

test('the MCP gate serves cookie and token callers, and challenges everyone else', async () => {
  const h = harness();
  const { authorizeMcpRequest } = h.load('features/keystone/mcp-oauth/http.ts');
  const { tokens } = await connect(h, 'customer');
  const mcp = headers => new Request(`${ORIGIN}/api/mcp-transport/http`, { method: 'POST', headers: { host: 'shop.example', 'x-forwarded-proto': 'https', ...headers } });
  const cookie = await authorizeMcpRequest(h.keystoneContext, mcp({ cookie: 'keystonejs-session=staff; _openfront_cart_id=p' }), { method: 'tools/list', id: 1 });
  assert.deepEqual(plain(cookie.forwardHeaders), { Cookie: 'keystonejs-session=staff; _openfront_cart_id=p' });
  const bearer = await authorizeMcpRequest(h.keystoneContext, mcp({ authorization: `Bearer ${tokens.access_token}`, cookie: 'keystonejs-session=staff' }), { method: 'tools/list', id: 1 });
  assert.deepEqual(plain(bearer.forwardHeaders), { Authorization: `Bearer ${tokens.access_token}` }, 'tokens are forwarded alone, never with cookies');
  const anonymous = await authorizeMcpRequest(h.keystoneContext, mcp({}), { method: 'initialize', id: 1 });
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get('www-authenticate'),
    'Bearer resource_metadata="https://shop.example/.well-known/oauth-protected-resource/api/mcp-transport/http", scope="mcp:read mcp:write"');
  const badToken = await authorizeMcpRequest(h.keystoneContext, mcp({ authorization: 'Bearer mcp_at_bogus' }), { method: 'tools/call', id: 7 });
  assert.equal(badToken.status, 200);
  const result = await badToken.json();
  assert.equal(result.result.isError, true);
  assert.match(result.result._meta['mcp/www_authenticate'][0], /error="invalid_token"/);
});

test('the sign-in screen signs people in through Keystone and returns to the same authorize URL', async () => {
  const h = harness();
  const { client_id } = await register(h.routes, h.keystoneContext);
  const query = authorizeQuery(client_id, { screen: 'signin' });
  let variables = null;
  h.keystoneContext.withRequest = async (_req, res) => ({ graphql: { raw: async args => {
    variables = args.variables;
    res.setHeader('Set-Cookie', 'keystonejs-session=sealed; Path=/; HttpOnly; SameSite=Lax');
    return { data: { authenticate: { sessionToken: 'sealed' } } };
  } } });
  const response = await h.routes.authorizePOST(h.keystoneContext, req(`/oauth/authorize?${query}`, { method: 'POST', form: { intent: 'signin', email: 'cass@example.invalid', password: 'pw' } }));
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('set-cookie'), 'keystonejs-session=sealed; Path=/; HttpOnly; SameSite=Lax');
  const location = response.headers.get('location');
  assert.ok(location.startsWith('/oauth/authorize?') && !location.includes('screen='));
  assert.equal(variables.email, 'cass@example.invalid');
  // Openship accounts are created by an admin: the consent screen never signs people up.
  const signup = await h.routes.authorizePOST(h.keystoneContext, req(`/oauth/authorize?${query}`, { method: 'POST', form: { intent: 'signup', email: 'n@example.invalid', password: 'pw', name: 'N' } }));
  assert.equal(signup.status, 403);
});

test('isSameOrigin: Origin "null" is decided by Sec-Fetch-Site, everything else stays strict', () => {
  const h = harness();
  const { isSameOrigin } = h.load('features/keystone/mcp-oauth/http.ts');
  const issuer = 'https://shop.example';
  const check = headers => isSameOrigin(new Request(`${issuer}/oauth/authorize`, { method: 'POST', headers }), issuer);
  assert.equal(check({ origin: issuer }), true, 'matching Origin');
  assert.equal(check({ origin: 'https://evil.example' }), false, 'foreign Origin');
  assert.equal(check({ origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' }), false, 'foreign Origin is never rescued by Sec-Fetch-Site');
  assert.equal(check({ origin: 'null', 'sec-fetch-site': 'same-origin' }), true, 'Origin null + same-origin');
  assert.equal(check({ origin: 'null', 'sec-fetch-site': 'cross-site' }), false, 'Origin null + cross-site');
  assert.equal(check({ origin: 'null', 'sec-fetch-site': 'same-site' }), false, 'Origin null + same-site');
  assert.equal(check({ origin: 'null' }), false, 'Origin null + no Sec-Fetch-Site');
  assert.equal(check({ 'sec-fetch-site': 'same-origin' }), true, 'no Origin + same-origin');
  assert.equal(check({}), false, 'no Origin and no Sec-Fetch-Site');
});

/* ---- Client ID Metadata Documents ---- */

const CC_ID = 'https://claude.ai/oauth/claude-code-client-metadata';
const CC_DOC = { client_id: CC_ID, client_name: 'Claude Code', client_uri: 'https://claude.ai',
  redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'], grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'], token_endpoint_auth_method: 'none' };
// ChatGPT's published document, as served (prefers private_key_jwt, also offers none).
const GPT_ID = 'https://chatgpt.com/oauth/client.json';
const GPT_DOC = { client_id: GPT_ID, client_uri: 'https://chatgpt.com/', redirect_uris: [CALLBACK], client_name: 'ChatGPT',
  token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
  grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'], response_types: ['code'],
  token_endpoint_auth_signing_alg: 'RS256', jwks_uri: 'https://chatgpt.com/oauth/jwks.json' };

async function cimdConnect(h, clientId, redirectUri, user = 'customer', tokenExtra = {}) {
  const query = authorizeQuery(clientId, { redirect_uri: redirectUri });
  const page = await h.routes.authorizeGET(h.keystoneContext, req(`/oauth/authorize?${query}`, { cookie: user }));
  const text = await page.text();
  assert.equal(page.status, 200, text);
  const ticket = /name="ticket" value="([^"]+)"/.exec(text)[1];
  const decision = await h.routes.authorizePOST(h.keystoneContext, req(`/oauth/authorize?${query}`, { method: 'POST', cookie: user,
    form: { intent: 'approve', ticket, allow_write: '1' } }));
  assert.equal(decision.status, 303);
  const location = new URL(decision.headers.get('location'));
  assert.equal(location.origin + location.pathname, new URL(redirectUri).origin + new URL(redirectUri).pathname);
  const token = await h.routes.tokenPOST(h.keystoneContext, req('/oauth/token', { method: 'POST', form: {
    grant_type: 'authorization_code', client_id: clientId, code: location.searchParams.get('code'), redirect_uri: redirectUri,
    code_verifier: verifier, ...tokenExtra } }));
  return { page: text, token };
}

test('discovery advertises Client ID Metadata Documents and keeps dynamic registration', async () => {
  const { routes } = harness();
  const server = await routes.authorizationServerGET(req('/.well-known/oauth-authorization-server')).json();
  assert.equal(server.client_id_metadata_document_supported, true);
  assert.equal(server.registration_endpoint, `${ORIGIN}/oauth/register`);
  assert.deepEqual(server.token_endpoint_auth_methods_supported, ['none']);
});

test('a URL client_id is fetched, validated and connected; loopback callbacks match on any port', async () => {
  const https = fakeHttps({ [CC_ID]: { body: CC_DOC, headers: { 'cache-control': 'max-age=3600' } }, [GPT_ID]: { body: GPT_DOC } });
  const h = harness({ https });
  const { page, token } = await cimdConnect(h, CC_ID, 'http://localhost:3118/callback');
  assert.match(page, /Claude Code \(claude\.ai\)/, 'the consent screen names the host that vouches for the name');
  assert.equal(token.status, 200);
  const tokens = await token.json();
  assert.equal((await sessionFor(h, tokens.access_token)).itemId, 'customer');
  const app = h.prisma.tables.oAuthApp.find(row => row.clientId === CC_ID);
  assert.equal(app.tokenEndpointAuthMethod, 'none');
  assert.equal(app.metadata.registration, 'client_id_metadata_document');
  // Fetched once, then cached until refreshAfter; the fetch used a public-only DNS lookup.
  assert.equal(https.fetched.length, 1);
  assert.equal(typeof https.fetched[0].options.lookup, 'function');
  await cimdConnect(h, CC_ID, 'http://127.0.0.1:50123/callback');
  assert.equal(https.fetched.length, 1);
  // Refresh and revoke work as for any registered client.
  const refreshed = await h.routes.tokenPOST(h.keystoneContext, req('/oauth/token', { method: 'POST', form: {
    grant_type: 'refresh_token', client_id: CC_ID, refresh_token: tokens.refresh_token } }));
  assert.equal(refreshed.status, 200);
  const connections = await (await h.routes.connectionsGET(h.keystoneContext, req('/oauth/connections', { cookie: 'customer' }))).text();
  assert.match(connections, /Claude Code/);
  // Past refreshAfter the document is fetched again; if its host is down, the last valid copy is kept...
  app.metadata = { ...app.metadata, refreshAfter: new Date(Date.now() - 1000).toISOString() };
  const cached = CC_DOC;
  https.request = fakeHttps({}).request;
  await cimdConnect(h, CC_ID, 'http://localhost:4000/callback');
  // ...but a document that now fails validation turns the client off.
  https.request = fakeHttps({ [CC_ID]: { body: { ...cached, redirect_uris: ['https://elsewhere.example/cb'] } } }).request;
  const changed = await h.routes.authorizeGET(h.keystoneContext, req(`/oauth/authorize?${authorizeQuery(CC_ID, { redirect_uri: 'http://localhost:3118/callback' })}`, { cookie: 'customer' }));
  assert.equal(changed.status, 400);
  https.request = fakeHttps({ [CC_ID]: { body: CC_DOC }, [GPT_ID]: { body: GPT_DOC } }).request;
  // An admin suspending the row turns the URL client off, without refetching.
  app.status = 'suspended';
  const off = await h.routes.authorizeGET(h.keystoneContext, req(`/oauth/authorize?${authorizeQuery(CC_ID, { redirect_uri: 'http://localhost:3118/callback' })}`, { cookie: 'customer' }));
  assert.equal(off.status, 400);
  // ChatGPT's document offers none as well as private_key_jwt: it connects as a public client.
  const gpt = await cimdConnect(h, GPT_ID, CALLBACK);
  assert.equal(gpt.token.status, 200);
  // ...and a public client may not present client authentication.
  const withAssertion = await cimdConnect(h, GPT_ID, CALLBACK, 'customer', {
    client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: 'eyJ.x.y' });
  assert.equal(withAssertion.token.status, 401);
  assert.equal((await withAssertion.token.json()).error, 'invalid_client');
});

test('metadata documents: exact redirect_uris, self-naming, https only, public clients, size and time limits', async () => {
  const id = 'https://client.example/oauth/client.json';
  const doc = { client_id: id, client_name: 'Example', redirect_uris: ['https://client.example/cb', 'http://127.0.0.1:7777/cb'] };
  const cases = [
    ['redirect not listed', { body: doc }, { redirect_uri: 'https://client.example/other' }],
    ['https callback is exact (no prefix match)', { body: doc }, { redirect_uri: 'https://client.example/cb/x' }],
    ['registered loopback port is exact', { body: doc }, { redirect_uri: 'http://127.0.0.1:8888/cb' }],
    ['localhost is not 127.0.0.1', { body: doc }, { redirect_uri: 'http://localhost:7777/cb' }],
    ['client_id mismatch', { body: { ...doc, client_id: 'https://evil.example/c.json' } }, {}],
    ['contains a secret', { body: { ...doc, client_secret: 's' } }, {}],
    ['confidential only', { body: { ...doc, token_endpoint_auth_methods_supported: ['private_key_jwt'], token_endpoint_auth_method: 'none' } }, {}],
    ['singular private_key_jwt only', { body: { ...doc, token_endpoint_auth_method: 'private_key_jwt' } }, {}],
    ['bad redirect', { body: { ...doc, redirect_uris: ['http://evil.example/cb'] } }, {}],
    ['not JSON', { body: '<html>' }, {}],
    ['HTTP 404', { status: 404, body: {} }, {}],
    ['redirect not followed', { status: 302, headers: { location: 'https://evil.example/c.json' }, body: '' }, {}],
    ['over 16 KiB', { body: { ...doc, padding: 'x'.repeat(20000) } }, {}],
  ];
  for (const [label, entry, extra] of cases) {
    const h = harness({ https: fakeHttps({ [id]: entry }) });
    const response = await h.routes.authorizeGET(h.keystoneContext, req(`/oauth/authorize?${authorizeQuery(id, { redirect_uri: 'https://client.example/cb', ...extra })}`, { cookie: 'customer' }));
    assert.equal(response.status, 400, label);
    assert.equal(response.headers.get('location'), null, label);
  }
  // The listed callbacks do work.
  const ok = harness({ https: fakeHttps({ [id]: { body: doc } }) });
  for (const redirect_uri of ['https://client.example/cb', 'http://127.0.0.1:7777/cb']) {
    const r = await ok.routes.authorizeGET(ok.keystoneContext, req(`/oauth/authorize?${authorizeQuery(id, { redirect_uri })}`, { cookie: 'customer' }));
    assert.equal(r.status, 200, redirect_uri);
  }
  // A client_id that is not a valid metadata URL is never fetched.
  const https = fakeHttps({});
  const h = harness({ https });
  for (const bad of ['http://client.example/c.json', 'https://client.example/', 'https://client.example', 'https://u:p@client.example/c.json',
    'https://client.example/c.json#x', 'https://client.example/a/../c.json', 'https://CLIENT.example/c.json']) {
    const r = await h.routes.authorizeGET(h.keystoneContext, req(`/oauth/authorize?${authorizeQuery(bad)}`, { cookie: 'customer' }));
    assert.equal(r.status, 400, bad);
  }
  assert.equal(https.fetched.length, 0);
});

test('metadata fetch: times out, and never reaches private or loopback addresses', async () => {
  const id = 'https://slow.example/c.json';
  const h = harness({ https: fakeHttps({ [id]: 'hang' }) });
  const started = Date.now();
  const r = await h.routes.authorizeGET(h.keystoneContext, req(`/oauth/authorize?${authorizeQuery(id)}`, { cookie: 'customer' }));
  assert.equal(r.status, 400);
  assert.ok(Date.now() - started < 7000, 'gives up after about 5 seconds');
  const { isPublicAddress } = h.load('features/keystone/mcp-oauth/service.ts');
  for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', 'not-an-ip']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ['104.18.32.47', '8.8.8.8', '2606:4700::6810:1', '::ffff:8.8.8.8']) assert.equal(isPublicAddress(address), true, address);
  // Literal private hosts are refused before any connection.
  const https = fakeHttps({});
  const h2 = harness({ https });
  for (const host of ['127.0.0.1', '[::1]', '169.254.169.254']) {
    const r2 = await h2.routes.authorizeGET(h2.keystoneContext, req(`/oauth/authorize?${authorizeQuery(`https://${host}/c.json`)}`, { cookie: 'customer' }));
    assert.equal(r2.status, 400, host);
  }
  assert.equal(https.fetched.length, 0);
});

/* ---- MCP protocol versions ---- */

function mcpPost(body, headers = {}) {
  return new Request(`${ORIGIN}/api/mcp-transport/http`, { method: 'POST',
    headers: { host: 'shop.example', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
const SERVER = { serverInfo: { name: 'test-server', version: '1.0.0' }, capabilities: { tools: { listChanged: true } } };
const META = v => ({ 'io.modelcontextprotocol/protocolVersion': v, 'io.modelcontextprotocol/clientInfo': { name: 't', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {} });

async function serve(h, body, headers) {
  const { serveMcp } = h.load('features/keystone/mcp-oauth/http.ts');
  let handled = 0;
  const response = await serveMcp(mcpPost(body, headers), body, SERVER, async () => {
    handled++;
    if (body.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'listModels' }] } });
    if (body.method === 'tools/call') return Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'ok' }] } });
    return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } });
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null, handled };
}

test('initialize answers with the current revision, and still speaks 2024-11-05 to clients that ask for it', async () => {
  const h = harness();
  const { MCP_PROTOCOL_VERSION } = h.load('features/keystone/mcp-oauth/http.ts');
  assert.equal(MCP_PROTOCOL_VERSION, '2026-07-28');
  const init = v => serve(h, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: v, capabilities: {}, clientInfo: { name: 'c', version: '1' } } });
  const current = await init('2026-07-28');
  assert.equal(current.json.result.protocolVersion, '2026-07-28');
  assert.deepEqual(plain(current.json.result.serverInfo), SERVER.serverInfo);
  for (const v of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) assert.equal((await init(v)).json.result.protocolVersion, v);
  assert.equal((await init('1999-01-01')).json.result.protocolVersion, '2026-07-28', 'unknown versions are offered the current one');
  assert.equal((await init('2024-11-05')).handled, 0, 'answered without touching GraphQL');
  // The 2024-11-05 session continues with no version header and gets plain results.
  assert.equal((await serve(h, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const legacyList = await serve(h, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(legacyList.status, 200);
  assert.equal(legacyList.json.result.tools[0].name, 'listModels');
  assert.equal(legacyList.json.result.resultType, undefined);
  const ping = await serve(h, { jsonrpc: '2.0', id: 3, method: 'ping' });
  assert.deepEqual(plain(ping.json.result), {});
  const legacyUnknown = await serve(h, { jsonrpc: '2.0', id: 4, method: 'nope' }, { 'mcp-protocol-version': '2025-06-18' });
  assert.equal(legacyUnknown.status, 200);
  assert.equal(legacyUnknown.json.error.code, -32601);
});

test('modern clients skip the handshake: per-request _meta, server/discover, version and header errors', async () => {
  const h = harness();
  const hdr = (method, extra = {}) => ({ 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...extra });
  const discover = await serve(h, { jsonrpc: '2.0', id: 'd', method: 'server/discover', params: { _meta: META('2026-07-28') } }, hdr('server/discover'));
  assert.equal(discover.status, 200);
  assert.equal(discover.json.result.resultType, 'complete');
  assert.ok(discover.json.result.supportedVersions.includes('2026-07-28'));
  assert.ok(discover.json.result.supportedVersions.includes('2024-11-05'));
  assert.deepEqual(plain(discover.json.result.capabilities), SERVER.capabilities);
  assert.deepEqual(plain(discover.json.result._meta['io.modelcontextprotocol/serverInfo']), SERVER.serverInfo);
  assert.equal(typeof discover.json.result.ttlMs, 'number');

  // tools/list straight away, no initialize.
  const list = await serve(h, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: META('2026-07-28') } }, hdr('tools/list'));
  assert.equal(list.status, 200);
  assert.equal(list.json.result.resultType, 'complete');
  assert.equal(list.json.result.tools[0].name, 'listModels');
  assert.equal(list.json.result.cacheScope, 'private');
  assert.deepEqual(plain(list.json.result._meta['io.modelcontextprotocol/serverInfo']), SERVER.serverInfo);
  const call = await serve(h, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'listModels', arguments: {}, _meta: META('2026-07-28') } },
    hdr('tools/call', { 'mcp-name': 'listModels' }));
  assert.equal(call.json.result.resultType, 'complete');
  assert.equal(call.json.result.content[0].text, 'ok');
  assert.equal(call.json.result.ttlMs, undefined, 'tool results are not cacheable');
  // A header-only modern request (no _meta) is served as modern too.
  assert.equal((await serve(h, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, hdr('tools/list'))).json.result.resultType, 'complete');

  const unsupported = await serve(h, { jsonrpc: '2.0', id: 4, method: 'tools/list', params: { _meta: META('1900-01-01') } },
    hdr('tools/list', { 'mcp-protocol-version': '1900-01-01' }));
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.json.error.code, -32022);
  assert.equal(unsupported.json.error.data.requested, '1900-01-01');
  assert.ok(unsupported.json.error.data.supported.includes('2026-07-28'));
  assert.equal(unsupported.handled, 0);
  const headerOnly = await serve(h, { jsonrpc: '2.0', id: 5, method: 'tools/list' }, { 'mcp-protocol-version': '2099-01-01' });
  assert.equal(headerOnly.json.error.code, -32022);

  for (const [label, headers, params] of [
    ['version header differs from _meta', hdr('tools/list', { 'mcp-protocol-version': '2025-11-25' }), { _meta: META('2026-07-28') }],
    ['Mcp-Method differs', hdr('tools/call'), { _meta: META('2026-07-28') }],
  ]) {
    const r = await serve(h, { jsonrpc: '2.0', id: 6, method: 'tools/list', params }, headers);
    assert.equal(r.status, 400, label);
    assert.equal(r.json.error.code, -32020, label);
  }
  const nameMismatch = await serve(h, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'listModels', _meta: META('2026-07-28') } },
    hdr('tools/call', { 'mcp-name': 'deleteEverything' }));
  assert.equal(nameMismatch.json.error.code, -32020);
  assert.equal(nameMismatch.handled, 0);

  const unknown = await serve(h, { jsonrpc: '2.0', id: 8, method: 'resources/list', params: { _meta: META('2026-07-28') } }, hdr('resources/list'));
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error.code, -32601);
  assert.equal((await serve(h, [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }])).status, 400, 'batches are not JSON-RPC requests here');
});

test('the MCP route delegates protocol handling to serveMcp after the OAuth gate', () => {
  const route = fs.readFileSync(path.join(root, 'app/api/mcp-transport/[transport]/route.ts'), 'utf8');
  assert.ok(route.indexOf('authorizeMcpRequest(') < route.indexOf('serveMcp('), 'the gate runs first');
  assert.doesNotMatch(route, /protocolVersion: '2024-11-05'/);
});
