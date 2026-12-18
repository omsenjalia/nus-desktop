'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { evaluateAction, redactSensitiveText } = require('./decider');
const { createKillSwitch } = require('./kill-switch');
const { createAuditLogger } = require('./audit');

describe('redactSensitiveText', () => {
  it('redacts common API keys, bearer tokens, passwords, and secrets', () => {
    const input = [
      'openai=sk-proj-abc1234567890',
      'anthropic=sk-ant-api03-secret999',
      'google=AIzaSyTestKey123456789',
      'github=ghp_1234567890abcdefABCD',
      'auth=Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      'password=superSecretPass123',
      'secret=my_top_secret_token',
    ].join(' ');

    const out = redactSensitiveText(input);

    assert.ok(!out.includes('sk-proj-abc1234567890'));
    assert.ok(!out.includes('sk-ant-api03-secret999'));
    assert.ok(!out.includes('AIzaSyTestKey123456789'));
    assert.ok(!out.includes('ghp_1234567890abcdefABCD'));
    assert.ok(!out.includes('eyJhbGciOiJIUzI1NiJ9.payload.sig'));
    assert.ok(!out.includes('superSecretPass123'));
    assert.ok(!out.includes('my_top_secret_token'));
    assert.ok(out.includes('[REDACTED]'));
  });

  it('leaves normal text untouched', () => {
    const input = 'Search Desktop notes for project roadmap';
    assert.equal(redactSensitiveText(input), input);
  });
});

describe('evaluateAction (Decider Gate)', () => {
  it('rejects malformed or missing-name actions', () => {
    for (const bad of [null, undefined, {}, { risk: 'low' }, { name: '   ', risk: 'low' }]) {
      const verdict = evaluateAction(bad);
      assert.deepEqual(verdict, {
        allow: false,
        requiresConfirm: false,
        reason: 'Invalid action',
        sanitizedArgs: {},
      });
    }
  });

  it('deep-clones and sanitizes nested args without mutating original args', () => {
    const originalArgs = {
      query: 'use sk-secretKey123456',
      nested: { header: 'Bearer tok_abc123', count: 2 },
      list: ['password=hunter2', 'safe'],
    };
    const verdict = evaluateAction({ name: 'rag_search', risk: 'low', args: originalArgs });

    assert.equal(verdict.allow, true);
    assert.equal(originalArgs.query, 'use sk-secretKey123456');
    assert.ok(!verdict.sanitizedArgs.query.includes('sk-secretKey123456'));
    assert.ok(!verdict.sanitizedArgs.nested.header.includes('tok_abc123'));
    assert.equal(verdict.sanitizedArgs.nested.count, 2);
    assert.ok(!verdict.sanitizedArgs.list[0].includes('hunter2'));
    assert.equal(verdict.sanitizedArgs.list[1], 'safe');
  });

  it('blocks OS actuation and non-low risk when sensitiveActive is true', () => {
    const blocked = [
      { name: 'hands_click', risk: 'low', args: { x: 10, y: 20 } },
      { name: 'actuate', risk: 'low', args: {} },
      { name: 'type', risk: 'low', args: { text: 'abc' } },
      { name: 'click', risk: 'low', args: {} },
      { name: 'tasks_add', risk: 'medium', args: { title: 'Test' } },
      { name: 'email_send', risk: 'high', args: {} },
    ];
    for (const action of blocked) {
      const v = evaluateAction(action, { mode: 'actuate', sensitiveActive: true });
      assert.equal(v.allow, false);
      assert.equal(v.requiresConfirm, false);
      assert.equal(v.reason, 'Blocked: sensitive/password field active');
    }

    const lowNonOs = evaluateAction(
      { name: 'rag_search', risk: 'low', args: { q: 'notes' } },
      { mode: 'guide', sensitiveActive: true }
    );
    assert.equal(lowNonOs.allow, true);
    assert.equal(lowNonOs.requiresConfirm, false);
  });

  it('simulates only in dry-run mode', () => {
    for (const risk of ['low', 'medium', 'high']) {
      const v = evaluateAction({ name: 'tasks_list', risk, args: {} }, { mode: 'dry-run' });
      assert.equal(v.allow, false);
      assert.equal(v.requiresConfirm, false);
      assert.equal(v.reason, 'Dry-run mode: action simulated only');
    }
  });

  it('enforces guide mode by default: allows low, blocks medium/high OS actuation, confirms non-OS high', () => {
    for (const name of ['rag_search', 'tasks_list', 'automations_list', 'guide_highlight']) {
      const v = evaluateAction({ name, risk: 'low', args: {} });
      assert.equal(v.allow, true);
      assert.equal(v.requiresConfirm, false);
      assert.equal(v.reason, 'Allowed in guide mode');
    }

    // Default risk when unknown/omitted is 'medium', so hands_* without risk is blocked in guide mode
    for (const action of [
      { name: 'hands_click', risk: 'medium', args: {} },
      { name: 'hands_type', risk: 'high', args: {} },
      { name: 'hands_move', args: {} },
    ]) {
      const v = evaluateAction(action, { mode: 'guide' });
      assert.equal(v.allow, false);
      assert.equal(v.requiresConfirm, false);
      assert.equal(v.reason, 'Blocked in read-only guide mode');
    }

    const nonOsMedium = evaluateAction({ name: 'tasks_add', risk: 'unknown', args: { title: 'hi' } }, { mode: 'guide' });
    assert.equal(nonOsMedium.allow, true);
    assert.equal(nonOsMedium.requiresConfirm, false);

    const nonOsHigh = evaluateAction({ name: 'automation_run', risk: 'high', args: {} }, { mode: 'guide' });
    assert.equal(nonOsHigh.allow, true);
    assert.equal(nonOsHigh.requiresConfirm, true);
  });

  it('enforces actuate mode: allows low/medium, confirms high', () => {
    const low = evaluateAction({ name: 'rag_search', risk: 'low', args: {} }, { mode: 'actuate' });
    assert.equal(low.allow, true);
    assert.equal(low.requiresConfirm, false);

    const med = evaluateAction({ name: 'hands_click', risk: 'medium', args: { x: 1, y: 2 } }, { mode: 'actuate' });
    assert.equal(med.allow, true);
    assert.equal(med.requiresConfirm, false);

    const high = evaluateAction({ name: 'hands_type', risk: 'high', args: { text: 'rm' } }, { mode: 'actuate' });
    assert.equal(high.allow, true);
    assert.equal(high.requiresConfirm, true);
    assert.equal(high.reason, 'High-risk action requires confirmation');
  });
});

