import db from '@nangohq/database';
import * as endUserService from '@nangohq/shared';
import { configService, connectUISettingsService, connectionService, getProvider } from '@nangohq/shared';
import { report, requireEmptyBody, requireEmptyQuery, zodErrorToHTTP } from '@nangohq/utils';

import { asyncWrapper } from '../../utils/asyncWrapper.js';

import type { GetConnectSession, InternalEndUser } from '@nangohq/types';

export const getConnectSession = asyncWrapper<GetConnectSession>(async (req, res) => {
    const emptyQuery = requireEmptyQuery(req);
    if (emptyQuery) {
        res.status(400).send({ error: { code: 'invalid_query_params', errors: zodErrorToHTTP(emptyQuery.error) } });
        return;
    }

    const emptyBody = requireEmptyBody(req);
    if (emptyBody) {
        res.status(400).send({ error: { code: 'invalid_body', errors: zodErrorToHTTP(emptyBody.error) } });
        return;
    }

    const { connectSession, account, environment, plan } = res.locals;

    let endUser: InternalEndUser | null = null;
    if (connectSession.endUserId) {
        const getEndUser = await endUserService.getEndUser(db.knex, {
            id: connectSession.endUserId,
            accountId: account.id,
            environmentId: environment.id
        });

        if (getEndUser.isErr()) {
            res.status(404).send({ error: { code: 'not_found', message: 'End user not found' } });
            return;
        }
        endUser = getEndUser.value;
    } else if (connectSession.endUser) {
        endUser = connectSession.endUser;
    }

    // Defensive check: end_user can only be skipped when tags were used.
    // This is validated by zod at session creation time, but we keep an explicit guard
    // here to avoid regressions if the validation rules change.
    const tagsArePresent = connectSession.tags !== undefined && connectSession.tags !== null;
    if (!endUser && !tagsArePresent) {
        res.status(400).send({ error: { code: 'invalid_body', message: 'end_user is required unless tags are provided' } });
        return;
    }

    const connectUISettingsResult = await connectUISettingsService.getConnectUISettings(db.knex, environment.id, plan);
    if (connectUISettingsResult.isErr()) {
        // Not critical - report, but don't fail
        report(connectUISettingsResult.error);
    }

    let connectUISettings = connectUISettingsService.getDefaultConnectUISettings();
    if (connectUISettingsResult.isOk() && connectUISettingsResult.value) {
        connectUISettings = connectUISettingsResult.value;
    }

    const endUserData = endUser
        ? {
              id: endUser.endUserId,
              display_name: endUser.displayName || null,
              email: endUser.email || null,
              tags: endUser.tags || null,
              organization: endUser.organization
                  ? {
                        id: endUser.organization.organizationId,
                        display_name: endUser.organization.displayName || null
                    }
                  : null
          }
        : null;

    const data: GetConnectSession['Success']['data'] = {
        endUser: endUserData,
        connectUISettings
    };
    if (connectSession.allowedIntegrations) {
        data.allowed_integrations = connectSession.allowedIntegrations;
    }
    if (connectSession.integrationsConfigDefaults) {
        const entries = await Promise.all(
            Object.entries(connectSession.integrationsConfigDefaults).map(async ([key, value]) => {
                // Only echo credentials when the provider's auth mode treats every credential
                // field as non-sensitive (AWS_SIGV4 = role_arn/region/external_id). For other
                // auth modes the credentials blob can carry secrets pre-seeded by the vendor
                // (OAuth client_secret_override, refresh_token_override, apiKey, password) and
                // forwarding those to the browser would be a leak.
                const integrationConfig = await configService.getProviderConfig(key, environment.id);
                const provider = integrationConfig ? getProvider(integrationConfig.provider) : null;
                const credentialsAreNonSensitive = provider?.auth_mode === 'AWS_SIGV4';
                return [
                    key,
                    {
                        connection_config: value.connectionConfig,
                        // For debugging reason, it's enforced in the backend
                        authorization_params: value.authorization_params,
                        ...(credentialsAreNonSensitive ? { credentials: value.credentials } : {})
                    }
                ] as const;
            })
        );
        data.integrations_config_defaults = Object.fromEntries(entries);
    }
    if (connectSession.connectionId) {
        data.isReconnecting = true;

        // Surface stable connection_config fields (e.g. AWS_SIGV4 external_id) from the existing
        // connection so the Connect UI displays the value the auth controller will actually use.
        // Without this, a fresh ExternalId would render in Connect even though the backend reuses
        // the stored one on reconnect.
        const existing = await connectionService.getConnectionById(connectSession.connectionId);
        if (existing) {
            const key = existing.provider_config_key;
            data.integrations_config_defaults = data.integrations_config_defaults || {};
            const existingDefaults = data.integrations_config_defaults[key] || {};
            // Stored DB ConnectionConfig is broader than the response shape (e.g. oauth_scopes_override
            // is string | string[]); cast through Record so the spread satisfies the API contract.
            const storedConfig = existing.connection_config as Record<string, unknown>;
            data.integrations_config_defaults[key] = {
                ...existingDefaults,
                connection_config: {
                    ...(existingDefaults.connection_config || {}),
                    ...storedConfig
                }
            };
        }
    }
    if (connectSession.overrides) {
        data.overrides = connectSession.overrides;
    }

    res.status(200).send({ data });
});
