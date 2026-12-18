'use strict';

const { evaluateAction, redactSensitiveText } = require('./decider');
const { createKillSwitch } = require('./kill-switch');
const { createToolRegistry } = require('./tools');

const STATES = Object.freeze({
  IDLE: 'IDLE',
  PERCEIVING: 'PERCEIVING',
  PLANNING: 'PLANNING',
  DECIDER_GATE: 'DECIDER_GATE',
  EXECUTING: 'EXECUTING',
  OBSERVING: 'OBSERVING',
});

function formatRagContext(hits) {
  if (!Array.isArray(hits) || hits.length === 0) {
    return '';
  }
  return hits
    .map((hit, idx) => {
      if (typeof hit === 'string') {
        return `[${idx + 1}] ${hit}`;
      }
      if (!hit || typeof hit !== 'object') {
        return '';
      }
      const loc = hit.path || hit.file || hit.source || hit.title || `doc-${idx + 1}`;
      const body = hit.snippet || hit.text || hit.content || '';
      return `[${idx + 1}] (${loc}) ${body}`.trim();
    })
    .filter(Boolean)
    .join('\n');
}

function parsePlanOutput(raw) {
  if (raw == null) {
    return { type: 'final', answer: '' };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        return parsePlanOutput(JSON.parse(trimmed));
      } catch {
        // Not valid JSON; treat as final natural-language response.
      }
    }
    return { type: 'final', answer: raw };
  }
  if (typeof raw === 'object') {
    const toolName =
      raw.tool ||
      (raw.action && raw.action.name) ||
      (raw.toolCall && raw.toolCall.name) ||
      (raw.type === 'tool_call' ? raw.name : null);

    if (typeof toolName === 'string' && toolName.trim()) {
      const args =
        raw.args ||
        (raw.action && raw.action.args) ||
        (raw.toolCall && raw.toolCall.args) ||
        raw.arguments ||
        {};
      return {
        type: 'tool_call',
        name: toolName.trim(),
        args: args && typeof args === 'object' ? args : {},
      };
    }

    const answer = raw.answer ?? raw.response ?? raw.text ?? raw.content ?? '';
    return { type: 'final', answer: typeof answer === 'string' ? answer : String(answer) };
  }
  return { type: 'final', answer: String(raw) };
}

function buildPlannerPrompt({ input, mode, perceptionSummary, ragContext, toolDesc, observations, step }) {
  const sections = [
    `Mode: ${mode}`,
    `Step: ${step}`,
    `User Input: ${input}`,
  ];

  if (perceptionSummary && Object.keys(perceptionSummary).length > 0) {
    sections.push(`Perception Summary: ${JSON.stringify(perceptionSummary)}`);
  }
  if (ragContext) {
    sections.push(`Relevant Desktop & Project Context (RAG):\n${ragContext}`);
  }
  if (toolDesc) {
    sections.push(`Available Tools:\n${toolDesc}`);
  }
  if (observations.length > 0) {
    sections.push(`Previous Observations:\n${JSON.stringify(observations)}`);
  }

  return sections.join('\n\n');
}

/**
 * Creates the unified Skydive/Freefall-inspired Agent Runtime.
 * @param {object} deps
 */
