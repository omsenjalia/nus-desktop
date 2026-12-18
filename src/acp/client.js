// Minimal Agent Client Protocol (ACP) client over stdio. Speaks JSON-RPC 2.0
// newline-delimited messages to any ACP-compatible agent (opencode acp, agy
// acp, claude-agent-acp, ...) so Jarvis can reuse the agent's own login
// instead of asking for a separate API key. No Electron dependency, so tests
// drive it directly against a fake agent.
'use strict';

const { spawn, execFile } = require('child_process');
const acpCommand = require('./command');
const { decidePermission } = require('./policy');

const DEFAULT_TIMEOUT_MS = 180000;
const STDERR_TAIL_CHARS = 4000;

class AcpError extends Error {
  constructor(code, message, detail) {
    super(message || code);
    this.name = 'AcpError';
    this.code = code;
    this.detail = detail ? String(detail).slice(0, 300) : '';
  }
}

function classifyAcpError(input = {}) {
  const detail = String(input.detail || input.stderr || '').slice(0, 300);
  if (input.spawnCode === 'ENOENT') return 'acp_not_detected';
  if (input.timedOut) return 'acp_timeout';
  const text = [input.message, input.detail, input.stderr].filter(Boolean).join(' ');
  if (/not logged in|sign in|sign-in|login required|unauthenticated|unauthorized|authentication|credentials|oauth|401|403/i.test(text)) {
    return 'acp_not_authenticated';
  }
  if (/timed out|timeout/i.test(text)) return 'acp_timeout';
  if (/not found|ENOENT|no such file/i.test(text) && input.spawnCode) return 'acp_not_detected';
  return 'acp_failed';
}

function modelsFromConfigOptions(configOptions) {
  const option = (Array.isArray(configOptions) ? configOptions : [])
    .find((item) => item && (item.id === 'model' || item.category === 'model'));
  if (!option || !Array.isArray(option.options)) return { models: [], current: '' };
  const models = [];
  for (const entry of option.options) {
    if (!entry || entry.value == null) continue;
    const id = String(entry.value).trim();
    if (!id) continue;
    models.push({ id, label: String(entry.name || id).trim() || id });
  }
  return { models, current: typeof option.currentValue === 'string' ? option.currentValue : '' };
}

function killTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try { execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, () => {}); } catch {}
    return;
  }
  try { child.kill('SIGKILL'); } catch {}
}

