# Staged dataset sharing

Plain HTML/JavaScript on Azure Static Web Apps (SWA Standard), linked to one
Node.js 22 Azure Function App on a Linux Basic B1 plan. The API uses a system-assigned
managed identity, not a storage key. No frontend build, database, or CI pipeline.

## Architecture and access

- **Existing dataset storage:** three private containers, `internal`,
  `external-preview`, `public`. Infrastructure creates these containers, but does
  not move existing data or change the account's firewall/shared-key settings.
- **SWA:** built-in Microsoft login, including personal Microsoft accounts.
  Readers need a Microsoft identity, not an Azure subscription. An administrator
  invites specific accounts and assigns stage roles.
- **Function App:** lists authorized files and issues HTTPS, blob-scoped, read-only
  user-delegation SAS URLs, valid for 15 minutes. Downloads go directly to Blob Storage.
- **Runtime storage:** a separate, keyless storage account for the Functions host.
  **Application Insights + Log Analytics:** built-in audit/error logging, 30-day retention.

All regional resources use the existing dataset's subscription and region.
Choose a region supporting SWA and Linux App Service (for example `eastus2`).
SWA distributes frontend assets globally; this is not a strict single-region web
hosting/data-residency guarantee. Dataset blobs remain in their storage region.
The B1 plan and SWA Standard incur charges even when idle.

### Tiny access model

| Stage | Required SWA role | Anonymous |
|---|---|---|
| `internal` | `internal_reader` | No |
| `external-preview` | `preview_reader` | No |
| `public` | None | Only with `PUBLIC_ACCESS_ENABLED=true` |

The mapping lives in [api/access.json](api/access.json); user-to-role assignments
live in SWA's built-in role management. Roles are independent: internal users
cannot read previews unless also assigned `preview_reader`. There is no implicit
access for any signed-in user and no automatic Entra group synchronization.
Only invite verified organizational accounts to `internal_reader`.

The public container **stays private**, even when publication is enabled.
Anonymous users then use the public-stage API to obtain short-lived download
links. This avoids account-wide anonymous blob access and accidental container
listing. Do not separately enable anonymous container access.

SAS URLs are bearer credentials: recipients can forward them until expiry.
Removing a role or disabling publication does not invalidate already issued SAS
URLs. Use versioned blob names; do not overwrite a released file.

## Deploy

### 1. Prerequisites and subscription

Use Bash on Linux/macOS, Node.js 22 + npm, `zip`, `curl`, current Azure CLI with
Bicep, and SWA CLI v2 (`npm install --global @azure/static-web-apps-cli@2`).
Your Azure identity needs resource deployment and role-assignment permissions
in the existing dataset resource group (for example, Owner).

The dataset account must use general-purpose v2 with LRS or ZRS redundancy
(not geo-redundancy, to keep data in one region), accessible over its
public HTTPS blob endpoint from the Function App and download clients. A private
endpoint/firewall-only deployment needs additional networking and is out of scope.
Start with non-sensitive test data; creating the three containers sets their
container-level anonymous access to `None`, including if those names already exist.

Run from the repository root, replacing the first three values:

```bash
set -euo pipefail
az login
az account set --subscription "<subscription-id>"
export RG="<existing-dataset-resource-group>"
export DATASET_STORAGE_ACCOUNT="<existing-dataset-account>"
export REGION="$(az storage account show -g "$RG" -n "$DATASET_STORAGE_ACCOUNT" --query location -o tsv)"

for provider in Microsoft.Web Microsoft.Storage Microsoft.Insights Microsoft.OperationalInsights; do
  az provider register --namespace "$provider" --wait
done
npm ci
npm test
npm run check
az bicep build --file infra/main.bicep --stdout > /dev/null
```

If provisioning a new account instead of using an existing one, first create a
StorageV2 account in the chosen region/resource group, then use its name above.
Never enable anonymous access on `internal` or `external-preview`.

### 2. Provision and link the backend

