'use strict';

const VALID_RISKS = new Set(['low', 'medium', 'high']);
const OS_ACTUATION_NAMES = new Set(['actuate', 'type', 'click']);

const SECRET_PATTERNS = [
  [/\bsk-[A-Za-z0-9_-]{4,}/g, '[REDACTED]'],
  [/\bAIza[0-9A-Za-z_-]{6,}/g, '[REDACTED]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,}/g, '[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{6,}/g, '[REDACTED]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{6,}/g, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]'],
  [/(\b(?:password|passwd|pwd|secret|token|api_?key|access_?token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&;,]+)/gi, '$1[REDACTED]'],
];

/**
 * Redacts common API keys, bearer tokens, passwords, and secrets from text.
 * @param {string} text
 * @returns {string}
 */
function redactSensitiveText(text) {
  if (typeof text !== 'string') {
    return text == null ? '' : String(text);
  }
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function sanitizeValue(value, seen = new WeakSet()) {
  if (typeof value === 'string') return redactSensitiveText(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, seen));
  }

  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = sanitizeValue(v, seen);
  }
  return out;
}

function isOsActuation(name) {
  return name.startsWith('hands_') || OS_ACTUATION_NAMES.has(name);
}

/**
 * Evaluates whether a proposed agent action may execute under the active mode and safety guards.
 * @param {{ name?: string, risk?: string, args?: object }} action
 * @param {{ mode?: 'guide'|'actuate'|'dry-run', sensitiveActive?: boolean }} [opts]
 * @returns {{ allow: boolean, requiresConfirm: boolean, reason: string, sanitizedArgs: object }}
 */
function evaluateAction(action, opts = {}) {
  if (!action || typeof action !== 'object' || typeof action.name !== 'string' || action.name.trim() === '') {
    return {
      allow: false,
      requiresConfirm: false,
      reason: 'Invalid action',
      sanitizedArgs: {},
    };
  }

  const name = action.name.trim();
  const risk = VALID_RISKS.has(action.risk) ? action.risk : 'medium';
  const mode = opts && opts.mode ? opts.mode : 'guide';
  const sensitiveActive = Boolean(opts && opts.sensitiveActive);
  const sanitizedArgs =
    action.args && typeof action.args === 'object' ? sanitizeValue(action.args) : {};
  const osActuation = isOsActuation(name);

  if (sensitiveActive && (osActuation || risk !== 'low')) {
    return {
      allow: false,
      requiresConfirm: false,
      reason: 'Blocked: sensitive/password field active',
      sanitizedArgs,
    };
  }

  if (mode === 'dry-run') {
    return {
      allow: false,
      requiresConfirm: false,
      reason: 'Dry-run mode: action simulated only',
      sanitizedArgs,
    };
  }

  if (mode === 'guide') {
    if (osActuation && risk !== 'low') {
      return {
        allow: false,
        requiresConfirm: false,
        reason: 'Blocked in read-only guide mode',
        sanitizedArgs,
      };
    }
    if (risk === 'high') {
      return {
        allow: true,
        requiresConfirm: true,
        reason: 'High-risk action requires confirmation',
        sanitizedArgs,
      };
    }
    return {
      allow: true,
      requiresConfirm: false,
      reason: 'Allowed in guide mode',
      sanitizedArgs,
    };
  }

  if (mode === 'actuate') {
    if (risk === 'high') {
      return {
        allow: true,
        requiresConfirm: true,
        reason: 'High-risk action requires confirmation',
        sanitizedArgs,
      };
    }
    return {
      allow: true,
      requiresConfirm: false,
      reason: 'Allowed in actuate mode',
      sanitizedArgs,
    };
  }

  return {
    allow: false,
    requiresConfirm: false,
    reason: `Unknown mode: ${mode}`,
    sanitizedArgs,
  };
}

module.exports = {
  evaluateAction,
  redactSensitiveText,
};
