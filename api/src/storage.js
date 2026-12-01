import {
  BlobServiceClient,
  BlobSASPermissions,
  SASProtocol,
  generateBlobSASQueryParameters
} from "@azure/storage-blob";
import { DefaultAzureCredential, ManagedIdentityCredential } from "@azure/identity";

export const SAS_LIFETIME_MS = 15 * 60 * 1000;

export function createReadSas(accountName, stage, name, key, now = new Date()) {
  const expiresOn = new Date(now.getTime() + SAS_LIFETIME_MS);
  const sas = generateBlobSASQueryParameters({
    containerName: stage,
    blobName: name,
    permissions: BlobSASPermissions.parse("r"),
    protocol: SASProtocol.Https,
    startsOn: new Date(now.getTime() - 60_000),
    expiresOn,
    contentDisposition: "attachment",
    contentType: "application/octet-stream"
  }, key, accountName).toString();
  return { sas, expiresOn: expiresOn.toISOString() };
}

export function createStorage(env = process.env) {
  const accountName = env.DATASET_STORAGE_ACCOUNT;
  if (!/^[a-z0-9]{3,24}$/.test(accountName ?? "")) {
    throw new Error("DATASET_STORAGE_ACCOUNT must be a valid Azure Storage account name.");
  }
  const credential = env.WEBSITE_INSTANCE_ID ? new ManagedIdentityCredential() : new DefaultAzureCredential();
  const service = new BlobServiceClient(`https://${accountName}.blob.core.windows.net`, credential);
  return {
    async list(stage, cursor) {
      const pages = service.getContainerClient(stage).listBlobsFlat().byPage({
        continuationToken: cursor || undefined,
        maxPageSize: 100
      });
      const { value } = await pages.next();
      return {
        files: (value?.segment.blobItems ?? []).map((blob) => ({
          name: blob.name,
          size: blob.properties.contentLength,
          lastModified: blob.properties.lastModified?.toISOString()
        })),
        nextCursor: value?.continuationToken || null
      };
    },
    async download(stage, name) {
      const blob = service.getContainerClient(stage).getBlobClient(name);
      await blob.getProperties();
      const now = new Date();
      const key = await service.getUserDelegationKey(
        new Date(now.getTime() - 60_000),
        new Date(now.getTime() + SAS_LIFETIME_MS)
      );
      const { sas, expiresOn } = createReadSas(accountName, stage, name, key, now);
      return { url: `${blob.url}?${sas}`, expiresOn };
    }
  };
}
