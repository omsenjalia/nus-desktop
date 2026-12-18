'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createToolRegistry } = require('./tools');
const { createAgentRuntime, STATES } = require('./runtime');
const { createKillSwitch } = require('./kill-switch');
const { createAuditLogger } = require('./audit');

function createTempAudit() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nus-runtime-test-'));
  const filePath = path.join(dir, 'agent-audit.jsonl');
  return { dir, filePath, audit: createAuditLogger({ filePath }) };
}

describe('createToolRegistry', () => {
  it('registers, retrieves, lists, and describes risk-tiered tools', () => {
    const registry = createToolRegistry();

    registry.register({
      name: 'tasks_list',
      description: 'List active tasks',
      risk: 'low',
      parameters: { status: 'string' },
      execute: async () => [],
    });

    registry.register({
      name: 'email_send',
      description: 'Send an email',
      risk: 'high',
      parameters: { to: 'string', body: 'string' },
      execute: async () => ({ sent: true }),
    });

    assert.equal(registry.get('tasks_list').risk, 'low');
    assert.equal(registry.get('email_send').risk, 'high');
    assert.equal(registry.get('nonexistent'), undefined);
    assert.equal(registry.list().length, 2);

    const promptDesc = registry.describeForPrompt();
    assert.ok(promptDesc.includes('tasks_list'));
    assert.ok(promptDesc.includes('low'));
    assert.ok(promptDesc.includes('email_send'));
    assert.ok(promptDesc.includes('high'));
  });

  it('registers MCP tools scoped by serverName', () => {
    const registry = createToolRegistry();
    registry.registerMcpTools('gmail', [
      {
        name: 'list_messages',
        description: 'List recent emails',
        risk: 'low',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        execute: async () => [],
      },
      {
        name: 'gmail:send_message',
        description: 'Send email via Gmail',
        risk: 'high',
        execute: async () => ({ ok: true }),
      },
    ]);

    const listTool = registry.get('gmail:list_messages');
    const sendTool = registry.get('gmail:send_message');
    assert.ok(listTool);
    assert.equal(listTool.mcpServer, 'gmail');
    assert.equal(listTool.risk, 'low');
    assert.ok(sendTool);
    assert.equal(sendTool.mcpServer, 'gmail');
    assert.equal(sendTool.risk, 'high');
  });

  it('throws on invalid tool definitions', () => {
    const registry = createToolRegistry();
    assert.throws(() => registry.register({}));
    assert.throws(() => registry.register({ name: 'bad', execute: 'not-a-fn' }));
  });
});