function createAcpClient(options = {}) {
  const cwd = options.cwd || process.cwd();
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const permissionPolicy = options.permissionPolicy || 'guide';
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};

  let child = null;
  let buffer = '';
  let stderr = '';
  let seq = 0;
  let disposed = false;
  let sessionId = '';
  let configOptions = [];
  let activePrompt = null;
  let info = null;
  const pending = new Map();

  function emit(event) {
    try { onEvent(event); } catch {}
  }

  function writeMessage(message) {
    if (!child || !child.stdin || child.stdin.destroyed) {
      throw new AcpError('acp_failed', 'ACP agent is not running');
    }
    child.stdin.write(JSON.stringify(message) + '\n');
  }

  function failAll(error) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  }

  function sendRequest(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        reject(new AcpError('acp_timeout', `${method} timed out`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      try {
        writeMessage({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error instanceof AcpError ? error : new AcpError('acp_failed', String(error.message || error)));
      }
    });
  }

  function sendNotification(method, params) {
    try { writeMessage({ jsonrpc: '2.0', method, params }); } catch {}
  }

  function respond(id, result) {
    try { writeMessage({ jsonrpc: '2.0', id, result }); } catch {}
  }

  function respondError(id, code, message) {
    try { writeMessage({ jsonrpc: '2.0', id, error: { code, message } }); } catch {}
  }

  function handleResponse(message) {
    const entry = pending.get(message.id);
    if (!entry) return; // late reply after cancel/abort: drop it
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) {
      const code = classifyAcpError({
        message: message.error.message || '',
        detail: message.error.data && typeof message.error.data === 'string' ? message.error.data : JSON.stringify(message.error.data || ''),
        stderr,
      });
      entry.reject(new AcpError(code, message.error.message || `${entry.method} failed`, message.error.message || ''));
      return;
    }
    entry.resolve(message.result);
  }

  function handleAgentRequest(message) {
    if (message.method === 'session/request_permission') {
      const verdict = decidePermission(message.params, permissionPolicy);
      emit({
        type: 'permission',
        allowed: verdict.allow,
        kind: message.params && message.params.toolCall ? message.params.toolCall.kind || 'other' : 'other',
        label: message.params && message.params.toolCall ? String(message.params.toolCall.title || '').slice(0, 120) : '',
      });
      respond(message.id, { outcome: verdict.outcome });
      return;
    }
    // Filesystem and terminal methods are not advertised as client capabilities.
    respondError(message.id, -32601, `Method not supported: ${message.method}`);
  }

  function handleNotification(message) {
    if (message.method !== 'session/update') return;
    const params = message.params || {};
    const update = params.update || {};
    if (sessionId && params.sessionId && params.sessionId !== sessionId) return;
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const content = update.content || {};
        if (content.type === 'text' && content.text) {
          if (activePrompt) activePrompt.text += content.text;
          emit({ type: 'delta', text: content.text });
        }
        return;
      }
      case 'agent_thought_chunk': {
        const content = update.content || {};
        if (content.type === 'text' && content.text) {
          if (activePrompt) activePrompt.thoughts += content.text;
          emit({ type: 'thought', text: content.text });
        }
        return;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const toolEvent = {
          id: String(update.toolCallId || ''),
          name: String(update.kind || 'tool'),
          kind: String(update.kind || 'other'),
          label: String(update.title || '').slice(0, 80),
          status: String(update.status || 'pending'),
        };
        let existing = null;
        if (activePrompt && toolEvent.id) {
          existing = activePrompt.toolEvents.find((item) => item.id === toolEvent.id);
          if (existing) {
            const previousLabel = existing.label;
            Object.assign(existing, toolEvent);
            if (!existing.label) existing.label = previousLabel;
            toolEvent.label = existing.label;
            toolEvent.name = existing.name;
            toolEvent.kind = existing.kind;
          } else {
            activePrompt.toolEvents.push(toolEvent);
          }
        }
        if (toolEvent.label) emit({ type: 'tool', name: toolEvent.name, label: toolEvent.label, status: toolEvent.status });
        return;
      }
      case 'config_option_update': {
        if (Array.isArray(update.configOptions)) configOptions = update.configOptions;
        return;
      }
      case 'plan': {
        emit({ type: 'plan', entries: Array.isArray(update.entries) ? update.entries.length : 0 });
        return;
      }
      default:
    }
  }

  function handleLine(line) {
    const text = line.trim();
    if (!text) return;
    let message;
    try { message = JSON.parse(text); } catch { return; } // agent log noise is not protocol
    if (!message || typeof message !== 'object') return;
    if (typeof message.method === 'string') {
      if (message.id !== undefined && message.id !== null) handleAgentRequest(message);
      else handleNotification(message);
      return;
    }
    if (message.id !== undefined) handleResponse(message);
  }

  function onExit(reasonText) {
    if (disposed) return;
    const code = classifyAcpError({ message: reasonText, stderr });
    failAll(new AcpError(code, reasonText || 'ACP agent exited', stderr.slice(-300)));
  }

  async function start() {
    if (child) return info;
    const executable = options.executable
      ? options.executable
      : await acpCommand.resolveExecutable(options.command, { env, platform });
    if (!executable) {
      throw new AcpError('acp_not_detected', `Agent command not found: ${options.command || ''}`.trim(), 'Install the agent CLI or set a different ACP command in Settings.');
    }
    const spec = acpCommand.spawnSpec(executable, options.args || [], { platform });
    child = spawn(spec.file, spec.args, {
      cwd,
      env: acpCommand.childEnv(env, platform),
      windowsHide: true,
      windowsVerbatimArguments: Boolean(spec.windowsVerbatimArguments),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.on('error', (error) => {
      const code = error && error.code === 'ENOENT' ? 'acp_not_detected' : 'acp_spawn_failed';
      failAll(new AcpError(code, String((error && error.message) || error)));
      onExit(String((error && error.message) || error));
    });
    child.stdin.on('error', () => {});
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + String(chunk)).slice(-STDERR_TAIL_CHARS);
    });
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk);
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) handleLine(line);
    });
    child.on('close', (code, signal) => {
      if (buffer.trim()) handleLine(buffer);
      buffer = '';
      if (!disposed) onExit(`ACP agent exited (code ${code}${signal ? `, ${signal}` : ''})`);
    });
    try {
      info = await sendRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });
    } catch (error) {
      dispose();
      throw error;
    }
    return info || {};
  }

  async function authenticate(methodId) {
    return sendRequest('authenticate', { methodId: String(methodId || '') });
  }

  async function newSession(input = {}) {
    const result = await sendRequest('session/new', {
      cwd: input.cwd || cwd,
      mcpServers: Array.isArray(input.mcpServers) ? input.mcpServers : [],
    });
    if (!result || typeof result.sessionId !== 'string' || !result.sessionId) {
      throw new AcpError('acp_protocol', 'Agent did not return a session id');
    }
    sessionId = result.sessionId;
    configOptions = Array.isArray(result.configOptions) ? result.configOptions : [];
    return { sessionId, configOptions, modes: result.modes || null };
  }

  async function setConfigOption(configId, value) {
    try {
      const result = await sendRequest('session/set_config_option', { sessionId, configId, value });
      if (result && Array.isArray(result.configOptions)) configOptions = result.configOptions;
      return configOptions;
    } catch (error) {
      // Newer agents expose model choice as session/set_model instead.
      if (configId === 'model' && error instanceof AcpError && error.code === 'acp_failed') {
        await sendRequest('session/set_model', { sessionId, modelId: value });
        return configOptions;
      }
      throw error;
    }
  }

  async function prompt(blocks) {
    if (!sessionId) throw new AcpError('acp_failed', 'No ACP session has been opened');
    if (activePrompt) throw new AcpError('acp_failed', 'A prompt is already running');
    const state = { text: '', thoughts: '', toolEvents: [] };
    activePrompt = state;
    try {
      const result = await sendRequest('session/prompt', { sessionId, prompt: Array.isArray(blocks) ? blocks : [] });
      const stopReason = result && typeof result.stopReason === 'string' ? result.stopReason : '';
      return { text: state.text, thoughts: state.thoughts, toolEvents: state.toolEvents, stopReason, usage: result && result.usage };
    } catch (error) {
      if (error instanceof AcpError && error.code === 'acp_cancelled') {
        return { text: state.text, thoughts: state.thoughts, toolEvents: state.toolEvents, stopReason: 'cancelled', cancelled: true };
      }
      throw error;
    } finally {
      if (activePrompt === state) activePrompt = null;
    }
  }

  function cancel() {
    if (!sessionId) return false;
    sendNotification('session/cancel', { sessionId });
    const entries = Array.from(pending.values()).filter((entry) => entry.method === 'session/prompt');
    for (const entry of entries) {
      const id = Array.from(pending.entries()).find(([, item]) => item === entry)?.[0];
      if (id !== undefined) { pending.delete(id); clearTimeout(entry.timer); }
      entry.reject(new AcpError('acp_cancelled', 'Prompt cancelled'));
    }
    return true;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (sessionId) sendNotification('session/cancel', { sessionId });
    failAll(new AcpError('acp_cancelled', 'ACP client closed'));
    const target = child;
    child = null;
    if (!target) return;
    try { target.stdin.end(); } catch {}
    try { target.kill(); } catch {}
    killTree(target);
  }

  return {
    start,
    authenticate,
    newSession,
    setConfigOption,
    prompt,
    cancel,
    dispose,
    get sessionId() { return sessionId; },
    get configOptions() { return configOptions; },
    get info() { return info; },
    get running() { return Boolean(child && !disposed); },
    models: () => modelsFromConfigOptions(configOptions),
  };
}

module.exports = {
  AcpError,
  classifyAcpError,
  createAcpClient,
  modelsFromConfigOptions,
  DEFAULT_TIMEOUT_MS,
};
