// Product branding is separate from legacy data paths and integration identifiers.
import { readResource } from './root.mjs';

export const APP_NAME = 'Agent Workbench';
export const CLI_NAME = 'agent-workbench';
export const LEGACY_APP_ID = 'agent-purge';
const metadata = JSON.parse(readResource('package.json').toString('utf8'));
export const NPM_PACKAGE = metadata.name;
// A renamed package must not consume another publisher's same-name npm release.
// Enable only after publishing this project under the new name.
export const NPM_UPDATES_ENABLED = metadata.agentWorkbench?.npmUpdates === true;
export const NPM_INSTALL_COMMAND = `npm install -g ${NPM_PACKAGE}@latest`;
