@description('Existing Linux App Service plan in this resource group.')
@minLength(1)
@maxLength(60)
param planName string

@description('Region of the existing Linux App Service plan.')
param location string

@description('Existing dataset Static Web App in this resource group.')
@minLength(1)
@maxLength(60)
param staticWebAppName string

@description('Dedicated existing Azure Communication Services resource in this resource group, with the verified sender domain linked.')
@minLength(1)
@maxLength(63)
param communicationServiceName string

@description('DNS domain verified in both this subscription Entra tenant and Email Communication Services.')
@minLength(4)
@maxLength(253)
param senderDomain string

@description('Local part of the provisioned ACS MailFrom address.')
@minLength(1)
@maxLength(64)
param senderLocalPart string = 'DoNotReply'

@description('Application (client) ID of the single-tenant invitation admin Entra app registration.')
@minLength(36)
@maxLength(36)
param adminClientId string

@description('Existing Application Insights resource in this resource group.')
@minLength(1)
@maxLength(260)
param applicationInsightsName string

var suffix = uniqueString(resourceGroup().id, staticWebAppName)
var adminName = 'dataset-invites-${suffix}'
var federatedCredentialSetting = 'OVERRIDE_USE_MI_FIC_ASSERTION_CLIENTID'

resource plan 'Microsoft.Web/serverfarms@2025-03-01' existing = {
  name: planName
}

resource staticWebApp 'Microsoft.Web/staticSites@2025-03-01' existing = {
  name: staticWebAppName
}

resource communicationService 'Microsoft.Communication/communicationServices@2025-09-01' existing = {
  name: communicationServiceName
}

resource insights 'Microsoft.Insights/components@2020-02-02' existing = {
  name: applicationInsightsName
}

resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: adminName
  location: location
}

resource storage 'Microsoft.Storage/storageAccounts@2025-06-01' = {
  name: 'invites${suffix}'
  location: location
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: {
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2025-06-01' existing = {
  name: 'default'
  parent: storage
}

resource counter 'Microsoft.Storage/storageAccounts/blobServices/containers@2025-06-01' = {
  name: 'invitation-limits'
  parent: blobService
  properties: { publicAccess: 'None' }
}

resource inviteRole 'Microsoft.Authorization/roleDefinitions@2022-04-01' = {
  name: guid(resourceGroup().id, 'SWA Invitation Link Creator')
  properties: {
    roleName: 'SWA Invitation Link Creator (${uniqueString(resourceGroup().id)})'
    description: 'Generate Azure Static Web Apps user invitation links.'
    type: 'CustomRole'
    assignableScopes: [resourceGroup().id]
    permissions: [
      { actions: ['Microsoft.Web/staticSites/createinvitation/action'] }
    ]
  }
}

resource emailRole 'Microsoft.Authorization/roleDefinitions@2022-04-01' = {
  name: guid(resourceGroup().id, 'ACS Invitation Email')
  properties: {
    roleName: 'ACS Invitation Email (${uniqueString(resourceGroup().id)})'
    description: 'Use only on a dedicated communication service for invitation email.'
    type: 'CustomRole'
    assignableScopes: [resourceGroup().id]
    permissions: [
      {
        actions: [
          'Microsoft.Communication/CommunicationServices/Read'
          'Microsoft.Communication/CommunicationServices/Write'
        ]
      }
    ]
  }
}

resource inviteGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(staticWebApp.id, identity.id, inviteRole.id)
  scope: staticWebApp
  properties: {
    roleDefinitionId: inviteRole.id
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource emailGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(communicationService.id, identity.id, emailRole.id)
  scope: communicationService
  properties: {
    roleDefinitionId: emailRole.id
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource storageGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, identity.id, 'host-blobs')
  scope: storage
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'b7e6dc6d-f1e8-4753-8033-0f276bb0955b')
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource telemetryGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(insights.id, identity.id, 'telemetry')
  scope: insights
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '3913510d-42f4-4e42-8a64-420c390055eb')
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource admin 'Microsoft.Web/sites@2025-03-01' = {
  name: adminName
  location: location
  kind: 'functionapp,linux'
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: { '${identity.id}': {} }
  }
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: 'NODE|22'
      alwaysOn: true
      ftpsState: 'Disabled'
      minTlsVersion: '1.2'
      scmMinTlsVersion: '1.2'
      appSettings: [
        { name: 'FUNCTIONS_EXTENSION_VERSION', value: '~4' }
        { name: 'FUNCTIONS_WORKER_RUNTIME', value: 'node' }
        { name: 'FUNCTIONS_REQUEST_BODY_SIZE_LIMIT', value: '4096' }
        { name: 'AzureWebJobsStorage__accountName', value: storage.name }
        { name: 'AzureWebJobsStorage__credential', value: 'managedidentity' }
        { name: 'AzureWebJobsStorage__clientId', value: identity.properties.clientId }
        { name: 'WEBSITE_RUN_FROM_PACKAGE', value: '1' }
        { name: 'SCM_DO_BUILD_DURING_DEPLOYMENT', value: 'false' }
        { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: insights.properties.ConnectionString }
        { name: 'APPLICATIONINSIGHTS_AUTHENTICATION_STRING', value: 'Authorization=AAD;ClientId=${identity.properties.clientId}' }
        { name: federatedCredentialSetting, value: identity.properties.clientId }
        { name: 'INVITATION_TENANT_ID', value: subscription().tenantId }
        { name: 'INVITATION_IDENTITY_CLIENT_ID', value: identity.properties.clientId }
        { name: 'INVITATION_BLOB_ENDPOINT', value: storage.properties.primaryEndpoints.blob }
        { name: 'INVITATION_ARM_ENDPOINT', value: environment().resourceManager }
        { name: 'INVITATION_SWA_RESOURCE_ID', value: staticWebApp.id }
        { name: 'INVITATION_SWA_DOMAIN', value: staticWebApp.properties.defaultHostname }
        { name: 'INVITATION_EMAIL_ENDPOINT', value: 'https://${communicationService.properties.hostName}' }
        { name: 'INVITATION_SENDER_DOMAIN', value: senderDomain }
        { name: 'INVITATION_SENDER_LOCAL_PART', value: senderLocalPart }
      ]
    }
  }
}

resource auth 'Microsoft.Web/sites/config@2025-03-01' = {
  parent: admin
  name: 'authsettingsV2'
  properties: {
    platform: { enabled: true }
    globalValidation: {
      requireAuthentication: true
      unauthenticatedClientAction: 'Return401'
    }
    httpSettings: { requireHttps: true }
    identityProviders: {
      azureActiveDirectory: {
        enabled: true
        registration: {
          clientId: adminClientId
          clientSecretSettingName: federatedCredentialSetting
          openIdIssuer: uri(environment().authentication.loginEndpoint, '${subscription().tenantId}/v2.0')
        }
        validation: { allowedAudiences: [adminClientId] }
      }
    }
  }
}

resource stickySettings 'Microsoft.Web/sites/config@2025-03-01' = {
  parent: admin
  name: 'slotConfigNames'
  properties: { appSettingNames: [federatedCredentialSetting] }
}

resource scmPolicy 'Microsoft.Web/sites/basicPublishingCredentialsPolicies@2025-03-01' = {
  parent: admin
  name: 'scm'
  properties: { allow: false }
}

resource ftpPolicy 'Microsoft.Web/sites/basicPublishingCredentialsPolicies@2025-03-01' = {
  parent: admin
  name: 'ftp'
  properties: { allow: false }
}

output functionName string = admin.name
output adminOrigin string = 'https://${admin.properties.defaultHostName}'
output identityResourceId string = identity.id
