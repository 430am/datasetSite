# Delivery backlog

The [operator guide](README.md) describes what exists today. The items below are
proposed work, not capabilities of the current deployment. Keep the existing
frontend, Functions API, and Blob Storage design unless a requirement forces a
change. Keep regional resources in one subscription and region; SWA serves
frontend assets globally.

## Review baseline: 2026-12-02

- **Working:** the frontend and Microsoft sign-in were observed. Azure now
  lists both functions. Through SWA, an anonymous request for `internal` returns
  the API's 401 and an anonymous request for disabled `public` returns the API's
  403. A direct unauthenticated backend request returns 401.
- **Not ready for rollout:** the Functions host still reports
  `AuthorizationFailure` reaching runtime storage. That account has public
  network access disabled, no private endpoint, and the Function App has no VNet
  integration. The dataset account is separately perimeter-restricted. The
  signed-in list, download from a reader's network, promotion, and full
  [release checks](README.md#validate) have not been verified end to end.
- **Local coverage:** the 20 unit tests, syntax checks, Bicep compilation, and
  API ZIP layout check passed. They do not prove Azure auth, network access,
  or quota.

## P0: Prove the deployment is ready for readers

- [ ] **Restore approved connectivity.** With the Azure/network owner, choose
  the supported route to runtime storage for the existing hosting plan. Verify
  DNS and managed-identity access from the Function App. Separately verify
  dataset access from the Function, an operator, and each intended reader
  network. A SAS does not bypass a firewall or perimeter. If unrestricted
  external readers cannot reach the blob endpoint, decide how to deliver
  public downloads before enabling publication.
  **Done when:** recent host logs are healthy, authorized users can list and
  download a sample file, the operator can promote that sample, and the
  authorization and SAS checks pass without enabling shared keys, anonymous
  blob access, or direct access to the API.

## P1: Fully scripted deployment

- [ ] **Build one reproducible deployment entry point.** Use the existing
  Bicep and CLI commands. Require an explicit subscription, resource group,
  and existing dataset account; derive and validate the region. Run preflight
  for tools, quota, permissions, policy, and network prerequisites before
  deploying. Support a no-write plan or validation mode. Build the API ZIP
  from the lockfile, verify its contents, provision infrastructure, verify or
  restore the production backend link, deploy both artifacts, and run bounded
  post-deploy checks. Leave reader invitations, blob promotion, and publication
  changes outside normal deployment.
  **Done when:** a clean environment can be provisioned and a second run
  converges without overwriting blobs, changing publication state, or leaving
  backend auth broken. Missing prerequisites and failed probes produce a
  nonzero exit with an actionable diagnostic; tokens and SAS URLs stay out of
  logs. Exercise both runs in a policy-compatible test environment (see P0).

## P1: CI/CD

- [ ] **Add a pull-request validation workflow.** Use the supported Node
  version and `npm ci`; run unit tests, syntax checks, Bicep build, and the ZIP
  layout check. Track the next Azure Functions-supported Node LTS before the
  Node 22 support window closes.
  **Done when:** a fresh runner needs no Azure credentials, and broken tests,
  templates, or packaging fail a required check.
- [ ] **Deploy from approved artifacts.** Depends on the scripted deployment
  and P0 readiness checks. Reuse the script from a protected release workflow
  with Azure federated identity and scoped permissions. Only the approved SWA
  deployment step should retrieve the SWA deployment token. Serialize
  production releases and keep the last known-good frontend and API artifacts.
  **Done when:** an approved release deploys both artifacts, validates backend
  auth and health, and reports probe failures. A test rollback restores both
  previous artifacts without changing dataset contents or public-access state.

## P2: UX/UI customization

- [ ] **Polish the download experience without adding a frontend build.** Edit
  the existing [HTML](frontend/index.html), [stylesheet](frontend/style.css), and
  [UI logic](frontend/app.js). Add branding and clear audience/stage labels.
  Distinguish loading, empty, signed-out, missing-role, and service-unavailable
  states. Keep long filenames readable on mobile and prevent a pending download
  from navigating after the user switches stages.
  **Done when:** the UI works with keyboard and touch, fits narrow viewports,
  and announces status changes to assistive technology. It never presents an API
  failure as an empty stage, and authorization still lives in the API.
- [ ] **Exercise the browser journey.** Add a small smoke suite for sign-in
  entry, stage switching, list and pagination states, and download/error
  behavior with mocked responses. Keep live identity, role, and download checks
  in the [release checklist](README.md#validate).
  **Done when:** the suite can run without production user credentials or
  dataset access and catches a broken load or download flow.
