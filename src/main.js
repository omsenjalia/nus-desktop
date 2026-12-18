const { app, BrowserWindow, ipcMain, Notification, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { findProtocolUrl, registerProtocolClient, routeProtocolUrl, dataDirFromArgv, friendlySignInError } = require('./protocol');
const SMOKE = process.argv.includes('--smoke');
// Set the profile before importing modules that cache paths at load time.
if (SMOKE && process.env.NUS_SMOKE_DATA_DIR) app.setPath('userData', path.resolve(process.env.NUS_SMOKE_DATA_DIR));
else if (dataDirFromArgv()) app.setPath('userData', path.resolve(dataDirFromArgv()));
const { open, api, setSaveStateListener } = require('./db');
const { decomposeTask, nextScheduledAt, parseIcs } = require('./smart');
const { createScheduler } = require('./scheduled-ai');
const themeChoice = require('./theme');
const { nextRunIso } = require('./cron');
const secrets = require('./secrets');
const config = require('./config');
const auth = require('./auth');
const sync = require('./sync');
const gcal = require('./gcal');
const ai = require('./ai');
const sttLocal = require('./stt-local');
const { listModels } = require('./model-list');
const vaultNotes = require('./vault-notes');
const { createAgentRuntime } = require('./agent/runtime');
const { createToolRegistry } = require('./agent/tools');
const { evaluateAction } = require('./agent/decider');
const { createKillSwitch } = require('./agent/kill-switch');
const { createAuditLogger } = require('./agent/audit');
const { createDesktopIndexer } = require('./rag/desktop-indexer');
const { initAutoUpdate } = require('./updater');
const acquisition = require('./acquisition');
const { installCrashHandlers } = require('./crash');
const { createQuitGuard } = require('./quit-guard');
const { createLicense } = require('./license');
const { createLimits } = require('./limits');
const { createStats } = require('./stats');
const companionApp = require('../companion');

// Every provider the Companion can be pointed at. Kept in one place so the IPC
// validation and the dashboard's picker cannot drift.
const COMPANION_PROVIDERS = ['gemini', 'openai', 'anthropic', 'nvidia', 'ollama', 'groq', 'openrouter', 'opencode', 'custom'];

const RENDERER_PREFERENCE_KEYS = new Set(['agent_mode', 'rag_roots', 'brain_viewport', 'brain_layout', 'onboarded', 'focus_areas', 'auth_prompted', 'theme', 'launch_at_login', 'automations_paused', 'companion_transcript_retention_days', 'storage_cap_mb']);
const crashHandlers = installCrashHandlers(app, dialog);

let gcalCache = [];
let gcalPollTimer = null;

async function refreshGcalCache() {
  if (!gcal.isConfigured()) { gcalCache = []; return; }
  const status = await gcal.status();
  if (!status.connected) { gcalCache = []; return; }
  const result = await gcal.listEvents(60);
  if (result.events) {
    gcalCache = result.events;
    api.updateIntegration('google_calendar', { status: 'connected', last_sync_at: new Date().toISOString(), detail: `${result.events.length} live events from Google Calendar.` });
  }
}

// `npm run tour` replays the full walkthrough on a normal install without
// touching the onboarded flag or anyone's data.
const TOUR = process.argv.includes('--tour');
let win;
let bridgeFile;
let companion = null; // controls returned by companion/index.js initCompanion
let databaseReady = false;
let licenseManager = null;
let usageLimits = null;
let stats = null; // anonymous usage stats, src/stats.js
let pendingProtocolUrl = findProtocolUrl(process.argv);

try {
  // On macOS the scheme comes from CFBundleURLTypes in Info.plist (electron-builder
  // `protocols`), and the URL arrives through 'open-url' below, not argv.
  // NUS_NO_PROTOCOL=1 lets a dev launch (`electron .`) run without re-pointing
  // the machine's nus-desktop:// handler at the dev copy, which otherwise
  // breaks sign-in links for the installed app until it is reinstalled.
  if (process.env.NUS_NO_PROTOCOL === '1') console.log('[nus] protocol registration skipped (NUS_NO_PROTOCOL=1)');
  else if (!registerProtocolClient(app)) console.error('[nus] the OS did not register the nus-desktop:// protocol');
} catch (error) {
  crashHandlers.record('protocol-registration-failed', error);
}

// One Jarvis at a time: a second launch focuses the running app instead of
// stacking a second overlay and duplicate global shortcuts.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) app.quit();
else app.on('second-instance', (_event, commandLine) => {
  const protocolUrl = findProtocolUrl(commandLine);
  if (protocolUrl) processProtocolUrl(protocolUrl);
  showDesktopWindow();
});

app.on('open-url', (event, url) => {
  event.preventDefault();
  processProtocolUrl(url);
});

async function processProtocolUrl(url) {
  if (!app.isReady()) { pendingProtocolUrl = url; return; }
  pendingProtocolUrl = null;
  const route = routeProtocolUrl(url);
  if (route === 'ignore') { showDesktopWindow(); return { error: 'ignored' }; }
  // Personal build: referral and billing links are gone. A link that used to
  // redeem a setup code or return from Stripe now only opens the dashboard.
  if (route === 'acquire' || route === 'billing') {
    showDesktopWindow();
    return { ok: false, reason: 'no_acquisition_in_personal_build' };
  }
  let result;
  try { result = await auth.handleOAuthCallback(url); }
  catch (error) { result = { error: error.message || 'The sign-in service could not be reached.' }; }
  if (result.error) {
    crashHandlers.record('oauth-callback-failed', new Error(result.error));
    dialog.showErrorBox('J.A.R.V.I.S sign-in did not finish', friendlySignInError(result.error));
    showDesktopWindow();
    return result;
  }
  showDesktopWindow();
  sendToDesktop('auth:changed', { user: result.user });
  await refreshLicense();
  trackEvent('signin', { method: 'google' });
  writeBridge();
  return result;
}

function showDesktopWindow() {
  if (!win || win.isDestroyed()) createWindow();
  else { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
}

// Set by Erase all data: the last save must not recreate the folder the wipe
// just deleted. The relaunch boots into a blank slate instead.
let wipingAll = false;

const guardQuit = createQuitGuard({
  flush: () => (databaseReady && !wipingAll ? api.flushPersist() : { ok: true }),
  ask: async (outcome) => {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: 'J.A.R.V.I.S could not save',
      message: 'Your latest changes are still open, but they are not saved.',
      detail: `${outcome.message || 'J.A.R.V.I.S could not write its data file.'}\n\nKeep J.A.R.V.I.S open while you free disk space or close the program holding its data file. Quit without saving only if you accept losing changes since the last successful save.`,
      buttons: ['Keep J.A.R.V.I.S open', 'Quit without saving'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    return response === 1 ? 'quit_without_saving' : 'stay';
  },
  retryQuit: () => setImmediate(() => app.quit()),
});

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 820,
    minWidth: 1040,
    minHeight: 680,
    backgroundColor: '#0b0d12',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // The preload only needs `electron`, so this renderer can run sandboxed.
      // Both windows share one process now, and the weaker window would have
      // set the security bar for the whole app.
      sandbox: true,
    },
  });
  win.setMenuBarVisibility(false);
  // themes.js sets the theme from localStorage before paint, which is right on
  // a first load and stale after the setting changes. This is the correction:
  // the real preference, applied the moment the page is ready.
  win.webContents.on('did-finish-load', () => paintTheme(win));
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Never navigate away from the local UI, even if a link slips into content.
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  // The Companion outlives the dashboard: closing this window leaves the Knot
  // on screen with every hotkey live, reachable from the tray. Jarvis only quits
  // here when the Companion is turned off, so closing means closing.
  win.on('close', (event) => {
    if (!companion || !companion.isEnabled()) guardQuit(event);
  });
  win.on('closed', () => {
    win = null;
    if (!companion || !companion.isEnabled()) app.quit();
  });
}

// The look, from the one preference that decides it. Read on every window load
// rather than cached: the setting can change while a window is open, and a
// window that reloads must come back in the theme it was in.
function currentTheme() {
  try { return themeChoice.normalise(api.getPreferences().theme); }
  catch { return themeChoice.DEFAULT; }
}

function paintTheme(target) {
  try { if (target && !target.isDestroyed()) target.webContents.executeJavaScript('JarvisTheme && JarvisTheme.apply(' + JSON.stringify(currentTheme()) + ')', true).catch(() => {}); }
  catch { /* a window mid-close has no webContents left; nothing to paint */ }
}

