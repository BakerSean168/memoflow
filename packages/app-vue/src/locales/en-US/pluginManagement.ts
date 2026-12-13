export default {
  official: 'Official plugins',
  body: 'Body',
  bodySenseDescription:
    'Body assessments and training plans to understand your physical condition.',
  install: 'Install',
  installing: 'Installing…',
  installFailed: 'Installation failed',
  fromRepository: 'Install from repository',
  repositoryHint:
    'Enter a GitHub owner/repo or repository URL. Append a version tag for a specific version.',

  installed: 'Installed',
  title: 'Plugins',
  subtitle: 'Manage installed plugins and what they are allowed to use.',
  back: 'Back',
  empty: {
    title: 'No plugins installed',
    description: 'No plugins installed yet. Explore official plugins below.',
  },
  loading: 'Loading plugins…',
  retry: 'Retry',
  actions: {
    enable: 'Enable',
    disable: 'Disable',
    uninstall: 'Uninstall',
    update: 'Update',
    updating: 'Updating…',
    grants: 'Grants',
    hideGrants: 'Hide grants',
  },
  state: {
    installed: 'Installed',
    disabled: 'Disabled',
    enabling: 'Enabling',
    enabled: 'Enabled',
  },
  summary: {
    imports: '{count} imports',
    exports: '{count} exports',
    pages: '{count} pages',
    cards: '{count} cards',
  },
  grants: {
    title: 'Granted scope',
    description:
      'Select only what this plugin may use. Selecting everything follows the manifest declaration.',
    imports: 'Host capabilities it may call',
    exports: 'Exports the host may call',
    none: 'Not declared',
  },
  confirm: {
    disableTitle: 'Disable this plugin?',
    disableDescription:
      'The plugin stops immediately. Saved data stays and you can enable it again later.',
    uninstallTitle: 'Uninstall this plugin?',
    uninstallDescription:
      'Uninstalling removes its code, installation record and grants. This cannot be undone.',
    confirm: 'Confirm',
    cancel: 'Cancel',
  },
  errors: {
    START_FAILED: 'Plugin could not start. Your enable preference is preserved.',
    INVALID_REQUEST: 'The request was invalid',
    NOT_INSTALLED: 'Plugin is not installed',
    CONFLICT: 'Another plugin action is still running',
    INVALID_STATE: 'The plugin cannot do that in its current state',
    GRANT_NOT_DECLARED: 'That grant is not declared by the plugin',
    INTERNAL: 'The action failed. Try again.',
    LOAD_FAILED: 'Could not read the plugin list',
    INVALID_RESPONSE: 'The host returned an invalid response',
  },
} as const;
