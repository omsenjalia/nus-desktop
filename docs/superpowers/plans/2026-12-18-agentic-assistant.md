# Agentic AI Assistant & Desktop RAG Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Refactor `nus-desktop` from a single-turn Semester AI into a Skydive/Freefall-inspired Agentic AI Assistant with Desktop/Projects RAG, a risk-tiered Tool/MCP registry, Guide Mode by default, a global kill switch, sensitive-field masking, and JSONL audit logging.

**Architecture:** Extract a clean `src/agent/` core (Decider Gate, Kill Switch, JSONL Audit Logger, Risk-Tiered Tool/MCP Registry, and `IDLE → PERCEIVING → PLANNING → DECIDER_GATE → EXECUTING → OBSERVING` Runtime) plus `src/rag/desktop-indexer.js` for local Desktop/project RAG. Remove the Semester-AI silo (`src/assistant.js`, `src/logic.js`, `src/draft.js`, `src/style.js`, `src/outlook.js`, syllabus extraction, and semester UI tabs) while keeping `tasks`, `reminders`, `automations`, and OAuth (`integrations`) wired as agent tools.

**Tech Stack:** Electron 43, Node.js (`>=18`, `node:test`), `sql.js`, `@anthropic-ai/sdk`, `@google/genai`, `openai`, vanilla JS/HTML/CSS renderer.