function sendToDesktop(channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

// Device-level controls that must hold from the first second of the run: login
// item, storage cap, and the retention window for old companion transcripts.
function applyDevicePreferences() {
  const prefs = require('./settings-file').getPreferences();
  try {
    if (process.platform !== 'linux') app.setLoginItemSettings({ openAtLogin: prefs.launch_at_login === true });
  } catch { /* some environments refuse login items; the switch simply does not stick */ }
  try {
    const capMb = Number(prefs.storage_cap_mb);
    if (Number.isFinite(capMb) && capMb > 0) api.setStorageCapBytes(Math.floor(capMb * 1024 * 1024));
  } catch { /* default cap stands */ }
  try {
    const days = Number(prefs.companion_transcript_retention_days);
    if (Number.isFinite(days) && days > 0) {
      const cutoff = new Date(Date.now() - days * 86400000).toISOString();
      api.deleteCompanionTranscripts(cutoff);
    }
  } catch { /* retention is best effort; transcripts stay rather than disappear silently */ }
}

async function refreshLicense() {
  if (!licenseManager || !usageLimits) return { plan: 'personal', isPro: true, source: 'not_ready' };
  const state = await licenseManager.refresh();
  const capPref = Number(require('./settings-file').getPreferences().storage_cap_mb);
  api.setStorageCapBytes(Number.isFinite(capPref) && capPref > 0 ? Math.floor(capPref * 1024 * 1024) : usageLimits.storageCapBytes());
  sendToDesktop('license:changed', { ...state, usage: usageLimits.summary() });
  return state;
}

function licenseSnapshot() {
  const state = licenseManager ? licenseManager.status() : { plan: 'personal', isPro: true, source: 'not_ready' };
  return { ...state, usage: usageLimits ? usageLimits.summary() : null };
}

// After Checkout opens in the browser the student comes back whenever Stripe
// is done. Poll briefly so Pro lands without a restart: on every window focus
// and every 15 s, for 10 minutes, stopping the moment the entitlement is Pro.
let proWatch = null;
function stopProWatch() {
  if (!proWatch) return;
  clearInterval(proWatch.timer);
  clearTimeout(proWatch.deadline);
  if (win && !win.isDestroyed()) win.removeListener('focus', proWatch.onFocus);
  proWatch = null;
}
function watchForPro() {
  stopProWatch();
  if (!licenseManager || !auth.getUser()) return;
  const check = async () => {
    if (!proWatch) return;
    const state = await refreshLicense().catch(() => null);
    if (state?.isPro) {
      stopProWatch();
      sendToDesktop('license:activated', { ...state, email: auth.getUser()?.email || '' });
    }
  };
  proWatch = {
    onFocus: () => { check(); },
    timer: setInterval(check, 15000),
    deadline: setTimeout(stopProWatch, 10 * 60 * 1000),
  };
  proWatch.timer.unref?.();
  proWatch.deadline.unref?.();
  if (win && !win.isDestroyed()) win.on('focus', proWatch.onFocus);
}

// Funnel events carry the acquisition campaign labels (four short strings,
// no identity, no content) so activation can be traced back to the post that
// caused it. stats.js re-sanitizes every prop before sending.
function withAcquisitionDims(name, props) {
  const merged = props && typeof props === 'object' ? props : {};
  if (name === 'app_open' || name === 'signin' || name === 'first_import') {
    return merged;
  }
  return merged;
}

// Anonymous usage stats (TELEMETRY-CONTRACT.md): random install id, closed
// event vocabulary, fire-and-forget. Resolves to { sent, ok, status } for the
// few callers that need to know the server answered; everyone else ignores it.
function trackEvent(name, props) {
  if (!stats) return Promise.resolve({ sent: false, ok: false, status: null });
  return stats.track(name, withAcquisitionDims(name, props)).catch(() => ({ sent: false, ok: false, status: null }));
}

// The first answered question is `first_ask`, later ones `ask` (mode: voice,
// text or guide). Counts a turn, never its content.
//
// The Companion (0.1.36 lineage) passes one object: { mode, feature, outcome }.
// Older builds passed a bare mode string. Accept both so the dashboard's stats
// keep counting if either side is ever rolled back.
function trackAsk(turn) {
  const mode = turn && typeof turn === 'object' ? turn.mode : turn;
  if (stats) stats.ask(mode).catch(() => {});
}

// What the renderer needs for the switch and the source question. The install
// id itself stays in the main process; the renderer has no use for it.
function statsSnapshot() {
  if (!stats) return { enabled: true, active: false, envDisabled: true, askSource: false };
  const { enabled, active, envDisabled, askSource } = stats.status();
  return { enabled, active, envDisabled, askSource };
}

// Every refused cap is one funnel row. The unit is the error code minus its
// prefix, which is exactly the vocabulary the dashboard queries on.
function denied(result) {
  trackEvent('limit_hit', { unit: String(result?.error || '').replace(/^limit_/, '') });
  return result;
}

function historyAllows(startedAt) {
  const cutoff = usageLimits?.historyCutoff();
  return !cutoff || (startedAt && startedAt >= cutoff);
}

async function connectedAccountStatuses() {
  const google = await gcal.status().catch(() => ({ connected: false }));
  return { google_calendar: Boolean(google.connected) };
}

function safeJson(value, fallback = {}) {
  try { return JSON.parse(value || '{}'); } catch { return fallback; }
}

function isTrustedSupabaseAuthUrl(value) {
  try {
    const candidate = new URL(String(value));
    const project = new URL(config.supabase.url);
    return candidate.protocol === 'https:' && candidate.origin === project.origin && candidate.pathname.startsWith('/auth/v1/');
  } catch { return false; }
}

function appState() {
  const tasks = api.listTasks().map((task) => ({ ...task, steps: api.listTaskSteps(task.id) }));
  const automations = api.listAutomations().map((automation) => ({
    ...automation,
    trigger: safeJson(automation.trigger_json),
    action: safeJson(automation.action_json),
  }));
  return {
    generated_at: new Date().toISOString(),
    tasks,
    sources: api.listSources(),
    integrations: api.listIntegrations(),
    automations,
    repeated_signals: api.repeatedTaskSignals(),
    preferences: { ...api.getPreferences(), ...require('./settings-file').getPreferences() },
    rag: desktopIndexer ? desktopIndexer.stats() : null,
    agent: {
      state: agentRuntime ? agentRuntime.state() : 'IDLE',
      mode: currentAgentMode(),
    },
    gcal_events: gcalCache,
    activity: api.listActivity(20),
  };
}

function writeBridge() {
  if (!bridgeFile) return;
  try {
    fs.mkdirSync(path.dirname(bridgeFile), { recursive: true });
    const state = appState();
    const snapshot = {
      schema_version: 2,
      generated_at: state.generated_at,
      product: 'J.A.R.V.I.S',
      privacy: 'local-device',
      summary: {
        open_tasks: state.tasks.filter((item) => !item.done).length,
        automations: state.automations.filter((item) => item.enabled).length,
        rag_files: state.rag ? state.rag.files : 0,
      },
      tasks: state.tasks.filter((item) => !item.done).slice(0, 30),
      automations: state.automations,
      gcal_events: state.gcal_events || [],
    };
    fs.writeFileSync(bridgeFile, JSON.stringify(snapshot, null, 2));
  } catch (error) {
    console.error('[nus] bridge write failed', error);
  }
}

function addDefaultReminder(taskId, dueDate) {
  if (!dueDate) return;
  const reminderAt = new Date(`${dueDate}T09:00:00`);
  reminderAt.setDate(reminderAt.getDate() - 1);
  api.addReminder({ task_id: taskId, fire_at: reminderAt.toISOString() });
}

// One scheduled ask, routed to the Companion the same way a typed ask is. The
// unattended flag travels with it: hands/agent.js stops rather than approving a
// consent card, which is the autonomy rule for anything on a timer.
async function runScheduledAsk(ask, { row } = {}) {
  if (!companion || typeof companion.ask !== 'function') return { ok: false, summary: 'the Companion is not running' };
  try {
    const r = await companion.ask(ask, { unattended: true, source: 'schedule', automation: row && row.name });
    if (r && r.ok === false) return { ok: false, summary: String(r.summary || r.error || 'refused') };
    return { ok: true, summary: String((r && (r.summary || r.say)) || 'done') };
  } catch (e) {
    return { ok: false, summary: 'failed: ' + String(e && e.message || e).slice(0, 200) };
  }
}
let scheduler = null;
function getScheduler() {
  if (!scheduler) scheduler = createScheduler({ run: runScheduledAsk, log: (m) => console.log('[schedule] ' + m), markRun: (id, lastRun, next) => api.markAutomationRun(id, lastRun, next) });
  return scheduler;
}

// A cron ask must arrive with a next time, or the tick would never see it as due.
// The form leaves next_run_at null for a schedule and the parser here fills it,
// so a hand-edited or scripted row cannot sneak in an unparseable expression.
function withCronNext(automation) {
  if (!automation || automation.action_type !== 'ask_ai') return automation;
  let action = automation.action;
  if (typeof action === 'string') { try { action = JSON.parse(action); } catch { action = {}; } }
  const expr = action && action.cron;
  if (!expr) return automation;
  const next = nextRunIso(expr);          // throws CronError on a bad expression
  automation.action = action;
  automation.action_json = JSON.stringify(action);
  automation.trigger_json = JSON.stringify(automation.trigger || {});
  automation.next_run_at = next;
  return automation;
}

function runDueAutomations() {
  try { if (require('./settings-file').getPreferences().automations_paused === true) return; } catch { /* preferences unreadable: run them */ }
  const now = new Date();
  for (const automation of api.dueAutomations(now.toISOString())) {
    const action = safeJson(automation.action_json);
    // A scheduled ask is not a task: it is work for the model, run through the
    // scheduler so only one can be in flight and the consent rule is enforced.
    if (automation.action_type === 'ask_ai') continue;
    if (automation.action_type === 'create_task' && action.title) {
      const taskId = api.addTask({
        title: action.title,
        course_id: action.course_id || null,
        due_date: action.due_date || null,
        estimated_minutes: action.estimated_minutes || 30,
        source: 'automation',
      });
      for (const step of decomposeTask({ title: action.title, estimated_minutes: action.estimated_minutes || 30 })) {
        api.addTaskStep({ ...step, task_id: taskId });
      }
      logActivity('automation_ran', `Automation "${automation.name}" created a task`, { ref_table: 'tasks', ref_id: taskId });
    }
    api.markAutomationRun(automation.id, now.toISOString(), nextScheduledAt(automation.trigger_type, now));
  }
  writeBridge();
}

function readSourceText(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === '.pdf') {
    const pdfParse = require('pdf-parse');
    return pdfParse(fs.readFileSync(filePath)).then((data) => String(data.text || '').slice(0, 750000));
  }
  if (extension === '.docx') {
    const mammoth = require('mammoth');
    return mammoth.extractRawText({ path: filePath }).then((result) => String(result.value || '').slice(0, 750000));
  }
  return Promise.resolve(fs.readFileSync(filePath, 'utf8').slice(0, 750000));
}

