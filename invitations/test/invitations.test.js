import assert from "node:assert/strict";
import test from "node:test";
import access from "../../api/access.json" with { type: "json" };
import { createHandlers } from "../src/handlers.js";
import { createEmailSender, createInvitationLink, reserveInvitation } from "../src/services.js";

const tenant = "00000000-0000-0000-0000-000000000001";
const actor = "00000000-0000-0000-0000-000000000002";
const origin = "https://admin.example.test";
const link = "https://site.example.test/?invite=private";
const email = "reviewer@example.test";

function request({ stage = "external-preview", address = email, from = origin, role = "Dataset.Invite",
  tid = tenant, type = "application/json", input = JSON.stringify({ email: address, stage }) } = {}) {
  const principal = {
    auth_typ: "aad",
    claims: [{ typ: "oid", val: actor }, { typ: "tid", val: tid }, { typ: "roles", val: role }]
  };
  return new Request(`${origin}/api/invitations`, {
    method: "POST",
    headers: {
      "x-ms-client-principal": Buffer.from(JSON.stringify(principal)).toString("base64"),
      origin: from,
      "content-type": type
    },
    body: input
  });
}

function fixture({ retryAfter = 0, linkFailure, mailResult = true } = {}) {
  const calls = [];
  const logs = [];
  const context = { log: (event) => logs.push(JSON.parse(event)) };
  const handlers = createHandlers({
    tenant, origin,
    reserve: async () => { calls.push(["reserve"]); return retryAfter; },
    createLink: async (...args) => {
      calls.push(["link", ...args]);
      if (linkFailure) throw new Error(link);
      return link;
    },
    sendEmail: async (message) => {
      calls.push(["mail", message]);
      if (mailResult === "unknown") throw new Error(link);
      return mailResult;
    }
  });
  return { send: (req) => handlers.invite(req, context), calls, logs };
}

test("only the correct tenant and role, origin, JSON, one email and a reader stage reach Azure", async () => {
  for (const [options, status] of [
    [{ role: "preview_reader" }, 403], [{ tid: actor }, 403],
    [{ from: "https://other.example.test" }, 403], [{ type: "text/plain" }, 403],
    [{ address: `${email},other@example.test` }, 400], [{ stage: "public" }, 400],
    [{ stage: "constructor" }, 400], [{ input: JSON.stringify({ email, stage: "internal", role: "admin" }) }, 400],
    [{ input: "{" }, 400], [{ input: " ".repeat(4097) }, 413]
  ]) {
    const f = fixture();
    assert.equal((await f.send(request(options))).status, status);
    assert.deepEqual(f.calls, []);
  }
});

test("both reader stages send one message and keep the link and recipient out of responses and audit logs", async () => {
  for (const stage of ["internal", "external-preview"]) {
    const f = fixture();
    const response = await f.send(request({ stage }));
    assert.equal(response.status, 202);
    const { requestId } = response.jsonBody;
    assert.deepEqual(f.calls, [["reserve"], ["link", email, access[stage][0], requestId],
      ["mail", { email, stage, link, requestId }]]);
    assert.deepEqual(f.logs[0], { event: "dataset_invitation", requestId, actor, stage, status: 202, outcome: "email_accepted" });
    const visible = JSON.stringify({ response, logs: f.logs });
    assert.ok(!visible.includes(link) && !visible.includes(email));
  }
});

test("limit exhaustion and partial failures never report success or retry the email", async () => {
  for (const [options, status, outcome, calls] of [
    [{ retryAfter: 15 }, 429, "rate_limited", ["reserve"]],
    [{ linkFailure: true }, 502, "link_failed", ["reserve", "link"]],
    [{ mailResult: false }, 502, "email_rejected", ["reserve", "link", "mail"]],
    [{ mailResult: "unknown" }, 502, "email_unknown", ["reserve", "link", "mail"]]
  ]) {
    const f = fixture(options);
    const response = await f.send(request());
    assert.equal(response.status, status);
    assert.equal(f.logs[0].outcome, outcome);
    assert.deepEqual(f.calls.map(([action]) => action), calls);
    assert.ok(!JSON.stringify({ response, logs: f.logs }).includes(link));
    if (status === 429) assert.equal(response.headers["Retry-After"], "15");
  }
});

test("counter uses conditional writes, retries concurrent updates and resets only on a new UTC day", async () => {
  let properties;
  const blob = {
    async getProperties() {
      if (!properties) throw Object.assign(new Error(), { code: "BlobNotFound" });
      return properties;
    },
    async upload(_body, _size, { conditions, metadata }) {
      if (properties ? conditions.ifMatch !== properties.etag : conditions.ifNoneMatch !== "*") {
        throw Object.assign(new Error(), { statusCode: 412 });
      }
      properties = { metadata, etag: String(Number(properties?.etag ?? 0) + 1) };
    }
  };
  const beforeMidnight = new Date("2026-01-01T23:59:58Z");
  assert.deepEqual(await Promise.all([reserveInvitation(blob, beforeMidnight), reserveInvitation(blob, beforeMidnight)]), [0, 0]);
  for (let n = 2; n < 10; n++) assert.equal(await reserveInvitation(blob, beforeMidnight), 0);
  assert.equal(await reserveInvitation(blob, beforeMidnight), 2);
  assert.equal(await reserveInvitation(blob, new Date("2026-01-02T00:00:00Z")), 0);
  assert.deepEqual(properties.metadata, { count: "1", date: "2026-01-02" });
});

test("ARM receives the fixed provider, mapped role and expiry; only links on the deployed host are accepted", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url.pathname, "/subscriptions/test/createUserInvitation");
    assert.equal(options.redirect, "error");
    assert.deepEqual(JSON.parse(options.body), {
      properties: { domain: "site.example.test", provider: "aad", roles: "preview_reader",
        userDetails: email, numHoursToExpiration: 24 }
    });
    return Response.json({ properties: { invitationUrl: link } });
  });
  const createLink = createInvitationLink({
    arm: "https://arm.example.test", resourceId: "/subscriptions/test", domain: "site.example.test",
    credential: { getToken: async () => ({ token: "fake" }) }
  });
  assert.equal(await createLink(email, "preview_reader", actor), link);
  fetch.mock.mockImplementation(async () =>
    Response.json({ properties: { invitationUrl: "https://other.example.test/?invite=private" } }));
  await assert.rejects(createLink(email, "preview_reader", actor), /invalid invitation link/);
});

test("mailer sends one plain-text invitation, disables tracking, and requires provider acceptance", async () => {
  const client = {
    async beginSend(message, options) {
      assert.deepEqual(message.recipients.to, [{ address: email }]);
      assert.ok(message.content.plainText.includes(link));
      assert.equal(message.userEngagementTrackingDisabled, true);
      assert.equal(options.operationId, actor);
      options.onResponse({ status: 202 });
    }
  };
  const data = { email, stage: "external-preview", link, requestId: actor };
  assert.equal(await createEmailSender(client, "noreply@example.test")(data), true);
  await assert.rejects(createEmailSender({ beginSend: async () => {} }, email)(data), /could not be established/);
});