```bash
az deployment group create -g "$RG" -n dataset-site \
  --template-file infra/main.bicep \
  --parameters datasetStorageAccountName="$DATASET_STORAGE_ACCOUNT" location="$REGION"

export FUNCTION_APP="$(az deployment group show -g "$RG" -n dataset-site --query properties.outputs.functionAppName.value -o tsv)"
export FUNCTION_ID="$(az deployment group show -g "$RG" -n dataset-site --query properties.outputs.functionAppId.value -o tsv)"
export SWA="$(az deployment group show -g "$RG" -n dataset-site --query properties.outputs.staticWebAppName.value -o tsv)"
export SITE_URL="$(az deployment group show -g "$RG" -n dataset-site --query properties.outputs.siteUrl.value -o tsv)"

az staticwebapp backends link -g "$RG" -n "$SWA" \
  --backend-resource-id "$FUNCTION_ID" --backend-region "$REGION"

az webapp auth show -g "$RG" -n "$FUNCTION_APP" \
  --query '{enabled:platform.enabled,required:globalValidation.requireAuthentication,unauthenticated:globalValidation.unauthenticatedClientAction,swa:identityProviders.azureStaticWebApps}'
```

**Security gate:** verify platform authentication is enabled, authentication is
required, unauthenticated requests return 401, and the Azure Static Web Apps
provider is enabled and registered to this SWA. Linking installs this provider
and its service-to-service trust. Do not replace it with ordinary end-user Easy
Auth or add alternative backend identity providers. **Do not proceed without it.**
The API trusts SWA's `x-ms-client-principal` header only behind this boundary.
Functions use `authLevel: anonymous` because SWA's gateway and platform
authentication, not function keys, establish backend trust.

Role assignments can take several minutes to propagate. The Function identity
gets Blob Data Reader only on the three dataset containers, Storage Blob
Delegator on the dataset account, Blob Data Owner on its runtime account, and
Monitoring Metrics Publisher on Application Insights. It cannot modify datasets.
No storage keys or connection strings are deployed.

### 3. Deploy code (no CI required)

Package the API and the locked, root-workspace dependencies. This excludes the
workspace symlink and local settings; zip contents must have `host.json` at root:

```bash
npm ci --omit=dev
BUILD_DIR="$(mktemp -d)"
PACKAGE="$BUILD_DIR/api.zip"
(cd api && zip -qr "$PACKAGE" host.json package.json access.json src)
zip -qr "$PACKAGE" node_modules -x 'node_modules/dataset-api' 'node_modules/dataset-api/*'
az functionapp deployment source config-zip -g "$RG" -n "$FUNCTION_APP" --src "$PACKAGE"
rm "$PACKAGE"
rmdir "$BUILD_DIR"

export SWA_CLI_DEPLOYMENT_TOKEN="$(az staticwebapp secrets list -g "$RG" -n "$SWA" --query properties.apiKey -o tsv)"
swa deploy frontend --env production
unset SWA_CLI_DEPLOYMENT_TOKEN
echo "$SITE_URL"
```

Treat the SWA deployment token as a secret; do not echo it or commit it.
SCM/FTP basic publishing credentials are disabled; use a current CLI's Entra
deployment authentication. The Application Insights connection string identifies
the telemetry destination; ingestion uses managed identity.

Repeat step 3 for code changes. Reapply infrastructure with the desired
`publicAccessEnabled` value for infrastructure changes, then **repeat the backend
link command and security checks**: the template intentionally restores a
fail-closed authentication configuration. This can briefly interrupt the API.

### 4. Invite readers

In the SWA resource's **Role management**, create an invitation with provider
**Microsoft Entra ID**, the exact Microsoft account email, the deployed domain,
and `internal_reader` or `preview_reader`. Send the link privately; the recipient
must redeem it while signed into that exact identity. Verify the organizational
identity before granting internal access. Invitations grant no Azure RBAC roles.