async function importLocalSource(sourceType) {
  const filters = sourceType === 'calendar_file'
    ? [{ name: 'Calendar', extensions: ['ics'] }]
    : [{ name: 'Local exports', extensions: ['json', 'html', 'htm', 'md', 'txt', 'csv', 'ics', 'pdf', 'docx'] }];
  const result = await dialog.showOpenDialog(win, { properties: ['openFile'], filters });
  if (result.canceled || !result.filePaths[0]) return { canceled: true };
  const filePath = result.filePaths[0];
  const extension = path.extname(filePath).toLowerCase();
  const rawText = await readSourceText(filePath);
  let sourceId;
  try { sourceId = api.addSource({ file_path: filePath, title: path.basename(filePath), source_type: sourceType, raw_text: rawText }); }
  catch (error) { if (error.code === 'STORAGE_LIMIT') return { error: 'storage_limit' }; throw error; }
  let imported = 1;
  if (extension === '.ics') {
    const events = parseIcs(rawText);
    for (const event of events) {
      const taskId = api.addTask({ ...event, source: 'calendar_import', estimated_minutes: 30 });
      addDefaultReminder(taskId, event.due_date);
    }
    imported = events.length;
    api.updateIntegration('calendar_file', { status: 'connected', last_sync_at: new Date().toISOString(), detail: `${events.length} events imported from ${path.basename(filePath)}.` });
    logActivity('calendar_imported', `${events.length} event${events.length === 1 ? '' : 's'} imported from ${path.basename(filePath)}`);
  } else {
    api.updateIntegration(sourceType, { status: 'connected', last_sync_at: new Date().toISOString(), detail: `Imported locally from ${path.basename(filePath)}.` });
  }
  writeBridge();
  return { canceled: false, sourceId, imported, fileName: path.basename(filePath) };
}

const FOLDER_TEXT_EXTS = new Set(['.pdf', '.docx', '.txt', '.md', '.html', '.htm', '.csv', '.json']);

async function importFolder() {
  const result = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  if (result.canceled || !result.filePaths[0]) return { canceled: true };
  const dir = result.filePaths[0];
  const report = { folder: path.basename(dir), events: 0, queued: [], skipped: [] };
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return { error: 'read_failed' }; }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const filePath = path.join(dir, entry.name);
    const extension = path.extname(entry.name).toLowerCase();
    try {
      if (extension === '.ics') {
        const rawText = fs.readFileSync(filePath, 'utf8').slice(0, 750000);
        api.addSource({ file_path: filePath, title: entry.name, source_type: 'calendar_file', raw_text: rawText });
        for (const event of parseIcs(rawText)) {
          const taskId = api.addTask({ ...event, source: 'calendar_import', estimated_minutes: 30 });
          addDefaultReminder(taskId, event.due_date);
          report.events += 1;
        }
      } else if (FOLDER_TEXT_EXTS.has(extension)) {
        const rawText = await readSourceText(filePath);
        if (String(rawText || '').trim().length < 50) { report.skipped.push(entry.name); continue; }
        api.addSource({ file_path: filePath, title: entry.name, source_type: 'folder_import', raw_text: rawText });
        report.queued.push(entry.name);
      } else {
        report.skipped.push(entry.name);
      }
    } catch (error) {
      if (error.code === 'STORAGE_LIMIT') return { ...report, error: 'storage_limit' };
      report.skipped.push(entry.name);
    }
  }
  logActivity('folder_imported', `Folder "${report.folder}": ${report.events} event${report.events === 1 ? '' : 's'}, ${report.queued.length} file${report.queued.length === 1 ? '' : 's'} queued for review, ${report.skipped.length} skipped`);
  writeBridge();
  return report;
}

let desktopIndexer = null;
let agentAudit = null;
let agentTools = null;
let agentKillSwitch = null;
let agentRuntime = null;

function currentAgentMode() {
  try {
    const mode = require('./settings-file').getPreferences().agent_mode;
    return mode === 'actuate' || mode === 'dry-run' ? mode : 'guide';
  } catch {
    return 'guide';
  }
}

function configuredRagRoots() {
  try {
    const roots = require('./settings-file').getPreferences().rag_roots;
    if (Array.isArray(roots) && roots.length) return roots.filter((r) => typeof r === 'string' && r.trim());
  } catch { /* fallback to Desktop */ }
  return [app.getPath('desktop')];
}

