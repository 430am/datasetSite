import test from "node:test";
import assert from "node:assert/strict";
import { createHandlers } from "../src/handlers.js";
import { createReadSas, createStorage } from "../src/storage.js";

const key = {
  signedObjectId: "11111111-1111-1111-1111-111111111111",
  signedTenantId: "22222222-2222-2222-2222-222222222222",
  signedStartsOn: new Date("2026-01-01T00:00:00Z"),
  signedExpiresOn: new Date("2026-01-02T00:00:00Z"),
  signedService: "b",
  signedVersion: "2023-11-03",
  value: Buffer.alloc(32, 1).toString("base64")
};

function fixture(publicEnabled = false) {
  const calls = [];
  const logs = [];
  const errors = [];
  const storage = {
    async list(...args) {
      calls.push(["list", ...args]);
      return { files: [{ name: "folder/data.csv", size: 12 }], nextCursor: "next" };
    },
    async download(...args) {
      calls.push(["download", ...args]);
      return { url: "https://example.blob.core.windows.net/internal/data.csv?secret", expiresOn: "later" };
    }
  };
  const context = { log: (event) => logs.push(JSON.parse(event)), error: (event) => errors.push(JSON.parse(event)) };
  return { storage, calls, logs, errors, context, handlers: createHandlers({ storage, publicEnabled }) };
}

function request({ stage = "internal", roles, name, cursor, principal, malformed = false } = {}) {
  const headers = new Headers();
  if (roles) {
    headers.set("x-ms-client-principal", Buffer.from(JSON.stringify({
      identityProvider: "aad", userId: "user-123", userRoles: ["authenticated", ...roles]
    })).toString("base64"));
  }
  if (principal !== undefined) headers.set("x-ms-client-principal", principal);
  const query = new URLSearchParams({ stage });
  if (cursor) query.set("cursor", cursor);
  return {
    headers,
    url: `https://site.test/api/files?${query}`,
    async json() {
      if (malformed) throw new SyntaxError("Bad JSON");
      return { stage, name };
    }
  };
}

for (const [roles, stage, expected] of [
  [undefined, "internal", 401],
  [undefined, "external-preview", 401],
  [["internal_reader"], "internal", 200],
  [["internal_reader"], "external-preview", 403],
  [["preview_reader"], "external-preview", 200],
  [["preview_reader"], "internal", 403],
  [[], "internal", 403],
  [["internal_reader", "preview_reader"], "external-preview", 200],
  [["internal_reader"], "../internal", 400],
  [["internal_reader"], "toString", 400]
]) {
  test(`list and download: ${roles ?? "anonymous"} accessing ${stage} => ${expected}`, async () => {
    for (const action of ["list", "download"]) {
      const f = fixture();
      const response = await f.handlers[action](request({ roles, stage, name: "folder/data.csv" }), f.context);
      assert.equal(response.status ?? 200, expected);
      assert.equal(f.calls.length, expected === 200 ? 1 : 0);
      assert.equal(response.headers["Cache-Control"], "no-store");
      assert.equal(f.logs[0].status, expected);
      assert.equal(f.logs[0].userId, roles ? "user-123" : "anonymous");
      assert.ok(f.logs[0].time);
      assert.ok(!JSON.stringify(f.logs).includes("?secret"));
    }
  });
}

test("public is anonymous only when explicitly enabled", async () => {
  for (const enabled of [false, true]) {
    for (const action of ["list", "download"]) {
      const f = fixture(enabled);
      const response = await f.handlers[action](request({ stage: "public", name: "data.csv" }), f.context);
      assert.equal(response.status ?? 200, enabled ? 200 : 403);
      assert.equal(f.calls.length, enabled ? 1 : 0);
    }
  }
});

test("pagination and exact blob names reach storage unchanged", async () => {
  const f = fixture();
  const list = await f.handlers.list(request({ roles: ["internal_reader"], cursor: "opaque-token" }), f.context);
  assert.equal(list.jsonBody.nextCursor, "next");
  assert.deepEqual(f.calls[0], ["list", "internal", "opaque-token"]);
  const name = "folder/a #?%+.csv";
  await f.handlers.download(request({ roles: ["internal_reader"], name }), f.context);
  assert.deepEqual(f.calls[1], ["download", "internal", name]);
});

test("malformed identities and non-Microsoft identities fail closed", async () => {
  for (const principal of [
    "not-json",
    Buffer.from(JSON.stringify({ userId: "u", identityProvider: "aad", userRoles: "internal_reader" })).toString("base64"),
    Buffer.from(JSON.stringify({ userId: "u", identityProvider: "github", userRoles: ["authenticated", "internal_reader"] })).toString("base64")
  ]) {
    const f = fixture();
    const response = await f.handlers.list(request({ principal }), f.context);
    assert.equal(response.status, 401);
    assert.equal(f.calls.length, 0);
  }
});

test("invalid download names and malformed JSON return 400", async () => {
  for (const name of [undefined, "", " ", "a\nb", "x".repeat(1025), 42]) {
    const f = fixture();
    const response = await f.handlers.download(request({ roles: ["internal_reader"], name }), f.context);
    assert.equal(response.status, 400);
    assert.equal(f.calls.length, 0);
  }
  const f = fixture();
  assert.equal((await f.handlers.download(request({ malformed: true }), f.context)).status, 400);
});

test("storage errors are explicit, audited, and do not leak SDK details", async () => {
  for (const [statusCode, expected] of [[404, 404], [403, 503], [500, 503]]) {
    const f = fixture();
    f.storage.download = async () => { throw Object.assign(new Error("secret SAS and account details"), { statusCode }); };
    const response = await f.handlers.download(request({ roles: ["internal_reader"], name: "a" }), f.context);
    assert.equal(response.status, expected);
    assert.equal(f.logs[0].status, expected);
    assert.ok(!JSON.stringify(response).includes("secret"));
    assert.ok(!JSON.stringify(f.errors).includes("secret"));
  }
});

test("generated SAS is blob-scoped, HTTPS, read-only, and expires in exactly 15 minutes", () => {
  const now = new Date("2026-01-01T12:00:00Z");
  const { sas, expiresOn } = createReadSas("datasets123", "external-preview", "folder/file.csv", key, now);
  const query = new URLSearchParams(sas);
  assert.equal(query.get("sp"), "r");
  assert.equal(query.get("sr"), "b");
  assert.equal(query.get("spr"), "https");
  assert.equal(query.get("rscd"), "attachment");
  assert.equal(query.get("rsct"), "application/octet-stream");
  assert.equal(new Date(query.get("se")) - now, 15 * 60_000);
  assert.equal(now - new Date(query.get("st")), 60_000);
  assert.equal(expiresOn, "2026-01-01T12:15:00.000Z");
  assert.notEqual(sas, createReadSas("datasets123", "internal", "folder/file.csv", key, now).sas);
  assert.notEqual(sas, createReadSas("datasets123", "external-preview", "other.csv", key, now).sas);
});

test("missing or URL-shaped storage configuration fails at startup", () => {
  assert.throws(() => createStorage({}), /DATASET_STORAGE_ACCOUNT/);
  assert.throws(() => createStorage({ DATASET_STORAGE_ACCOUNT: "https://untrusted.test" }), /DATASET_STORAGE_ACCOUNT/);
});