describe('createKillSwitch', () => {
  it('triggers on double-Esc within <= escWindowMs and ignores > escWindowMs', () => {
    let t = 0;
    const aborts = [];
    const ks = createKillSwitch({
      onAbort: (reason) => aborts.push(reason),
      escWindowMs: 1000,
      now: () => t,
    });

    assert.equal(ks.isAborted(), false);
    // First Esc at t=0 must NOT trigger
    assert.equal(ks.onKey('Escape'), false);
    assert.equal(ks.isAborted(), false);

    // Non-Esc key must not reset or trigger
    t = 500;
    assert.equal(ks.onKey('Enter'), false);
    assert.equal(ks.isAborted(), false);

    // > 1000ms later (t=1501): does NOT trigger, updates lastEscAt to 1501
    t = 1501;
    assert.equal(ks.onKey('esc'), false);
    assert.equal(ks.isAborted(), false);

    // Exactly 1000ms after 1501 (t=2501): <= escWindowMs MUST trigger
    t = 2501;
    assert.equal(ks.onKey('Escape'), true);
    assert.equal(ks.isAborted(), true);
    assert.deepEqual(aborts, ['double-esc']);
  });

  it('triggers on sudden mouse move > mouseDeltaPx and ignores small moves', () => {
    const aborts = [];
    const ks = createKillSwitch({
      onAbort: (reason) => aborts.push(reason),
      mouseDeltaPx: 40,
    });

    // First call sets baseline
    assert.equal(ks.onMouseMove(100, 100), false);
    assert.equal(ks.isAborted(), false);

    // Exact 40px move does NOT trigger (> 40 required)
    assert.equal(ks.onMouseMove(140, 100), false);
    assert.equal(ks.isAborted(), false);

    // > 40px Euclidean distance (30, 30 -> hypot = 42.426) triggers
    assert.equal(ks.onMouseMove(170, 130), true);
    assert.equal(ks.isAborted(), true);
    assert.deepEqual(aborts, ['mouse-move']);
  });

  it('is idempotent per active cycle and supports reset()', () => {
    const aborts = [];
    let t = 100;
    const ks = createKillSwitch({
      onAbort: (reason) => aborts.push(reason),
      now: () => t,
    });

    assert.equal(ks.trigger('manual'), true);
    assert.equal(ks.trigger('second'), true);
    assert.equal(ks.onMouseMove(0, 0), false);
    assert.deepEqual(aborts, ['manual']);

    ks.reset();
    assert.equal(ks.isAborted(), false);
    t = 200;
    assert.equal(ks.onKey('Escape'), false);
    t = 400;
    assert.equal(ks.onKey('Escape'), true);
    assert.deepEqual(aborts, ['manual', 'double-esc']);
  });
});

describe('createAuditLogger', () => {
  it('creates parent dirs, appends JSONL entries, and reads recent valid entries', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-test-'));
    const logPath = path.join(tmpDir, 'nested', 'logs', 'agent-audit.jsonl');

    let t = Date.UTC(2026, 11, 18, 8, 0, 0);
    const logger = createAuditLogger({ filePath: logPath, now: () => t });

    assert.deepEqual(logger.readRecent(), []);

    logger.log({ event: 'perception', window: 'VS Code' });
    t += 1000;
    logger.log({ event: 'decider', action: 'rag_search', allow: true });
    t += 1000;
    logger.log({ event: 'execute', tool: 'rag_search', ok: true });

    // Inject a malformed line and empty line to verify resilient parsing
    fs.appendFileSync(logPath, '\n{not-valid-json\n', 'utf8');

    const all = logger.readRecent(50);
    assert.equal(all.length, 3);
    assert.equal(all[0].ts, '2026-12-18T08:00:00.000Z');
    assert.equal(all[0].event, 'perception');
    assert.equal(all[2].event, 'execute');

    const lastTwo = logger.readRecent(2);
    assert.equal(lastTwo.length, 2);
    assert.deepEqual(lastTwo.map((e) => e.event), ['decider', 'execute']);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
