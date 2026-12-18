'use strict';
// ACP auth path: the desktop talks to agent CLIs over the Agent Client
// Protocol so their own sign-in (opencode free tier, Google Antigravity,
// custom agents) can power J.A.R.V.I.S without an API key. These tests drive
// the real client against a fake ACP agent script.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const command = require('./acp/command');
const policy = require('./acp/policy');
const providers = require('./acp/providers');
const { AcpError, classifyAcpError, createAcpClient, modelsFromConfigOptions } = require('./acp/client');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'nus-acp-test-'));
const FAKE_AGENT = path.join(TMP, 'fake-agent.js');

const FAKE_AGENT_SOURCE = `
'use strict';
const readline = require('readline');
const mode = process.argv[2] || 'normal';
const rl = readline.createInterface({ input: process.stdin });
let pendingPromptId = null;
const modelOptions = [
  { value: 'free/model', name: 'Free model' },
  { value: 'pro/model', name: 'Pro model' },
];
const permissionOptions = [
  { optionId: 'allow-read', name: 'Allow', kind: 'allow_once' },
  { optionId: 'deny-read', name: 'Deny', kind: 'reject_once' },
];
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
function finishPrompt() {
  if (pendingPromptId === null) return;
  const id = pendingPromptId;
  pendingPromptId = null;
  send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
}
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === 1000 && msg.method === undefined) {
    const outcome = msg.result && msg.result.outcome;
    const allowed = outcome && outcome.outcome === 'selected' && outcome.optionId === 'allow-read';
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_1', update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: allowed ? 'completed' : 'failed' } } });
    finishPrompt();
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: 'oauth', name: 'OAuth' }] } });
    return;
  }
  if (msg.method === 'authenticate') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ses_1', configOptions: [{ id: 'model', currentValue: 'free/model', options: modelOptions }] } });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    if (msg.params.value === 'bad/model') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unknown model' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [{ id: 'model', currentValue: msg.params.value, options: modelOptions }] } });
    return;
  }
  if (msg.method === 'session/set_model') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/cancel') {
    if (pendingPromptId !== null) send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'cancelled' } });
    pendingPromptId = null;
    return;
  }
  if (msg.method === 'session/prompt') {
    const text = (msg.params.prompt || []).map((block) => block.text || '').join('');
    if (mode === 'auth') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Please sign in: not logged in' } });
      return;
    }
    if (mode === 'exit') {
      setTimeout(() => process.exit(1), 10);
      return;
    }
    if (mode === 'slow') {
      pendingPromptId = msg.id;
      return;
    }
    if (text.includes('PERMISSION')) {
      pendingPromptId = msg.id;
      const kind = text.includes('EDIT') ? 'edit' : 'read';
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Check ' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_1', update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'notes.txt', kind, status: 'pending' } } });
      send({ jsonrpc: '2.0', method: 'session/request_permission', id: 1000, params: {
        sessionId: 'ses_1',
        toolCall: { toolCallId: 't1', title: 'notes.txt', kind },
        options: permissionOptions,
      } });
      return;
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hel' } } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'lo' } } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'think' } } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_1', update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'notes.txt', kind: 'read', status: 'pending' } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 2 } } });
    return;
  }
});
rl.on('close', () => process.exit(0));
`;

fs.writeFileSync(FAKE_AGENT, FAKE_AGENT_SOURCE, 'utf8');

function clientFor(mode, extra = {}) {
  return createAcpClient({
    command: process.execPath,
    args: [FAKE_AGENT, mode],
    cwd: TMP,
    env: { ...process.env },
    timeoutMs: 5000,
    ...extra,
  });
}

test('ACP command parsing handles quoting, escapes and bad input', () => {
  assert.deepEqual(command.parseCommandLine('opencode acp'), { command: 'opencode', args: ['acp'] });
  assert.deepEqual(
    command.parseCommandLine('"C:\\Program Files\\agy\\agy.exe" acp --profile "my data"'),
    { command: 'C:\\Program Files\\agy\\agy.exe', args: ['acp', '--profile', 'my data'] },
  );
  assert.deepEqual(command.parseCommandLine("agent 'a b' \\\"x"), { error: 'unterminated_quote' });
  assert.deepEqual(command.parseCommandLine(''), { error: 'empty_command' });
  assert.deepEqual(command.parseCommandLine('   '), { error: 'empty_command' });
  assert.deepEqual(command.parseCommandLine('a'.repeat(command.MAX_COMMAND_LENGTH + 1)), { error: 'command_too_long' });
  // The command line is tokenized, never handed to a shell as one string.
  assert.equal(command.parseCommandLine('opencode acp && rm -rf /').command, 'opencode');
});

