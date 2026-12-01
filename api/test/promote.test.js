import test from "node:test";
import assert from "node:assert/strict";
import { promote } from "../promote.js";

function fixture({ copyStatus = "success", destinationSize = 10, destinationCopyId = "copy-1", conflict = false } = {}) {
  const copies = [];
  const service = {
    accountName: "datasets123",
    async getUserDelegationKey() {
      return {
        signedObjectId: "11111111-1111-1111-1111-111111111111",
        signedTenantId: "22222222-2222-2222-2222-222222222222",
        signedStartsOn: new Date(),
        signedExpiresOn: new Date(Date.now() + 3900000),
        signedService: "b", signedVersion: "2023-11-03", value: Buffer.alloc(32, 1).toString("base64")
      };
    },
    getContainerClient(stage) {
      return {
        getBlobClient(name) {
          return {
            url: `https://datasets123.blob.core.windows.net/${stage}/${encodeURIComponent(name)}`,
            async getProperties() {
              return copies.length
                ? { contentLength: destinationSize, copyId: destinationCopyId }
                : { contentLength: 10, etag: '"original"' };
            },
            async beginCopyFromURL(url, options) {
              copies.push({ stage, name, url, options });
              if (conflict) throw Object.assign(new Error("Destination exists"), { statusCode: 412 });
              return { async pollUntilDone() { return { copyStatus, copyId: "copy-1" }; } };
            }
          };
        }
      };
    }
  };
  return { service, copies };
}

test("promotes both stages with a pinned source, no overwrite, and verified completion", async () => {
  for (const [from, to] of [["internal", "external-preview"], ["external-preview", "public"]]) {
    const f = fixture();
    const result = await promote(f.service, from, "folder/a #?.csv", true);
    assert.deepEqual(result, { from, to, name: "folder/a #?.csv", bytes: 10, copyId: "copy-1" });
    const copy = f.copies[0];
    assert.equal(copy.stage, to);
    assert.equal(copy.name, result.name);
    assert.deepEqual(copy.options.conditions, { ifNoneMatch: "*" });
    assert.deepEqual(copy.options.sourceConditions, { ifMatch: '"original"' });
    assert.equal(new URL(copy.url).searchParams.get("sp"), "r");
    assert.ok(!JSON.stringify(result).includes("sig="));
  }
});

test("refuses invalid transitions, invalid names, and unconfirmed public releases before touching storage", async () => {
  const f = fixture();
  await assert.rejects(promote(f.service, "public", "a", true), /Source stage/);
  await assert.rejects(promote(f.service, "toString", "a", true), /Source stage/);
  await assert.rejects(promote(f.service, "internal", ""), /blob name/);
  await assert.rejects(promote(f.service, "external-preview", "a"), /confirm-public/);
  assert.equal(f.copies.length, 0);
});

test("copy failures, overwrite conflicts, and changed destinations cannot report success", async () => {
  await assert.rejects(promote(fixture({ copyStatus: "failed" }).service, "internal", "a"), /did not succeed/);
  await assert.rejects(promote(fixture({ destinationSize: 9 }).service, "internal", "a"), /verification failed/);
  await assert.rejects(promote(fixture({ destinationCopyId: "other" }).service, "internal", "a"), /verification failed/);
  await assert.rejects(promote(fixture({ conflict: true }).service, "internal", "a"), { statusCode: 412 });
});