function createAgentRuntime({
  llmComplete,
  tools = createToolRegistry(),
  ragSearch = null,
  decider = { evaluateAction },
  killSwitch = createKillSwitch(),
  audit = { log: () => {} },
  onState = () => {},
  onEvent = () => {},
  onConfirm = null,
} = {}) {
  let currentState = STATES.IDLE;
  let confirmSeq = 0;
  const pendingConfirmations = new Map();
  let activeRunAbort = null;

  const evaluate =
    typeof decider === 'function'
      ? decider
      : decider && typeof decider.evaluateAction === 'function'
        ? decider.evaluateAction
        : evaluateAction;

  function setState(nextState, meta = {}) {
    const prev = currentState;
    if (prev === nextState) return;
    currentState = nextState;
    try {
      onState(nextState, prev, meta);
    } catch {
      // Never let UI listener errors break runtime state transitions.
    }
  }

  function emit(event) {
    try {
      onEvent(event);
    } catch {
      // Never let event listener errors break runtime execution.
    }
  }

  function safeAudit(entry) {
    if (!audit || typeof audit.log !== 'function') return;
    try {
      audit.log(entry);
    } catch {
      // Audit logging must not crash the agent loop.
    }
  }

  function confirm(id, approved) {
    const pending = pendingConfirmations.get(id);
    if (!pending) return false;
    pendingConfirmations.delete(id);
    pending.resolve(Boolean(approved));
    return true;
  }

  function clearPendingConfirmations() {
    for (const [, pending] of pendingConfirmations) {
      pending.resolve(false);
    }
    pendingConfirmations.clear();
  }

  function abort(reason = 'manual') {
    if (activeRunAbort && !activeRunAbort.aborted) {
      activeRunAbort.aborted = true;
      activeRunAbort.reason = reason;
      for (const wake of activeRunAbort.waiters) {
        wake();
      }
      activeRunAbort.waiters.clear();
    }
    clearPendingConfirmations();
    if (killSwitch && typeof killSwitch.trigger === 'function' && !killSwitch.isAborted()) {
      killSwitch.trigger(reason);
    }
  }

  function checkAborted() {
    if (activeRunAbort && activeRunAbort.aborted) {
      return { aborted: true, reason: activeRunAbort.reason || 'aborted' };
    }
    if (killSwitch && typeof killSwitch.isAborted === 'function' && killSwitch.isAborted()) {
      return { aborted: true, reason: (activeRunAbort && activeRunAbort.reason) || 'kill-switch' };
    }
    return { aborted: false, reason: null };
  }

  function raceWithAbort(promise) {
    return new Promise((resolve, reject) => {
      const status = checkAborted();
      if (status.aborted) {
        resolve({ __aborted: true, reason: status.reason });
        return;
      }

      let settled = false;
      const onAbortWake = () => {
        if (settled) return;
        settled = true;
        resolve({ __aborted: true, reason: (activeRunAbort && activeRunAbort.reason) || 'aborted' });
      };

      if (activeRunAbort) {
        activeRunAbort.waiters.add(onAbortWake);
      }

      Promise.resolve(promise).then(
        (value) => {
          if (activeRunAbort) activeRunAbort.waiters.delete(onAbortWake);
          if (settled) return;
          settled = true;
          resolve({ __aborted: false, value });
        },
        (err) => {
          if (activeRunAbort) activeRunAbort.waiters.delete(onAbortWake);
          if (settled) return;
          settled = true;
          reject(err);
        }
      );
    });
  }

  async function requestConfirmation({ action, verdict, step }) {
    confirmSeq += 1;
    const id = `confirm-${confirmSeq}`;
    const decisionPromise = new Promise((resolve) => {
      pendingConfirmations.set(id, { resolve });
    });

    emit({
      type: 'confirm_required',
      id,
      step,
      action: { name: action.name, risk: action.risk, args: verdict.sanitizedArgs },
      reason: verdict.reason,
    });

    if (typeof onConfirm === 'function') {
      try {
        const res = onConfirm({
          id,
          step,
          action: { name: action.name, risk: action.risk, args: verdict.sanitizedArgs },
          reason: verdict.reason,
          verdict,
        });
        if (typeof res === 'boolean') {
          confirm(id, res);
        } else if (res && typeof res.then === 'function') {
          res.then(
            (val) => {
              if (typeof val === 'boolean') confirm(id, val);
            },
            () => confirm(id, false)
          );
        }
      } catch {
        confirm(id, false);
      }
    }

    const raced = await raceWithAbort(decisionPromise);
    pendingConfirmations.delete(id);
    if (raced.__aborted) {
      return { aborted: true, approved: false, reason: raced.reason };
    }
    return { aborted: false, approved: Boolean(raced.value), reason: null };
  }

  async function run(input, opts = {}) {
    if (currentState !== STATES.IDLE) {
      throw new Error(`AgentRuntime is busy (state: ${currentState})`);
    }
    if (typeof llmComplete !== 'function') {
      throw new Error('createAgentRuntime requires an llmComplete function');
    }

    const mode = opts.mode || 'guide';
    const maxSteps = Number.isInteger(opts.maxSteps) && opts.maxSteps > 0 ? opts.maxSteps : 8;
    const sensitiveActive = Boolean(opts.sensitiveActive);
    const observations = [];

    if (killSwitch && typeof killSwitch.reset === 'function') {
      killSwitch.reset();
    }
    activeRunAbort = { aborted: false, reason: null, waiters: new Set() };

    const abortResult = (reason) => {
      safeAudit({ type: 'abort', reason, mode, stepsCompleted: observations.length });
      emit({ type: 'abort', reason });
      return { status: 'aborted', reason, steps: observations, mode };
    };

    try {
      // 1. PERCEIVING
      setState(STATES.PERCEIVING, { mode });
      let ragHits = [];
      if (typeof ragSearch === 'function') {
        try {
          const rawHits = await ragSearch(input, { limit: opts.ragLimit || 5 });
          ragHits = Array.isArray(rawHits) ? rawHits : rawHits && Array.isArray(rawHits.hits) ? rawHits.hits : [];
        } catch (err) {
          emit({ type: 'rag_error', error: err.message });
        }
      }

      const abortedAfterPerceive = checkAborted();
      if (abortedAfterPerceive.aborted) {
        return abortResult(abortedAfterPerceive.reason);
      }

      const ragContext = formatRagContext(ragHits);
      const perceptionSummary = {
        mode,
        sensitiveActive,
        window: opts.perception || null,
        ragHitCount: ragHits.length,
      };

      safeAudit({
        type: 'perception',
        mode,
        input: redactSensitiveText(String(input || '')),
        sensitiveActive,
        ragHitCount: ragHits.length,
      });
      emit({ type: 'perception', summary: perceptionSummary, ragHits });

      const toolDesc = tools && typeof tools.describeForPrompt === 'function' ? tools.describeForPrompt() : '';
      const system =
        `You are an agentic desktop assistant running in "${mode}" mode. ` +
        `Follow safety rules strictly and use registered tools when needed.`;

      // 2. Multi-step PLANNING -> DECIDER_GATE -> EXECUTING -> OBSERVING loop
      for (let step = 1; step <= maxSteps; step += 1) {
        const prePlanAbort = checkAborted();
        if (prePlanAbort.aborted) {
          return abortResult(prePlanAbort.reason);
        }

        setState(STATES.PLANNING, { step });
        const prompt = buildPlannerPrompt({
          input,
          mode,
          perceptionSummary,
          ragContext,
          toolDesc,
          observations,
          step,
        });

        const llmRaced = await raceWithAbort(
          llmComplete({
            system,
            prompt,
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: prompt },
            ],
            step,
            mode,
            perception: perceptionSummary,
            ragContext,
            tools: tools && typeof tools.list === 'function' ? tools.list() : [],
          })
        );

        if (llmRaced.__aborted || checkAborted().aborted) {
          return abortResult(llmRaced.reason || checkAborted().reason);
        }

        const plan = parsePlanOutput(llmRaced.value);
        if (plan.type === 'final') {
          safeAudit({
            type: 'final',
            step,
            answer: redactSensitiveText(plan.answer),
          });
          emit({ type: 'final', step, answer: plan.answer });
          return {
            status: 'completed',
            answer: plan.answer,
            steps: observations,
            mode,
          };
        }

        // 3. DECIDER_GATE
        setState(STATES.DECIDER_GATE, { step, tool: plan.name });
        const registeredTool = tools && typeof tools.get === 'function' ? tools.get(plan.name) : undefined;
        const risk = registeredTool ? registeredTool.risk : 'medium';
        const verdict = evaluate(
          { name: plan.name, risk, args: plan.args },
          { mode, sensitiveActive }
        );

        safeAudit({
          type: 'decider',
          step,
          tool: plan.name,
          risk,
          allow: verdict.allow,
          requiresConfirm: verdict.requiresConfirm,
          reason: verdict.reason,
          args: verdict.sanitizedArgs,
        });
        emit({ type: 'decider', step, tool: plan.name, verdict });

        if (!verdict.allow) {
          observations.push({
            step,
            tool: plan.name,
            blocked: true,
            reason: verdict.reason,
          });
          setState(STATES.OBSERVING, { step, tool: plan.name, blocked: true });
          emit({ type: 'observation', step, tool: plan.name, blocked: true, reason: verdict.reason });
          continue;
        }

        if (verdict.requiresConfirm) {
          const confirmRes = await requestConfirmation({
            action: { name: plan.name, risk },
            verdict,
            step,
          });
          if (confirmRes.aborted || checkAborted().aborted) {
            return abortResult(confirmRes.reason || checkAborted().reason);
          }
          if (!confirmRes.approved) {
            safeAudit({ type: 'confirm_denied', step, tool: plan.name });
            emit({ type: 'confirm_denied', step, tool: plan.name });
            return {
              status: 'denied',
              aborted: true,
              reason: 'Confirmation denied',
              tool: plan.name,
              steps: observations,
              mode,
            };
          }
        }

        // 4. EXECUTING
        const preExecAbort = checkAborted();
        if (preExecAbort.aborted) {
          return abortResult(preExecAbort.reason);
        }

        setState(STATES.EXECUTING, { step, tool: plan.name });

        let execResult;
        let execError = null;
        if (!registeredTool) {
          execError = `Unknown tool: ${plan.name}`;
        } else {
          const execRaced = await raceWithAbort(
            registeredTool.execute(verdict.sanitizedArgs, {
              mode,
              step,
              sensitiveActive,
            })
          );
          if (execRaced.__aborted || checkAborted().aborted) {
            return abortResult(execRaced.reason || checkAborted().reason);
          }
          execResult = execRaced.value;
        }

        safeAudit({
          type: 'tool_result',
          step,
          tool: plan.name,
          ok: !execError,
          error: execError || undefined,
        });
        emit({
          type: 'tool_result',
          step,
          tool: plan.name,
          ok: !execError,
          result: execResult,
          error: execError,
        });

        // 5. OBSERVING
        setState(STATES.OBSERVING, { step, tool: plan.name });
        const observation = execError
          ? { step, tool: plan.name, error: execError }
          : { step, tool: plan.name, args: verdict.sanitizedArgs, result: execResult };
        observations.push(observation);
        emit({ type: 'observation', ...observation });
      }

      return {
        status: 'max_steps',
        answer: '',
        steps: observations,
        mode,
      };
    } catch (err) {
      safeAudit({ type: 'error', message: redactSensitiveText(err && err.message ? err.message : String(err)) });
      emit({ type: 'error', error: err });
      throw err;
    } finally {
      clearPendingConfirmations();
      activeRunAbort = null;
      setState(STATES.IDLE);
    }
  }

  return {
    run,
    abort,
    state: () => currentState,
    confirm,
  };
}

module.exports = {
  STATES,
  createAgentRuntime,
};
