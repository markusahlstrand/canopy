/** Import-free, so the app can show it without bundling the connector. */
/**
 * The internal app a person creates at api.slack.com/apps ("From an app manifest"). Read scopes only;
 * the user scopes are for the person's own direct and group messages, and are used for nothing else.
 */
export function slackAppManifest(name = 'Canopy') {
  return {
    display_information: { name, description: 'Copies the conversations you choose into your own Canopy inbox. Read-only.' },
    features: { bot_user: { display_name: name, always_online: false } },
    oauth_config: {
      scopes: {
        bot: ['channels:read', 'channels:history', 'groups:read', 'groups:history', 'users:read', 'team:read'],
        user: ['im:read', 'im:history', 'mpim:read', 'mpim:history', 'users:read'],
      },
    },
    settings: { org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false },
  };
}
