// Run: npx tsx --test tests/app-origin.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  appOriginFromContext,
  appOriginFromHeaders,
  configuredAppOrigin,
  internalOriginHeaders,
  loopbackOrigin,
} from "../features/keystone/lib/appOrigin";

const reader = (headers: Record<string, string>) => (name: string) => headers[name];

function withEnv(env: Record<string, string | undefined>, run: () => void) {
  const names = ["APP_URL", "NEXT_PUBLIC_APP_URL", "SESSION_SECRET", "PORT"];
  const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  for (const [name, value] of Object.entries(env)) if (value !== undefined) process.env[name] = value;
  try {
    run();
  } finally {
    for (const name of names) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  }
}

const secret = "a-session-secret-that-is-at-least-32-chars";

test("X-Forwarded-Host and X-Forwarded-Proto never choose the origin", () => {
  withEnv({ SESSION_SECRET: secret }, () => {
    const origin = appOriginFromHeaders(reader({
      host: "openship.example.com",
      "x-forwarded-host": "evil.invalid",
      "x-forwarded-proto": "http",
    }));
    assert.equal(origin, "https://openship.example.com");
    assert.equal(appOriginFromHeaders(reader({ "x-forwarded-host": "evil.invalid" })), null);
  });
});

test("APP_URL wins over every request header; NEXT_PUBLIC_APP_URL is the second choice", () => {
  withEnv({ APP_URL: "https://openship.example.com/some/path", SESSION_SECRET: secret }, () => {
    assert.equal(configuredAppOrigin(), "https://openship.example.com");
    assert.equal(appOriginFromHeaders(reader({ host: "evil.invalid" })), "https://openship.example.com");
    const forged = internalOriginHeaders("https://evil.invalid");
    assert.equal(appOriginFromHeaders(reader({ host: "evil.invalid", ...forged })), "https://openship.example.com");
  });
  withEnv({ NEXT_PUBLIC_APP_URL: "http://localhost:3000" }, () => {
    assert.equal(configuredAppOrigin(), "http://localhost:3000");
  });
  for (const value of ["javascript:alert(1)", "not a url", "ftp://example.com"]) {
    withEnv({ APP_URL: value }, () => assert.equal(configuredAppOrigin(), null));
  }
});

test("Host fallback: https except on localhost, and only a plain host[:port] is accepted", () => {
  withEnv({}, () => {
    assert.equal(appOriginFromHeaders(reader({ host: "Openship.org" })), "https://openship.org");
    assert.equal(appOriginFromHeaders(reader({ host: "localhost:3000" })), "http://localhost:3000");
    assert.equal(appOriginFromHeaders(reader({ host: "127.0.0.1:3000" })), "http://127.0.0.1:3000");
    assert.equal(appOriginFromHeaders(reader({ host: "app.localhost:3000" })), "http://app.localhost:3000");
    for (const host of ["evil.invalid/path", "user@evil.invalid", "a b", "evil.invalid?x", "evil.invalid#x", "", "a,b"]) {
      assert.equal(appOriginFromHeaders(reader({ host })), null, host);
    }
    assert.equal(appOriginFromContext({ req: { headers: { host: "openship.org" } } }), "https://openship.org");
    assert.equal(appOriginFromContext({}), null);
  });
});

test("the loopback origin header is accepted only with this server's signature", () => {
  withEnv({ SESSION_SECRET: secret }, () => {
    const signed = internalOriginHeaders("https://openship.org");
    assert.equal(appOriginFromHeaders(reader({ host: "127.0.0.1:3000", ...signed })), "https://openship.org");

    const [name, value] = Object.entries(signed)[0];
    const signature = value.split(" ")[1];
    for (const forged of ["https://evil.invalid", `https://evil.invalid ${signature}`, `https://evil.invalid ${"0".repeat(64)}`, "https://evil.invalid x"]) {
      assert.equal(appOriginFromHeaders(reader({ host: "127.0.0.1:3000", [name]: forged })), "http://127.0.0.1:3000", forged);
    }
    assert.deepEqual(internalOriginHeaders(null), {});
    assert.deepEqual(internalOriginHeaders(""), {});
  });
  // Signed with another secret
  let foreign: Record<string, string> = {};
  withEnv({ SESSION_SECRET: "another-secret-that-is-at-least-32-chars!" }, () => {
    foreign = internalOriginHeaders("https://evil.invalid");
  });
  withEnv({ SESSION_SECRET: secret }, () => {
    assert.equal(appOriginFromHeaders(reader({ host: "openship.org", ...foreign })), "https://openship.org");
  });
  // Without a secret nothing is signed and nothing is accepted
  withEnv({}, () => {
    assert.deepEqual(internalOriginHeaders("https://openship.org"), {});
  });
});

test("loopback origin comes only from the process port", () => {
  assert.equal(loopbackOrigin("3000"), "http://127.0.0.1:3000");
  for (const port of [undefined, "", "0", "70000", "3000@evil.invalid", "evil.invalid", "30 00"]) {
    withEnv({}, () => assert.equal(loopbackOrigin(port), null, String(port)));
  }
});
