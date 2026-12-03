const DAILY_LIMIT = 10;

export async function reserveInvitation(blob, now = new Date()) {
  const date = now.toISOString().slice(0, 10);
  const retryAfter = Math.ceil((Date.parse(date) + 86_400_000 - now.getTime()) / 1000);
  for (let attempt = 0; attempt < 5; attempt++) {
    let properties;
    try {
      properties = await blob.getProperties();
    } catch (error) {
      if (error.code !== "BlobNotFound") throw error;
    }
    const saved = properties?.metadata;
    if (properties && (!properties.etag || !/^\d{4}-\d{2}-\d{2}$/.test(saved?.date) ||
        !/^(?:[1-9]|10)$/.test(saved?.count))) {
      throw new Error("Invalid invitation rate counter.");
    }
    const count = saved?.date === date ? Number(saved.count) : 0;
    if (saved?.date > date || count >= DAILY_LIMIT) return retryAfter;
    try {
      await blob.upload("", 0, {
        metadata: { date, count: String(count + 1) },
        conditions: properties ? { ifMatch: properties.etag } : { ifNoneMatch: "*" }
      });
      return 0;
    } catch (error) {
      if (error.statusCode !== 412 && error.code !== "BlobAlreadyExists") throw error;
    }
  }
  throw new Error("Invitation rate counter is busy.");
}

export function createInvitationLink({ arm, resourceId, domain, credential }) {
  const endpoint = new URL(`${resourceId}/createUserInvitation?api-version=2025-05-01`, arm);
  if (endpoint.origin !== new URL(arm).origin) throw new Error("Invalid SWA resource ID.");

  return async (email, role, requestId) => {
    const abortSignal = AbortSignal.timeout(15_000);
    const token = await credential.getToken(`${new URL(arm).origin}/.default`, { abortSignal });
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal: abortSignal,
      headers: {
        Authorization: `Bearer ${token.token}`,
        "Content-Type": "application/json",
        "x-ms-client-request-id": requestId
      },
      body: JSON.stringify({ properties: {
        domain, provider: "aad", roles: role, userDetails: email, numHoursToExpiration: 24
      } })
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`SWA invitation API returned ${response.status}.`);
    }
    const { properties } = await response.json();
    const link = new URL(properties.invitationUrl);
    if (link.origin !== `https://${domain}` || link.username || link.password ||
        !link.searchParams.get("invite")) {
      throw new Error("SWA returned an invalid invitation link.");
    }
    return link.href;
  };
}

export function createEmailSender(client, senderAddress) {
  return async ({ email, stage, link, requestId }) => {
    const label = stage === "internal" ? "Internal" : "External preview";
    let accepted = false;
    try {
      await client.beginSend({
        senderAddress,
        recipients: { to: [{ address: email }] },
        content: {
          subject: `Dataset access invitation: ${label}`,
          plainText: `You have been invited to the ${label} stage.\n\nOpen this link within 24 hours and sign in with the Microsoft account this email was sent to:\n${link}\n\nDo not forward this invitation.`
        },
        userEngagementTrackingDisabled: true
      }, {
        operationId: requestId,
        abortSignal: AbortSignal.timeout(15_000),
        onResponse: (response) => { accepted ||= response.status === 202; }
      });
    } catch (error) {
      if (accepted) return true;
      if ([400, 401, 403, 404, 422, 429].includes(error.statusCode)) return false;
      throw error;
    }
    if (!accepted) throw new Error("Email acceptance could not be established.");
    return true;
  };
}