CLI equivalent (the provider's API name is `aad`):

```bash
az staticwebapp users invite -g "$RG" -n "$SWA" \
  --authentication-provider aad --user-details "<approved-email>" \
  --roles preview_reader --domain "${SITE_URL#https://}" \
  --invitation-expiration-in-hours 24
```

Manage/remove roles in SWA Role management; ask users to sign out and back in
after changes. Existing login sessions may retain old role claims until refreshed.
Uninvited Microsoft users can sign in but cannot read either private stage.

## Operate

### Load existing data and promote

The administrator running promotion needs **Storage Blob Data Contributor** on
the dataset account (data-plane; subscription Owner alone is insufficient).
An authorized administrator can assign that role once:

```bash
DATASET_ID="$(az storage account show -g "$RG" -n "$DATASET_STORAGE_ACCOUNT" --query id -o tsv)"
az role assignment create --assignee-object-id "<operator-Entra-object-id>" \
  --assignee-principal-type User --role "Storage Blob Data Contributor" --scope "$DATASET_ID"
```

Use `az login` as that operator. If the original dataset is elsewhere in this
account, seed `internal` with Storage Explorer's copy operation using Entra
authentication; verify the destination before deleting anything. For a local file:

```bash
az storage blob upload --account-name "$DATASET_STORAGE_ACCOUNT" --auth-mode login \
  --container-name internal --name "release-1/data.csv" --file ./data.csv --overwrite false

npm run promote -- internal "release-1/data.csv"
npm run promote -- external-preview "release-1/data.csv" --confirm-public
```

Each command copies one exact blob name to the next container, waits for Azure's
copy completion, and verifies copy ID and byte length. It pins the source ETag,
refuses overwrites, preserves the source and its copied blob properties/metadata,
and prints a JSON result without credentials. It does not copy snapshots,
versions, container policies, or blob index tags. Repeat per approved file.
Never promote unreviewed content or sensitive metadata.

The copy source uses a read-only delegation SAS valid for 65 minutes. For very
large copies, check copy progress before this expires; this small command is not
a resumable bulk migration tool. On interruption/failure, inspect the destination:

```bash
az storage blob show --account-name "$DATASET_STORAGE_ACCOUNT" --auth-mode login \
  --container-name external-preview --name "release-1/data.csv" \
  --query '{size:properties.contentLength,copy:properties.copy}'
```

A pending copy can continue after the command exits. Do not immediately rerun or
delete it. Wait/abort the copy deliberately; remove a failed destination only
after inspection, then retry. Existing successful releases require a new blob name.

### Explicitly enable or disable publication

After reviewing every file in `public`, set the Function application setting:

```bash
az functionapp config appsettings set -g "$RG" -n "$FUNCTION_APP" \
  --settings PUBLIC_ACCESS_ENABLED=true
# Disable new anonymous lists/links:
az functionapp config appsettings set -g "$RG" -n "$FUNCTION_APP" \
  --settings PUBLIC_ACCESS_ENABLED=false
```

Run only the desired command. Settings changes restart the API. For subsequent
infrastructure deployments, also pass `publicAccessEnabled=true` if publication
should remain enabled; the default is false. Public blobs are still private at
the storage layer, so an unsigned direct blob URL must fail.

For emergency revocation, disable publication, remove private-stage roles as
appropriate, and revoke the account's user-delegation keys:

```bash
az storage account revoke-delegation-keys -g "$RG" -n "$DATASET_STORAGE_ACCOUNT"
```

This affects **all** user-delegation SAS on that account, including other
applications and in-progress promotions. Already downloaded data cannot be recalled.

### Audit and troubleshoot

In the Function App's Application Insights **Logs**, query:

```kusto
traces
| extend audit = parse_json(message)
| where tostring(audit.event) == "dataset_access"
| project timestamp, userId=tostring(audit.userId), action=tostring(audit.action),
          stage=tostring(audit.stage), file=tostring(audit.file),
          status=toint(audit.status), requestId=tostring(audit.requestId)
| order by timestamp desc
```

Every handled list/download request logs its timestamp, SWA user ID (or
`anonymous`), stage, filename, outcome, and generated correlation ID. SAS tokens
are not logged. Sampling and dependency tracking are disabled to retain these
events and avoid URL telemetry. Access to these logs should be restricted.
Retention is 30 days; this is operational auditing, not an immutable compliance ledger.
Gateway-rejected requests do not reach the handler. A successful download event
means a link was issued, not that a download completed; enable Storage diagnostic
read logs separately if actual blob-read auditing is required.

- **401:** not signed in, expired session, or backend link/authentication problem.
- **403:** missing stage role or public access disabled.
- **404:** missing container/blob.
- **503:** storage/RBAC/network failure. Look up `dataset_error` by request ID,
  inspect host logs, and allow time for role propagation; do not weaken authorization.
- **Startup failure:** invalid environment settings, runtime-storage RBAC, or deployment packaging.
- **SAS returns 403:** check expiry, storage firewall, delegation-key revocation,
  and whether the Function identity still has container read permission.

## Configuration and API reference

| Environment variable | Used by | Value |
|---|---|---|
| `DATASET_STORAGE_ACCOUNT` | API, promotion | Required dataset account name, not a URL |
| `PUBLIC_ACCESS_ENABLED` | API | Exactly `true` or `false`; default `false` |
| `AzureWebJobsStorage__accountName` | Functions host | Runtime account, provisioned by Bicep |
| `AzureWebJobsStorage__credential` | Azure Functions host | `managedidentity`, set by Bicep |
| `APPLICATIONINSIGHTS_CONNECTION_STRING` | Host | Provisioned by Bicep |
| `APPLICATIONINSIGHTS_AUTHENTICATION_STRING` | Host | `Authorization=AAD`, set by Bicep |

Azure uses the Function's system-assigned managed identity. Local SDK calls use
`DefaultAzureCredential`; the admin command deliberately uses `AzureCliCredential`.
No development authorization bypass is implemented.

- `GET /api/files?stage=internal[&cursor=...]` returns
  `{ "files": [{ "name": "...", "size": 123, "lastModified": "..." }], "nextCursor": null }`.
  Pages contain at most 100 files; send a non-null cursor back unchanged.
- `POST /api/download` with JSON `{ "stage": "internal", "name": "folder/file.csv" }`
  returns `{ "url": "https://...?...", "expiresOn": "..." }`. Names are exact,
  case-sensitive blob names, not filesystem paths.
- Errors: `{ "error": "..." }`; unexpected storage errors also include `requestId`.
  All API responses use `Cache-Control: no-store`.

## Validate

```bash
npm ci
npm test
npm run check
az bicep build --file infra/main.bicep --stdout > /dev/null
```

Tests cover authorization isolation, anonymous publication gating, malformed
requests, pagination, SAS permissions/expiry, promotion transitions, copy failure,
and no-overwrite conditions. Storage is mocked; these are not Azure integration tests.

Before sharing the site, run these checks against the actual deployment:

1. **Direct backend:** both an ordinary request and a forged identity request
   below must return **401**. A 200 or an API-level 403 is not acceptable: the
   backend must reject the request before trusting its identity header.

   ```bash
   BACKEND="https://$(az functionapp show -g "$RG" -n "$FUNCTION_APP" --query defaultHostName -o tsv)"
   curl -sS -o /dev/null -w '%{http_code}\n' "$BACKEND/api/files?stage=public"
   FORGED="$(printf '%s' '{"identityProvider":"aad","userId":"fake","userRoles":["authenticated","internal_reader"]}' | base64 | tr -d '\n')"
   curl -sS -o /dev/null -w '%{http_code}\n' \
     -H "x-ms-client-principal: $FORGED" "$BACKEND/api/files?stage=internal"
   ```

2. **Anonymous browser:** private stages give 401; public gives 403 while disabled.
3. **Internal account:** redeem invitation; internal list/download succeeds,
   preview is 403 unless that role is also assigned.
4. **Preview account:** preview list/download succeeds; internal is 403.
   An uninvited signed-in account gets 403 for both.
5. Upload a small test file; promote it through both stages. Verify bytes in the
   downloaded file and that a second promotion fails rather than overwriting.
6. Enable publication. In a signed-out browser, list/download public successfully;
   private stages still fail. A public blob URL without its SAS must fail.
7. Check issued SAS contains `sp=r`, `sr=b`, `spr=https`, and expiry approximately
   15 minutes after issuance. Attempting an upload with it must return 403;
   the download must fail after expiry. Verify an audit row for link issuance.
8. Disable publication; new public requests fail. Existing SAS can work until expiry.

Do not expose a locally run Functions host to the internet: local requests can
forge SWA identity headers. For optional trusted-local debugging, copy
[api/local.settings.example.json](api/local.settings.example.json) to
`api/local.settings.json`, fill account names, grant your local identity runtime
Blob Data Owner plus dataset Blob Data Reader/Delegator, and use Functions Core
Tools v4 from `api`. The deployed SWA + linked backend is the authentication test
environment; unit tests do not prove Azure's gateway configuration.
