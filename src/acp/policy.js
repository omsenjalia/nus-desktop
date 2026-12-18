// Permission decisions for ACP tool calls. Mirrors the desktop agent's
// read-only Guide Mode default: reads and searches go through, anything that
// changes files or runs commands waits for Actuate mode (or the "allow" policy).
'use strict';

const READ_ONLY_KINDS = new Set(['read', 'search', 'think', 'fetch']);

function toolKindOf(params) {
  const toolCall = params && typeof params === 'object' ? params.toolCall : null;
  const kind = toolCall && typeof toolCall.kind === 'string' ? toolCall.kind.toLowerCase() : '';
  return kind || 'other';
}

function pickOption(options, wantAllow) {
  const list = Array.isArray(options) ? options : [];
  const firstKinds = wantAllow ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
  for (const kind of firstKinds) {
    const match = list.find((option) => option && option.kind === kind);
    if (match && match.optionId) return match;
  }
  return null;
}

// policy: 'allow' | 'guide' (read-only default) | 'deny' | (params) => boolean
function decidePermission(params, policy = 'guide') {
  let allow = false;
  if (policy === 'allow') allow = true;
  else if (policy === 'deny' || policy == null) allow = false;
  else if (typeof policy === 'function') allow = Boolean(policy(params));
  else allow = READ_ONLY_KINDS.has(toolKindOf(params));
  const chosen = pickOption(params && params.options, allow);
  if (chosen) return { outcome: { outcome: 'selected', optionId: chosen.optionId }, allow };
  return { outcome: { outcome: 'cancelled' }, allow: false };
}

module.exports = { READ_ONLY_KINDS, toolKindOf, decidePermission };
