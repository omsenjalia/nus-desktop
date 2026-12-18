# Research: OpenAI Skydive & Open-Source Alternatives (Freefall, Dive Makeup, Opensky, Localdive)

**Date:** 2026-12-18  
**Target Codebase:** `nus-desktop` (Electron desktop application in `C:\Users\Om Senjalia\Desktop\nus-desktop`)  
**Purpose:** Synthesize primary-source architectural patterns from OpenAI's **Skydive** and its open-source ecosystem (**Freefall**, **Dive Makeup**, **Opensky**, **Localdive**) to guide refactoring `nus-desktop` from a "semester AI" into an "agentic AI assistant."

---

## 1. OpenAI Skydive: Architecture & Design Model

### 1.1 Overview & Paradigm Shift
Released on December 14, 2026 ("Meet Skydive: Use your computer at the speed of thought"), **Skydive** is OpenAI's real-time, voice- and text-controlled computer-use interface integrated directly into the **ChatGPT desktop app** (initially macOS, with Windows planned) for ChatGPT Pro and Business Premium tiers ([OpenAI — Meet Skydive][openai-skydive], [ChatGPT Help][chatgpt-help]).

Traditional computer-use agents were bottlenecked by a synchronous, turn-based polling loop:
> *Capture static screenshot $\rightarrow$ upload $\rightarrow$ reason $\rightarrow$ emit click/type $\rightarrow$ wait $\rightarrow$ repeat*

On **OSWorld 2.1**, legacy screenshot-polling agents averaged ~11 minutes per complex multi-app task ([OpenAI][openai-arch], [YouTube/OSWorld][yt-osworld]). Skydive replaces this loop with a **continuous multimodal streaming architecture** powered by the GPT-6 model family (specifically **GPT-6.1 Terra** elements), cutting average OSWorld 2.1 task completion to ~2 minutes—**17× faster** on Default tier and **26× faster** on Fastest tier, executing upwards of **300 actions per minute** ([OpenAI][openai-arch], [DataCamp][datacamp], [YouTube][yt-speed]).

### 1.2 Core Architectural Pillars

| Dimension | Skydive Implementation | Source |
| :--- | :--- | :--- |
| **Visual Perception** | Continuous live desktop video stream (using native OS capture such as macOS `ScreenCaptureKit` / H.264) rather than discrete screenshots; model observes animations and UI state transitions while acting. | [AI Agents Kit][aiagentskit], [OpenAI][openai-arch], [DataCamp][datacamp] |
| **Audio / Voice** | Direct raw **audio-token streaming** into the multimodal model (no separate STT transcription round-trip), enabling **mid-sentence interruptions** and simultaneous voice + text steering. | [OpenAI][openai-skydive-2], [AI Agents Kit][aiagentskit], [Scaler][scaler] |
| **UI & Overlay Model** | Lightweight floating control bar summoned via `Control + Space`; renders a **custom agent cursor** and an **on-screen graphical overlay canvas** (circles, highlights, text notes, workflow traces) for *guided* vs. *autonomous* modes. | [DataCamp][datacamp], [OpenAI][openai-arch], [Runable][runable] |
| **Execution Tiers** | User-configurable velocity profiles (e.g., *Deliberate*, *Balanced*, *Fast/Fastest*) controlling action pacing and mouse-tracking speed. | [OpenAI][openai-arch], [Runable][runable] |
| **OS Trust & Permissions** | Requires explicit native OS grants: **Screen Recording** (vision) and **Accessibility** (mouse/keyboard actuation). | [ChatGPT Help][chatgpt-help], [Founderz][founderz] |
| **Safety & Kill Switches** | Real-time **pre-action review safeguards** (scanning intended clicks/keystrokes/speech concurrently); HITL confirmation prompts for destructive/external actions; instant abort via **moving the physical mouse**, **double-pressing `Esc` within 1s**, or clicking **Stop**. | [OpenAI][openai-arch], [OpenAI Safety][openai-safety], [Founderz][founderz] |
| **Privacy & Enterprise** | Raw video frames and audio tokens are **not stored or retained** by default; Business/Enterprise deployments respect MDM and administrative preference domains. | [OpenAI][openai-arch], [ChatGPT Help Ent][chatgpt-ent], [Toloka][toloka] |