function initAgentAndRag() {
  desktopIndexer = createDesktopIndexer({
    roots: configuredRagRoots(),
    log: (msg) => console.log(`[rag] ${msg}`),
  });
  if (!SMOKE) {
    setImmediate(() => {
      try {
        desktopIndexer.indexAll();
        desktopIndexer.startWatch();
      } catch (err) {
        console.error('[rag] initial index failed', err);
      }
    });
  }

  agentAudit = createAuditLogger({
    filePath: path.join(app.getPath('userData'), 'logs', 'agent-audit.jsonl'),
  });

  agentTools = createToolRegistry();
  agentTools.register({
    name: 'rag_search',
    description: 'Search indexed Desktop and project files for personal context.',
    risk: 'low',
    parameters: { query: 'string', limit: 'number?' },
    execute: async ({ query, limit }) => ({
      hits: desktopIndexer ? desktopIndexer.search(String(query || ''), { limit: Number(limit) || 6 }) : [],
    }),
  });
  agentTools.register({
    name: 'list_tasks',
    description: 'List current open tasks and due dates.',
    risk: 'low',
    parameters: {},
    execute: async () => api.listTasks().filter((t) => !t.done).slice(0, 20),
  });
  agentTools.register({
    name: 'add_task',
    description: 'Create a new personal task with optional due date and steps.',
    risk: 'low',
    parameters: { title: 'string', due_date: 'YYYY-MM-DD?', estimated_minutes: 'number?' },
    execute: async ({ title, due_date, estimated_minutes }) => {
      const clean = String(title || '').trim();
      if (!clean) return { error: 'title_required' };
      const id = api.addTask({ title: clean, due_date: due_date || null, estimated_minutes: Number(estimated_minutes) || 30, source: 'agent' });
      for (const step of decomposeTask({ title: clean, estimated_minutes: Number(estimated_minutes) || 30 })) {
        api.addTaskStep({ ...step, task_id: id });
      }
      addDefaultReminder(id, due_date);
      logActivity('agent_task', `Created task "${clean}"`, { ref_table: 'tasks', ref_id: id });
      writeBridge();
      return { ok: true, id, title: clean };
    },
  });
  agentTools.register({
    name: 'complete_task',
    description: 'Mark a task as completed by id.',
    risk: 'low',
    parameters: { id: 'number' },
    execute: async ({ id }) => {
      api.updateTask(Number(id), { done: 1 });
      writeBridge();
      return { ok: true, id: Number(id) };
    },
  });
  agentTools.register({
    name: 'add_reminder',
    description: 'Schedule a local notification reminder for a task.',
    risk: 'low',
    parameters: { title: 'string', fire_at: 'ISO-8601?' },
    execute: async ({ title, fire_at }) => {
      const clean = String(title || '').trim() || 'Reminder';
      const taskId = api.addTask({ title: clean, estimated_minutes: 15, source: 'agent', breakdown: false });
      const when = fire_at || new Date(Date.now() + 3600000).toISOString();
      api.addReminder({ task_id: taskId, fire_at: when });
      writeBridge();
      return { ok: true, taskId, fire_at: when };
    },
  });
  agentTools.register({
    name: 'create_event',
    description: 'Create a Google Calendar event or fallback local dated task.',
    risk: 'medium',
    parameters: { title: 'string', due_date: 'YYYY-MM-DD', minutes: 'number?' },
    execute: async ({ title, due_date, minutes }) => {
      const gcalStatus = gcal.isConfigured() ? await gcal.status() : { connected: false };
      if (gcalStatus.connected) {
        const res = await gcal.createEvent({ title, due_date, minutes: Number(minutes) || 30 });
        if (!res.error) return { ok: true, calendar: 'google', ...res };
      }
      const id = api.addTask({ title: String(title || 'Event'), due_date: due_date || null, estimated_minutes: Number(minutes) || 30, source: 'agent', breakdown: false });
      addDefaultReminder(id, due_date);
      writeBridge();
      return { ok: true, calendar: 'local', id };
    },
  });
  agentTools.register({
    name: 'list_automations',
    description: 'List configured scheduled automations.',
    risk: 'low',
    parameters: {},
    execute: async () => api.listAutomations(),
  });
  agentTools.register({
    name: 'guide_highlight',
    description: 'Show a non-destructive Guide Mode highlight or answer via the Companion overlay.',
    risk: 'low',
    parameters: { goal: 'string' },
    execute: async ({ goal }) => {
      if (!companion || typeof companion.ask !== 'function') return { ok: false, error: 'companion_unavailable' };
      return companion.ask(String(goal || ''), { mode: 'guide' });
    },
  });
  agentTools.register({
    name: 'hands_act',
    description: 'Perform an OS actuation step via Companion Hands (requires actuate mode and confirmation).',
    risk: 'high',
    osActuation: true,
    parameters: { goal: 'string' },
    execute: async ({ goal }) => {
      if (!companion || typeof companion.ask !== 'function') return { ok: false, error: 'companion_unavailable' };
      return companion.ask(String(goal || ''), { mode: 'hands' });
    },
  });

  agentKillSwitch = createKillSwitch({
    onAbort: (reason) => {
      if (agentRuntime) agentRuntime.abort(reason);
      sendToDesktop('agent:event', { type: 'aborted', reason });
    },
  });

  agentRuntime = createAgentRuntime({
    llmComplete: (input) => ai.complete(
      input && typeof input === 'object' ? String(input.prompt || '') : String(input || ''),
      { mode: input && typeof input === 'object' ? input.mode : undefined },
    ),
    tools: agentTools,
    ragSearch: (query, opts) => (desktopIndexer ? desktopIndexer.search(query, opts) : []),
    decider: { evaluateAction },
    killSwitch: agentKillSwitch,
    audit: agentAudit,
    onState: (state) => sendToDesktop('agent:state', { state }),
    onEvent: (ev) => sendToDesktop('agent:event', ev),
    onConfirm: (req) => sendToDesktop('agent:confirm', req),
  });
}

