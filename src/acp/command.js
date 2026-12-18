// Command-line handling for ACP agents. Pure parsing plus a small resolver so
// tests can exercise it without Electron. Commands are spawned directly (no
// shell), so a user-supplied agent command cannot chain arbitrary shell text.
'use strict';

const fs = require('fs');
const path = require('path');

const MAX_COMMAND_LENGTH = 500;

// Splits an agent command line like: opencode acp  or  "C:\Program Files\agy\agy.exe" acp
// Supports single and double quotes and backslash escapes inside double quotes.
function parseCommandLine(input) {
  const text = String(input == null ? '' : input).trim();
  if (!text) return { error: 'empty_command' };
  if (text.length > MAX_COMMAND_LENGTH) return { error: 'command_too_long' };
  const tokens = [];
  let current = '';
  let quote = null;
  let hasToken = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      if (quote === '"' && ch === '\\' && i + 1 < text.length) {
        const next = text[i + 1];
        if (next === '"' || next === '\\') { current += next; i += 1; continue; }
      }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; hasToken = true; continue; }
    if (/\s/.test(ch)) {
      if (hasToken) { tokens.push(current); current = ''; hasToken = false; }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote) return { error: 'unterminated_quote' };
  if (hasToken) tokens.push(current);
  if (!tokens.length) return { error: 'empty_command' };
  return { command: tokens[0], args: tokens.slice(1) };
}

function existsFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function pathHasSeparator(command) {
  return command.includes('/') || command.includes('\\');
}

function candidatesFor(command, env, platform) {
  if (pathHasSeparator(command)) {
    const out = [command];
    if (platform === 'win32' && !path.extname(command)) {
      for (const ext of ['.exe', '.cmd', '.bat', '.ps1']) out.push(command + ext);
    }
    return out.filter(existsFile);
  }
  const pathValue = env.PATH || env.Path || '';
  const dirs = String(pathValue).split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const exts = platform === 'win32'
    ? String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  const found = [];
  for (const dir of dirs) {
    const base = path.join(dir, command);
    for (const ext of exts) {
      const full = platform === 'win32' && !path.extname(base) ? base + ext : base;
      if (existsFile(full) && !found.includes(full)) found.push(full);
    }
    // A POSIX script with no extension can still be executable; try the bare path too.
    if (platform !== 'win32' && existsFile(base) && !found.includes(base)) found.push(base);
  }
  return found;
}

// Returns { path, kind } for the executable, or null when it is not on PATH.
// Prefers real executables and .cmd shims over PowerShell shims on Windows.
async function resolveExecutable(command, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const found = candidatesFor(String(command || '').trim(), env, platform);
  if (!found.length) return null;
  const rank = (file) => {
    const ext = path.extname(file).toLowerCase();
    if (platform !== 'win32') return 0;
    if (ext === '.exe' || ext === '.com') return 0;
    if (ext === '.cmd' || ext === '.bat') return 1;
    if (ext === '.ps1') return 2;
    return 3;
  };
  found.sort((a, b) => rank(a) - rank(b));
  const file = found[0];
  return { path: file, kind: platform === 'win32' ? shimKind(file) : 'exec' };
}

function shimKind(file) {
  const ext = path.extname(String(file || '')).toLowerCase();
  if (ext === '.cmd' || ext === '.bat') return 'cmd';
  if (ext === '.ps1') return 'ps1';
  return 'exec';
}

function quoteCmdArg(value) {
  const text = String(value);
  if (!/[\s"&|<>^]/.test(text)) return text;
  return '"' + text.replace(/"/g, '\\"') + '"';
}

// Builds the concrete spawn target for a resolved executable. Windows .cmd /
// .bat shims run through cmd.exe; .ps1 shims run through PowerShell.
function spawnSpec(resolved, args, options = {}) {
  const platform = options.platform || process.platform;
  const list = Array.isArray(args) ? args.map(String) : [];
  if (platform === 'win32' && resolved.kind === 'cmd') {
    const line = [resolved.path, ...list].map(quoteCmdArg).join(' ');
    // cmd /s /c wants the whole command wrapped in one extra pair of quotes,
    // and Node must pass those bytes through untouched (verbatim args).
    return { file: options.comspec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true };
  }
  if (platform === 'win32' && resolved.kind === 'ps1') {
    return {
      file: options.powershell || 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', resolved.path, ...list],
    };
  }
  return { file: resolved.path, args: list };
}

// The child gets a clean copy of the environment without Electron's run-as-node
// flag (it would turn a Node-based agent CLI into plain node) or stray API keys
// that would bill a key instead of the agent's own login.
function childEnv(env, platform) {
  const out = { ...(env || process.env) };
  const drop = new Set([
    'ELECTRON_RUN_AS_NODE',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_CLOUD_PROJECT',
  ]);
  for (const key of Object.keys(out)) {
    if (drop.has(key.toUpperCase())) delete out[key];
  }
  // Never let Electron's own Node options leak into an agent CLI.
  delete out.NODE_OPTIONS;
  if (platform !== 'win32' && !out.PATH) out.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
  return out;
}

module.exports = {
  MAX_COMMAND_LENGTH,
  parseCommandLine,
  resolveExecutable,
  spawnSpec,
  childEnv,
  candidatesFor,
};
