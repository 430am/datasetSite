import { pathToFileURL } from "node:url";
import { AzureCliCredential } from "@azure/identity";
import { BlobServiceClient, BlobSASPermissions, SASProtocol, generateBlobSASQueryParameters } from "@azure/storage-blob";

class PromotionError extends Error {}

export async function promote(service, from, name, confirmPublic = false) {
  const to = from === "internal" ? "external-preview" : from === "external-preview" ? "public" : null;
  if (!to) throw new PromotionError("Source stage must be internal or external-preview.");
  if (typeof name !== "string" || !name.trim() || [...name].length > 1024 || /[\u0000-\u001f\u007f]/u.test(name)) {
    throw new PromotionError("Provide a valid, non-empty blob name (at most 1024 characters, no control characters).");
  }
  if (to === "public" && !confirmPublic) {
    throw new PromotionError("Promotion to public requires --confirm-public. Check licensing and sensitive data first.");
  }
  const source = service.getContainerClient(from).getBlobClient(name);
  const destination = service.getContainerClient(to).getBlobClient(name);
  const properties = await source.getProperties();
  const now = new Date();
  const expiresOn = new Date(now.getTime() + 65 * 60_000);
  const key = await service.getUserDelegationKey(new Date(now.getTime() - 60_000), expiresOn);
  const sas = generateBlobSASQueryParameters({
    containerName: from,
    blobName: name,
    permissions: BlobSASPermissions.parse("r"),
    protocol: SASProtocol.Https,
    startsOn: new Date(now.getTime() - 60_000),
    expiresOn
  }, key, service.accountName).toString();
  const poller = await destination.beginCopyFromURL(`${source.url}?${sas}`, {
    conditions: { ifNoneMatch: "*" },
    sourceConditions: { ifMatch: properties.etag },
    intervalInMs: 2000
  });
  const result = await poller.pollUntilDone();
  if (result.copyStatus !== "success") {
    throw new PromotionError(`Copy did not succeed: ${result.copyStatus}. Inspect the destination before retrying.`);
  }
  const copied = await destination.getProperties();
  if (copied.copyId !== result.copyId || copied.contentLength !== properties.contentLength) {
    throw new PromotionError("Destination changed or size verification failed. Inspect the destination.");
  }
  return { from, to, name, bytes: copied.contentLength, copyId: result.copyId };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [from, name, flag, ...extra] = process.argv.slice(2);
    if (!from || !name || extra.length || (flag !== undefined && flag !== "--confirm-public")) {
      throw new PromotionError("Usage: npm run promote -- <internal|external-preview> <blob-name> [--confirm-public]");
    }
    const account = process.env.DATASET_STORAGE_ACCOUNT;
    if (!/^[a-z0-9]{3,24}$/.test(account ?? "")) throw new PromotionError("Set DATASET_STORAGE_ACCOUNT to a valid account name.");
    const service = new BlobServiceClient(`https://${account}.blob.core.windows.net`, new AzureCliCredential());
    const result = await promote(service, from, name, flag === "--confirm-public");
    console.log(JSON.stringify({ event: "dataset_promoted", time: new Date().toISOString(), ...result }));
  } catch (error) {
    // SDK error messages can include the source SAS URL; never print them.
    console.error(error instanceof PromotionError
      ? error.message
      : `Promotion failed (${error.code ?? error.name}, HTTP ${error.statusCode ?? "unknown"}). Inspect source/destination copy status and RBAC.`);
    process.exitCode = 1;
  }
}