test('Windows shims are wrapped and stray secrets are stripped from the child env', () => {
  const spec = command.spawnSpec({ path: 'C:\\Tools\\agent.cmd', kind: 'cmd' }, ['acp', 'a b'], { platform: 'win32' });
  assert.equal(spec.file, 'cmd.exe');
  assert.deepEqual(spec.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(spec.windowsVerbatimArguments, true);
  assert.match(spec.args[3], /^".*agent\.cmd acp "a b""$/);
  const ps = command.spawnSpec({ path: 'C:\\Tools\\agent.ps1', kind: 'ps1' }, ['acp'], { platform: 'win32' });
  assert.equal(ps.file, 'powershell.exe');
  assert.ok(ps.args.includes('-File'));
  const env = command.childEnv({
    PATH: 'C:\\bin',
    ELECTRON_RUN_AS_NODE: '1',
    NODE_OPTIONS: '--inspect',
    ANTHROPIC_API_KEY: 'sk-ant-nope',
    GEMINI_API_KEY: 'AIzaNope',
    GOOGLE_API_KEY: 'nope',
    OPENAI_API_KEY: 'nope',
  }, 'win32');
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.GEMINI_API_KEY, undefined);
  assert.equal(env.GOOGLE_API_KEY, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.PATH, 'C:\\bin');
});

test('ACP provider table has opencode, Antigravity and custom slots', () => {
  assert.deepEqual(providers.ACP_PROVIDER_IDS.sort(), ['acp-custom', 'antigravity', 'opencode-acp']);
  assert.equal(providers.ACP_PROVIDERS['opencode-acp'].defaultCommand, 'opencode acp');
  assert.equal(providers.ACP_PROVIDERS.antigravity.defaultCommand, 'agy acp');
  assert.equal(providers.ACP_PROVIDERS['acp-custom'].defaultCommand, '');
  assert.equal(providers.isAcpProvider('opencode-acp'), true);
  assert.equal(providers.isAcpProvider('gemini'), false);
});

test('guide policy allows read/search/think/fetch and refuses edits and shells', () => {
  const options = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ];
  for (const kind of ['read', 'search', 'think', 'fetch', 'READ']) {
    const verdict = policy.decidePermission({ toolCall: { kind }, options }, 'guide');
    assert.equal(verdict.allow, true, kind + ' is read-only');
    assert.equal(verdict.outcome.optionId, 'allow');
  }
  for (const kind of ['edit', 'delete', 'move', 'execute', 'other', '']) {
    const verdict = policy.decidePermission({ toolCall: { kind }, options }, 'guide');
    assert.equal(verdict.allow, false, kind + ' is not read-only');
    assert.equal(verdict.outcome.optionId, 'deny');
  }
  assert.equal(policy.decidePermission({ toolCall: { kind: 'edit' }, options }, 'allow').allow, true);
  assert.equal(policy.decidePermission({ toolCall: { kind: 'read' }, options }, 'deny').allow, false);
  assert.equal(policy.decidePermission({ toolCall: { kind: 'edit' }, options }, (params) => params.toolCall.kind === 'edit').allow, true);
  const missing = policy.decidePermission({ toolCall: { kind: 'read' }, options: [] }, 'guide');
  assert.equal(missing.allow, false);
  assert.deepEqual(missing.outcome, { outcome: 'cancelled' });
});

test('ACP and auth error codes map to the UI errors', () => {
  assert.equal(classifyAcpError({ spawnCode: 'ENOENT' }), 'acp_not_detected');
  assert.equal(classifyAcpError({ timedOut: true }), 'acp_timeout');
  assert.equal(classifyAcpError({ message: 'Please sign in first' }), 'acp_not_authenticated');
  assert.equal(classifyAcpError({ message: '401 Unauthorized' }), 'acp_not_authenticated');
  assert.equal(classifyAcpError({ message: 'something broke' }), 'acp_failed');
});

test('models come out of the ACP model configOption', () => {
  const parsed = modelsFromConfigOptions([
    { id: 'mode', options: [{ value: 'plan', name: 'Plan' }] },
    { id: 'model', currentValue: 'free/model', options: [{ value: 'free/model', name: 'Free model' }, { value: '  ' }, null] },
  ]);
  assert.deepEqual(parsed, { models: [{ id: 'free/model', label: 'Free model' }], current: 'free/model' });
  assert.deepEqual(modelsFromConfigOptions(null), { models: [], current: '' });
});