describe('createAgentRuntime', () => {
  it('exposes expected STATES and starts in IDLE', () => {
    assert.deepEqual(STATES, {
      IDLE: 'IDLE',
      PERCEIVING: 'PERCEIVING',
      PLANNING: 'PLANNING',
      DECIDER_GATE: 'DECIDER_GATE',
      EXECUTING: 'EXECUTING',
      OBSERVING: 'OBSERVING',
    });

    const runtime = createAgentRuntime({
      llmComplete: async () => ({ type: 'final', answer: 'ok' }),
    });
    assert.equal(runtime.state(), STATES.IDLE);
  });

  it('transitions IDLE -> PERCEIVING -> PLANNING -> DECIDER_GATE -> EXECUTING -> OBSERVING -> IDLE', async () => {
    const transitions = [];
    const { audit, dir } = createTempAudit();
    const tools = createToolRegistry();
    let executedWith = null;

    tools.register({
      name: 'tasks_list',
      description: 'List tasks',
      risk: 'low',
      execute: async (args) => {
        executedWith = args;
        return [{ id: 1, title: 'Review PR' }];
      },
    });

    let callCount = 0;
    const runtime = createAgentRuntime({
      tools,
      audit,
      onState: (next) => transitions.push(next),
      llmComplete: async () => {
        callCount += 1;
        if (callCount === 1) {
          return { type: 'tool_call', tool: 'tasks_list', args: { status: 'open' } };
        }
        return { type: 'final', answer: 'You have 1 open task: Review PR.' };
      },
    });

    const result = await runtime.run('What are my open tasks?');

    assert.equal(result.status, 'completed');
    assert.equal(result.answer, 'You have 1 open task: Review PR.');
    assert.deepEqual(executedWith, { status: 'open' });
    assert.equal(runtime.state(), STATES.IDLE);

    assert.deepEqual(transitions, [
      STATES.PERCEIVING,
      STATES.PLANNING,
      STATES.DECIDER_GATE,
      STATES.EXECUTING,
      STATES.OBSERVING,
      STATES.PLANNING,
      STATES.IDLE,
    ]);

    const logs = audit.readRecent(20);
    assert.ok(logs.some((l) => l.type === 'perception'));
    assert.ok(logs.some((l) => l.type === 'decider' && l.tool === 'tasks_list'));
    assert.ok(logs.some((l) => l.type === 'tool_result' && l.tool === 'tasks_list'));

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('injects RAG context from ragSearch into planner prompt', async () => {
    let capturedPrompt = '';
    const runtime = createAgentRuntime({
      ragSearch: async (query) => [
        {
          path: 'C:/Users/demo/Desktop/project-alpha/README.md',
          snippet: `Project Alpha roadmap for ${query}`,
          score: 0.92,
        },
      ],
      llmComplete: async ({ prompt }) => {
        capturedPrompt = prompt;
        return { type: 'final', answer: 'Found Project Alpha.' };
      },
    });

    const res = await runtime.run('roadmap');
    assert.equal(res.status, 'completed');
    assert.ok(capturedPrompt.includes('Project Alpha roadmap for roadmap'));
    assert.ok(capturedPrompt.includes('project-alpha/README.md'));
  });

  it('defaults to read-only guide mode and blocks OS actuation tools', async () => {
    const tools = createToolRegistry();
    let clicked = false;
    tools.register({
      name: 'hands_click',
      description: 'Click screen coordinates',
      risk: 'medium',
      execute: async () => {
        clicked = true;
        return { clicked: true };
      },
    });

    let callCount = 0;
    const runtime = createAgentRuntime({
      tools,
      llmComplete: async () => {
        callCount += 1;
        if (callCount === 1) {
          return { type: 'tool_call', tool: 'hands_click', args: { x: 100, y: 200 } };
        }
        return { type: 'final', answer: 'Cannot click in guide mode.' };
      },
    });

    const res = await runtime.run('Click the button');
    assert.equal(clicked, false);
    assert.equal(res.status, 'completed');
    assert.equal(runtime.state(), STATES.IDLE);
  });

  it('pauses high-risk tool for onConfirm and aborts if denied', async () => {
    const tools = createToolRegistry();
    let sent = false;
    tools.register({
      name: 'email_send',
      description: 'Send email',
      risk: 'high',
      execute: async () => {
        sent = true;
        return { ok: true };
      },
    });

    let confirmRequests = 0;
    const runtime = createAgentRuntime({
      tools,
      onConfirm: async () => {
        confirmRequests += 1;
        return false;
      },
      llmComplete: async () => ({
        type: 'tool_call',
        tool: 'email_send',
        args: { to: 'a@b.com' },
      }),
    });

    const res = await runtime.run('Send email');
    assert.equal(confirmRequests, 1);
    assert.equal(sent, false);
    assert.equal(res.status, 'denied');
    assert.equal(runtime.state(), STATES.IDLE);
  });

  it('supports external runtime.confirm(id, approved) for high-risk tools', async () => {
    const tools = createToolRegistry();
    let sent = false;
    tools.register({
      name: 'email_send',
      description: 'Send email',
      risk: 'high',
      execute: async () => {
        sent = true;
        return { ok: true };
      },
    });

    let step = 0;
    let runtime;
    runtime = createAgentRuntime({
      tools,
      onEvent: (ev) => {
        if (ev.type === 'confirm_required') {
          setImmediate(() => runtime.confirm(ev.id, true));
        }
      },
      llmComplete: async () => {
        step += 1;
        if (step === 1) {
          return { type: 'tool_call', tool: 'email_send', args: { to: 'a@b.com' } };
        }
        return { type: 'final', answer: 'Email sent.' };
      },
    });

    const res = await runtime.run('Send email');
    assert.equal(sent, true);
    assert.equal(res.status, 'completed');
    assert.equal(runtime.state(), STATES.IDLE);
  });

  it('aborts mid-execution when killSwitch triggers and cleanly returns to IDLE', async () => {
    let runtime;
    const killSwitch = createKillSwitch({
      onAbort: (reason) => runtime && runtime.abort(reason),
    });
    const tools = createToolRegistry();
    let secondCallMade = false;

    tools.register({
      name: 'slow_tool',
      description: 'Slow tool',
      risk: 'low',
      execute: async () => {
        killSwitch.trigger('double-esc');
        return { done: true };
      },
    });

    let step = 0;
    runtime = createAgentRuntime({
      tools,
      killSwitch,
      llmComplete: async () => {
        step += 1;
        if (step === 1) {
          return { type: 'tool_call', tool: 'slow_tool', args: {} };
        }
        secondCallMade = true;
        return { type: 'final', answer: 'Should not reach here' };
      },
    });

    const res = await runtime.run('Run slow tool');
    assert.equal(res.status, 'aborted');
    assert.equal(res.reason, 'double-esc');
    assert.equal(secondCallMade, false);
    assert.equal(runtime.state(), STATES.IDLE);
  });

  it('cleanly resets to IDLE if llmComplete throws', async () => {
    const runtime = createAgentRuntime({
      llmComplete: async () => {
        throw new Error('LLM offline');
      },
    });

    await assert.rejects(() => runtime.run('Hello'), /LLM offline/);
    assert.equal(runtime.state(), STATES.IDLE);
  });
});