app.whenReady().then(async () => {
  await open(path.join(app.getPath('userData'), 'data'));
  databaseReady = true;
  // One JSON file now holds preferences and keys; the SQLite preferences are
  // read once to seed it, then the JSON file is the source of truth.
  require('./settings-file').init({ userDataDir: app.getPath('userData'), legacyPreferences: () => { try { return api.getPreferences(); } catch { return {}; } } });
  applyDevicePreferences();
  secrets.init(path.join(app.getPath('userData')));
  sttLocal.init({ userData: app.getPath('userData') });
  initAgentAndRag();
  bridgeFile = path.join(app.getPath('userData'), 'context.json');
  // Personal build: no account session to restore, and no subscription to
  // check. createLicense() answers with a plan that is always on.
  licenseManager = createLicense();
  usageLimits = createLimits();
  // Anonymous usage stats, kept wired but permanently disabled in this build
  // (src/stats.js forces envDisabled). The settings switch and the once-only
  // bookkeeping still exist so the dashboard's Privacy card reads honestly.
  stats = createStats({
    userData: app.getPath('userData'),
    config,
    appVersion: app.getVersion(),
    packaged: app.isPackaged,
    env: SMOKE ? { ...process.env, NUS_STATS: '0' } : process.env,
    store: {
      get: (key) => api.getPreferences()[key],
      set: (key, value) => api.setPreference(key, value),
    },
  });
  await refreshLicense();
  // `install` on the first run ever, `app_open` now and once per calendar day
  // while the tray keeps the app alive.
  stats.start(withAcquisitionDims('app_open', {}));
  writeBridge();
  await refreshGcalCache();
  gcalPollTimer = setInterval(refreshGcalCache, 600000);

  ingestCompanionEvents();
  setInterval(() => {
    try {
      for (const reminder of api.dueReminders(new Date().toISOString())) {
        new Notification({ title: 'J.A.R.V.I.S', body: reminder.task_title }).show();
        api.markFired(reminder.id);
      }
      runDueAutomations();
      // ask_ai rows, from the same tick. Not awaited: a scheduled ask can take
      // minutes and the reminder loop must keep its minute.
      Promise.resolve(api.dueAutomations(new Date().toISOString()))
        .then((rows) => getScheduler().tick(rows))
        .catch((error) => console.error('[schedule] tick failed', error));
      ingestCompanionEvents();
    } catch (error) {
      console.error('[nus] background tick failed', error);
    }
  }, 60000);

  createWindow();

  // A failing save is the one problem the user must not discover later.
  setSaveStateListener((state) => sendToDesktop('db:save-state', state));

  if (pendingProtocolUrl) await processProtocolUrl(pendingProtocolUrl);

  // Checks GitHub releases, downloads in the background, and asks before
  // restarting into the new version (Later installs on the next quit). Parented
  // to the window so the popup is in front of it. No-ops in dev and for the
  // portable build; never throws into boot.
  if (!SMOKE) initAutoUpdate({ window: win });

  companion = companionApp.initCompanion({
    // No captureAllowanceMs and no onCaptureLimit: personal builds listen for as
    // long as the operator leaves it on. companion/index.js setCapturing() only
    // arms its stop timer when captureAllowanceMs exists and is finite.
    onCaptureEnd: () => {
      sendToDesktop('license:changed', licenseSnapshot());
    },
    // A question or voice command the Knot answered: first_ask once, then
    // ask with its mode (voice, text, guide). Counts only, never the words.
    onAsk: (mode) => trackAsk(mode),
    // The Companion saved its own provider key (from the overlay's gear).
    onKeyConnected: (provider) => { trackEvent('key_connected', { provider: String(provider || '').slice(0, 20) }); },
    onSessionStart: (meta) => {
      const settings = require('../companion/src/store').getSettings();
      if (settings.persistTranscripts === false) return null;
      const id = api.addCompanionSession(meta);
      logActivity('companion_session', 'Companion started a capture session' + (meta.pack ? ' with a briefing pack loaded' : ''));
      sendToDesktop('companion:state', companion ? companion.status() : {});
      return id;
    },
    onSessionEnd: (sessionId, meta) => {
      const first = api.listCompanionMessages(sessionId)[0];
      api.updateCompanionSession(sessionId, {
        ended_at: meta.ended_at,
        audio_path: meta.audio_path || '',
        title: first ? first.text.slice(0, 80) : 'Silent session',
      });
      api.flushPersist();
      sendToDesktop('companion:state', companion ? companion.status() : {});
    },
    onMessage: (sessionId, turn) => {
      api.addCompanionMessage(sessionId, turn);
      sendToDesktop('companion:message', { sessionId, ...turn });
    },
    onStateChange: (status) => sendToDesktop('companion:state', status),
    onOutboxEvent: () => { try { ingestCompanionEvents(); } catch (e) { console.error('[nus] live ingest failed', e); } },
    // The desktop's own AI (Claude Code if installed, else the Anthropic key)
    // as the Companion's fallback for guide pointing when it has no key of
    // its own. One prompt in, text out; the CLI can read an image file.
    desktopComplete: async (prompt, options = {}) => {
      const system = options.system == null ? '' : String(options.system);
      const full = system ? system + '\n\n' + String(prompt == null ? '' : prompt) : String(prompt == null ? '' : prompt);
      const result = await ai.complete(full, {
        guidance: true,
        imageDataUrl: options.image || options.imageDataUrl || undefined,
        mode: options.mode,
      });
      if (!result.error && result.text && typeof options.onDelta === 'function') {
        try { options.onDelta(result.text); } catch (_) { /* a callback never breaks the answer */ }
      }
      return { ...result, provider: ai.currentProvider() };
    },
    desktopProvider: () => ai.currentProvider(),
    audioRoot: () => path.join(app.getPath('userData'), 'companion', 'audio'),
    showDesktop: showDesktopWindow,
    showVoiceSetup: () => { showDesktopWindow(); if (win.webContents.isLoading()) win.webContents.once('did-finish-load', () => sendToDesktop('desktop:voice-setup', {})); else sendToDesktop('desktop:voice-setup', {}); },
    showHistory: () => { showDesktopWindow(); if (win.webContents.isLoading()) win.webContents.once('did-finish-load', () => sendToDesktop('desktop:history', {})); else sendToDesktop('desktop:history', {}); },
    startDesktopTour: () => sendToDesktop('desktop:tour', {}),
    // Live snapshot for the Companion's guide mode: same process, no file.
    getDesktopState: () => {
      const state = appState();
      return {
        schema_version: 1,
        generated_at: state.generated_at,
        product: 'J.A.R.V.I.S',
        active_view: activeDesktopView,
        summary: {
          courses: state.courses.length,
          open_assignments: state.assignments.filter((item) => item.status === 'pending').length,
          open_tasks: state.tasks.filter((item) => !item.done).length,
          automations: state.automations.filter((item) => item.enabled).length,
        },
        next_moves: state.ranked.slice(0, 5),
        courses: state.courses,
        tasks: state.tasks.filter((item) => !item.done).slice(0, 30),
        gcal_events: state.gcal_events || [],
      };
    },
  });
  sendToDesktop('companion:state', companion.status());

  if (TOUR) {
    // Wait for the renderer to finish its first paint, then start the coach.
    win.webContents.once('did-finish-load', () => setTimeout(() => sendToDesktop('desktop:tour', {}), 1200));
  }

  if (SMOKE) {
    const rendererErrors = [];
    if (win && !win.isDestroyed()) {
      win.webContents.on('console-message', (_e, level, message) => {
        if (level >= 3) rendererErrors.push(message);
      });
    }
    console.log('[nus] smoke ok: window created, db initialized, bridge ready, companion up');
    setTimeout(async () => {
      try {
        if (win && !win.isDestroyed()) {
          const check = await win.webContents.executeJavaScript(`(() => {
            const ready = document.body.classList.contains('ready');
            const views = [...document.querySelectorAll('#nav [data-view]')].map(b => b.dataset.view);
            for (const v of views) {
              const btn = document.querySelector('#nav [data-view="' + v + '"]');
              if (btn) btn.click();
            }
            const todayBtn = document.querySelector('#nav [data-view="today"]');
            if (todayBtn) todayBtn.click();
            return { ready, viewsCount: views.length };
          })()`);
          if (!check.ready || rendererErrors.length) {
            console.error('[nus] smoke renderer check failed', { check, rendererErrors });
            app.exit(1);
            return;
          }
          console.log('[nus] smoke renderer ok:', JSON.stringify(check));
        }
      } catch (err) {
        console.error('[nus] smoke renderer executeJavaScript failed', err);
        app.exit(1);
        return;
      }
      app.quit();
    }, 1800);
  }
});

// Same rule as the dashboard close: a live Companion keeps Jarvis running with no
// windows, which is the whole point of an overlay that stays on your desktop.
// On macOS closing the last window never quits: the app lives in the Dock and
// Cmd+Q (from Electron's default menu) is the way out, as with every Mac app.
app.on('window-all-closed', () => {
  if (process.platform === 'darwin') return;
  if (!companion || !companion.isEnabled()) app.quit();
});
// Dock click with no window open: bring the dashboard back.
app.on('activate', () => { if (app.isReady()) showDesktopWindow(); });
let awaitingCaptureQuit = false;
app.on('before-quit', (event) => {
  // Closing the process must close the durable Companion session and charge
  // the elapsed allowance before the final database snapshot is written.
  // Otherwise quitting while listening could lose the session tail and let a
  // Free user reset today's Companion usage.
  try { if (companion?.isCapturing()) companion.setCapturing(false); } catch (error) {
    console.error('[nus] companion shutdown failed', error);
  }
  // Optional: the Companion may not expose a capture drain (v0.2.6 restored the
  // day-1 Companion, which stops capture synchronously above).
  if (typeof companion?.isFinalizing === 'function' && companion.isFinalizing()) {
    event.preventDefault();
    if (!awaitingCaptureQuit) {
      awaitingCaptureQuit = true;
      Promise.resolve(typeof companion.drainCapture === 'function' ? companion.drainCapture() : null).finally(() => { awaitingCaptureQuit = false; app.quit(); });
    }
    return;
  }
  guardQuit(event);
});
app.on('will-quit', () => {
  try { if (companion) companion.unregisterShortcuts(); } catch {}
  try { if (desktopIndexer) desktopIndexer.stopWatch(); } catch {}
  try { if (stats) stats.stop(); } catch {}
});

function mutate(fn) {
  return (...args) => {
    const result = fn(...args);
    writeBridge();
    return result;
  };
}

function logActivity(action_type, summary, extra = {}) {
  try { api.addActivity({ action_type, summary, ...extra }); } catch (e) { console.error('[nus] activity log failed', e); }
}

// Ingest what the Companion overlay reported back (opt-in on its side).
// One-way file at <userData>/companion-events.json; we track the newest
// ingested timestamp in preferences so each event lands exactly once.
function ingestCompanionEvents() {
  const file = path.join(app.getPath('userData'), 'companion-events.json');
  let payload;
  try { payload = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return; }
  if (!payload || payload.schema_version !== 1 || payload.source !== 'companion' || !Array.isArray(payload.events)) return;
  const lastIngested = api.getPreferences().companion_last_ingested || '';
  const seen = new Set(api.getPreferences().companion_ingested_ids || []);
  const fresh = payload.events.filter(event => event && event.ts && (event.id ? !seen.has(event.id) : event.ts > lastIngested));
  if (!fresh.length) return;
  for (const event of fresh) {
    api.addSource({
      file_path: file,
      title: `Companion ${event.mode || 'answer'} · ${new Date(event.ts).toLocaleString()}`,
      source_type: 'companion',
      raw_text: [event.answer, event.transcript_tail ? `\n---\nTranscript tail:\n${event.transcript_tail}` : ''].join(''),
    });
    logActivity('companion_report', `Companion handled a ${event.mode || 'request'}${event.used_screenshot ? ' (with a screenshot)' : ''}`, { status: 'review' });
  }
  for (const event of fresh) if (event.id) seen.add(event.id);
  api.setPreference('companion_ingested_ids', Array.from(seen).slice(-512));
  api.setPreference('companion_last_ingested', fresh.reduce((last, event) => event.ts > last ? event.ts : last, lastIngested));
  writeBridge();
}

let activeDesktopView = 'today';

async function runAgentTurn(messages, opts = {}) {
  if (!Array.isArray(messages) || !messages.length) return { error: 'empty_text' };
  const turns = messages.slice(-12).map((m) => ({
    role: m && m.role === 'nus' ? 'assistant' : 'user',
    text: String((m && m.text) || '').slice(0, 2000).trim(),
  })).filter((m) => m.text);
  if (!turns.length) return { error: 'empty_text' };
  const latest = turns[turns.length - 1];
  const history = turns.slice(0, -1);
  if (!agentRuntime) return { error: 'agent_not_ready' };
  const res = await agentRuntime.run(latest.text, {
    mode: opts.mode || currentAgentMode(),
    history,
    maxSteps: opts.maxSteps || 4,
  });
  if (res.status === 'error') return { error: res.error || 'agent_failed' };
  if (res.status === 'aborted') return { error: 'aborted', reason: res.reason };
  return { text: res.answer || 'Done.', steps: res.steps || [], status: res.status };
}