**Spec:** [2026-12-18-agentic-assistant-design.md](file:///C:/Users/Om%20Senjalia/Desktop/nus-desktop/docs/superpowers/specs/2026-12-18-agentic-assistant-design.md)

## Global Constraints

- Default mode is **read-only Guide Mode** (`mode: 'guide'`); autonomous OS actuation requires explicit `mode: 'actuate'` and passes through the Decider Gate.
- Global **Kill Switch** must abort active agent runs on double-`Esc` within `1000ms` or sudden user mouse movement (`> 40px` delta during `EXECUTING`).
- Never send password/secret fields or `.env`/key files to LLMs or RAG indexers (`SecureField` / secret-file redaction).
- Every agent perception summary, decider verdict, and tool execution must append a line to `<userData>/logs/agent-audit.jsonl`.
- `npm test`, `npm run smoke`, and `npm run dist:check` must pass with zero security-contract or shipped-secret regressions.

## Review Focus

- `DeciderGate` receiving malformed/unknown tool calls or `high`-risk actions in `guide` mode must never execute them.
- `KillSwitch` receiving rapid `Esc` presses > `1000ms` apart must NOT trigger, while `<= 1000ms` MUST trigger abort.
- `DesktopIndexer` must skip `node_modules`, `.git`, `dist`, binary files, and `.env*` / `*.pem` / `*.key` / `*secret*` files even when inside `~/Desktop`.
- `AgentRuntime` must cleanly transition back to `IDLE` on error or abort without leaving dangling listeners or pending confirmations.
- Removing Semester AI must not break `src/security-contract.test.js`, `src/shipped-secrets.test.js`, or `src/ui-contract.test.js`.

---

### Task 1: Agent Safety Core — Decider Gate, Kill Switch & JSONL Audit Logger

**Files:**
- Create: `src/agent/decider.js`
- Create: `src/agent/kill-switch.js`
- Create: `src/agent/audit.js`
- Test: `src/agent/agent-safety.test.js`

**Interfaces:**
- Produces:
  - `src/agent/decider.js`: `evaluateAction(action, { mode, sensitiveActive }) -> { allow: boolean, requiresConfirm: boolean, reason: string, sanitizedArgs: object }` and `redactSensitiveText(text) -> string`
  - `src/agent/kill-switch.js`: `createKillSwitch({ onAbort, escWindowMs, mouseDeltaPx, now }) -> { onKey(key), onMouseMove(x, y), trigger(reason), reset(), isAborted() }`
  - `src/agent/audit.js`: `createAuditLogger({ filePath, now }) -> { log(entry), readRecent(limit) }`

- [ ] **Step 1: Write failing tests in `src/agent/agent-safety.test.js`** covering `evaluateAction` (low/medium/high risk in `guide` vs `actuate` vs `dry-run`, `sensitiveActive` blocking, `redactSensitiveText`), `createKillSwitch` (double-Esc `<=1000ms` aborts, `>1000ms` does not, mouse delta `>40px` aborts), and `createAuditLogger` (appends valid JSONL and reads recent entries).
- [ ] **Step 2: Run `node --test src/agent/agent-safety.test.js` to verify failure.**
- [ ] **Step 3: Implement `src/agent/decider.js`, `src/agent/kill-switch.js`, and `src/agent/audit.js`.**
- [ ] **Step 4: Run `node --test src/agent/agent-safety.test.js` to verify pass.**

---

### Task 2: Risk-Tiered Tool & MCP Registry + Unified Agent Runtime

**Files:**
- Create: `src/agent/tools.js`
- Create: `src/agent/runtime.js`
- Test: `src/agent/runtime.test.js`

**Interfaces:**
- Consumes: `evaluateAction` (`src/agent/decider.js`), `createKillSwitch` (`src/agent/kill-switch.js`), `createAuditLogger` (`src/agent/audit.js`).
- Produces:
  - `src/agent/tools.js`: `createToolRegistry() -> { register(tool), registerMcpTools(serverName, tools), get(name), list(), describeForPrompt() }`
  - `src/agent/runtime.js`: `STATES` (`IDLE`, `PERCEIVING`, `PLANNING`, `DECIDER_GATE`, `EXECUTING`, `OBSERVING`), `createAgentRuntime({ llmComplete, tools, ragSearch, decider, killSwitch, audit, onState, onEvent, onConfirm }) -> { run(input, opts), abort(reason), state(), confirm(id, approved) }`

- [ ] **Step 1: Write failing tests in `src/agent/runtime.test.js`** covering state transitions (`IDLE -> PERCEIVING -> PLANNING -> DECIDER_GATE -> EXECUTING -> OBSERVING -> IDLE`), RAG context injection into planner prompt, `high`-risk tool pausing for `onConfirm` and aborting if denied, and `killSwitch` aborting mid-execution.
- [ ] **Step 2: Run `node --test src/agent/runtime.test.js` to verify failure.**
- [ ] **Step 3: Implement `src/agent/tools.js` and `src/agent/runtime.js`.**
- [ ] **Step 4: Run `node --test src/agent/runtime.test.js` to verify pass.**

---

### Task 3: Desktop & Projects RAG Indexer

**Files:**
- Create: `src/rag/desktop-indexer.js`
- Test: `src/rag/desktop-indexer.test.js`

**Interfaces:**
- Produces:
  - `src/rag/desktop-indexer.js`: `createDesktopIndexer({ roots, maxFileBytes, chunkChars }) -> { indexAll(), search(query, { limit }), stats(), formatContextBlock(hits), startWatch(), stopWatch() }`

- [ ] **Step 1: Write failing tests in `src/rag/desktop-indexer.test.js`** using a temp directory with project files, markdown notes, `node_modules/`, `.git/`, and `.env` secrets — verifying `indexAll()` indexes project/note files, skips `node_modules`/`.git`/`.env`, and `search()` ranks relevant snippets with file citations.
- [ ] **Step 2: Run `node --test src/rag/desktop-indexer.test.js` to verify failure.**
- [ ] **Step 3: Implement `src/rag/desktop-indexer.js`** (BM25-style term scoring + path/title boosting + `fs.watch` incremental refresh + secret/binary exclusion).
- [ ] **Step 4: Run `node --test src/rag/desktop-indexer.test.js` to verify pass.**

---

### Task 4: Radical Subtraction & Main/Preload/Renderer Integration

**Files:**
- Remove: `src/assistant.js`, `src/logic.js`, `src/draft.js`, `src/style.js`, `src/outlook.js`
- Modify: `src/ai.js`, `src/main.js`, `src/preload.js`, `renderer/index.html`, `renderer/app.js`
- Update/Fix tests: `src/ui-contract.test.js` (and any test referencing removed semester files/UI)

- [ ] **Step 1: Remove semester-only modules** (`src/assistant.js`, `src/logic.js`, `src/draft.js`, `src/style.js`, `src/outlook.js`) and syllabus extraction from `src/ai.js`.
- [ ] **Step 2: Wire `AgentRuntime`, `ToolRegistry` (with `tasks`, `reminders`, `automations`, `rag_search`, `guide_highlight`, `hands_act`), and `DesktopIndexer` (`~/Desktop`) into `src/main.js` and `src/preload.js`.**
- [ ] **Step 3: Update `renderer/index.html` and `renderer/app.js`** to remove the `semester` / `email` tabs and wire the unified Agentic Assistant + Desktop RAG status/reindex + mode/kill-switch/confirm UI.
- [ ] **Step 4: Run `npm test` and fix any contract/test issues.**

---

### Task 5: Full Verification

- [ ] **Step 1: Run `npm test`** and confirm 100% pass.
- [ ] **Step 2: Run `npm run smoke`** and confirm clean boot & exit code 0.
- [ ] **Step 3: Run `npm run dist:check`** and confirm security checks pass.
- [ ] **Step 4: Update `graphify`** (`graphify update .`) so the MCP graph reflects the refactored codebase.
