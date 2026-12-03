# Staged dataset sharing

Plain HTML/JavaScript on Azure Static Web Apps (SWA Standard), linked to one
Node.js 22 Azure Function App on a Linux Basic B1 plan. The API uses a system-assigned
managed identity, not a storage key. No frontend build, database, or CI pipeline.
An optional, separate admin Function App can [email reader invitations](#optional-email-invitations).

Start with [Deploy](#deploy) for setup, [Operate](#operate) for releases and
troubleshooting, and [Validate](#validate) before sharing the site. See the
[backlog](BACKLOG.md) for known gaps and planned work.

| Path | Purpose |
|---|---|
| [frontend/](frontend/) | Static page, styles, browser code, and SWA route configuration |
| [api/](api/) | Functions HTTP handlers, Blob Storage integration, and tests |
| [api/promote.js](api/promote.js) | Operator-only command for copying a blob to the next release stage |
| [invitations/](invitations/) | Optional Entra-protected invitation form and email handler |
| [infra/main.bicep](infra/main.bicep) | Azure resources and managed-identity role assignments |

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

The existing dataset account must be StorageV2 with LRS or ZRS redundancy to
keep data in one region. Confirm the subscription has capacity for one Linux B1
App Service instance in that region. Resource-provider registration may need a
subscription administrator even if you have Owner on the resource group.

Check the approved network paths before deploying. A managed identity or a SAS
authorizes an operation but does not bypass a storage firewall or perimeter.

| From | To | Why |
|---|---|---|
| Function App | Runtime storage | Functions host storage and keys |
| Function App | Dataset blob endpoint | List files and obtain user-delegation keys |
| Reader's browser | Dataset blob endpoint | Download directly with a SAS; SWA does not proxy file bytes |
| Operator's machine | Dataset blob endpoint | Upload files and request promotion |

The template does not configure VNet integration, private endpoints, private
DNS, or network security perimeter rules. If policy disables an endpoint or
limits it to selected networks, confirm reachability from the relevant clients.
In particular, connecting the Function to private storage does not make that
storage reachable from an external reader's browser. Do not relax network policy
or enable anonymous blob access to make a smoke test pass.

Start with non-sensitive test data. Bicep sets anonymous access to `None` on
the three stage containers, including if they already exist.

Run from the repository root, replacing the subscription, resource group, and
storage account placeholders:

```bash
set -euo pipefail
az login
az account set --subscription "<subscription-id>"
export RG="<existing-dataset-resource-group>"
export DATASET_STORAGE_ACCOUNT="<existing-dataset-account>"
REGION="$(az storage account show -g "$RG" -n "$DATASET_STORAGE_ACCOUNT" --query location -o tsv)"

az storage account show -g "$RG" -n "$DATASET_STORAGE_ACCOUNT" \
  --query '{kind:kind,sku:sku.name,region:location,network:publicNetworkAccess,firewall:networkRuleSet.defaultAction}'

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

Validate before creating resources. If Azure reports `InternalSubscriptionIsOverQuotaForSku`
with a B1 limit of zero, resolve the regional quota with a subscription
administrator before retrying. Do not move only part of the stack to work around it.

```bash
az deployment group validate -g "$RG" --template-file infra/main.bicep \
  --parameters datasetStorageAccountName="$DATASET_STORAGE_ACCOUNT" location="$REGION" -o none
az deployment group create -g "$RG" -n dataset-site \
  --template-file infra/main.bicep \
  --parameters datasetStorageAccountName="$DATASET_STORAGE_ACCOUNT" location="$REGION"

FUNCTION_APP="$(az deployment group show -g "$RG" -n dataset-site --query properties.outputs.functionAppName.value -o tsv)"
FUNCTION_ID="$(az deployment group show -g "$RG" -n dataset-site --query properties.outputs.functionAppId.value -o tsv)"
SWA="$(az deployment group show -g "$RG" -n dataset-site --query properties.outputs.staticWebAppName.value -o tsv)"
SITE_URL="$(az deployment group show -g "$RG" -n dataset-site --query properties.outputs.siteUrl.value -o tsv)"
RUNTIME_STORAGE_ACCOUNT="$(az deployment group show -g "$RG" -n dataset-site --query properties.outputs.runtimeStorageAccountName.value -o tsv)"

az staticwebapp backends link -g "$RG" -n "$SWA" \
  --backend-resource-id "$FUNCTION_ID" --backend-region "$REGION"

az staticwebapp backends show -g "$RG" -n "$SWA" \
  --query '[].{backend:backendResourceId,region:region,state:provisioningState}'
az rest --method get \
  --url "https://management.azure.com$FUNCTION_ID/config/authsettingsV2/list?api-version=2023-12-01" \
  --query 'properties.{enabled:platform.enabled,required:globalValidation.requireAuthentication,swaEnabled:identityProviders.azureStaticWebApps.enabled,swaHost:identityProviders.azureStaticWebApps.registration.clientId}'
```

**Security gate:** the production link must show `$FUNCTION_ID`, `$REGION`, and
`Succeeded`. In Auth V2, all three booleans must be true, and `swaHost` must match
`${SITE_URL#https://}`. Linking installs this service-to-service provider.
Do not replace it with ordinary end-user Easy Auth or add alternative backend
identity providers. **Do not proceed without it.** After deployment, verify
direct requests fail with HTTP 401 using the [release checks](#validate).
The API trusts SWA's `x-ms-client-principal` header only behind this boundary.
Functions use `authLevel: anonymous` because SWA's gateway and platform
authentication, not function keys, establish backend trust.

Role assignments can take several minutes to propagate. The Function identity
gets Blob Data Reader only on the three dataset containers, Storage Blob
Delegator on the dataset account, Blob Data Owner on its runtime account, and
Monitoring Metrics Publisher on Application Insights. It cannot modify datasets.
No storage keys or storage connection strings are deployed.

### 3. Deploy code (no CI required)

Package the API and the locked, root-workspace dependencies. This excludes the
workspace symlink and local settings; zip contents must have `host.json` at root:

```bash
npm ci --omit=dev --workspace api
BUILD_DIR="$(mktemp -d)"
PACKAGE="$BUILD_DIR/api.zip"
(cd api && zip -qr "$PACKAGE" host.json package.json access.json src)
zip -qr "$PACKAGE" node_modules -x 'node_modules/dataset-api' 'node_modules/dataset-api/*'
az functionapp deployment source config-zip -g "$RG" -n "$FUNCTION_APP" --src "$PACKAGE"
rm "$PACKAGE"
rmdir "$BUILD_DIR"

(
  set -e
  set +x
  SWA_CLI_DEPLOYMENT_TOKEN="$(az staticwebapp secrets list -g "$RG" -n "$SWA" --query properties.apiKey -o tsv)"
  if [ -z "$SWA_CLI_DEPLOYMENT_TOKEN" ]; then
    echo "No SWA deployment token was returned for $SWA." >&2
    exit 1
  fi
  export SWA_CLI_DEPLOYMENT_TOKEN
  swa deploy frontend --env production
)
echo "$SITE_URL"
```

The subshell keeps the SWA deployment token out of the parent shell. Treat it
as a secret; do not echo it, record it in logs, or commit it.
SCM/FTP basic publishing credentials are disabled; use a current CLI's Entra
deployment authentication. The Application Insights connection string identifies
the telemetry destination; ingestion uses managed identity.

If ZIP deployment times out after `Waiting SCM site to be updated with the latest
app settings`, the CLI has not uploaded the package yet. It first sets
`SCM_DO_BUILD_DURING_DEPLOYMENT=false`, then checks SCM's `/api/settings` with a
hard-coded 30-second timeout; `--timeout` does not extend that check. The template
sets remote build to false up front because dependencies are already packaged.
For an app provisioned before that setting was added, confirm the failed command
saved it, then retry using the same ZIP:

```bash
az functionapp config appsettings list -g "$RG" -n "$FUNCTION_APP" \
  --query "[?name=='SCM_DO_BUILD_DURING_DEPLOYMENT'].value" -o tsv
# If the value is false, the retry skips the settings update and its SCM check.
az functionapp deployment source config-zip -g "$RG" -n "$FUNCTION_APP" --src "$PACKAGE"
```

If it still fails, check the app's state and connectivity to its SCM hostname.
An unauthenticated HTTP 401 from SCM is expected and confirms connectivity, not
deployment health. Keep basic publishing credentials disabled. The Node.js
end-of-life warning is separate from this timeout.

Repeat step 3 for code changes. Reapply infrastructure with the desired
`publicAccessEnabled` value for infrastructure changes, then **repeat the backend
link command and security checks**: the template intentionally restores a
fail-closed authentication configuration. This can briefly interrupt the API. A
link record alone does not prove that the Auth V2 provider is configured correctly.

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

### Optional email invitations

The invitation app is an Azure Commercial add-on. It reuses the Linux plan and
Application Insights component, but has its own Function App, runtime storage,
and identity. It is not linked as the SWA backend and cannot read dataset blobs.
The Azure portal invitation flow above still works.

1. In the subscription's Entra tenant, choose a **verified custom DNS domain**
   you manage. In [Email Communication Services](https://learn.microsoft.com/en-us/azure/communication-services/quickstarts/email/add-custom-verified-domains),
   verify that same domain separately, complete SPF/DKIM setup, and
   [link it to a dedicated ACS resource](https://learn.microsoft.com/en-us/azure/communication-services/quickstarts/email/connect-email-communication-resource)
   in the dataset resource group. Note its MailFrom address. An Entra default
   `onmicrosoft.com` domain is not a substitute for a domain whose DNS you
   control. Enable ACS email operational logs before testing delivery. The
   deployment identity needs permission to create custom RBAC roles and scoped
   assignments. The service uses the documented ACS read/write actions on that
   dedicated ACS resource only; do not reuse it for unrelated mail.
2. Register a **single-tenant** Entra application in the subscription's tenant.
   Define an app role with value `Dataset.Invite` and allowed member type
   **Users/Groups**, not Applications. In its Enterprise application, set
   **Assignment required** to **Yes**, explicitly assign approved staff to
   `Dataset.Invite`, and apply your administrator MFA policy. This is separate
   from the SWA reader roles.
3. From the repository root, with the Azure Commercial subscription selected,
   substitute these values and deploy the add-on. Set `PLAN` to the existing
   Linux plan name and `SENDER_LOCAL_PART` to the exact MailFrom local part.

   ```bash
   RG="<dataset-resource-group>"
   PLAN="<existing-linux-plan>"
   SWA="<existing-static-web-app>"
   INSIGHTS="<existing-application-insights>"
   ACS="<dedicated-communication-services-resource>"
   SENDER_DOMAIN="<verified-custom-domain>"
   SENDER_LOCAL_PART="DoNotReply"
   ADMIN_CLIENT_ID="<entra-application-client-id>"
   REGION="$(az appservice plan show -g "$RG" -n "$PLAN" --query location -o tsv)"

   az deployment group create -g "$RG" -n dataset-invitations \
     --template-file infra/invitations.bicep \
     --parameters location="$REGION" planName="$PLAN" staticWebAppName="$SWA" \
     applicationInsightsName="$INSIGHTS" communicationServiceName="$ACS" \
     senderDomain="$SENDER_DOMAIN" senderLocalPart="$SENDER_LOCAL_PART" \
     adminClientId="$ADMIN_CLIENT_ID"

   ADMIN_APP="$(az deployment group show -g "$RG" -n dataset-invitations --query properties.outputs.functionName.value -o tsv)"
   ADMIN_ORIGIN="$(az deployment group show -g "$RG" -n dataset-invitations --query properties.outputs.adminOrigin.value -o tsv)"
   ADMIN_IDENTITY="$(az deployment group show -g "$RG" -n dataset-invitations --query properties.outputs.identityResourceId.value -o tsv)"
   ```

4. On the Entra app registration, add the **Web** redirect URI
   `$ADMIN_ORIGIN/.auth/login/aad/callback`. Add a [managed identity federated credential](https://learn.microsoft.com/en-us/azure/app-service/configure-authentication-provider-aad#use-a-managed-identity-instead-of-a-secret)
   for the user-assigned managed identity at `$ADMIN_IDENTITY` (the template
   configures Easy Auth to use it). Do not enable implicit grant or create a
   client secret. Confirm approved connectivity from the Function App to its
   runtime storage, Azure Resource Manager, and ACS. As with the reader app,
   the template does not configure VNet integration or private endpoints.
5. Before deploying code, verify that App Service Authentication requires
   authentication and only the single-tenant Microsoft provider is configured.
   Do not disable Easy Auth: it validates the identity and supplies the trusted
   claims used to check the app role.

   ```bash
   npm ci --omit=dev --workspace invitations
   BUILD_DIR="$(mktemp -d)"
   PACKAGE="$BUILD_DIR/invitations.zip"
   (cd invitations && zip -qr "$PACKAGE" host.json package.json src)
   zip -qr "$PACKAGE" node_modules -x 'node_modules/dataset-invitations' 'node_modules/dataset-invitations/*'
   az functionapp deployment source config-zip -g "$RG" -n "$ADMIN_APP" --src "$PACKAGE"
   rm "$PACKAGE"
   rmdir "$BUILD_DIR"
   printf '%s\n' "$ADMIN_ORIGIN/.auth/login/aad?post_login_redirect_uri=/api/invitations"
   ```

Open the printed sign-in URL, enter the intended recipient's Microsoft account,
and select **Internal** or **External preview**. Verify the recipient's
organizational identity before sending an Internal invitation. A `202` means
ACS accepted the message for processing, not that it arrived. Send attempts
(including upstream failures) share a cap of 10 per UTC day. Invitations are
valid for redemption for 24 hours; accepted roles do not expire automatically.
Revoke reader access in SWA Role Management. The SWA limit of 25 users with
invitation-based custom roles still applies.

The form submits same-origin `POST /api/invitations` with JSON such as
`{"email":"reader@example.com","stage":"external-preview"}`. The response includes
a message and request ID, not the link. Look up the `dataset_invitation` event
in restricted Application Insights logs; it does not contain email addresses
or links. For an unknown send outcome, use the request ID (also the ACS
operation ID) to check [ACS send status](https://learn.microsoft.com/en-us/rest/api/communication/email/email/get-send-result)
before resending.

Before granting production access, verify on a test deployment: signed-out
requests get `401`; an authenticated user without `Dataset.Invite` cannot use the
handler; a test recipient receives the message and gets only the selected reader
role after redemption; the wrong Microsoft account cannot redeem it. Verify the
same checks after changing Entra or Function authentication settings.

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

Use `az login` as that operator, select the deployment subscription, and export
`DATASET_STORAGE_ACCOUNT`. Run `npm ci` and `npm run promote` from the repository
root, where the workspace `package.json` lives. An npm `ENOENT` for `package.json`
means npm did not reach the promotion tool; change to the repository root rather
than creating a manifest in the data directory.

If the original dataset is elsewhere in this account, seed `internal` with
Storage Explorer's copy operation using Entra authentication; verify the
destination before deleting anything. For a local file (adjust `--file` to point
to the source on disk):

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
  --settings PUBLIC_ACCESS_ENABLED=true -o none
# Disable new anonymous lists/links:
az functionapp config appsettings set -g "$RG" -n "$FUNCTION_APP" \
  --settings PUBLIC_ACCESS_ENABLED=false -o none
```

Run only the desired command. Settings changes restart the API. For subsequent
infrastructure deployments, also pass `publicAccessEnabled=true` if publication
should remain enabled; the default is false. Public blobs are still private at
the storage layer, so an unsigned direct blob URL must fail.

If the Functions worker logs `PUBLIC_ACCESS_ENABLED must be true or false`,
correct the live setting using the appropriate lowercase command above. Older
templates could write `True` or `False`, preventing any API routes from loading.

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

- **Azure “new site” page:** verify the URL is `$SITE_URL` and deploy the
  `frontend` folder to that SWA's production environment. An API ZIP deploy does
  not publish the frontend.
- **401:** if the response contains the API's sign-in error, sign in again.
  If a valid signed-in session still fails at the gateway, verify the production
  link and backend Auth V2 settings. Direct backend requests should return 401.
- **403:** missing stage role or public access disabled.
- **404 with `File or container not found.`:** the handler reached storage;
  verify the selected stage and exact, case-sensitive blob name.
- **404 with an empty body or `Request failed (404).`:** check whether `files`
  and `download` are registered and whether SWA points to that Function App.
  A successful ZIP deployment does not prove the worker loaded the routes.
- **503:** storage/RBAC/network failure. Look up `dataset_error` by request ID,
  inspect host logs, and allow time for role propagation; do not weaken authorization.
- **`Unable to access AzureWebJobsStorage` / `AuthorizationFailure`:** check
  runtime storage network access and DNS from the Function App, then confirm
  `Storage Blob Data Owner` on that account. The role alone does not fix a
  blocked network path. The host can report unhealthy even when the routes
  return responses, so verify this separately.
- **Other startup failure:** check `PUBLIC_ACCESS_ENABLED`, `DATASET_STORAGE_ACCOUNT`,
  worker logs, and the ZIP's root layout and installed dependencies.
- **SAS returns 403:** check expiry, storage firewall, delegation-key revocation,
  and whether the Function identity still has container read permission.

Useful read-only checks:

```bash
az functionapp function list -g "$RG" -n "$FUNCTION_APP" --query '[].name'
az webapp log deployment list -g "$RG" -n "$FUNCTION_APP" \
  --query '[].{id:id,status:status,complete:complete}'
az storage account show -g "$RG" -n "$RUNTIME_STORAGE_ACCOUNT" \
  --query '{network:publicNetworkAccess,firewall:networkRuleSet.defaultAction,privateEndpoints:privateEndpointConnections[].id}'
```

In the Function App's Application Insights **Logs**, check for recent host
errors after a restart. In the Log Analytics workspace, use `AppTraces`,
`TimeGenerated`, and `Message` in place of `traces`, `timestamp`, and `message`.

```kusto
traces
| where timestamp > ago(30m)
| where message contains "Unable to access AzureWebJobsStorage"
    or message contains "Worker was unable to load entry point"
| project timestamp, message
| order by timestamp desc
```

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
and no-overwrite conditions. Storage operations are mocked; these are not Azure
integration tests. Bicep compilation does not validate quota, policy, or reachability.

Before sharing the site, confirm both functions are registered and recent host
logs show no repeated runtime-storage errors. Then run these checks against the
actual deployment with non-sensitive sample data. Run the publication toggle
checks in an isolated test deployment or an approved test window, and restore the
previous setting afterward.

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