---

## 2. Open-Source Alternatives

Following Skydive's launch, several MIT/open-source desktop agents emerged to remove OS lock-in (Windows/Linux support), proprietary model lock-in (**Bring Your Own Model / BYOM**), and cloud telemetry.

### 2.1 Freefall (`walidboulanouar/freefall`)
- **Repository:** [https://github.com/walidboulanouar/freefall](https://github.com/walidboulanouar/freefall) (MIT License) ([GitHub][freefall-gh], [Freefall.run][freefall-run]).
- **Split Native-Client + Python-Brain Architecture:**
  - **Native Client (Swift 6 on macOS; preview builds for Windows/Linux):** Menu-bar app handling native screen capture (`ScreenCaptureKit`), push-to-talk audio, OS Accessibility actuation, and client-side privacy masking ([Flavio Copes][flaviocopes], [YouTube][yt-freefall]).
  - **Python Brain (`.venv` / `uv`):** Local reasoning/orchestration process communicating with the native client over a **local WebSocket bridge** ([Flavio Copes][flaviocopes]).
- **Planner + Fast Decider + Streaming Action Loop:**
  - **Planner:** Heavy multimodal model proposes multi-step actions incrementally.
  - **Typed Decider (`p50 ~23ms`):** A lightweight, structured-output decision engine answers bounded gating questions (*"Is this speech meant for me?"*, *"Is the previous step complete?"*, *"Is this action risky?"*) without waiting for full LLM turns ([Timeshining][timeshining], [Xiaohu][xiaohu], [YouTube][yt-freefall]).
  - **Streaming Action Loop:** Parses and dispatches actions **line-by-line** as the planner streams output, overlapping reasoning, safety checks, and execution ([Medium][medium-ff], [Xiaohu][xiaohu]).
- **Operating Modes & Safety:**
  - **Modes:** *Dry-run* (simulate only), *Guide Mode* (on-screen visual annotations without taking pointer control), and *Background Mode* ([Notebookcheck][nb-ff], [SkillsLLM][skillsllm]).
  - **Client-Side Privacy Masking:** `SecureFieldMask.swift` blacks out focused password/sensitive fields *before* frames leave the client ([YouTube][yt-freefall]).
  - **BYOM:** Supports OpenAI, Anthropic, Gemini, DeepSeek, OpenRouter, and local inference via **Ollama**, **LM Studio**, or **vLLM** ([OpenSourceAlternatives][osa-ff]).
  - **Kill Switch:** Double-press `Esc` immediately halts execution and releases any held modifier keys ([AyAutomate][ayautomate]).

### 2.2 Dive Makeup (`web-casa/divemakeup`)
- **Repository:** `web-casa/divemakeup` on GitHub ([GitHub][divemakeup-gh]).
- **Architecture:** Pure **Go** (`CGO_ENABLED=0`), zero-Electron/WebView binary (~30 MB) for macOS, Windows, and Linux (preview), strictly separating GPU-rendered UI from a pure-Go core ([GitHub][divemakeup-gh], [Notebookcheck][nb-dm]).
- **Read-Only Visual Tutor by Default:** Starts in a **click-through annotation mode**; mouse/keyboard actuation is locked until the user explicitly opts in. Automatically pauses when sensitive fields (e.g., password managers) are active, and aborts on double-`Esc` or mouse movement ([Notebookcheck][nb-dm]).
- **MCP Integration:** Ships a built-in **Model Context Protocol (MCP)** server alongside BYOK support (Qwen Omni Realtime, Gemini, OpenAI/Anthropic) ([GitHub][divemakeup-gh]).

### 2.3 Opensky (`saadkamal/opensky`)
- **Repository:** `saadkamal/opensky` on GitHub ([GitHub][opensky-gh]).
- **Architecture:** JavaScript/TypeScript cross-platform app with signed installers for **macOS, Windows, and Linux** ([GitHub][opensky-gh]).
- **5-Stage Closed-Loop Flow:** Compact overlay command bar executing:
  1. Text/voice input $\rightarrow$ 2. Local intent parsing $\rightarrow$ 3. Safety/approval check $\rightarrow$ 4. Native execution dispatch (`open`, `label`, UI verbs) $\rightarrow$ 5. User feedback ([YouTube][yt-opensky]).
- **Model Flexibility:** Supports cloud endpoints (ChatGPT, Gemini Live, OpenRouter) and offline stacks (**Ollama + Whisper**) ([Daily.dev][dailydev-os]).

### 2.4 Localdive (`EschatiaLabs/localdive`)
- **Repository:** `EschatiaLabs/localdive` on GitHub ([GitHub][localdive-gh]).
- **Decoupled "Brain + Eyes + Voice" Config:** Uses `src/localdive/models.toml` to independently pair a reasoning **Brain** model, a visual grounding **Eyes** model (e.g., Qwen-VL via Ollama), and local **Voice** (e.g., VoxCPM) across hardware-tiered profiles (*tiny*, *balanced*, *max*) ([GitHub][localdive-gh], [Daily.dev][dailydev-ld]).
- **Strict Trust Boundary & Auditability:**
  - Zero telemetry / zero account; all frames and audio stay local.
  - **Indirect Prompt-Injection Defense:** Screen text is explicitly tagged/treated as **untrusted data** that cannot authorize privileged actions; risky actuators require explicit confirmation unless `--yolo` is set ([GitHub][localdive-gh]).
  - **JSONL Audit Log:** Every proposed and executed action is persistently logged locally in JSONL format ([GitHub][localdive-gh]).
  - **MCP Native:** Exposes `localdive mcp` for integration with external agent clients ([GitHub][localdive-gh]).

---

## 3. Architectural Synthesis for `nus-desktop`

### 3.1 Current `nus-desktop` Baseline
Based on [package.json](file:///C:/Users/Om%20Senjalia/Desktop/nus-desktop/package.json) and `src/`, `nus-desktop` is currently an **Electron 43** application (`src/main.js`, `src/preload.js`) with:
- Multi-provider LLM wrappers (`src/ai.js`, `src/ai-providers.js`, `@anthropic-ai/sdk`, `@google/genai`, `openai`).
- Local voice/STT (`src/stt-local.js`, `src/whisper-server.js`, `sherpa-onnx-node`).
- Local persistence & scheduled tasks (`src/db.js` via `sql.js`, `src/vault-notes.js`, `src/cron.js`, `src/scheduled-ai.js`).
- A `companion/` module and `src/assistant.js` / `src/draft.js`.

This represents a classic **"semester AI" / turn-based assistant**: request-response chat, scheduled background prompts, and local note/calendar helpers, rather than a continuous, tool-using, screen-aware desktop agent.

### 3.2 Target Patterns to Adopt

1. **Decouple the "Brain", "Eyes", and "Fast Decider" (Freefall + Localdive Pattern)**
   - **Why:** Running a single frontier VLM turn for every micro-decision creates multi-second latency.
   - **How in `nus-desktop`:**
     - **Eyes (Perception):** Replace on-demand screenshots with a throttled/diff-based frame buffer (or continuous stream) in `src/`, masking sensitive windows/fields client-side before encoding.
     - **Fast Decider:** Route bounded binary/enum checks (*"is this voice utterance directed at the assistant?"*, *"did the UI state change after the last tool call?"*, *"is this action destructive?"*) to a small fast model or structured-output call.
     - **Planner (Brain):** Keep complex multi-step reasoning on the user's selected provider in `src/ai-providers.js`, streaming **incremental tool calls** rather than waiting for full prose responses.

2. **Local IPC / WebSocket Bridge + Tool-Use Agent Loop (Freefall + Opensky Pattern)**
   - **State Machine:** `IDLE` $\rightarrow$ `LISTENING / PERCEIVING` $\rightarrow$ `PLANNING (streaming)` $\rightarrow$ `DECIDER_GATE (safety + completion)` $\rightarrow$ `EXECUTING (tool/actuator)` $\rightarrow$ `OBSERVING` (loop until done or interrupted).
   - **Unified Tool Registry (MCP-compatible):** Expose both **API/OS tools** (filesystem, `vault-notes`, `gcal`, `outlook`, shell) and **GUI actuators** (click, type, scroll, window focus) behind a single schema with explicit risk tiers (`read`, `write_local`, `external_side_effect`, `destructive`).

3. **Default-Safe "Guide Mode" + Transparent Overlay (Skydive + Dive Makeup Pattern)**
   - Start screen-aware assistance in **read-only Guide Mode** (transparent click-through Electron `BrowserWindow` overlay that highlights UI targets and draws step annotations) before granting autonomous pointer/keyboard control.
   - Support **Dry-Run** mode for testing workflows safely.

4. **Non-Negotiable Safety, Trust Boundaries & Auditability (Skydive + Localdive Pattern)**
   - **Untrusted Screen Content:** Treat OCR/DOM/screen pixels as untrusted data in system prompts to mitigate indirect prompt injection.
   - **Global Kill Switch:** Register a global OS shortcut (e.g., double-`Esc` or `Control + Space` toggle) and physical mouse-movement detector in `src/main.js` that immediately cancels in-flight `AbortController`s, clears the action queue, and releases any held keys.
   - **JSONL Action Audit Log:** Log every perception snapshot ID, decider verdict, tool call, and user approval/override locally for debugging and trust.

5. **Context & Memory Hygiene**
   - Separate **ephemeral working memory** (current task trajectory, recent frame diffs, active window state—discarded or compacted after task completion) from **long-term semantic memory** (`src/db.js` / `src/vault-notes.js`), preventing poisoned screen text from persisting across sessions.

---

## 4. Sources

- [openai-skydive]: OpenAI — *Meet Skydive* (Announcement, Dec 14, 2026): https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQE_tkwVlCLLw8yek6390VcEWf-Znt_sMdt_defELKETPTkYexmYd3NNeZhmLsFV3ys53P8QYVpzJ_kEOdthDfJkkzdDBzrBJeis0T0iPGouLYbbErb4UlbIORQ_CA==
- [openai-arch]: OpenAI — *Skydive Architecture & OSWorld Benchmarks*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQFLjy7uG9hLaibPG5RcnKuFIJ7Qad6qL7sTOLmFOBFNBW2zGhdzI6DsEvZNgwoGDo6zK5ln01Zcj8TCrE1WNDD-Y0_a6kE9Ey0Bpnb0Pfzvol6tV-asUVMdPuQ-
- [openai-skydive-2]: OpenAI — *Skydive Product Page*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQG00xE_MXxY8tWd4paFixHp1FQG7LiwxAPKmvKvWyXL60nN0L1UD2IrpVw8nMd1wqnLeFJqduqWZyhGUlJYUIqK9PZvajpL4mlfzTcsZPMqvIbfNI8SUAqxiMhg
- [openai-safety]: OpenAI — *Skydive Safety & Controls*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHw-p9A_mjkr4_6mctP8oemA4-m5t_s9J0ifR0U_WgEuV07FmO6yOx0IUZOkiO-u9InSLNmy21ICADv5WUV1aBdYtrmHunrxNTkWfnhJi4h1gmPQKtI5NGzT2BuiE_blDZNAEw2VE4GQn44lpcsmiMeFQx1YB2FRWy81d5rnPSbeqQVYZuR4wjS3nKE7DM23uRMgfA=
- [chatgpt-help]: ChatGPT Help Center — *Skydive on macOS*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHC88L9uRYT9EnTNjc4Y-Qo9KGszM99VmX7bpekvsiKgWbWXHCydMNQWzjoWFCin5F3aKmtutcFtRrrooqV1higgpJm24pssbnHnVfBPs5NGJFRRfeD-J_zW6trP-4VTPm7Xz0dIQ==
- [chatgpt-ent]: ChatGPT Help Center — *Enterprise & Device Policies*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQF7_qN3Jj9dJ944BnVua4fS_NYd3drQCsERmzzxjSku2GFrIHpsSkY72TtFb7oihQDkI9B3ybi0QfadlxC9IX8wK7V_4PNB0Ys01_5wz8P1AmiNgQw3xmbRcIvmu3qE0NjjHYXCGgt7blSgw2YK_R2eYxJRYb6G1GHeBqg=
- [datacamp]: DataCamp — *OpenAI Skydive Overview*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQFFFU4jSJgzGIRKIdfPU6hb132EYlVA3Q1D6d5Zdf11Flo8k2XbfL5OVkXP5iEWXxDC1EjIAql-FvSK2Vg3C9UEfeymneJ7py-5K8BB1EtzpvmGDJ6Vt3AtFCPfjg8fNyGesg==
- [aiagentskit]: AI Agents Kit — *Skydive Streaming Architecture*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHTJ10yeyd2gxS7K62cydsP7KGl5e7JQ59KnZhLYvLIPdeYytI0Dz9ckSUPaXxkO-95hytiPPMDZufl1Azld6o9CXrpdOuvwtZMsIvYKp5I1-pooTdjuol0Gnw6fYSyAyVERf5dGf52c8kNCwhS0HRpJi509g==
- [scaler]: Scaler — *Skydive Multimodal Execution*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQFtZj4t8GJmQdl-19Dux0WRXJJUlK5Uca2R9l9zZcsUCzKmzv1L89j_a1BspX2-vppaJ8sr5oJ9pPViaJM_wnEC9-3IlNeFbX1SExEPEplJ4kdzLVVPKeF8IBNgNRAvJPRSjIths70N2zpDXnxK
- [runable]: Runable — *Skydive Speed Tiers & Controls*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGZ7QjLEDgd5Rj-z5tSjQyjB2DZU8jSXC7NYwZ-PiQLIZtQP3F1Ei77zaSUEY4fFAgAV7cHTOf-CwQ_PXGVRas1DEpGdDOUWz_tls9qTctEPOTejz61ZwGvqfRBLqsJuLl-Ng3cSr-h
- [founderz]: Founderz — *Skydive macOS Permissions & Kill Switch*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGP0RqDG1OFgpIwFW4bzER1669e3yti3QH7YXpC-TY11f6806lfqQ7ixfUtomiI_O5yQwAIAu0dme64v-_3gTVW4ta4tXz7qEzG4JORhAS_qtp3XGx0QGuuXEB-RYdJOg==
- [toloka]: Toloka — *Skydive Data Retention*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQETHzhWFRHQY-gNN0LKGW_aTxr0iFghH4YkvviHjg2R4-jKkcCvkLcWZKB_p9a5icM3XcH-XpkrTBNhusND7YY-SQAwxV4Vyxe8zOLEjRnWjfpimlql1138xFP-uFjM4YwGHjUpO-fbsQ==
- [yt-osworld]: YouTube — *OSWorld 2.1 Benchmark Breakdown*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGW8kKu86bgXXlK8CUmXovgmYr5YNjuo2PadKI84ozrGOID1RhgwjSWmMNnzss_MpfJVLLLDAOdxzZ7LdGMJ1C8ZpYRE3aWKeyKOC-Gj7EBmnDk9D4Qz-Somz8gD2YIpKIS
- [yt-speed]: YouTube — *Skydive Action Speed & Pre-Action Safeguards*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHrhH8aFAe89t78Sqk1xTO_xQC-ELXvX28tJg5tWqWqFl6_fSj6i_rj6xyBzu5wtuckOGwRFgzDp8CmonojcCgRwjtDEseyFVViK-kFzJ_wqxlfZeA_T6SM1X_Kjc6G-lY=
- [freefall-gh]: GitHub — `walidboulanouar/freefall`: https://github.com/walidboulanouar/freefall
- [freefall-run]: Freefall Official Site: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQE3NepT2ptq_hqCWIqhorKUn44Egs5hm75J0tCSacKpjadFjj6lG1KvmR2LSs1AqcsMOgGkeBWPQNLGdXbCY5GT23FGmPgbU_6wlLM=
- [flaviocopes]: Flavio Copes — *Freefall Swift + Python WebSocket Architecture*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHLc21RRmd_oQb9C-3B67v-a5nPQnErGReWBJOz-0p1ZoQMO03OU6-0SbsDnIwL73E8qxnsLGwMXzE2PXuAv-WThSIp3NtRLqKokNnjVCQmCpVpk9lMX5A=
- [timeshining]: Timeshining — *Freefall Typed Decider Engine*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHzCTj6k3-cPPJuJ-Qs7mC4eTnqVU3-HhryYobJSILSVAp5id5_K1PPsVHWHw72KV3KiwNUA0KKN38S2UeYjQM56PsQAuX2xUpFMTpLl-AxZu_89DQ3r69_3PRni7WgUsKFb76YjqiRx9f_tZL_NHb1BDWQWzKU
- [xiaohu]: Xiaohu AI — *Freefall Streaming Action Loop*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHbbhZy6wCUAT5KJXxt-QSVPY2PaE1pfpxZI1XynlVRQehcPtLeFf-rVKAl_ylMKH76f2ffFvBAW0555_3B-Cnz3s9Gf_pj9np_gzTZqUURnulkJmjL9I6SVtG3RcTm8-yf8rJRCkHBt5dNnYjj
- [yt-freefall]: YouTube — *Freefall 23ms Decider & SecureFieldMask*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGQFELdT9YDPTpjcTCDs4nLYj2Jq8d_jSmd2C8aXd7ElGE_BRFX8gNwEShAV1xuYKxw7wlveTLCI_0J8GR8BpnL95_vGao6Nev2GOWNJoyVp7mCkibxtOhXF4UmOjtxz0mm
- [medium-ff]: Medium — *Freefall Line-by-Line Execution*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHnpcHZQkQqUN8l04nNPk_l5QiegEezPG3ZJ6Ys3wdWvzwHPYUc3lMcjbE-BAM6AhB3011ILiso2BIX-8KCMyj8hQIIZJiR4yMHHQv2hYbD-5dJoxkBxLgI_v6k6DKMLXq9whPcVJ6PiBTgOE5diJPa-cN60-yyew2HZH1o-nzhVpKR7J0CHFC0FQIRM6KwzGmxIL-2wPjiw2890EX_
- [nb-ff]: Notebookcheck — *Freefall & Modes*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQH1Lznfipe42Fu4ZvbCWQBBEHFVFZ8ZDAjJxq3mTdV4HIwbHyWFnlVkL3QDaGFV5rDoRwNToZJwyi6qKQoe9EMiVLV7q0oSrhtKFPN9ZJWEqEsGFLI9dQkPiXnkrInMkbbwJO5ZQ97Tr9gprpcPiCLamh4M71eEBFLRXG1wXylt-BwvOQGAU-WhuwgVe383laGSbBgunfI-5Ivz5aId8AOnDI70Dzes
- [skillsllm]: SkillsLLM — *Freefall Security & Mode Analysis*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEUutt3QC2fNkVP1hEeG6wxiX-MPH23Ct6-u0BrpK71Agf0UCap1w0xFiJBidksOibacB7SrE-LeMBxTm80BoAEsUXg-D56Tt2jBlFaBTAOkZxvESf6ZmbDkAg=
- [osa-ff]: OpenSourceAlternatives — *Freefall BYOM & Privacy*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGUkIU6ar0b1KuMtl1eDaNU70h_w_Nw1Q6JxgUu35XdfXrU88HFVb97tYwUvpTyHuREP1YlN3Q8a8l3HvAt5Ocv8aTSADPa7qnZLIbfVOG0TQdUIXmg6BEdBIj_jGRajFAb370eZm7w1w==
- [ayautomate]: AyAutomate — *Freefall Safety & Kill Switch*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGPHThfDK5Sq0NKj2b5RUd37bev88D1PaCdzDKLelS3qXOnUV3IboKlRsz5CcsAcg8xgpjT3wt8zN_DS0GdMU0M5-QAu1BEzIEj2QcY5Gy2yasHbPHkY-08Cu1Omvh0qY0kGefxjT3ZPpeNXZNW-78=
- [divemakeup-gh]: GitHub — `web-casa/divemakeup`: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGBn7RNi9qhoUL_7dsxScYgXnAyUkcrC3ki7V5mngB1PsIcFFz4FtDFJt51O3uX0q1rqBlAl-PuRnf8xjQ-hdaQbNxtRlfOGNDaQb26CmzXysBsOi7FvrMsKlOwmg==
- [nb-dm]: Notebookcheck — *Dive Makeup Read-Only Tutor & Safety*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEeEUe_UEo3DkkQ6mCfEor6E3XPpN5f8PAIa_PW84bZqV97oB-QSbKBjCWis8SH8MQbikn4SIEntjNCe3_M26Y9N4IwjqwwcYnDha3o_T2mHg3u-vvrPD-uoewhYXmexSdmrQgfYOXIAscCEHlX8CP6-i71hcM0FhEnNGdeNVvdqf4LnfNYiVRKgkyHllo6sJfe1XqFtaFTyB97uhd_LpZjpP2daKC2lq6AMIlMhi89GlsTISgjUvzoMHmgNJk=
- [opensky-gh]: GitHub — `saadkamal/opensky`: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEfIvN6UrsFfZYhI67JmdW956ZLjiHwA78Q-cqsTmOV-g6bBDn0zwLcKfpmdmwImTj3PFXLPwkrWvOcqvS_6Y9x8aQz_7pKx7jDhdXqb3zYqDDw
- [yt-opensky]: YouTube — *Opensky 5-Stage Loop*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHePiUuJk3yACwHrJwSV8IO13-F8MB_lj9HVgrNzxQRy08ZsonM2RCvlYrZgDxGLPxoyzVMzxz6eggdGmc0ZIdyU7yPFwsIOwjsxJqaXIHfon5tCbZPylUXBTAt_0AX9wWv
- [dailydev-os]: Daily.dev — *Opensky Cross-Platform Stack*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQFj3jPVAr3dhk-9TQdRDPfXKT1kjNGM7Sv6WgtV6TI9iZj9j8XceBpraoThTdbIZGuG1YVTxDu7LpW8PxIe1MSiP_d_PPbg4Pc1yfWZAjRQpOhRbqR5pRl54pJjIQgy8NEKsla6z9hz2HcEQ144Gw69MZFrg2kHXL_uw5x9J7F46tHy-cJHY-FmD8QLGtv6uD-TYQ==
- [localdive-gh]: GitHub — `EschatiaLabs/localdive`: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHgWgoX0RaliYPkDoVy-aHHB8_iggcmS2yX1ubuouSaXH2tzgko7c8asejH9CHBQF11qVJhkQaLqA9C1JofHr-lnf34Vh9YaI4F82RlLdOl6MNAxzeLL5XZmb2O0r4AMA==
- [dailydev-ld]: Daily.dev — *Localdive Hardware Profiles & Privacy*: https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQFeShB36XPuM5iUTY63AGVasds6hlEPaLFkbSze1A7mdGOCnAGYxP8aoFnIqEmKOXYlQ_oHPL1IheWCcidt9PdKrakGTZrp_3MNP_i5e3IBdAguSFm1Mlnzqny-XGbkb1YQyx_L7eLVUZJQ3f3u4LMPO33wyUnXA3e0sQUQh3a1k3hefvYBgWk8qm_Xk6OXnAvkpQ==
