// Built-in ACP agents. Authentication lives in each agent's own store (the
// same way T3 Code runs ACP providers): the desktop app never sees or stores
// an API key for these. OpenCode signs in with `opencode auth login` (or runs
// anonymously on its free models); Antigravity uses Google OAuth via `agy`.
'use strict';

const ACP_PROVIDERS = {
  'opencode-acp': {
    label: 'opencode (ACP · CLI login / free tier)',
    defaultCommand: 'opencode acp',
    signIn: 'opencode auth login',
    install: 'npm install -g opencode-ai',
  },
  antigravity: {
    label: 'Antigravity (ACP · Google login)',
    defaultCommand: 'agy acp',
    signIn: 'agy acp --login',
    install: 'Install the Google Antigravity CLI (agy) and run its Google sign-in',
  },
  'acp-custom': {
    label: 'ACP agent (custom command)',
    defaultCommand: '',
    signIn: '',
    install: 'Enter any ACP-compatible agent command, for example: claude-code-acp',
  },
};

const ACP_PROVIDER_IDS = Object.keys(ACP_PROVIDERS);

function isAcpProvider(id) {
  return ACP_PROVIDER_IDS.includes(String(id || ''));
}

module.exports = { ACP_PROVIDERS, ACP_PROVIDER_IDS, isAcpProvider };
