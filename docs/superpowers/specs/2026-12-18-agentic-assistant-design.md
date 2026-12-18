# Design: Skydive/Freefall Agentic Assistant & Desktop RAG (`nus-desktop`)

**Date:** 2026-12-18  
**Approach:** B — Agentic Core + General Tasks/Memory + Desktop/Projects RAG  
**Research Basis:** [research-skydive-freefall.md](file:///C:/Users/Om%20Senjalia/Desktop/nus-desktop/docs/research-skydive-freefall.md)

---

## 1. Intent & Goals

Transform `nus-desktop` from a single-turn **Semester AI** into a **personalized, Skydive/Freefall-inspired Agentic AI Assistant** that:
1. **Knows your world (Desktop & Projects RAG):** Automatically indexes configured local folders (defaulting to `~/Desktop` and project workspaces) into the existing `companion/src/recall` BM25 + embedding index, and injects relevant personal context into every agent turn.
2. **Acts safely & fast (Skydive/Freefall Loop):** Replaces single-turn `studentSummary()` JSON parsing with a unified state machine:
   `IDLE → PERCEIVING → PLANNING → DECIDER_GATE → EXECUTING → OBSERVING`
3. **Supports future integrations cleanly:** Provides a risk-tiered **Tool + MCP Registry** (`low` auto-run, `medium` notify/guide, `high` HITL confirmation) so future connectors (NSE stock portfolio, Gmail, brokers) plug in without changing the core loop.
4. **Keeps general personal-ops:** Retains `tasks`, `task_steps`, `reminders`, `automations` (cron), and OAuth (`integrations`) while **removing** the semester-only silo (`courses`, `grade_weights`, `assignments`, `projectedGpa`, syllabus extraction, professor email templates).

### Non-Goals & Anti-Goals
- **Non-Goal:** Building NSE or Gmail connectors right now (only the pluggable Tool/MCP + OAuth foundation).
- **Anti-Goal:** Silent autonomous OS control without a kill switch, or sending raw password/sensitive-field pixels to LLMs.

---

## 2. Architecture

### A. Unified Agent Runtime (`src/agent/` + `companion/src/`)
Unify `src/ai.js` and `companion/src/llm.js` behind a single provider/streaming runtime (`src/ai-providers.js` + `src/agent/runtime.js`) supporting all 10 configured providers:
- **Perception ("Eyes"):** Combines active window/probe context (`companion/src/win/probe.ps1`, `ocr.ps1`), current tasks/reminders, and **RAG Recall** results.
- **Planner ("Brain"):** Streaming LLM turn with tool-calling / structured step emission.
- **Fast Decider Gate:** Validates each proposed action against:
  - Risk tier (`low` / `medium` / `high`)
  - Mode (`guide` read-only overlay by default vs. `actuate` vs. `dry-run`)
  - Sensitive-field / password guard
- **Executor ("Hands" / Tools / MCP):** Dispatches `tasks`/`reminders`/`automations` CRUD, `recall` search, `guide` overlay highlights, `hands`/`reflex` OS actions, and registered MCP tools.
- **Safety & Audit:**
  - Global **Kill Switch**: double-`Esc` (within 1s) or sudden user mouse movement aborts active execution immediately.
  - **JSONL Audit Log**: Every perception summary, decider verdict, and tool/action execution logged to `<userData>/logs/agent-audit.jsonl`.

### B. Personalized Desktop & Projects RAG (`companion/src/recall/` + `src/rag/`)
Wire `companion/src/recall/` (`ingest.js`, `bm25.js`, `embed.js`, `watcher.js`, `recall.js`) directly into the main agent loop:
- **Indexed Sources:** User-configurable workspace roots (default: `~/Desktop`, excluding `node_modules`, `.git`, `dist`, binaries, and secrets/env files) + imported notes/sources.
- **Incremental Watcher:** Watches configured folders for changes and updates the BM25 + vector index without blocking the Electron UI.
- **Automatic Context Injection:** Every chat/voice/agent turn queries `recall` for top-K relevant snippets (with file path citations) so the assistant knows what projects exist on Desktop and what they contain.

### C. Radical Subtraction (Semester AI Removal)
- **Remove/Archive:** `src/assistant.js` (semester intents), `src/logic.js` (`rankedToday`, `projectedGpa`), `src/draft.js`, `src/style.js`, `src/outlook.js` (professor email templates), syllabus PDF/DOCX extraction in `src/ai.js`, and semester/courses/GPA UI views in `renderer/app.js` & `renderer/index.html`.
- **Keep & Wire as Agent Tools:** `tasks`, `task_steps`, `reminders`, `automations` (`src/scheduled-ai.js`, `src/cron.js`), `gcal` / OAuth (`src/auth.js`, `src/gcal.js`), and `sources` in `src/db.js`.

---

## 3. Verification & Proof Bar
1. `npm install` succeeds cleanly.
2. `npm test` passes 100% (existing security/contract/db/cron/theme tests + new unit tests for the Agent Loop, Decider Gate, Kill Switch, Audit Logger, and Desktop RAG indexer).
3. `npm run smoke` boots and exits cleanly with code 0.
4. `npm run dist:check` passes with zero secret/security violations.