test('client handshakes, streams deltas, thoughts and tool events, and changes models', async () => {
  const events = [];
  const client = clientFor('normal', { onEvent: (event) => events.push(event) });
  try {
    const info = await client.start();
    assert.equal(info.protocolVersion, 1);
    await client.authenticate('oauth');
    const session = await client.newSession({ cwd: TMP });
    assert.equal(session.sessionId, 'ses_1');
    assert.equal(client.models().models.length, 2);
    await client.setConfigOption('model', 'pro/model');
    assert.equal(client.models().current, 'pro/model');
    // A model the agent rejects falls through to session/set_model.
    await client.setConfigOption('model', 'bad/model');
    const result = await client.prompt([{ type: 'text', text: 'hi' }]);
    assert.equal(result.text, 'Hello');
    assert.equal(result.thoughts, 'think');
    assert.equal(result.toolEvents.length, 1);
    assert.equal(result.toolEvents[0].id, 't1');
    assert.equal(result.toolEvents[0].label, 'notes.txt');
    assert.equal(result.stopReason, 'end_turn');
    assert.ok(events.some((event) => event.type === 'delta' && event.text === 'Hel'));
    assert.ok(events.some((event) => event.type === 'delta' && event.text === 'lo'));
    assert.ok(events.some((event) => event.type === 'thought' && event.text === 'think'));
    assert.ok(events.some((event) => event.type === 'tool' && event.label === 'notes.txt'));
  } finally {
    client.dispose();
  }
});

test('permission requests follow the mode: read allowed in guide, edit denied until actuate', async () => {
  const guideEvents = [];
  const guide = clientFor('normal', { onEvent: (event) => guideEvents.push(event) });
  try {
    await guide.start();
    await guide.newSession({ cwd: TMP });
    const read = await guide.prompt([{ type: 'text', text: 'PERMISSION' }]);
    assert.equal(read.text, 'Check ');
    assert.equal(guideEvents.filter((event) => event.type === 'permission')[0].allowed, true);
    assert.ok(guideEvents.some((event) => event.type === 'tool' && event.status === 'completed'));

    guideEvents.length = 0;
    await guide.prompt([{ type: 'text', text: 'PERMISSION EDIT' }]);
    assert.equal(guideEvents.filter((event) => event.type === 'permission')[0].allowed, false);
    assert.ok(guideEvents.some((event) => event.type === 'tool' && event.status === 'failed'));
  } finally {
    guide.dispose();
  }
  const allowEvents = [];
  const allow = clientFor('normal', { permissionPolicy: 'allow', onEvent: (event) => allowEvents.push(event) });
  try {
    await allow.start();
    await allow.newSession({ cwd: TMP });
    await allow.prompt([{ type: 'text', text: 'PERMISSION EDIT' }]);
    assert.equal(allowEvents.filter((event) => event.type === 'permission')[0].allowed, true);
  } finally {
    allow.dispose();
  }
});

test('signed-out agent, crashes, missing commands and timeouts surface typed errors', async () => {
  const auth = clientFor('auth');
  try {
    await auth.start();
    await auth.newSession({ cwd: TMP });
    await assert.rejects(() => auth.prompt([{ type: 'text', text: 'hi' }]), (error) => error instanceof AcpError && error.code === 'acp_not_authenticated');
  } finally {
    auth.dispose();
  }

  const crash = clientFor('exit');
  try {
    await crash.start();
    await crash.newSession({ cwd: TMP });
    await assert.rejects(() => crash.prompt([{ type: 'text', text: 'hi' }]), (error) => error instanceof AcpError && error.code === 'acp_failed');
  } finally {
    crash.dispose();
  }

  const missing = createAcpClient({ command: 'no-such-acp-agent-xyz', cwd: TMP, env: { PATH: '' }, timeoutMs: 500 });
  await assert.rejects(() => missing.start(), (error) => error instanceof AcpError && error.code === 'acp_not_detected');

  const slow = clientFor('slow', { timeoutMs: 900 });
  try {
    await slow.start();
    await slow.newSession({ cwd: TMP });
    await assert.rejects(() => slow.prompt([{ type: 'text', text: 'hi' }]), (error) => error instanceof AcpError && error.code === 'acp_timeout');
  } finally {
    slow.dispose();
  }
});

test('desktopComplete reads the companion options object so a guided ask sends its image', () => {
  const main = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
  const start = main.indexOf('desktopComplete:');
  const block = main.slice(start, main.indexOf('audioRoot:', start));
  assert.match(block, /options\.image \|\| options\.imageDataUrl/, 'second arg is the companion options object, not an image URL');
  assert.match(block, /desktopProvider: \(\) => ai\.currentProvider\(\)/);
});

test('cancel ends an in-flight prompt and dispose cleans up the agent', async () => {
  const client = clientFor('slow', { timeoutMs: 2000 });
  try {
    await client.start();
    await client.newSession({ cwd: TMP });
    const pending = client.prompt([{ type: 'text', text: 'hi' }]);
    assert.equal(client.cancel(), true);
    const result = await pending;
    assert.equal(result.cancelled, true);
    assert.equal(result.stopReason, 'cancelled');
  } finally {
    client.dispose();
  }
  assert.equal(client.running, false);
  assert.equal(client.cancel(), true);
});