// --- Settings file surgery, for the Settings > Data card. The renderer never
// writes the file itself; these three verbs are narrow on purpose.
const SETTINGS_FILE_EXPORTABLE = () => require('./settings-file').status().path;
async function exportSettingsFile() {
  const source = SETTINGS_FILE_EXPORTABLE();
  if (!source || !require('fs').existsSync(source)) return { error: 'no_settings_file' };
  const target = await dialog.showSaveDialog(win, { defaultPath: 'settings.json', filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (target.canceled || !target.filePath) return { canceled: true };
  try {
    // The raw bytes: if keychain encryption was on, the copy is encrypted too,
    // which is the honest thing to hand someone without leaking plaintext keys.
    require('fs').copyFileSync(source, target.filePath);
    return { ok: true, path: target.filePath, encrypted: require('./settings-file').status().encrypted };
  } catch (error) { return { error: 'copy_failed', detail: String(error.message || error) }; }
}
async function deleteAllData() {
  const confirm = await dialog.showMessageBox(win, {
    type: 'warning', buttons: ['Erase everything', 'Keep my data'], defaultId: 1, cancelId: 1,
    title: 'Erase all local data',
    message: 'This erases your courses, assignments, transcripts, settings and API keys from this machine.',
    detail: 'It cannot be undone, and what the companion or cloud sync already sent elsewhere is not recalled. The settings file is deleted after a clean exit; everything else is wiped on quit.',
  });
  if (confirm.response !== 0) return { canceled: true };
  wipingAll = true;
  // Wipe on quit: the database is in memory right now, so the folders go
  // with the process instead of under it.
  require('./data-wipe').wipeEverything(app.getPath('userData'));
  trackEvent('data_wiped', {});
  // Relaunch into a blank slate; exiting keeps no half-wiped in-memory state.
  app.relaunch();
  app.exit(0);
  return { ok: true };
}
function clearCompanionTranscripts() {
  const result = api.deleteCompanionTranscripts();
  trackEvent('companion_transcripts_cleared', result);
  return result;
}

const handlers = {
  'state:get': () => appState(),
  'state:view': (_event, name) => { activeDesktopView = String(name || 'today').slice(0, 40); return true; },
  'tasks:list': () => api.listTasks(),
  'tasks:add': (_event, task) => {
    const id = api.addTask(task);
    if (task.breakdown !== false) for (const step of decomposeTask(task)) api.addTaskStep({ ...step, task_id: id });
    addDefaultReminder(id, task.due_date);
    logActivity('task_created', `Created task "${task.title}"`, { ref_table: 'tasks', ref_id: id, detail: task.due_date ? `Due ${task.due_date}` : null });
    writeBridge();
    return id;
  },
  'tasks:update': (_event, id, fields) => mutate(api.updateTask)(id, fields),
  'tasks:delete': (_event, id) => mutate(api.deleteTask)(id),
  'tasks:steps': (_event, taskId) => api.listTaskSteps(taskId),
  'tasks:step-update': (_event, id, fields) => mutate(api.updateTaskStep)(id, fields),
  'tasks:breakdown': (_event, id) => {
    const task = api.listTasks().find((item) => item.id === id);
    if (!task) return [];
    if (!api.listTaskSteps(id).length) for (const step of decomposeTask(task)) api.addTaskStep({ ...step, task_id: id });
    writeBridge();
    return api.listTaskSteps(id);
  },
  'reminders:add': (_event, reminder) => mutate(api.addReminder)(reminder),
  'sources:list': () => api.listSources(),
  'import:pick': (_event, sourceType) => importLocalSource(sourceType),
  'import:folder': async () => importFolder(),
  'integrations:list': () => api.listIntegrations(),
  'automations:list': () => api.listAutomations(),
  'automations:add': (_event, automation) => {
    // A bad cron expression must reach the form as a sentence, not create a row
    // that never fires.
    try { return mutate(api.addAutomation)(withCronNext(automation)); }
    catch (e) { if (e && e.name === 'CronError') return { error: 'bad_schedule', message: e.message }; throw e; }
  },
  'automations:cron-check': (_event, expression) => {
    // The renderer cannot require src/cron.js, so the real parser runs here and
    // the answer is what the form shows.
    try { const { describe } = require('./cron'); return { ok: true, next: nextRunIso(expression), text: describe(expression) }; }
    catch (e) { return { ok: false, error: String(e && e.message || e).slice(0, 200) }; }
  },
  'automations:update': (_event, id, fields) => mutate(api.updateAutomation)(id, fields),
  'automations:run': (_event, id) => {
    const automation = api.listAutomations().find((item) => item.id === id);
    if (!automation) return false;
    api.updateAutomation(id, { next_run_at: new Date(0).toISOString(), enabled: 1 });
    runDueAutomations();
    return true;
  },
  'theme:get': () => {
    const theme = currentTheme();
    return { theme, ...themeChoice.describe(theme), themes: themeChoice.THEMES };
  },
  'theme:set': (_event, value) => {
    // The renderer asks; this decides. A value that is not one of the two is
    // refused rather than quietly written as the default, so a broken caller
    // shows up instead of resetting someone's choice.
    if (!themeChoice.isTheme(value)) return { error: 'unknown_theme', theme: currentTheme() };
    const theme = themeChoice.normalise(value);
    api.setPreference('theme', theme);
    paintTheme(win);
    if (companion && typeof companion.setTheme === 'function') {
      try { companion.setTheme(theme); } catch { /* the Companion paints on next open */ }
    }
    sendToDesktop('theme:changed', { theme });
    return { theme, ...themeChoice.describe(theme) };
  },
  'theme:toggle': () => {
    const theme = themeChoice.other(currentTheme());
    api.setPreference('theme', theme);
    paintTheme(win);
    if (companion && typeof companion.setTheme === 'function') {
      try { companion.setTheme(theme); } catch { /* ditto */ }
    }
    sendToDesktop('theme:changed', { theme });
    return { theme, ...themeChoice.describe(theme) };
  },
  'preferences:set': (_event, key, value) => {
    if (!RENDERER_PREFERENCE_KEYS.has(key)) return { error: 'preference_not_allowed' };
    const json = require('./settings-file').setPreference(key, value);
    // SQLite mirrors for rollback; a failure there is reported, not hidden.
    const result = mutate(api.setPreference)(key, value);
    if (key === 'launch_at_login') { try { if (process.platform !== 'linux') app.setLoginItemSettings({ openAtLogin: value === true }); } catch { /* not this OS */ } }
    if (key === 'storage_cap_mb') { const mb = Number(value); if (Number.isFinite(mb) && mb > 0) api.setStorageCapBytes(Math.floor(mb * 1024 * 1024)); }
    return result && result.error ? result : { ...result, ok: true, mirrored: true, jsonBacked: json };
  },
  'settings:status': () => require('./settings-file').status(),
  'settings:export': async () => exportSettingsFile(),
  'settings:reset-preferences': () => {
    // Keeps keys. Preferences revert to defaults because the file is the only
    // place they live; the SQLite mirror goes too.
    const settingsFile = require('./settings-file');
    const current = settingsFile.getPreferences();
    settingsFile.clearPreferences();
    try { const prefs = api.getPreferences(); for (const key of Object.keys(prefs)) api.deletePreference(key); } catch { /* mirror best effort */ }
    trackEvent('preferences_reset', { count: Object.keys(current).length });
    return { ok: true, cleared: Object.keys(current).length };
  },
  'data:delete-all': async () => deleteAllData(),
  'data:clear-companion-transcripts': () => clearCompanionTranscripts(),
  'bridge:status': () => ({ connected: fs.existsSync(bridgeFile), path: bridgeFile, updated_at: fs.existsSync(bridgeFile) ? fs.statSync(bridgeFile).mtime.toISOString() : null }),
  // Personal build: no accounts. These channels stay registered so an older
  // preload or dashboard cannot throw on invoke, but they do nothing.
  'auth:config': () => ({ supabase: false, googleCalendar: config.isGoogleCalendarConfigured(config), outlook: config.isOutlookConfigured(config) }),
  'auth:session': () => ({ user: null, configured: false }),
  'auth:login-email': async () => ({ error: 'no_accounts_in_personal_build' }),
  'auth:signup-email': async () => ({ error: 'no_accounts_in_personal_build' }),
  'auth:login-google': async () => ({ error: 'no_accounts_in_personal_build' }),
  'auth:logout': async () => ({ ok: true }),
  'license:status': () => licenseSnapshot(),
  'license:refresh': async () => { await refreshLicense(); return licenseSnapshot(); },
  // No billing, so these never open a browser. The dashboard's upgrade sheet
  // is gone, so nothing calls them either.
  'license:checkout': async () => ({ error: 'no_billing_in_personal_build' }),
  'license:portal': async () => ({ error: 'no_billing_in_personal_build' }),
  'license:track': (_event, name, props) => { trackEvent(String(name), props && typeof props === 'object' ? props : {}); return true; },
  // Anonymous usage stats: the Settings switch, the onboarding notice and the
  // one-click "Where did you hear about J.A.R.V.I.S?" row all go through these.
  'stats:status': () => statsSnapshot(),
  'stats:set-enabled': async (_event, enabled) => { if (stats) await stats.setEnabled(Boolean(enabled)); return statsSnapshot(); },
  'stats:source-answer': async (_event, source) => (stats ? stats.answerSource(String(source || 'skipped')) : { ok: false }),
  'acquisition:redeem': (_event, token) => {
    const userData = app.getPath('userData');
    return { ok: false, reason: 'no_acquisition_in_personal_build' };
  },
  'acquisition:status': () => ({}),
  'sync:status': async () => sync.status(),
  'sync:set-enabled': async (_event, enabled) => {
    const r = await sync.setSyncEnabled(enabled);
    if (enabled) writeBridge();
    return r;
  },
  'sync:delete-cloud': async () => sync.deleteCloudData(),
  'sync:pull': async () => sync.pullSnapshot(),
  'mail:gmail-compose': (_event, payload) => {
    const to = String(payload?.to || '').trim();
    const subject = String(payload?.subject || '').slice(0, 300);
    const body = String(payload?.body || '').slice(0, 6000);
    const from = String(payload?.from || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return { error: 'That email address does not look right.' };
    // authuser pins the compose to the chosen account, so someone with two
    // university addresses never sends from whichever Gmail happens to be first.
    const url = 'https://mail.google.com/mail/' +
      (from ? '?authuser=' + encodeURIComponent(from) + '&' : '?') +
      'view=cm&fs=1&to=' + encodeURIComponent(to) +
      '&su=' + encodeURIComponent(subject) + '&body=' + encodeURIComponent(body);
    shell.openExternal(url);
    logActivity('assistant_draft', `Email draft opened in Gmail for ${to}`, { status: 'review', detail: from ? `From ${from}` : null });
    return { ok: true };
  },
  'gcal:status': async () => gcal.status(),
  'gcal:connect': async () => {
    const result = await gcal.connect();
    if (result.connected) await refreshGcalCache();
    writeBridge();
    return result;
  },
  'gcal:disconnect': async () => {
    await gcal.disconnect();
    gcalCache = [];
    api.updateIntegration('google_calendar', { status: 'needs_credentials', last_sync_at: null, detail: 'OAuth client ID required before live sync can be enabled.' });
    writeBridge();
    return { connected: false };
  },
  'gcal:refresh': async () => { await refreshGcalCache(); writeBridge(); return { count: gcalCache.length }; },
  'gcal:create-event': async (_event, payload) => {
    const result = await gcal.createEvent(payload);
    if (!result.error) await refreshGcalCache();
    return result;
  },
  'ai:status': async () => await ai.status(),
  // Keys, one per provider. No argument keeps the historic behavior: saves the
  // Anthropic key for Claude Code users. 'auto' resolves to the provider that
  // would actually answer right now.
  'ai:set-key': async (_event, value, providerArg) => {
    const provider = providerArg === 'auto' || providerArg == null ? (providerArg === 'auto' ? await ai.resolveProvider() : null) : String(providerArg);
    const result = ai.setApiKey(value, provider || undefined);
    if (result && result.ok) trackEvent('key_connected', { provider: result.provider || provider || 'anthropic' });
    return result;
  },
  'ai:clear-key': async (_event, providerArg) => {
    const provider = providerArg === 'auto' || providerArg == null ? (providerArg === 'auto' ? await ai.resolveProvider() : null) : String(providerArg);
    return ai.clearApiKey(provider || undefined);
  },
  'ai:set-provider': (_event, provider) => ai.setDesktopProvider(provider),
  // ACP agents keep credentials in their own CLI store. The desktop only saves
  // which command starts the agent; keys are never collected for these.
  'ai:set-acp-command': (_event, provider, command) => ai.setAcpCommand(String(provider || ''), command),
  'ai:acp-signin': (_event, providerArg) => {
    const provider = String(providerArg || '');
    const command = ai.acpSignInCommand(provider);
    if (!command) return { error: 'no_signin_command' };
    const instructions = `Sign in from a terminal with: ${command}\nWhen it finishes, click Test in J.A.R.V.I.S.`;
    try {
      if (process.platform === 'win32') {
        spawn('cmd.exe', ['/c', 'start', '', 'cmd.exe', '/k', command], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
      } else if (process.platform === 'darwin') {
        spawn('osascript', ['-e', `tell application "Terminal" to do script ${JSON.stringify(command)}`], { detached: true, stdio: 'ignore' }).unref();
      } else {
        spawn('x-terminal-emulator', ['-e', 'sh', '-lc', command], { detached: true, stdio: 'ignore' }).unref();
      }
      return { ok: true, provider, command, instructions };
    } catch {
      // No terminal available: still tell the user exactly what to run.
      return { ok: false, provider, command, instructions };
    }
  },
  'ai:set-model': async (_event, payload) => {
    const provider = payload?.provider === 'auto' ? await ai.resolveProvider() : payload?.provider;
    return ai.setDesktopModel(provider, payload?.model);
  },
  'ai:set-base-url': (_event, value) => ai.setDesktopBaseUrl(value),
  'ai:test': async () => ai.testConnection(),
  // The model picker: ask the provider's own model list endpoint what this key can reach.
  'ai:list-models': async (_event, providerArg, baseUrlArg) => {
    const provider = providerArg === 'auto' || !providerArg ? await ai.resolveProvider() : String(providerArg);
    if (provider === 'claude-code') {
      const key = secrets.getSecret(ai.KEY_NAME);
      if (!key) return { ok: false, error: 'Claude Code needs no key; it runs on the pinned model. Save an Anthropic key to list models.' };
      return listModels('anthropic', { apiKey: key });
    }
    if (provider === 'none') return { ok: false, error: 'No provider configured yet. Pick one above.' };
    if (require('./acp/providers').isAcpProvider(provider)) return ai.listAcpModels(provider);
    const key = provider === 'anthropic' ? secrets.getSecret(ai.KEY_NAME) : secrets.getSecret(`desktop_key_${provider}`);
    const baseUrl = String(baseUrlArg == null ? (provider === 'custom' ? (require('./settings-file').getPreferences().desktop_base_url || '') : '') : baseUrlArg).trim();
    if (provider === 'custom' && !baseUrl) return { ok: false, error: 'A custom endpoint needs a base URL first.' };
    return listModels(provider, { apiKey: key || '', baseUrl });
  },
  'agent:run': async (_event, input, opts) => {
    if (!agentRuntime) return { error: 'agent_not_ready' };
    const res = await agentRuntime.run(String(input || ''), {
      mode: (opts && opts.mode) || currentAgentMode(),
      history: (opts && opts.history) || [],
      maxSteps: (opts && opts.maxSteps) || 4,
    });
    if (res && res.status !== 'error') trackAsk('text');
    return res;
  },
  'agent:abort': (_event, reason) => {
    if (agentKillSwitch) agentKillSwitch.trigger(reason || 'user_abort');
    if (agentRuntime) agentRuntime.abort(reason || 'user_abort');
    return { ok: true };
  },
  'agent:confirm': (_event, id, approved) => {
    if (!agentRuntime) return false;
    return agentRuntime.confirm(id, Boolean(approved));
  },
  'agent:state': () => ({
    state: agentRuntime ? agentRuntime.state() : 'IDLE',
    mode: currentAgentMode(),
    tools: agentTools ? agentTools.list().map((t) => ({ name: t.name, risk: t.risk, description: t.description })) : [],
  }),
  'agent:audit': (_event, limit) => (agentAudit ? agentAudit.readRecent(Number(limit) || 30) : []),
  'rag:status': () => (desktopIndexer ? desktopIndexer.stats() : { roots: [], files: 0, chunks: 0, watching: false }),
  'rag:reindex': () => (desktopIndexer ? desktopIndexer.indexAll() : { files: 0, chunks: 0 }),
  'rag:search': (_event, query, limit) => (desktopIndexer ? desktopIndexer.search(String(query || ''), { limit: Number(limit) || 6 }) : []),
  'chat:send': async (_event, messages, opts) => {
    const res = await runAgentTurn(messages, opts);
    if (!res.error) trackAsk('text');
    return res;
  },
  'voice:ask': async (_event, messages) => {
    (async () => {
      const res = await runAgentTurn(messages, {});
      if (res.error) {
        sendToDesktop('ai:event', { type: 'error', error: res.error });
      } else {
        trackAsk('voice');
        sendToDesktop('ai:event', { type: 'done', text: String(res.text || '').trim() });
      }
    })();
    return { streaming: true };
  },
  'voice:transcribe': (_event, pcm) => sttLocal.transcribePcm(Buffer.from(pcm)),
  'voice:status': () => sttLocal.status(),
  'voice:setup': async () => {
    // The engine first: a model with no engine transcribes nothing. On
    // Windows the app installs whisper.cpp into userData when the build
    // shipped without it; on macOS it points at Homebrew instead.
    try {
      await sttLocal.ensureBinary((stage) => sendToDesktop('ai:event', { type: 'setup-engine', stage }));
    } catch (error) {
      return { error: String((error && error.message) || error).slice(0, 300) };
    }
    try {
      await sttLocal.ensureModel((pct) => sendToDesktop('ai:event', { type: 'setup', pct }));
      return sttLocal.status();
    } catch (error) {
      return { error: 'Model download failed: ' + String((error && error.message) || error).slice(0, 180) };
    }
  },
  'voice:cancel': () => ai.cancelStream(),
  'activity:list': () => api.listActivity(20),
  'companion:control': (_event, action) => {
    if (!companion) return { running: false };
    switch (action) {
      case 'show': return companion.show();
      case 'hide': return companion.hide();
      case 'toggle': return companion.toggle();
      case 'panic': return companion.panic();
      case 'knot': companion.toggleKnot(); return companion.status();
      case 'disable': return companion.disable();
      case 'enable': return companion.enable();
      case 'tour': return companion.startTour();
      case 'capture-start': return companion.setCapturing(true);
      case 'capture-stop': return companion.setCapturing(false);
      default: return companion.status();
    }
  },
  'companion:status:desktop': () => (companion ? companion.status() : { running: false }),
  // The Companion's own provider key, settable from the desktop app so nobody
  // has to find the overlay's gear icon to get the overlay working.
  // The Companion's own provider. Personal build adds groq, openrouter,
  // opencode go and a custom endpoint (which may be keyless and local).
  'companion:ai:status': (_event, providerArg) => {
    const store = require('../companion/src/store');
    const s = store.getSettings();
    const names = ['gemini', 'openai', 'anthropic', 'nvidia', 'ollama', 'groq', 'openrouter', 'opencode', 'custom'];
    // The desktop picker asks about whichever provider is on screen; without
    // an argument it reports the persisted one.
    const provider = COMPANION_PROVIDERS.includes(providerArg) ? providerArg : s.provider;
    const tiers = (s.models || {})[provider] || {};
    return {
      provider,
      keys: Object.fromEntries(names.map((p) => [p, Boolean(s.apiKeys && s.apiKeys[p])])),
      // The overlay's picker needs to warn before it sends a screenshot to a
      // model that cannot read one.
      vision: store.hasVision(provider),
      customBaseUrl: s.customBaseUrl || '',
      model: tiers[s.smart ? 'smart' : 'fast'] || '',
      models: { fast: tiers.fast || '', smart: tiers.smart || '' },
    };
  },
  // Ask the provider's /models endpoint what this key can reach, so the
  // settings pickers offer the real list instead of remembered IDs.
  'companion:ai:list-models': async (_event, providerArg, baseUrlArg) => {
    if (!COMPANION_PROVIDERS.includes(providerArg)) return { ok: false, error: 'Unknown provider.' };
    const store = require('../companion/src/store');
    const s = store.getSettings();
    const key = (s.apiKeys || {})[providerArg] || '';
    const baseUrl = String(baseUrlArg == null ? (s.customBaseUrl || '') : baseUrlArg).trim();
    return listModels(providerArg, { apiKey: key, baseUrl });
  },
  // One tier of the Companion's model pair. Empty clears back to unset.
  'companion:ai:set-model': (_event, payload) => {
    const provider = COMPANION_PROVIDERS.includes(payload?.provider) ? payload.provider : null;
    if (!provider) return { error: 'unknown_provider' };
    const tier = payload?.tier === 'smart' ? 'smart' : 'fast';
    const model = String(payload?.model == null ? '' : payload.model).trim().slice(0, 200);
    const store = require('../companion/src/store');
    // Cleared means back to the shipping default; a provider that ships none
    // (opencode, custom) stays unset, which is its documented state.
    const effective = model || store.defaultModel(provider, tier);
    store.setSettings({ models: { [provider]: { [tier]: effective } } });
    return { ok: true, provider, tier, model: effective };
  },
  'companion:ai:set-key': (_event, payload) => {
    const companionStore = require('../companion/src/store');
    const provider = COMPANION_PROVIDERS.includes(payload?.provider) ? payload.provider : 'gemini';
    const key = String(payload?.key || '').trim();
    // Ollama and a custom endpoint can answer without a key; every other
    // provider cannot, so an empty key there is still a mistake.
    if (!key && !['ollama', 'custom'].includes(provider)) return { error: 'empty_key' };
    const patch = { apiKeys: { [provider]: key }, provider };
    const base = String(payload?.baseUrl || '').trim();
    if (base) patch.customBaseUrl = base;
    companionStore.setSettings(patch);
    trackEvent('key_connected', { provider });
    return { ok: true, provider };
  },
  'companion:ai:clear-key': (_event, provider) => {
    const companionStore = require('../companion/src/store');
    const name = COMPANION_PROVIDERS.includes(provider) ? provider : 'gemini';
    companionStore.setSettings({ apiKeys: { [name]: '' } });
    return { ok: true };
  },
  'companion:sessions': () => api.listCompanionSessions().filter((row) => historyAllows(row.started_at)),
  'companion:messages': (_event, sessionId) => {
    const session = api.listCompanionSessions().find((row) => row.id === Number(sessionId));
    return session && historyAllows(session.started_at) ? api.listCompanionMessages(sessionId) : [];
  },
  'companion:search': (_event, q) => (q && q.trim()
    ? api.searchCompanionMessages(q.trim()).filter((row) => historyAllows(row.session_started_at))
    : []),
  'companion:vault-preview': (_event, sessionId) => {
    const session = api.listCompanionSessions().find((row) => row.id === sessionId);
    if (!session) return { error: 'session_missing' };
    if (!historyAllows(session.started_at)) return { error: 'limit_companion_history', upgrade: true };
    const messages = api.listCompanionMessages(sessionId);
    if (!messages.length) return { error: 'session_empty' };
    const note = vaultNotes.buildNote(session, messages);
    return { fileName: note.fileName, content: note.content, dir: vaultNotes.notesDir(), vaultOk: vaultNotes.vaultAvailable() };
  },
  'companion:vault-write': (_event, sessionId) => {
    const session = api.listCompanionSessions().find((row) => row.id === sessionId);
    if (!session) return { error: 'session_missing' };
    if (!historyAllows(session.started_at)) return { error: 'limit_companion_history', upgrade: true };
    const messages = api.listCompanionMessages(sessionId);
    if (!messages.length) return { error: 'session_empty' };
    const note = vaultNotes.buildNote(session, messages);
    const result = vaultNotes.writeNote(note.fileName, note.content);
    if (result.ok) logActivity('vault_upload', `Companion session uploaded to Jarvis vault: ${path.basename(result.path)}`);
    return result;
  },
  'sources:text': (_event, id) => api.getSourceText(Number(id)),
  'db:save-state': () => api.saveState(),
  'storage:status': () => {
    return api.storageStatus();
  },
};

for (const [channel, handler] of Object.entries(handlers)) ipcMain.handle(channel, (event, ...args) => {
  const contents = win && !win.isDestroyed() ? win.webContents : null;
  if (!require('./ipc-origin').trustedSender(event, contents)) return { error: 'untrusted_sender' };
  return handler(event, ...args);
});
