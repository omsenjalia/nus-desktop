const isPreview = !window.nus;
const previewApi = isPreview ? createPreviewApi() : null;
if (previewApi) Object.assign(previewApi, {
  licenseStatus: async () => ({ plan: 'personal', isPro: true, source: 'preview', usage: {} }),
  licenseRefresh: async () => previewApi.licenseStatus(),
  licenseCheckout: async () => ({ error: 'checkout_unavailable' }),
  licensePortal: async () => ({ error: 'portal_unavailable' }),
  licenseTrack: async () => true,
  // The preview has no main process, so the theme lives in localStorage alone.
  // It still works, which is the point: the switch is not decoration.
  themeGet: async () => { const theme = window.JarvisTheme ? JarvisTheme.choose({}) : 'jarvis'; return { theme, name: theme === 'nus' ? 'Nūs' : 'J.A.R.V.I.S' }; },
  themeSet: async (t) => ({ theme: window.JarvisTheme ? JarvisTheme.apply(t) : t }),
  themeToggle: async () => ({ theme: window.JarvisTheme ? JarvisTheme.apply(JarvisTheme.other(JarvisTheme.choose({}))) : 'jarvis' }),
  onTheme: () => {},
  statsStatus: async () => ({ enabled: true, active: true, envDisabled: false, installId: 'preview', askSource: true }),
  statsSetEnabled: async (enabled) => ({ enabled: Boolean(enabled), active: Boolean(enabled), envDisabled: false, installId: 'preview', askSource: false }),
  statsSourceAnswer: async () => ({ ok: true, sent: true }),
  onLicenseChanged: () => {},
  onLicenseLimit: () => {},
  onLicenseActivated: () => {},
  onLicenseReturn: () => {},
});
const api = window.nus || previewApi;
// OS-specific copy. The Companion shortcuts are CommandOrControl, so on a Mac
// the label is ⌘; the settings path for microphone permission differs too.
const IS_MAC = (api && api.platform) === 'darwin';
const MOD = IS_MAC ? '⌘' : 'Ctrl';
const MIC_SETTINGS = IS_MAC ? 'System Settings, Privacy & Security, Microphone' : 'Windows Settings, Privacy, Microphone';
function localizeHotkeys(){
  if(!IS_MAC)return;
  document.querySelectorAll('[data-hotkey]').forEach((el)=>{el.textContent=el.textContent.replace(/^Ctrl\+/,'⌘+');});
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',localizeHotkeys);else localizeHotkeys();
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const reducedMotion=window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const state = {
  data: { tasks: [], sources: [], integrations: [], automations: [], repeated_signals: [], preferences: {}, rag: null, agent: { state: 'IDLE', mode: 'guide' } },
  view: 'today',
  calendarCursor: new Date(),
  selectedDay: new Date().toISOString().slice(0, 10),
  brain: { scale: 1, offsetX: 0, offsetY: 0, positions: {}, viewportLoaded: false },
  kb: { query: '', selected: null, collapsed: {} },
};

const copy = {
  today: ['Your workspace, in focus.', 'Today'],
  calendar: ['Time, without the surprise.', 'Calendar'],
  tasks: ['Turn ambition into the next move.', 'Smart tasks'],
  brain: ['See your workspace think.', 'Map'],
  automations: ['Let the pattern carry itself.', 'Automations'],
  integrations: ['Bring the outside world into focus.', 'Integrations'],
  sources: ['Your context, with receipts.', 'Knowledge'],
  companion: ['Your on-screen agent, on call.', 'Companion'],
  history: ['Every session, remembered.', 'History'],
  settings: ['Private by design.', 'Settings'],
};

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[char]));
}
function isoDay(date = new Date()) { const copyDate = new Date(date); copyDate.setHours(12,0,0,0); return copyDate.toISOString().slice(0,10); }
function dayDistance(value) { if (!value) return null; return Math.floor((new Date(`${value}T23:59:59`) - new Date()) / 86400000); }
function relativeDue(value) { const days = dayDistance(value); if (days === null) return 'No date'; if (days < 0) return `${Math.abs(days)}d overdue`; if (days === 0) return 'Due today'; if (days === 1) return 'Due tomorrow'; return `Due in ${days} days`; }
function shortDate(value) { return value ? new Date(`${value}T12:00:00`).toLocaleDateString(undefined,{month:'short',day:'numeric'}) : 'Open'; }
function prettyDate(value) { return new Date(`${value}T12:00:00`).toLocaleDateString(undefined,{weekday:'long',month:'long',day:'numeric'}); }
// A failed save must be visible for as long as it is true, so this is a bar
// that stays up rather than a toast that fades. Cleared only when a later save
// actually succeeds.
function renderSaveState(state) {
  const banner = $('#save-banner');
  if (!banner) return;
  if (!state || state.ok) { banner.hidden = true; return; }
  $('#save-banner-text').textContent = state.message || 'J.A.R.V.I.S is not able to save to disk right now.';
  banner.hidden = false;
}

function showToast(message) { const toast = $('#toast'); toast.textContent = message; toast.classList.add('show'); clearTimeout(showToast.timer); showToast.timer = setTimeout(() => toast.classList.remove('show'), 3200); }

api.onSaveState?.(renderSaveState);
api.saveState?.().then(renderSaveState).catch(() => {});

async function load() {
  state.data = await api.getState();
  state.authConfig = await api.authConfig().catch(() => ({}));
  api.companionStatus?.().then((s)=>{ if(s){ companionState=s; renderHero(); } }).catch(()=>{});
  renderAll();
}

const rail = [
  { view: 'today', label: 'Today' },
  { view: 'brain', label: 'Map' },
  { view: 'calendar', label: 'Calendar' },
  { view: 'tasks', label: 'Smart tasks' },
  { view: 'sources', label: 'Knowledge' },
  { view: 'companion', label: 'Knot', children: [['companion', 'Companion'], ['history', 'History']] },
  { view: 'automations', label: 'Connections', children: [['automations', 'Automations'], ['integrations', 'Integrations']] },
  { view: 'settings', label: 'Settings' },
];
// Derived: which top-level rail item lights up for any given view.
const viewParent = {};
for (const item of rail) for (const [key] of (item.children || [])) if (key !== item.view) viewParent[key] = item.view;

function renderNav() {
  const railView = viewParent[state.view] || state.view;
  $('#nav').innerHTML = rail.map((item, index) => {
    const num = String(index + 1).padStart(2, '0');
    const isActive = item.view === railView;
    const parent = `<button data-view="${item.view}" class="nav-item${isActive ? ' active' : ''}"><span class="nav-icon">${num}</span><span>${item.label}</span></button>`;
    if (!item.children || !isActive) return parent;
    const kids = item.children.map(([key, label]) =>
      `<button data-view="${key}" class="nav-sub${key === state.view ? ' active' : ''}">${label}</button>`).join('');
    return parent + `<div class="nav-children">${kids}</div>`;
  }).join('');
}

function setView(name) {
  api.setActiveView?.(name);
  state.view = name;
  $$('.view').forEach((view) => view.classList.toggle('active', view.id === `view-${name}`));
  $('#eyebrow').textContent = `${new Date().toLocaleDateString(undefined,{weekday:'long',month:'long',day:'numeric'})} · ${copy[name][1]}`;
  $('#view-title').textContent = copy[name][0];
  renderNav();
  if (name === 'brain') setTimeout(renderBrain, 40);
  if (name === 'sources') renderSources();
  if (name === 'settings') renderSettings();
  if (name === 'companion') { renderCompanionPanel(); renderChat(); }
  if (name === 'history') renderHistory();
}
$('#nav').addEventListener('click', (event) => {
  const button = event.target.closest('[data-view]');
  if (button) setView(button.dataset.view);
});
$$('[data-altitude]').forEach((button) => button.addEventListener('click', () => setView(button.dataset.altitude)));

// The rail-profile button and any other stray [data-view] outside the nav.
$$('.workspace [data-view]').forEach((button) => button.addEventListener('click', () => setView(button.dataset.view)));
// The account chip: the dots open a small menu, anywhere else opens Settings.
const railMenu = $('#rail-menu');
function closeRailMenu() { railMenu?.classList.add('hidden'); }
$('.rail-profile')?.addEventListener('click', (event) => {
  if (event.target.closest('#rail-more')) { railMenu.classList.toggle('hidden'); return; }
  closeRailMenu();
  setView('settings');
});
railMenu?.addEventListener('click', async (event) => {
  const item = event.target.closest('[data-menu]'); if (!item) return;
  closeRailMenu();
  if (item.dataset.menu === 'signout') { $('#auth-logout')?.click(); return; }
  focusSettingsCard(item.dataset.menu === 'plan' ? 'license-card' : 'auth-card');
});
document.addEventListener('click', (event) => { if (!event.target.closest('.rail-profile') && !event.target.closest('#rail-menu')) closeRailMenu(); });
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeRailMenu(); });
function focusSettingsCard(id) {
  setView('settings');
  $$('.settings-link').forEach((l) => l.classList.toggle('active', l.dataset.card === id));
  const card = document.getElementById(id);
  if (!card) return;
  requestAnimationFrame(() => {
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    card.classList.add('flash');
    setTimeout(() => card.classList.remove('flash'), 1200);
  });
}

function renderAll() {
  renderToday();
  renderCalendar();
  renderMiniCalendar();
  renderTasks();
  renderTodo();
  renderConnections();
  renderStorage();
  renderSources();
  renderIntegrations();
  renderAutomations();
  renderAuthState();
  renderLicenseState();
  if (state.view === 'brain') renderBrain();
}

function renderToday() {
  const openTasksList = (state.data.tasks || []).filter((t) => !t.done);
  const sortedTasks = [...openTasksList].sort((a, b) => (a.due_date || '9999').localeCompare(b.due_date || '9999'));
  const next = sortedTasks[0];
  const overdue = sortedTasks.filter((t) => t.due_date && dayDistance(t.due_date) < 0);
  const urgent = sortedTasks.filter((t) => t.due_date && dayDistance(t.due_date) <= 2);
  $('#brief-copy').textContent = next
    ? `${urgent.length ? `${urgent.length} task${urgent.length === 1 ? ' needs' : 's need'} attention.` : 'Your near-term load is calm.'} ${next.title} is the clearest next move.`
    : 'Your workspace is ready. Ask J.A.R.V.I.S about your Desktop projects or add a smart task to get started.';
  $('#today-list').innerHTML = sortedTasks.length ? sortedTasks.slice(0,3).map((item) => `<div class="move-row"><button class="check-button" data-move="${item.id}" title="Mark done">✓</button><div><strong>${esc(item.title)}</strong><small>${esc(relativeDue(item.due_date))}</small></div><span class="due-chip">${esc(shortDate(item.due_date))}</span></div>`).join('') : '<div class="empty-state"><strong>Nothing ranked yet.</strong>Add a smart task or ask J.A.R.V.I.S to plan your day.</div>';
  renderHero();
  renderActivity();
  const rag = state.data.rag || { files: 0, chunks: 0, watching: false };
  const ragPulse = $('#rag-pulse');
  if (ragPulse) {
    ragPulse.innerHTML = `<div class="section-kicker">Desktop RAG</div><div class="metric-row"><div class="metric-big">${rag.files || 0}</div><div class="metric-caption">${rag.chunks || 0} indexed chunks across your Desktop &amp; projects.</div></div><div class="sheet-actions" style="justify-content:flex-start;min-height:0;margin-top:8px"><button id="rag-reindex-btn" class="quiet-button" type="button">Reindex Desktop</button></div>`;
    $('#rag-reindex-btn')?.addEventListener('click', async () => {
      const res = await api.ragReindex?.();
      await load();
      showToast(`Indexed ${res?.files || 0} files (${res?.chunks || 0} chunks).`);
    });
  }
  $('#risk-pulse').innerHTML = `<div class="section-kicker">Risk watch</div>${overdue.length ? overdue.slice(0,2).map((item) => `<div class="risk-item"><i></i><div><strong>${esc(item.title)}</strong><small>${esc(relativeDue(item.due_date))}</small></div><span>${Math.abs(dayDistance(item.due_date))}d late</span></div>`).join('') : '<p class="calm-note">Nothing is overdue. J.A.R.V.I.S will surface pressure here before it becomes a surprise.</p>'}`;
  const openTasks = openTasksList.length;
  const activeRules = state.data.automations.filter((item) => item.enabled).length;
  const mode = state.data.agent?.mode || 'guide';
  const modeBtn = $('#agent-mode-toggle');
  if (modeBtn) modeBtn.textContent = `Mode: ${mode === 'actuate' ? 'Actuate' : 'Guide'}`;
  $('#system-pulse').innerHTML = `<div class="section-kicker">Workspace pulse</div>
    <div class="routine-row"><span class="routine-icon">▤</span><div><strong>${rag.files || 0} indexed file${rag.files===1?'':'s'}</strong><small>${state.data.sources.length} imported source${state.data.sources.length===1?'':'s'}</small></div><span class="routine-state">${rag.watching ? 'watching' : 'indexed'}</span></div>
    <div class="routine-row"><span class="routine-icon">✓</span><div><strong>${openTasks} open task${openTasks===1?'':'s'}</strong><small>Tracked in Smart tasks</small></div><span class="routine-state">${openTasks ? 'live' : 'clear'}</span></div>
    <div class="routine-row"><span class="routine-icon">↻</span><div><strong>${activeRules} automation${activeRules===1?'':'s'}</strong><small>Local rules you approved</small></div><span class="routine-state">${activeRules ? 'active' : 'none'}</span></div>`;
}

function calendarItems() {
  return [
    ...state.data.tasks.filter((item) => item.due_date && !item.done).map((item) => ({...item,type:'task'})),
    ...((state.data.gcal_events || []).filter((item) => item.due_date).map((item) => ({...item,type:'gcal',course_name:'Google'}))),
  ];
}
function renderCalendar() {
  const cursor = state.calendarCursor;
  const year = cursor.getFullYear(), month = cursor.getMonth();
  $('#calendar-label').textContent = cursor.toLocaleDateString(undefined,{month:'long',year:'numeric'});
  const start = new Date(year,month,1), first = new Date(year,month,1-start.getDay()), today = isoDay();
  const headers = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].map((day) => `<div class="cal-weekday">${day}</div>`).join('');
  const items = calendarItems();
  let days = '';
  for (let index=0; index<42; index++) {
    const date = new Date(first); date.setDate(first.getDate()+index); const key=isoDay(date); const dayItems=items.filter((item)=>item.due_date===key);
    days += `<button class="cal-day${date.getMonth()!==month?' muted':''}${key===today?' today':''}${key===state.selectedDay?' selected':''}" data-day="${key}"><span class="cal-number">${date.getDate()}</span>${dayItems.slice(0,3).map((item)=>`<span class="cal-event ${item.type==='task'?'task':''}">${esc(item.title)}</span>`).join('')}</button>`;
  }
  $('#calendar-grid').innerHTML = headers + days;
  $$('.cal-day').forEach((button) => button.addEventListener('click', () => { state.selectedDay=button.dataset.day; renderCalendar(); }));
  $('#agenda-label').textContent = prettyDate(state.selectedDay);
  const selected = items.filter((item)=>item.due_date===state.selectedDay);
  $('#agenda-list').innerHTML = (selected.length ? selected.map((item)=>`<div class="agenda-item"><strong>${esc(item.title)}</strong><span>${esc(item.course_name || (item.type==='task'?'Smart task':'Deadline'))}</span></div>`).join('') : '<div class="empty-state">No commitments on this day.</div>')
    + `<button id="agenda-add" class="quiet-button" style="margin-top:12px;width:100%">+ Add to this day</button>`;
  $('#agenda-add').addEventListener('click',()=>{ $('#modal-task-due').value = state.selectedDay; $('#task-scrim').classList.remove('hidden'); $('#modal-task-title').focus(); });
}
// Zoey-style mini month in the pulse column: same data, compact cells with
// dot markers; today in a solid accent rect; a TODAY agenda strip below.
function renderMiniCalendar(){
  const host=$('#mini-calendar'); if(!host)return;
  const now=new Date(), year=now.getFullYear(), month=now.getMonth();
  const first=new Date(year,month,1-new Date(year,month,1).getDay());
  const today=isoDay();
  const items=calendarItems();
  const label=now.toLocaleDateString(undefined,{month:'long',year:'numeric'});
  let cells='';
  for(let index=0;index<42;index++){
    const date=new Date(first);date.setDate(first.getDate()+index);
    const key=isoDay(date);
    const has=items.some((item)=>item.due_date===key);
    cells+=`<button type="button" class="mini-day${date.getMonth()!==month?' muted':''}${key===today?' today':''}" data-day="${key}">${date.getDate()}${has?'<i></i>':''}</button>`;
  }
  const todayItems=items.filter((item)=>item.due_date===today).slice(0,3);
  host.innerHTML=`<div class="section-kicker">Calendar</div>
    <div class="mini-cal-head">${esc(label)}</div>
    <div class="mini-cal-grid">${['Su','Mo','Tu','We','Th','Fr','Sa'].map((d)=>`<span class="mini-wd">${d}</span>`).join('')}${cells}</div>
    <div class="mini-cal-divider"></div>
    <div class="mini-cal-today"><span class="section-kicker">Today</span>${todayItems.length?todayItems.map((item)=>`<div class="mini-agenda"><strong>${esc(item.title)}</strong><span>${esc(item.course_name||(item.type==='task'?'Smart task':'Deadline'))}</span></div>`).join(''):'<div class="mini-agenda quiet">Clear day. Nothing due.</div>'}</div>`;
  host.querySelectorAll('.mini-day').forEach((btn)=>btn.addEventListener('click',()=>{state.selectedDay=btn.dataset.day;state.calendarCursor=new Date(btn.dataset.day+'T12:00:00');setView('calendar');renderCalendar();}));
}

$('#cal-prev').addEventListener('click',()=>{state.calendarCursor.setMonth(state.calendarCursor.getMonth()-1);renderCalendar();});
$('#cal-next').addEventListener('click',()=>{state.calendarCursor.setMonth(state.calendarCursor.getMonth()+1);renderCalendar();});
$('#cal-today').addEventListener('click',()=>{state.calendarCursor=new Date();state.selectedDay=isoDay();renderCalendar();});

function renderTasks() {
  const tasks=state.data.tasks;
  $('#task-count').textContent=`${tasks.filter((task)=>!task.done).length} open`;
  $('#task-list').innerHTML = tasks.length ? tasks.map((task)=>{
    const doneSteps=task.steps.filter((step)=>step.done).length;
    return `<article class="task-card${task.done?' done':''}" data-task="${task.id}"><div class="task-head"><button class="check-button" data-task-done="${task.id}">✓</button><div><strong>${esc(task.title)}</strong><div class="task-meta">${esc(task.course_name)} · ${task.due_date?esc(relativeDue(task.due_date)):'No due date'} · ${task.estimated_minutes || 30} min</div></div><span class="task-progress">${doneSteps}/${task.steps.length}</span></div><div class="task-steps">${task.steps.map((step)=>`<div class="step-row${step.done?' done':''}"><button data-step="${step.id}">✓</button><div>${esc(step.title)}</div><span>${step.estimated_minutes}m</span></div>`).join('')}</div></article>`;
  }).join('') : '<div class="empty-state"><strong>No tasks yet.</strong>Give J.A.R.V.I.S an outcome and it will suggest a small path you control.</div>';
  $$('[data-task-done]').forEach((button)=>button.addEventListener('click',async()=>{await api.updateTask(Number(button.dataset.taskDone),{done:button.closest('.task-card').classList.contains('done')?0:1});await load();}));
  $$('[data-step]').forEach((button)=>button.addEventListener('click',async()=>{const row=button.closest('.step-row');await api.updateTaskStep(Number(button.dataset.step),{done:row.classList.contains('done')?0:1});await load();}));
}

// Compact, prominent to-do on the dashboard: real checkboxes on real tasks.
function renderTodo(){
  const host=$('#todo-list'); if(!host)return;
  const open=state.data.tasks.filter((task)=>!task.done);
  $('#todo-heading').textContent=`Today's moves${open.length?` · ${open.length}`:''}`;
  host.innerHTML=open.length?open.slice(0,6).map((task)=>{
    const days=dayDistance(task.due_date);
    const chip=task.due_date?`<span class="todo-chip${days!==null&&days<=2?' hot':''}">${esc(relativeDue(task.due_date))}</span>`:'';
    return`<div class="todo-row"><button class="todo-check" data-task-done="${task.id}" aria-label="Mark done"></button><div class="todo-body"><strong>${esc(task.title)}</strong><span>${esc(task.course_name||'')}</span></div>${chip}</div>`;
  }).join(''):'<div class="empty-state"><strong>Nothing queued.</strong>Add a smart task or ask J.A.R.V.I.S what to start.</div>';
  host.querySelectorAll('[data-task-done]').forEach((button)=>button.addEventListener('click',async()=>{await api.updateTask(Number(button.dataset.taskDone),{done:1});await load();showToast('Done. Nice.');}));
  $('#todo-open').onclick=()=>setView('tasks');
}

// Connections cards: RAG, automations, integrations, live and clickable.
function renderConnections(){
  const host=$('#connections-row'); if(!host)return;
  const rag=state.data.rag||{files:0,watching:false};
  const gcal=(state.data.gcal_events||[]).length>0||state.data.integrations.some((i)=>i.provider==='google_calendar'&&i.status==='connected');
  const autos=state.data.automations.filter((a)=>a.enabled).length;
  const cards=[
    {go:'sources',kicker:'Desktop RAG',line:rag.files?`${rag.files} file${rag.files===1?'':'s'} indexed`:'Indexing Desktop',on:Boolean(rag.files)},
    {go:'automations',kicker:'Automations',line:autos?`${autos} active rule${autos===1?'':'s'}`:'No rules yet',on:autos>0},
    {go:'integrations',kicker:'Integrations',line:gcal?'Calendar':'Nothing wired',on:Boolean(gcal)},
  ];
  host.innerHTML=cards.map((card)=>`<button type="button" class="conn-card${card.on?' on':''}" data-go="${card.go}"><span class="conn-dot"></span><div><div class="section-kicker">${card.kicker}</div><strong>${esc(card.line)}</strong></div></button>`).join('');
  host.querySelectorAll('[data-go]').forEach((button)=>button.addEventListener('click',()=>setView(button.dataset.go)));
}

async function createTaskFrom(titleEl,dueEl,minutesEl) {
  const title=titleEl.value.trim(); if(!title){showToast('Give J.A.R.V.I.S a concrete outcome first.');return false;}
  await api.addTask({title,due_date:dueEl.value||null,estimated_minutes:Number(minutesEl.value)||60,breakdown:true});
  titleEl.value=''; await load(); showToast('Task created with a reviewable five-step path.'); return true;
}
$('#task-create').addEventListener('click',()=>createTaskFrom($('#task-title'),$('#task-due'),$('#task-minutes')));
const taskScrim=$('#task-scrim');
$('#add-task').addEventListener('click',()=>taskScrim.classList.remove('hidden'));
$('#task-close').addEventListener('click',()=>taskScrim.classList.add('hidden'));
$('#modal-task-save').addEventListener('click',async()=>{if(await createTaskFrom($('#modal-task-title'),$('#modal-task-due'),$('#modal-task-minutes')))taskScrim.classList.add('hidden');});

function sourceLabel(source){return source.title||String(source.file_path||'Imported source').split(/[\\/]/).pop();}
function sourceGlyph(source){return source.source_type==='calendar_file'?'CAL':'DOC';}
function kbMatches(text){const query=state.kb.query.trim().toLowerCase();return !query||String(text||'').toLowerCase().includes(query);}

function kbBuckets(){
  const { sources, tasks } = state.data;
  return [
    { id: 'imports', label: 'Imports', empty: 'No imports yet', entries: sources.map((source) => ({ key: `source:${source.id}`, label: sourceLabel(source), meta: source.source_type, children: [] })) },
    { id: 'tasks', label: 'Open tasks', empty: 'No open tasks', entries: (tasks || []).filter((t) => !t.done).map((t) => ({ key: `task:${t.id}`, label: t.title, meta: t.due_date ? shortDate(t.due_date) : 'No date', children: [] })) },
  ];
}

function renderSources() {
  const searching = Boolean(state.kb.query.trim());
  const tree = kbBuckets().map((bucket) => {
    const entries = bucket.entries
      .map((entry) => ({ ...entry, children: (entry.children || []).filter((kid) => kbMatches(kid.label)) }))
      .filter((entry) => !searching || kbMatches(entry.label) || entry.children.length);
    const open = searching || !state.kb.collapsed[bucket.id];
    const rows = entries.map((entry) => {
      const kidsOpen = searching || !state.kb.collapsed[entry.key];
      const hasKids = entry.children.length > 0;
      return `<div class="kb-entry">
        <button class="kb-row${state.kb.selected === entry.key ? ' selected' : ''}" data-entry="${esc(entry.key)}"${hasKids ? ` data-folder="${esc(entry.key)}"` : ''}>
          <i class="kb-caret">${hasKids ? (kidsOpen ? '⌄' : '›') : '·'}</i>
          <span><strong>${esc(entry.label)}</strong><small>${esc(entry.meta)}</small></span>
          ${hasKids ? `<em>${entry.children.length}</em>` : ''}
        </button>
        ${hasKids && kidsOpen ? `<div class="kb-children">${entry.children.map((kid) => `<button class="kb-row kb-child${state.kb.selected === kid.key ? ' selected' : ''}" data-entry="${esc(kid.key)}"><i class="kb-caret">·</i><span><strong>${esc(kid.label)}</strong><small>${esc(kid.meta)}</small></span></button>`).join('')}</div>` : ''}
      </div>`;
    }).join('');
    return `<section class="kb-bucket">
      <button class="kb-bucket-head" data-bucket="${bucket.id}"><i class="kb-caret">${open ? '⌄' : '›'}</i><span>${bucket.label}</span><em>${entries.length}</em></button>
      ${open ? `<div class="kb-bucket-body">${rows || `<p class="kb-empty">${searching ? 'No matches here' : bucket.empty}</p>`}</div>` : ''}
    </section>`;
  }).join('');
  $('#kb-tree').innerHTML = tree;
  renderKbDetail();
}

function renderKbDetail() {
  const target = $('#memory-list');
  const [kind, rawId] = String(state.kb.selected || '').split(':');
  const id = Number(rawId);
  const { sources } = state.data;
  if (kind === 'source') {
    const source = sources.find((item) => item.id === id);
    if (source) {
      target.innerHTML = `<div class="kb-detail-head"><div class="section-kicker">Imported source</div><h2>${esc(sourceLabel(source))}</h2><p>${esc(source.source_type)} · ${source.content_bytes > 0 ? `${Math.round(source.content_bytes / 1024)} KB` : 'local'}</p></div>
        <div class="kb-detail-body"><article class="source-row"><div class="source-glyph">${sourceGlyph(source)}</div><div class="source-name"><strong>${esc(source.file_path || sourceLabel(source))}</strong><small>Stored on this device</small></div><div class="source-meta">Imported locally</div><div class="confidence">Source file</div></article></div>
        <p class="kb-provenance">Nothing here left your machine. Delete the source and everything J.A.R.V.I.S read from it goes with it.</p>`;
      return;
    }
  }
  const total = state.data.sources.length;
  target.innerHTML = `<div class="kb-detail-head"><div class="section-kicker">Transparent by design</div><h2>Everything J.A.R.V.I.S knows has a source.</h2><p>Desktop RAG and imported context stay local, inspectable, and removable.</p></div>
    <div class="kb-detail-body">${total ? '<div class="empty-state">Pick anything on the left to see where it came from.</div>' : '<div class="empty-state"><strong>J.A.R.V.I.S indexes your Desktop automatically.</strong>You can also import local notes or calendar exports.</div>'}</div>`;
}

$('#kb-search').addEventListener('input', (event) => { state.kb.query = event.target.value; renderSources(); });
$('#memory-list').addEventListener('click', async (event) => {
  const save = event.target.closest('[data-course-save]');
  if (save) {
    const fields = {};
    $$('#memory-list [data-course-field]').forEach((input) => {
      const key = input.dataset.courseField;
      fields[key] = key === 'credit_hours'
        ? (input.value === '' ? null : Number(input.value))
        : (input.value.trim() || null);
    });
    if (!fields.name) { showToast('The course needs a name.'); return; }
    save.disabled = true; save.textContent = 'Saving…';
    await api.updateCourse(Number(save.dataset.courseSave), fields);
    await load();
    showToast(`${fields.name} updated.`);
    return;
  }
  const button = event.target.closest('[data-extract-source]');
  if (!button) return;
  button.disabled = true; button.textContent = 'Reading…';
  const result = await api.syllabusExtract(Number(button.dataset.extractSource));
  button.disabled = false;
  if (result.error === 'no_ai') { showToast(aiError('no_ai')); setView('settings'); return; }
  if (result.error) { button.textContent = 'Read with AI: extract courses & deadlines'; reportAiError(result); return; }
  openReview(result.data, result.fileName, result.sourceId);
});
$('#kb-tree').addEventListener('click', (event) => {
  const bucket = event.target.closest('[data-bucket]');
  if (bucket) { state.kb.collapsed[bucket.dataset.bucket] = !state.kb.collapsed[bucket.dataset.bucket]; renderSources(); return; }
  const row = event.target.closest('[data-entry]');
  if (!row) return;
  const key = row.dataset.entry;
  if (row.dataset.folder && state.kb.selected === key) state.kb.collapsed[key] = !state.kb.collapsed[key];
  state.kb.selected = key;
  renderSources();
});

const integrationGlyphs={syllabus:'SYL',calendar_file:'ICS',folder_import:'DIR',google_calendar:'G31',canvas:'CV',blackboard:'BB',chatgpt_export:'GPT',claude_export:'CL',google_docs:'DOC',icloud_notes:'NOTE'};
function renderIntegrations() {
  $('#integration-grid').innerHTML=state.data.integrations.map((item)=>{
    const isGcal=item.provider==='google_calendar';
    const isGcalConnected=isGcal && state.data.gcal_events && state.data.gcal_events.length>=0 && item.status==='connected';
    let label,actionable,handler;
    if (item.provider==='syllabus') { label='Import syllabus'; actionable=true; handler='syllabus'; }
    else if (item.provider==='folder_import') { label='Import a folder'; actionable=true; handler='folder'; }
    else if (isGcal && state.authConfig?.googleCalendar) {
      label=isGcalConnected?'Disconnect':'Connect live';
      actionable=true;
      handler='gcal';
    } else if (isGcal||['needs_credentials','needs_admin'].includes(item.status)) {
      label='Coming soon';
      actionable=false;
      handler='soon';
    } else {
      actionable=['ready','connected'].includes(item.status);
      label=item.status==='connected'?'Import again':actionable?'Import local file':'Coming soon';
      handler='local';
    }
    return `<article class="integration-card${item.status==='connected'?' connected':''}"><div class="integration-icon">${integrationGlyphs[item.provider]||item.label.slice(0,2)}</div><h3>${esc(item.label)}</h3><p>${esc(item.detail)}</p><button class="${actionable?'ready':''}" data-integration="${item.provider}" data-handler="${handler}" data-actionable="${actionable}">${label}</button></article>`;
  }).join('');
  $$('[data-integration]').forEach((button)=>button.addEventListener('click',async()=>{
    if (button.dataset.handler==='syllabus') { importSyllabusFlow(); return; }
    if (button.dataset.handler==='folder') {
      const report=await api.importFolder();
      if(!report||report.canceled)return;
      if(report.error)return reportAiError(report);
      await load();
      showToast(`${report.folder}: ${report.events} calendar event${report.events===1?'':'s'} imported, ${report.queued.length} file${report.queued.length===1?'':'s'} queued for review, ${report.skipped.length} skipped.`);
      return;
    }
    if (button.dataset.handler==='gcal') {
      const connected=button.textContent.includes('Disconnect');
      const result=connected?await api.gcalDisconnect():await api.gcalConnect();
      if (result.error) return reportAiError(result);
      showToast(connected?'Google Calendar disconnected.':'Google Calendar connected.');
      await load();
      return;
    }
    if(button.dataset.handler==='soon'){showToast(`${state.data.integrations.find((item)=>item.provider===button.dataset.integration)?.label||'This'} live sync ships in an update. Local file import works today.`);return;}
    if(button.dataset.actionable!=='true'){showToast(state.data.integrations.find((item)=>item.provider===button.dataset.integration)?.detail||'This connection needs credentials.');return;}
    const result=await api.importSource(button.dataset.integration);
    if(result?.error)return reportAiError(result);
    if(result&&!result.canceled){await load();showToast(`${result.fileName} imported locally.`);}
  }));
}
async function importDefault(){const result=await api.importSource('calendar_file');if(result?.error)return showToast(aiError(result.error,result.detail));if(result&&!result.canceled){await load();showToast(`${result.imported} calendar item${result.imported===1?'':'s'} imported.`);}}
$('#import-primary').addEventListener('click',()=>setView('integrations'));
$('#source-import').addEventListener('click',()=>setView('integrations'));

const AI_ERRORS={cli_not_detected:'Claude Code was not found. Pick another provider in Settings, or install Claude Code.',no_ai:'Connect an AI provider first. Taking you to Settings.',empty_text:'No readable text in that file.',bad_json:'The AI reply was not readable. Try again.',read_failed:'Could not read that file.',storage_limit:'J.A.R.V.I.S local storage is full. Remove an import before adding another.',cli_timeout:'Claude Code took too long. Try again.',cli_failed:'Claude Code returned an error.',cli_spend_limit:'Your Claude subscription hit its spend limit. Add an Anthropic API key in Settings, or raise the limit in Claude Code.',cli_not_logged_in:'Claude Code is installed but signed out. Open a terminal, run "claude", then /login, or paste an Anthropic API key in Settings.',cli_spawn_failed:'Claude Code could not start.',api_failed:'The provider returned an error.',api_refused:'The AI declined this content.',api_timeout:'The API call timed out. Try again.',api_network:'Network problem reaching the provider.',unexpected_reply:'The provider answered, but not as expected.',source_missing:'That import is no longer on file.',target_not_found:'I could not find that item. Try its exact name.',incomplete_command:'I need a bit more detail.',unknown_intent:'That request did not survive the trip. Try again.',acp_not_detected:'That ACP agent command was not found. Install the agent CLI or set its command in Settings.',acp_not_authenticated:'That ACP agent is not signed in. Use Sign in, or run its login command in a terminal, then Test.',acp_timeout:'The ACP agent took too long. Try again.',acp_failed:'The ACP agent returned an error.',acp_cancelled:'The ACP request was cancelled.',acp_protocol:'The ACP agent sent an unreadable reply.',acp_spawn_failed:'The ACP agent could not start.',acp_needs_no_key:'ACP agents use their own CLI login; no API key is saved here.',empty_command:'Type the ACP agent command first.',unterminated_quote:'That command has an unmatched quote.',command_too_long:'That ACP command is too long.'};
Object.assign(AI_ERRORS, { voice_setup_required:'Complete voice setup in J.A.R.V.I.S before recording.', capture_finalizing:'J.A.R.V.I.S is saving the last words. Please wait a moment.', companion_busy:'Finish your guide or voice question before recording.' });
function aiError(code,detail){const base=AI_ERRORS[code]||`Request failed (${code}).`;return detail?`${base} (${String(detail).slice(0,120)})`:base;}

// The J.A.R.V.I.S brain: any configured provider can be the main one.
const DESKTOP_PROVIDER_META = {
  'claude-code': { label: 'Claude Code', placeholder: 'no key needed' },
  anthropic: { label: 'Anthropic', placeholder: 'sk-ant-…' },
  gemini: { label: 'Google Gemini', placeholder: 'AIza…' },
  openai: { label: 'OpenAI', placeholder: 'sk-…' },
  groq: { label: 'Groq', placeholder: 'gsk_…' },
  openrouter: { label: 'OpenRouter', placeholder: 'sk-or-…' },
  nvidia: { label: 'Nvidia', placeholder: 'nvapi-…' },
  opencode: { label: 'opencode go', placeholder: 'your opencode key' },
  'opencode-acp': { label: 'opencode (ACP)', placeholder: 'no key needed' },
  antigravity: { label: 'Antigravity (ACP)', placeholder: 'no key needed' },
  'acp-custom': { label: 'ACP agent', placeholder: 'no key needed' },
  ollama: { label: 'Ollama (local)', placeholder: 'no key needed' },
  custom: { label: 'Custom endpoint', placeholder: 'optional key' },
};
function desktopEffectiveProvider(status){
  const choice = (status && status.providerChoice) || 'auto';
  const resolved = (status && status.provider) || 'none';
  return { choice, provider: choice === 'auto' ? resolved : choice };
}
async function renderAiState(){
  const status = await api.aiStatus().catch(() => null);
  const badge = $('#ai-badge');
  const select = $('#desktop-provider');
  const { choice, provider } = desktopEffectiveProvider(status);
  if (select && !select.dataset.userPicked) select.value = choice;
  const labels = (status && status.labels) || {};
  const needsKey = (status && status.needsKey) || {};
  const keys = (status && status.keys) || {};
  const meta = DESKTOP_PROVIDER_META[provider] || { label: labels[provider] || 'No provider', placeholder: 'sk-…' };
  const acpInfo = status?.acp && status.acp[provider] ? status.acp[provider] : null;
  const configured = Boolean(status && status.configured);
  const none = provider === 'none';
  const keyless = !none && !needsKey[provider];
  const label = labels[provider] || meta.label;
  // Badge + headline: honest about what will answer right now.
  badge.textContent = configured ? 'Ready' : 'Not set';
  badge.classList.toggle('good', configured);
  if (none) {
    $('#ai-title').textContent = 'Pick a provider to power J.A.R.V.I.S';
    $('#ai-copy').textContent = 'No provider is configured yet. Claude Code is picked automatically when installed; otherwise choose one above (Gemini and Groq have free tiers) and paste its key. Without one, imports still work for calendar .ics files.';
  } else if (choice === 'auto') {
    $('#ai-title').textContent = `Auto → ${label}`;
    $('#ai-copy').textContent = `Auto uses Claude Code when it is installed, otherwise the first provider with a key saved. Right now that is ${label}. Pick a provider above to pin one. Keys are stored on this device in settings.json.`;
  } else if (keyless) {
    $('#ai-title').textContent = acpInfo ? `${label}: ${acpInfo.detected ? 'ready' : 'command not detected'}` : `${label}: no key needed`;
    if (acpInfo) {
      $('#ai-copy').textContent = acpInfo.detected
        ? `J.A.R.V.I.S starts "${acpInfo.command}" as an ACP agent. It signs in through its own CLI or free tier; no API key is kept here.`
        : `J.A.R.V.I.S could not find "${acpInfo.command || 'an agent command'}". Install the agent CLI or set its command below.`;
    } else if (provider === 'ollama') {
      $('#ai-copy').textContent = 'Ollama runs on this machine; J.A.R.V.I.S talks to its local server. Start Ollama and pull a model (for example llama3.2), then test below.';
    } else {
      $('#ai-copy').textContent = 'The custom endpoint is used as-is. If it needs a key, paste one below; if it is an open proxy, leave it empty.';
    }
  } else {
    $('#ai-title').textContent = keys[provider] ? `${label}: key saved` : `${label} needs a key`;
    $('#ai-copy').textContent = `J.A.R.V.I.S will use ${label} for syllabus reading, ask-anything and scheduled asks. Keys are stored on this device in settings.json and never leave it except to call the provider.`;
  }
  // Key row: only for key-bearing providers that exist; saves against the selected provider.
  const keyRow = $('#desktop-key-row');
  if (keyRow) keyRow.classList.toggle('hidden', none || keyless);
  const note = $('#desktop-keyless-note');
  if (note) {
    if (none && choice === 'auto') { note.textContent = 'Pick a provider above, paste its key, then leave Auto on; Auto will find it from then on.'; note.classList.remove('hidden'); }
    else if (acpInfo) { note.textContent = acpInfo.detected ? 'Agent found. Sign-in stays in the agent\'s own store; no API key is stored here.' : `Command not found: ${acpInfo.command || 'not set'}. ${acpInfo.install || 'Install the agent CLI'}${acpInfo.signIn ? `, then run ${acpInfo.signIn}.` : '.'}`; note.classList.remove('hidden'); }
    else if (keyless) { note.textContent = provider === 'ollama' ? 'Ollama needs a running server, not a key.' : provider === 'claude-code' ? 'Claude Code runs on your subscription. Nothing to paste here.' : 'This endpoint works without a key. Paste one only if your proxy requires it.'; note.classList.remove('hidden'); }
    else note.classList.add('hidden');
  }
  const keyLabel = $('#desktop-key-label'); if (keyLabel) keyLabel.textContent = `${label} API key`;
  const keyInput = $('#desktop-key'); if (keyInput && document.activeElement !== keyInput) keyInput.placeholder = meta.placeholder;
  $('#ai-key-clear')?.classList.toggle('hidden', none || keyless || !keys[provider]);
  // Base URL row: custom only.
  const baseField = $('#desktop-base-field'); if (baseField) baseField.classList.toggle('hidden', provider !== 'custom');
  const baseInput = $('#desktop-base-url'); if (baseInput && status?.baseUrl && !baseInput.value) baseInput.value = status.baseUrl;
  // ACP command row: only for ACP agents. Credentials stay in the agent CLI.
  const acpField = $('#desktop-acp-field'); if (acpField) acpField.classList.toggle('hidden', !acpInfo);
  const acpCommandInput = $('#desktop-acp-command');
  if (acpCommandInput && acpInfo && document.activeElement !== acpCommandInput) {
    acpCommandInput.value = acpInfo.command || '';
    acpCommandInput.placeholder = acpInfo.defaultCommand || 'agent-command --acp';
  }
  const acpSignIn = $('#desktop-acp-signin'); if (acpSignIn) acpSignIn.classList.toggle('hidden', !acpInfo || !acpInfo.signIn);
  const acpHint = $('#desktop-acp-hint');
  if (acpHint) {
    if (acpInfo) {
      acpHint.textContent = acpInfo.detected
        ? `Agent command found.${acpInfo.signIn ? ` Sign in from its CLI if needed: ${acpInfo.signIn}` : ''}`
        : `Not detected on this machine. ${acpInfo.install || 'Install the agent CLI'}${acpInfo.signIn ? `; sign in with ${acpInfo.signIn}` : ''}.`;
      acpHint.classList.toggle('error', !acpInfo.detected);
      acpHint.classList.remove('hidden');
    } else {
      acpHint.classList.add('hidden');
    }
  }
  // Model field: per provider, empty means the provider default.
  const modelInput = $('#desktop-model');
  if (modelInput && document.activeElement !== modelInput) {
    modelInput.value = (status?.desktopModels && status.desktopModels[provider]) || '';
    modelInput.placeholder = (status && status.defaultModel) || 'provider default';
  }
  refreshDesktopModels(false);
}
// Which provider does a settings action apply to right now?
function desktopTargetProvider(status){
  const { choice, provider } = desktopEffectiveProvider(status);
  // Under Auto with nothing resolved there is no sensible target; callers
  // guard on none themselves.
  return choice === 'auto' ? (provider === 'none' ? 'anthropic' : provider) : choice;
}
$('#desktop-provider')?.addEventListener('change',async(e)=>{
  const select = e.target; select.dataset.userPicked = '1';
  const result = await api.aiSetProvider?.(select.value);
  if (result && result.error) { showToast('That provider choice was not saved.'); return; }
  $('#ai-test-result').textContent = '';
  await renderAiState();
});
$('#desktop-acp-command')?.addEventListener('change',async(e)=>{
  const status = await api.aiStatus().catch(() => null);
  const target = desktopTargetProvider(status);
  const result = await api.aiSetAcpCommand?.(target, e.target.value.trim());
  if (result?.error) {
    const hint = $('#desktop-acp-hint');
    if (hint) { hint.textContent = aiError(result.error); hint.classList.add('error'); hint.classList.remove('hidden'); }
    return;
  }
  await renderAiState();
});
$('#desktop-acp-signin')?.addEventListener('click',async()=>{
  const status = await api.aiStatus().catch(() => null);
  const target = desktopTargetProvider(status);
  const result = await api.aiAcpSignIn?.(target);
  const hint = $('#desktop-acp-hint');
  if (hint && result?.instructions) {
    hint.textContent = result.instructions;
    hint.classList.toggle('error', Boolean(result.error) || result.ok === false);
    hint.classList.remove('hidden');
  }
  if (result?.error) showToast(aiError(result.error));
});
$('#desktop-key-save')?.addEventListener('click',async()=>{
  const value = $('#desktop-key').value;
  $('#desktop-key').value = '';
  if (!value.trim()) return showToast('Paste a key first.');
  const status = await api.aiStatus().catch(() => null);
  const target = desktopTargetProvider(status);
  const result = await api.aiSetKey(value, target);
  if (result?.error) return showToast('That key looks empty.');
  $('#ai-test-result').textContent = 'Key saved.';
  refreshDesktopModels(true);
  await renderAiState();
  if (state.pendingSourceId) {
    const retry = await api.syllabusExtract(state.pendingSourceId);
    state.pendingSourceId = null;
    if (!retry.error) openReview(retry.data, retry.fileName, retry.sourceId);
  }
});
$('#ai-test').addEventListener('click',async()=>{
  const button = $('#ai-test');
  button.disabled = true; $('#ai-test-result').textContent = 'Testing…';
  const result = await api.aiTest();
  button.disabled = false;
  $('#ai-test-result').textContent = result.ok ? 'Provider answered. You are set.' : aiError(result.error, result.detail);
});
$('#ai-key-clear').addEventListener('click',async()=>{
  const status = await api.aiStatus().catch(() => null);
  const target = desktopTargetProvider(status);
  await api.aiClearKey(target);
  $('#ai-test-result').textContent = 'Key removed.';
  refreshDesktopModels(true);
  renderAiState();
});
$('#desktop-base-url')?.addEventListener('change',async(e)=>{
  const value = e.target.value.trim();
  const result = await api.aiSetBaseUrl?.(value);
  if (result?.error) { $('#desktop-models-hint').textContent = 'A base URL starts with http:// or https://.'; $('#desktop-models-hint').classList.add('error'); return; }
  $('#desktop-models-hint').textContent = value ? 'Base URL saved.' : 'Base URL cleared; the custom endpoint is not selectable until one is set.';
  $('#desktop-models-hint').classList.remove('error');
  refreshDesktopModels(true);
});
$('#desktop-model')?.addEventListener('change',async(e)=>{
  const value = e.target.value.trim();
  const status = await api.aiStatus().catch(() => null);
  const target = desktopTargetProvider(status);
  const result = await api.aiSetDesktopModel?.({ provider: target, model: value });
  const hint = $('#desktop-models-hint');
  if (result?.error) { if (hint) { hint.textContent = result.error === 'bad_model_id' ? 'That does not look like a model ID.' : 'That model was not saved.'; hint.classList.add('error'); } return; }
  if (hint) { hint.textContent = value ? `Model set to ${value}.` : 'Model cleared back to the provider default.'; hint.classList.remove('error'); }
});

function renderAutomations() {
  const signals=state.data.repeated_signals;
  $('#automation-suggestions').innerHTML=signals.length?signals.map((signal)=>`<div class="suggestion-card"><div><strong>${esc(signal.example_title)} keeps appearing.</strong><span>${signal.occurrences} similar tasks found. Turn the pattern into a weekly local rule?</span></div><button class="quiet-button" data-suggest="${esc(signal.example_title)}">Review rule</button></div>`).join(''):'<div class="empty-state">J.A.R.V.I.S will suggest a rule after it sees the same kind of task twice. It never creates one silently.</div>';
  $$('[data-suggest]').forEach((button)=>button.addEventListener('click',()=>{$('#automation-title').value=button.dataset.suggest;$('#automation-scrim').classList.remove('hidden');}));
  $('#automation-list').innerHTML=state.data.automations.length?state.data.automations.map((item)=>`<article class="automation-row"><div class="automation-glyph">↻</div><div><strong>${esc(item.name)}</strong><small>${esc(item.trigger_type)} → create local task</small></div><div class="automation-stat">${item.run_count} run${item.run_count===1?'':'s'}</div><button class="toggle-button${item.enabled?' on':''}" data-automation-toggle="${item.id}">${item.enabled?'Active':'Paused'}</button></article>`).join(''):'<div class="empty-state"><strong>No automation rules yet.</strong>Start with one recurring study task, not a general workflow maze.</div>';
  $$('[data-automation-toggle]').forEach((button)=>button.addEventListener('click',async()=>{await api.updateAutomation(Number(button.dataset.automationToggle),{enabled:button.classList.contains('on')?0:1});await load();}));
}
const automationScrim=$('#automation-scrim');
$('#new-automation').addEventListener('click',()=>automationScrim.classList.remove('hidden'));
$('#automation-close').addEventListener('click',()=>automationScrim.classList.add('hidden'));
// A rule is either a local task or a scheduled ask. The fields that do not apply
// are hidden rather than shown and ignored, so what is saved is what was seen.
function automationKind(){
  const kind=$('#automation-kind').value;
  const cron=kind==='ask_ai'&&$('#automation-trigger').value==='cron';
  $('#automation-cron-row').classList.toggle('hidden',!cron);
  $('#automation-ask-row').classList.toggle('hidden',kind!=='ask_ai');
  $('#automation-minutes').closest('.field').classList.toggle('hidden',kind==='ask_ai');
  $('#automation-cron-note').textContent=cron?'Five fields: minute hour day month weekday. 0 9 * * 1-5 is every weekday at nine.':'';
  return {kind,cron};
}
$('#automation-kind').addEventListener('change',automationKind);
$('#automation-trigger').addEventListener('change',automationKind);
$('#automation-cron').addEventListener('input',()=>{
  const expr=$('#automation-cron').value.trim();
  if(!expr){$('#automation-cron-note').textContent='';return;}
  try{const c=cronPreview(expr);$('#automation-cron-note').textContent=c;$('#automation-cron-note').classList.remove('error');}
  catch(e){$('#automation-cron-note').textContent='Five fields: minute hour day month weekday. 0 9 * * 1-5 is every weekday at nine.';$('#automation-cron-note').classList.add('error');}
});
// The parser lives in src/cron.js, which the renderer cannot require. A tiny
// check here is enough to catch a typo before saving; the main process runs the
// real parser and refuses anything it does not like.
function cronPreview(expr){
  const parts=String(expr||'').trim().split(/\s+/);
  if(parts.length!==5) throw new Error('five fields');
  const bounds=[[0,59,'minute'],[0,23,'hour'],[1,31,'day'],[1,12,'month'],[0,7,'weekday']];
  parts.forEach((p,idx)=>{
    const [lo,hi,label]=bounds[idx];
    String(p).split(',').forEach(one=>{
      const [range,step]=one.split('/');
      if(step!==undefined&&(!/^\d+$/.test(step)||Number(step)<1))throw new Error('bad step');
      const bad=v=>!/^\d+$/.test(v)||Number(v)<lo||Number(v)>hi;
      if(range!=='*'){for(const v of range.split('-'))if(bad(v))throw new Error('bad '+label);}
    });
  });
  const [m,h]=parts;
  return 'Runs at '+(!/^\d+$/.test(m)||!/^\d+$/.test(h)?'the minutes you named':String(h).padStart(2,'0')+':'+String(m).padStart(2,'0'))+'. Checked again when saved.';
}
$('#automation-save').addEventListener('click',async()=>{
  const title=$('#automation-title').value.trim();
  if(!title)return showToast('Name the recurring task.');
  const kind=$('#automation-kind').value;
  const trigger=$('#automation-trigger').value;
  const tz=Intl.DateTimeFormat().resolvedOptions().timeZone;
  if(kind==='ask_ai'){
    const ask=$('#automation-ask').value.trim();
    if(!ask)return showToast('Say what to ask J.A.R.V.I.S.');
    const action={ask};
    if(trigger==='cron'){
      action.cron=$('#automation-cron').value.trim();
      try{cronPreview(action.cron);}catch{return showToast('That schedule does not read: five fields, like 0 9 * * 1-5.');}
    }
    const result=await api.addAutomation({name:title,trigger_type:trigger,trigger:{timezone:tz},action_type:'ask_ai',action,next_run_at:null});
    if(result?.error==='bad_schedule')return showToast(result.message||'That schedule does not read.');
    if(result?.error)return reportAiError(result);
    automationScrim.classList.add('hidden');await load();showToast('Scheduled.');
    return;
  }
  const next=new Date();next.setDate(next.getDate()+(trigger==='daily'?1:7));
  const result=await api.addAutomation({name:title,trigger_type:trigger,trigger:{timezone:tz},action_type:'create_task',action:{title,estimated_minutes:Number($('#automation-minutes').value)||45},next_run_at:next.toISOString()});
  if(result?.error)return reportAiError(result);
  automationScrim.classList.add('hidden');await load();showToast('Local automation approved.');
});

function renderBrain() {
  const stage=$('#brain-stage'); if(!stage)return;
  let shouldFitViewport=false;
  const nodes=[]; const edges=[];
  const ragFiles=(state.data.rag&&state.data.rag.files)||0;
  nodes.push({id:'nus',type:'core',label:'J.A.R.V.I.S',meta:'Agentic assistant',status:(state.data.tasks.length||ragFiles)?'live':'empty',tone:'ok'});
  (state.data.sources||[]).slice(0,8).forEach((source)=>{const id=`s${source.id}`;nodes.push({id,type:'source',label:source.title||'Imported source',meta:source.source_type,status:'imported',tone:'ok'});edges.push(['nus',id]);});
  (state.data.tasks||[]).filter((task)=>!task.done).slice(0,12).forEach((task)=>{const id=`t${task.id}`;const days=dayDistance(task.due_date);nodes.push({id,type:'task',label:task.title,meta:task.due_date?relativeDue(task.due_date):'Open task',status:days!==null&&days<=2?'due soon':'open',tone:days!==null&&days<=2?'risk':'ok'});edges.push(['nus',id]);});
  const STOPWORDS=new Set(['the','and','for','with','from','into','your','this','that','week','weekly','chapter','exam','homework','assignment','review','study','notes','file','import','course']);
  const nodeTokens=(node)=>new Set(String(node.label).toLowerCase().split(/[^a-z0-9]+/).filter((w)=>w.length>3&&!STOPWORDS.has(w)));
  const structural=new Set(edges.map(([a,b])=>`${a}|${b}`).concat(edges.map(([a,b])=>`${b}|${a}`)));
  const simEdges=[];
  const linkable=nodes.filter((node)=>node.type!=='core');
  for(let i=0;i<linkable.length&&simEdges.length<12;i++){
    const tokensA=nodeTokens(linkable[i]);
    if(!tokensA.size)continue;
    for(let j=i+1;j<linkable.length&&simEdges.length<12;j++){
      if(structural.has(`${linkable[i].id}|${linkable[j].id}`))continue;
      const shared=[...nodeTokens(linkable[j])].filter((w)=>tokensA.has(w));
      if(shared.length)simEdges.push([linkable[i].id,linkable[j].id]);
    }
  }
  state.brain.graph={nodes,edges,simEdges};
  const saved=state.data.preferences.brain_layout||{}; state.brain.positions={...saved,...state.brain.positions};
  if(!state.brain.viewportLoaded){
    const viewport=state.data.preferences.brain_viewport;
    if(viewport&&Number.isFinite(viewport.scale)&&Number.isFinite(viewport.offsetX)&&Number.isFinite(viewport.offsetY)){
      state.brain.scale=viewport.scale;
      state.brain.offsetX=viewport.offsetX;
      state.brain.offsetY=viewport.offsetY;
    }else{
      state.brain.scale=state.data.preferences.brain_scale||1;
      shouldFitViewport=true;
    }
    state.brain.viewportLoaded=true;
  }
  nodes.forEach((node,index)=>{if(!state.brain.positions[node.id]){const ring=node.type==='core'?0:node.type==='course'?180:330;const siblings=nodes.filter((item)=>item.type===node.type);const at=siblings.findIndex((item)=>item.id===node.id);const offsets={course:-.8,source:1.9,task:4.3,core:0};const angle=(at/Math.max(1,siblings.length))*Math.PI*2+offsets[node.type];state.brain.positions[node.id]={x:stage.clientWidth/2+(ring?Math.cos(angle)*ring:0)-75,y:stage.clientHeight/2+(ring?Math.sin(angle)*ring:0)-35};}});
  $('#brain-nodes').innerHTML=nodes.map((node)=>{const pos=state.brain.positions[node.id];return `<article class="brain-node ${node.type}" data-node="${node.id}" style="left:${pos.x}px;top:${pos.y}px"><div class="node-top"><small>${node.type}</small><b class="node-status ${node.tone}">${esc(node.status)}</b></div><strong>${esc(node.label)}</strong><span>${esc(node.meta)}</span></article>`;}).join('');
  applyBrainScale();
  drawBrainEdges(edges); bindBrainDrag(edges);
  if(shouldFitViewport)fitBrainViewport(false,false);
}
// Semantic-zoom thresholds get hysteresis: detail turns ON above 0.78 and OFF
// below 0.72 (sim edges 0.93/0.87), so hovering the boundary can't flicker.
function brainNodeVisible(id){
  if(state.brain.detailOn===undefined)state.brain.detailOn=state.brain.scale>0.75;
  if(!state.brain.detailOn)  {
    const node=(state.brain.graph?.nodes||[]).find((n)=>n.id===id);
    return !node||node.type==='core'||node.type==='course';
  }
  return true;
}
function updateBrainThresholds(){
  const s=state.brain.scale;
  if(state.brain.detailOn===undefined)state.brain.detailOn=s>0.75;
  else if(state.brain.detailOn&&s<0.72)state.brain.detailOn=false;
  else if(!state.brain.detailOn&&s>0.78)state.brain.detailOn=true;
  if(state.brain.simOn===undefined)state.brain.simOn=s>=0.9;
  else if(state.brain.simOn&&s<0.87)state.brain.simOn=false;
  else if(!state.brain.simOn&&s>0.93)state.brain.simOn=true;
}
// Pan only moves the world transform; nothing inside the world changes.
// Scale changes additionally re-resolve node visibility and edge paths.
function applyBrainTransform(){
  const world=$('#brain-world');
  world.style.transform=`translate(${state.brain.offsetX}px, ${state.brain.offsetY}px) scale(${state.brain.scale})`;
  world.style.transformOrigin='0 0';
  $('#zoom-label').textContent=`${Math.round(state.brain.scale*100)}%`;
}
function applyBrainScale(){
  applyBrainTransform();
  updateBrainThresholds();
  const scale=state.brain.scale;
  $$('.brain-node').forEach((node)=>{node.style.display=brainNodeVisible(node.dataset.node)?'':'none';node.classList.toggle('detailed',scale>=1.1);});
  if(state.brain.graph)scheduleBrainEdges();
}
let brainViewportSaveTimer=null;
function persistBrainViewport(){
  clearTimeout(brainViewportSaveTimer);
  brainViewportSaveTimer=setTimeout(()=>api.setPreference('brain_viewport',{
    scale:state.brain.scale,
    offsetX:Math.round(state.brain.offsetX),
    offsetY:Math.round(state.brain.offsetY),
  }),180);
}
function setBrainScale(next,anchor){
  const stage=$('#brain-stage');
  const previous=state.brain.scale;
  const scale=Math.min(1.6,Math.max(0.5,Math.round(next*1000)/1000));
  const point=anchor||{x:stage.clientWidth/2,y:stage.clientHeight/2};
  const worldX=(point.x-state.brain.offsetX)/previous;
  const worldY=(point.y-state.brain.offsetY)/previous;
  state.brain.scale=scale;
  state.brain.offsetX=point.x-worldX*scale;
  state.brain.offsetY=point.y-worldY*scale;
  applyBrainScale();
  persistBrainViewport();
}
// Wheel zoom eases toward a target instead of applying each tick raw: the
// scale lerps ~28% of the remaining distance per frame, anchored under the
// cursor, so fast scrolling feels fluid instead of stepped.
let brainZoomAnim=null;
function glideBrainScale(target,anchor){
  target=Math.min(1.6,Math.max(0.5,target));
  brainZoomAnim={target,anchor};
  requestAnimationFrame(function step(){
    if(!brainZoomAnim)return;
    const diff=brainZoomAnim.target-state.brain.scale;
    if(Math.abs(diff)<0.004){setBrainScale(brainZoomAnim.target,brainZoomAnim.anchor);brainZoomAnim=null;return;}
    setBrainScale(state.brain.scale+diff*0.28,brainZoomAnim.anchor);
    requestAnimationFrame(step);
  });
}
$('#zoom-in').addEventListener('click',()=>glideBrainScale((brainZoomAnim?.target??state.brain.scale)+0.1));
$('#zoom-out').addEventListener('click',()=>glideBrainScale((brainZoomAnim?.target??state.brain.scale)-0.1));
function drawBrainEdges(edges){
  const svg=$('#brain-edges');
  const path=([a,b],cls)=>{const start=state.brain.positions[a],end=state.brain.positions[b];if(!start||!end||!brainNodeVisible(a)||!brainNodeVisible(b))return'';return `<path class="${cls}" d="M ${start.x+72} ${start.y+32} C ${(start.x+end.x)/2} ${start.y+32}, ${(start.x+end.x)/2} ${end.y+32}, ${end.x+72} ${end.y+32}"/>`;};
  const simEdges=state.brain.simOn?(state.brain.graph?.simEdges||[]):[];
  svg.innerHTML=edges.map((edge)=>path(edge,'brain-edge')).join('')+simEdges.map((edge)=>path(edge,'brain-edge sim')).join('');
}
// Edge redraws are coalesced to one per animation frame: dragging a node fires
// pointermove far faster than 60Hz and each redraw rebuilds the SVG innerHTML.
let brainEdgeFrame=null;
function scheduleBrainEdges(){
  if(brainEdgeFrame||!state.brain.graph)return;
  brainEdgeFrame=requestAnimationFrame(()=>{brainEdgeFrame=null;drawBrainEdges(state.brain.graph.edges);});
}
function bindBrainDrag(edges){
  $$('.brain-node').forEach((node)=>{
    node.onpointerdown=(event)=>{
      if(event.button!==0)return;
      event.preventDefault();
      event.stopPropagation();
      node.classList.add('dragging');
      node.setPointerCapture(event.pointerId);
      const id=node.dataset.node,start={x:event.clientX,y:event.clientY},origin={...state.brain.positions[id]};
      node.onpointermove=(move)=>{
        const zoom=state.brain.scale||1;
        state.brain.positions[id]={x:origin.x+(move.clientX-start.x)/zoom,y:origin.y+(move.clientY-start.y)/zoom};
        node.style.left=`${state.brain.positions[id].x}px`;
        node.style.top=`${state.brain.positions[id].y}px`;
        scheduleBrainEdges();
      };
      const finish=async()=>{
        node.classList.remove('dragging');
        node.onpointermove=null;
        node.onpointerup=null;
        node.onpointercancel=null;
        await api.setPreference('brain_layout',state.brain.positions);
      };
      node.onpointerup=finish;
      node.onpointercancel=finish;
    };
  });
}
function fitBrainViewport(persist=true,animate=true){
  const stage=$('#brain-stage');
  const positions=Object.values(state.brain.positions);
  if(!positions.length)return;
  const minX=Math.min(...positions.map((p)=>p.x));
  const minY=Math.min(...positions.map((p)=>p.y));
  const maxX=Math.max(...positions.map((p)=>p.x+190));
  const maxY=Math.max(...positions.map((p)=>p.y+82));
  const width=Math.max(1,maxX-minX),height=Math.max(1,maxY-minY),padding=74;
  const toScale=Math.min(1.2,Math.max(.5,Math.min((stage.clientWidth-padding*2)/width,(stage.clientHeight-padding*2)/height)));
  const toX=(stage.clientWidth-width*toScale)/2-minX*toScale;
  const toY=(stage.clientHeight-height*toScale)/2-minY*toScale;
  if(!animate){
    state.brain.scale=toScale;state.brain.offsetX=toX;state.brain.offsetY=toY;
    applyBrainScale();
    if(persist)persistBrainViewport();
    return;
  }
  // Center map glides home over ~280ms instead of jumping.
  const from={scale:state.brain.scale,x:state.brain.offsetX,y:state.brain.offsetY};
  const t0=performance.now();
  brainZoomAnim=null;
  requestAnimationFrame(function step(now){
    const t=Math.min(1,(now-t0)/280);
    const e=1-Math.pow(1-t,3); // ease-out cubic
    state.brain.scale=from.scale+(toScale-from.scale)*e;
    state.brain.offsetX=from.x+(toX-from.x)*e;
    state.brain.offsetY=from.y+(toY-from.y)*e;
    applyBrainScale();
    if(t<1)requestAnimationFrame(step);
    else if(persist)persistBrainViewport();
  });
}
const brainStage=$('#brain-stage');
let brainPan=null;
brainStage.addEventListener('pointerdown',(event)=>{
  if(event.button!==0||event.target.closest('.brain-node,button'))return;
  event.preventDefault();
  brainStage.setPointerCapture(event.pointerId);
  brainStage.classList.add('dragging');
  brainPan={x:event.clientX,y:event.clientY,offsetX:state.brain.offsetX,offsetY:state.brain.offsetY};
});
brainStage.addEventListener('pointermove',(event)=>{
  if(!brainPan)return;
  state.brain.offsetX=brainPan.offsetX+event.clientX-brainPan.x;
  state.brain.offsetY=brainPan.offsetY+event.clientY-brainPan.y;
  applyBrainTransform(); // pan never changes what is visible, only where it sits
});
function finishBrainPan(){if(!brainPan)return;brainPan=null;brainStage.classList.remove('dragging');persistBrainViewport();}
brainStage.addEventListener('pointerup',finishBrainPan);
brainStage.addEventListener('pointercancel',finishBrainPan);
brainStage.addEventListener('wheel',(event)=>{
  event.preventDefault();
  const rect=brainStage.getBoundingClientRect();
  const direction=Math.exp(-event.deltaY*.0015);
  const base=brainZoomAnim?.target??state.brain.scale;
  glideBrainScale(base*direction,{x:event.clientX-rect.left,y:event.clientY-rect.top});
},{passive:false});
$('#brain-fit').addEventListener('click',()=>fitBrainViewport());

async function renderSettings(){
  const status=await api.bridgeStatus();
  $('#bridge-title').textContent=status.connected?'Companion context is linked':'Companion context is offline';
  $('#bridge-copy').textContent=status.connected?`Shared snapshot refreshed ${new Date(status.updated_at).toLocaleTimeString([], {hour:'numeric',minute:'2-digit'})}. The Companion never opens the database.`:'Open J.A.R.V.I.S once to refresh the shared snapshot.';
  $('#bridge-badge').textContent=status.connected?'Linked':'Offline';
  $('#bridge-badge').classList.toggle('good',status.connected);
  renderAuthState();
  renderSyncState();
  renderAiState();
  renderCompanionAiState();
  renderVoiceState();
  renderStorage();
  renderGeneralControls();
  renderSettingsFile();
}


// -- Settings: model pickers backed by each provider's /models endpoint --
const modelFetchCache=new Map();
const MODEL_FETCH_TTL_MS=5*60*1000;
function cachedFetch(scope,run){
  const hit=modelFetchCache.get(scope);
  if(hit&&Date.now()-hit.at<MODEL_FETCH_TTL_MS)return Promise.resolve(hit.value);
  const pending=run().then((value)=>{modelFetchCache.set(scope,{at:Date.now(),value});return value;});
  return pending;
}
function fillModelDatalist(datalist,models){
  if(!datalist)return;
  datalist.innerHTML=(models||[]).map((m)=>`<option value="${esc(m.id)}">${esc(m.label&&m.label!==m.id?m.label:'')}</option>`).join('');
}
function modelHint(el,result,noun){
  if(!el)return;
  if(result&&result.ok){el.textContent=`${result.models.length} ${noun} found on the provider's /models list. Type one, or pick from it.`;el.classList.remove('error');return;}
  el.textContent=(result&&result.error)||'Could not reach the provider. The saved values stay.';el.classList.add('error');
}
async function refreshDesktopModels(force){
  const datalist=$('#desktop-model-options');const hint=$('#desktop-models-hint');
  if(!datalist)return;
  const status=await api.aiStatus().catch(()=>null);
  const { choice, provider } = desktopEffectiveProvider(status);
  const baseUrl=($('#desktop-base-url')?.value||'').trim();
  const scope='desktop:'+provider+'|'+(provider==='custom'?baseUrl:'');
  if(force)modelFetchCache.delete(scope);
  // ACP agents are spawned on demand: only ask them when Find models is clicked.
  if(status?.acp && status.acp[provider] && !force){
    const info=status.acp[provider];
    if(hint){hint.textContent=info.detected?'Click Find models to ask the ACP agent which models it offers.':'Install or set the ACP agent command first.';hint.classList.toggle('error',!info.detected);}
    return;
  }
  const target=choice==='auto'?'auto':choice;
  const result=await cachedFetch(scope,()=>api.aiListModels?.(target,baseUrl) ?? Promise.resolve({ok:false,error:'This build cannot list models.'})).catch((e)=>({ok:false,error:String(e&&e.message||e)}));
  if(result&&result.ok)fillModelDatalist(datalist,result.models);
  const noun=target==='claude-code'||target==='anthropic'?'Claude models':(status?.acp&&status.acp[provider]?'ACP models':'models');
  modelHint(hint,result,noun);
}
function companionModelScope(){
  const provider=$('#companion-ai-provider')?.value||'gemini';
  const base=($('#companion-ai-base')?.value||'').trim();
  return 'companion:'+provider+'|'+(provider==='custom'?base:'');
}
async function refreshCompanionModels(force){
  const provider=$('#companion-ai-provider')?.value||'gemini';
  const datalist=$('#companion-ai-model-options');const hint=$('#companion-ai-models-hint');
  const scope=companionModelScope();
  if(force)modelFetchCache.delete(scope);
  const baseUrl=($('#companion-ai-base')?.value||'').trim();
  const result=await cachedFetch(scope,()=>api.companionAiListModels?.(provider,baseUrl) ?? Promise.resolve({ok:false,error:'This build cannot list models.'})).catch((e)=>({ok:false,error:String(e&&e.message||e)}));
  if(result&&result.ok)fillModelDatalist(datalist,result.models);
  modelHint(hint,result,'models');
}
function wireModelInputs(){
  $('#desktop-models-refresh')?.addEventListener('click',()=>refreshDesktopModels(true));
  $('#companion-ai-models-refresh')?.addEventListener('click',()=>refreshCompanionModels(true));
  for(const [id,tier] of [['#companion-ai-model-fast','fast'],['#companion-ai-model-smart','smart']]){
    $(id)?.addEventListener('change',async(e)=>{
      const provider=$('#companion-ai-provider')?.value||'gemini';
      const value=e.target.value.trim();
      await api.companionAiSetModel?.(provider,tier,value);
      const hint=$('#companion-ai-models-hint');if(hint){hint.textContent=value?`${tier==='smart'?'Smart':'Fast'} model saved as ${value}.`:`${tier==='smart'?'Smart':'Fast'} model back to the default.`;hint.classList.remove('error');}
    });
  }
}

// The Companion's provider, managed from the desktop so the overlay is usable
// without hunting for its gear icon. Personal build: nine providers, two of
// which (Ollama, a custom endpoint) can answer with no key at all.
const COMPANION_PROVIDER_LABELS = {
  gemini: ['Gemini', 'AIza…'], openai: ['OpenAI', 'sk-…'], anthropic: ['Anthropic', 'sk-ant-…'],
  nvidia: ['Nvidia', 'nvapi-…'], ollama: ['Ollama (no key needed)', 'not used'],
  groq: ['Groq', 'gsk_…'], openrouter: ['OpenRouter', 'sk-or-…'],
  opencode: ['opencode go', 'your opencode key'], custom: ['Custom key (optional)', 'optional'],
};
// Providers whose model may not take an image. The overlay's screen features
// attach a screenshot, so say so before the operator relies on them.
const NO_VISION_PROVIDERS = new Set(['opencode', 'custom']);
function syncCompanionProviderFields(){
  const provider=$('#companion-ai-provider')?.value||'gemini';
  const [label,placeholder]=COMPANION_PROVIDER_LABELS[provider]||COMPANION_PROVIDER_LABELS.gemini;
  const labelEl=$('#companion-ai-key-label'); if(labelEl)labelEl.textContent=label+' key';
  const input=$('#companion-ai-key'); if(input)input.placeholder=placeholder;
  // Ollama needs no key, so hide the field rather than inviting one.
  const keyField=input?.closest('.field'); if(keyField)keyField.classList.toggle('hidden',provider==='ollama');
  $('#companion-ai-base-field')?.classList.toggle('hidden',provider!=='custom');
  $('#companion-ai-vision')?.classList.toggle('hidden',!NO_VISION_PROVIDERS.has(provider));
}
async function renderCompanionAiState(){
  const badge=$('#companion-ai-badge'); if(!badge)return;
  const selected=$('#companion-ai-provider')?.value;
  const status=await api.companionAiStatus?.(selected||undefined).catch(()=>null);
  const provider=status?.provider||selected||'gemini';
  const select=$('#companion-ai-provider');
  if(select&&!select.dataset.userPicked)select.value=provider;
  const keyless=provider==='ollama'||provider==='custom';
  const has=keyless||Boolean(status?.keys?.[provider]);
  badge.textContent=has?'Configured':'No key yet';
  badge.classList.toggle('good',has);
  $('#companion-ai-title').textContent=has
    ? `Companion answers through ${(COMPANION_PROVIDER_LABELS[provider]||['this provider'])[0]}`
    : 'The overlay picks up the desktop brain until you set a Companion provider';
  const tiers=(status&&status.models)||{fast:'',smart:''};
  const fastInput=$('#companion-ai-model-fast'),smartInput=$('#companion-ai-model-smart');
  if(fastInput&&document.activeElement!==fastInput)fastInput.value=tiers.fast||'';
  if(smartInput&&document.activeElement!==smartInput)smartInput.value=tiers.smart||'';
  if(status?.model&&$('#companion-ai-result')&&!$('#companion-ai-result').textContent)$('#companion-ai-result').textContent=`Model: ${status.model}`;
  const base=$('#companion-ai-base'); if(base&&status?.customBaseUrl&&!base.value)base.value=status.customBaseUrl;
  $('#companion-ai-clear')?.classList.toggle('hidden',keyless||!status?.keys?.[provider]);
  syncCompanionProviderFields();
  refreshCompanionModels(false);
}
$('#companion-ai-provider')?.addEventListener('change',()=>{
  const select=$('#companion-ai-provider'); select.dataset.userPicked='1';
  $('#companion-ai-result').textContent='';
  syncCompanionProviderFields();
  renderCompanionAiState();
});
$('#companion-ai-save')?.addEventListener('click',async()=>{
  const provider=$('#companion-ai-provider')?.value||'gemini';
  const key=($('#companion-ai-key')?.value||'').trim();
  const baseUrl=($('#companion-ai-base')?.value||'').trim();
  const keyless=provider==='ollama'||provider==='custom';
  if(!key&&!keyless){$('#companion-ai-result').textContent='Paste a key first.';return;}
  if(provider==='custom'&&!baseUrl){$('#companion-ai-result').textContent='A custom endpoint needs a base URL.';return;}
  const result=await api.companionAiSetKey({provider,key,baseUrl});
  if($('#companion-ai-key'))$('#companion-ai-key').value='';
  if(!result?.error){
    const fast=($('#companion-ai-model-fast')?.value||'').trim(),smart=($('#companion-ai-model-smart')?.value||'').trim();
    if(fast||smart)await Promise.allSettled([fast?api.companionAiSetModel?.(provider,'fast',fast):undefined,smart?api.companionAiSetModel?.(provider,'smart',smart):undefined]);
  }
  $('#companion-ai-result').textContent=result?.error?'That key was not accepted.':'Saved. The Knot can answer now.';
  if(!result?.error)refreshCompanionModels(true);
  renderCompanionAiState();
});
$('#companion-ai-clear')?.addEventListener('click',async()=>{
  const provider=$('#companion-ai-provider')?.value||'gemini';
  await api.companionAiClearKey(provider);
  $('#companion-ai-result').textContent='Key removed.';
  refreshCompanionModels(true);
  renderCompanionAiState();
});
wireModelInputs();

// Settings sidebar: each link scrolls its card into view and lights up.
$$('.settings-link').forEach((link)=>link.addEventListener('click',()=>{
  $$('.settings-link').forEach((l)=>l.classList.toggle('active',l===link));
  const card=document.getElementById(link.dataset.card);
  if(card){card.scrollIntoView({behavior:'smooth',block:'start'});card.classList.add('flash');setTimeout(()=>card.classList.remove('flash'),900);}
}));

function formatBytes(bytes){if(bytes<1024)return`${bytes} B`;if(bytes<1048576)return`${(bytes/1024).toFixed(1)} KB`;if(bytes<1073741824)return`${(bytes/1048576).toFixed(1)} MB`;return`${(bytes/1073741824).toFixed(2)} GB`;}
async function renderStorage(){
  const status=await api.storageStatus().catch(()=>null); if(!status)return;
  const used=status.usedBytes;
  const pct=Math.min(100,(used/status.capBytes)*100);
  // Small mirror in the rail, so the number is visible without opening Settings.
  const railValue=$('#rail-storage-value'), railBar=$('#rail-storage-bar');
  if(railValue) railValue.textContent=formatBytes(used);
  if(railBar) railBar.style.width=`${Math.max(pct,2)}%`;
  $('#rail-storage')?.classList.toggle('full',pct>80);
  if(!$('#storage-title'))return;
  $('#storage-title').textContent=`${formatBytes(used)} of ${formatBytes(status.capBytes)} local space`;
  $('#storage-copy').textContent=`Database ${formatBytes(status.dbBytes)}, of which imported source text is ${formatBytes(status.sourceBytes)}. These files are stored on this device. AI features may send relevant content to your configured provider.`;
  $('#storage-bar').style.width=`${Math.max(pct,1)}%`;
  const badge=$('#storage-badge');
  if(pct>80){badge.textContent='Nearly full';badge.classList.remove('good');}
  else{badge.textContent=formatBytes(used);badge.classList.add('good');}
}

function renderGeneralControls(){
  const prefs = (state.data && state.data.preferences) || {};
  const login = $('#pref-launch-login'); if (login) login.checked = prefs.launch_at_login === true;
  const pause = $('#pref-pause-automations'); if (pause) pause.checked = prefs.automations_paused === true;
  const cap = $('#storage-cap');
  if (cap) { const mb = Number(prefs.storage_cap_mb); cap.value = [256,512,1024,2048].includes(mb) ? String(mb) : '512'; }
  const retention = $('#transcript-retention');
  if (retention) { const days = Number(prefs.companion_transcript_retention_days); retention.value = [0,30,90,365].includes(days) ? String(days) : '0'; }
}
$('#pref-launch-login')?.addEventListener('change',async(e)=>{
  const result = await api.setPreference('launch_at_login', e.target.checked);
  if (result?.error) { e.target.checked = !e.target.checked; showToast('That switch was not saved.'); return; }
  showToast(e.target.checked ? 'J.A.R.V.I.S will start at sign-in.' : 'J.A.R.V.I.S will not start at sign-in.');
});
$('#pref-pause-automations')?.addEventListener('change',async(e)=>{
  const result = await api.setPreference('automations_paused', e.target.checked);
  if (result?.error) { e.target.checked = !e.target.checked; showToast('That switch was not saved.'); return; }
  showToast(e.target.checked ? 'All automations paused.' : 'Automations running again.');
});
$('#storage-cap')?.addEventListener('change',async(e)=>{
  const mb = Number(e.target.value);
  const result = await api.setPreference('storage_cap_mb', mb);
  if (result?.error) { showToast('That cap was not saved.'); return; }
  showToast(`Storage cap set to ${mb >= 1024 ? (mb/1024) + ' GB' : mb + ' MB'}. New imports will stop past it.`);
});
$('#transcript-retention')?.addEventListener('change',async(e)=>{
  const days = Number(e.target.value);
  const result = await api.setPreference('companion_transcript_retention_days', days);
  if (result?.error) { showToast('That choice was not saved.'); return; }
  showToast(days === 0 ? 'Transcripts are kept forever.' : `Transcripts older than ${days} days will be deleted on launch.`);
});

async function renderSettingsFile(){
  const pathEl = $('#settings-file-path'); if (!pathEl) return;
  const status = await api.settingsStatus?.().catch(() => null);
  if (!status) { pathEl.textContent = 'The settings file status is not available in this build.'; return; }
  pathEl.textContent = status.path || '(defaults)';
  const badge = $('#settings-file-badge');
  if (badge) { badge.textContent = status.encrypted ? 'Keychain-encrypted' : 'Plain JSON · mode 0600'; badge.classList.toggle('good', true); }
  const statusEl = $('#settings-file-status');
  if (statusEl) {
    const messages = {
      new: 'Created on first launch. Everything you change lands here; one copy is all a backup needs.',
      ok: `Loaded. ${status.preferences} preferences and ${status.secrets} API keys live in this file.`,
      migrated: `Migrated from the old stores. ${status.preferences} preferences and ${status.secrets} API keys moved into one file; the old copies were left untouched.`,
      unreadable: `Could not be read (${status.error || 'unknown error'}). A copy was kept next to it; the app is running on defaults until you restore it.`,
    };
    statusEl.textContent = messages[status.read] || messages.ok;
    statusEl.classList.toggle('error', status.read === 'unreadable');
  }
}
$('#settings-export')?.addEventListener('click',async()=>{
  const result = await api.settingsExport?.().catch(() => null);
  const el = $('#settings-file-result');
  if (!el) return;
  if (result?.ok) el.textContent = `Exported to ${result.path}${result.encrypted ? ' (keychain-encrypted copy)' : ''}.`;
  else if (result?.canceled) el.textContent = '';
  else el.textContent = 'Export failed.';
});
$('#settings-reset')?.addEventListener('click',async()=>{
  if (!window.confirm('Reset every preference to its default? API keys are kept. This cannot be undone.')) return;
  const result = await api.settingsResetPreferences?.().catch(() => null);
  const el = $('#settings-file-result');
  if (el) el.textContent = result?.ok ? `Preferences reset (${result.cleared ?? 0} cleared). Keys are kept.` : 'Reset failed.';
  await load();
});
$('#data-clear-transcripts')?.addEventListener('click',async()=>{
  if (!window.confirm('Delete every saved Companion transcript from this device? This cannot be undone.')) return;
  const result = await api.dataClearCompanionTranscripts?.().catch(() => null);
  const el = $('#danger-result');
  if (el) el.textContent = result ? `Removed ${result.messages ?? 0} messages and ${result.sessions ?? 0} sessions.` : 'Could not clear transcripts.';
});
$('#data-delete-all')?.addEventListener('click',async()=>{
  const result = await api.dataDeleteAll?.().catch(() => null);
  const el = $('#danger-result');
  if (el && result && !result.ok) el.textContent = result.canceled ? '' : 'Erase failed.';
});

// Personal build: no account, so this only names the local profile in the rail.
async function renderAuthState() {
  const name = $('#rail-name'); if (name) name.textContent = 'You';
  const avatar = $('#rail-avatar'); if (avatar) avatar.textContent = 'J';
  const mode = $('#rail-mode'); if (mode && mode.firstChild) mode.firstChild.textContent = 'Local profile';
  $('#rail-plan')?.classList.add('hidden');
  $('#rail-signout')?.classList.add('hidden');
  const sname = $('#settings-name'); if (sname) sname.textContent = 'Local';
  const smail = $('#settings-email'); if (smail) smail.textContent = 'This machine only';
}

let licenseState = null;
// Refresh re-reads the plan from main. It cannot change (there is one plan),
// so the card is repainted and nothing is announced.
// ---- the look -------------------------------------------------------------
// Two themes, one switch. The buttons are a radiogroup so the arrow keys work;
// the badge is there because a colour change alone should not be the only
// confirmation that something happened.
function paintThemeChoice({ theme, name } = {}) {
  const t = theme === 'nus' ? 'nus' : 'jarvis';
  for (const el of document.querySelectorAll('[data-theme-value]')) {
    const on = el.dataset.themeValue === t;
    el.classList.toggle('on', on);
    el.setAttribute('aria-checked', on ? 'true' : 'false');
  }
  const badge = $('#theme-badge');
  if (badge) badge.textContent = name || (t === 'nus' ? 'Nūs' : 'J.A.R.V.I.S');
}
async function chooseTheme(value) {
  const res = await api.themeSet(value);
  if (!res || res.error) return;
  if (window.JarvisTheme) JarvisTheme.apply(res.theme);
  paintThemeChoice(res);
}
for (const el of document.querySelectorAll('[data-theme-value]')) {
  el.addEventListener('click', () => chooseTheme(el.dataset.themeValue));
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const other = el.dataset.themeValue === 'nus' ? 'jarvis' : 'nus';
    $(other === 'nus' ? '#theme-nus' : '#theme-jarvis')?.focus();
    chooseTheme(other);
  });
}
// Ctrl+Shift+L flips it from anywhere in the window. Registered here rather than
// as a global shortcut: a look is not worth a system-wide key grab.
document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.key.toLowerCase() !== 'l') return;
  e.preventDefault();
  api.themeToggle().then((res) => { if (res && !res.error) { if (window.JarvisTheme) JarvisTheme.apply(res.theme); paintThemeChoice(res); } });
});
api.themeGet?.().then(paintThemeChoice).catch(() => {});
api.onTheme?.(paintThemeChoice);

$('#license-refresh')?.addEventListener('click', async () => {
  renderLicenseState(await api.licenseRefresh());
});

async function renderLicenseState(nextState) {
  if (!api.licenseStatus) return;
  const plan = nextState || await api.licenseStatus().catch(() => null);
  if (!plan) return;
  licenseState = plan;
  // Personal build: one plan, no caps. Say where the data lives instead of
  // showing meters against limits that do not exist.
  const title = $('#license-title'); if (title) title.textContent = 'Personal build';
  $('#license-badge')?.classList.add('hidden');
  $('#license-upgrade')?.classList.add('hidden');
  $('#license-portal')?.classList.add('hidden');
  $('#rail-plan')?.classList.add('hidden');
  const copy = $('#license-copy');
  if (copy) copy.textContent = 'Uncapped: imports, questions, connections, automations, Voice and the Companion. No account, no subscription, no telemetry. Everything stays in the local database.';
  const usage = $('#license-usage');
  if (usage) usage.innerHTML = '<div class="usage-meter unlimited"><span>Operating locally</span><i style="--p:100%"></i><b>no limits</b></div>';
}

// Personal build: there is no billing to return from and no plan to activate,
// so these listeners are gone. renderLicenseState() still runs at start so the
// Settings card can say what it really is.

async function renderSyncState() {
  // Cloud content sync is not shipped. The card stays in the DOM as a visible
  // seam for whoever builds it later; hidden means there is nothing to render.
  const card = $('#sync-card');
  if (!card || card.hidden) return;
  const status = await api.syncStatus();
  const toggle = $('#sync-toggle');
  const label = $('#sync-label');
  const badge = $('#sync-badge');
  const statusText = $('#sync-status');
  toggle.disabled = !status.configured || !status.authenticated;
  toggle.checked = status.enabled;
  if (!status.configured) {
    label.textContent = 'Supabase not configured';
    badge.textContent = 'Off';
    badge.classList.remove('good');
    statusText.textContent = '';
  } else if (!status.authenticated) {
    label.textContent = 'Sign in to enable cloud sync';
    badge.textContent = 'Off';
    badge.classList.remove('good');
    statusText.textContent = '';
  } else {
    label.textContent = status.enabled ? 'Cloud sync is on' : 'Cloud sync is off';
    badge.textContent = status.enabled ? 'On' : 'Off';
    badge.classList.toggle('good', status.enabled);
    statusText.textContent = status.enabled ? 'Bounded snapshot syncs to your Supabase row.' : '';
  }
}
$('#sync-toggle').addEventListener('change', async (event) => {
  const result = await api.syncSetEnabled(event.target.checked);
  if (result.error) { showToast(result.error); event.target.checked = !event.target.checked; }
  renderSyncState();
});
$('#sync-delete').addEventListener('click', async () => {
  const result = await api.syncDeleteCloud();
  if (result.error) return showToast(result.error);
  showToast('Cloud data deleted.');
  renderSyncState();
});

const askInput=$('#ask-input'),askAnswer=$('#ask-answer');
const agentAbortBtn=$('#agent-abort-btn');
const agentConfirmBar=$('#agent-confirm-bar');

$('#agent-mode-toggle')?.addEventListener('click',async()=>{
  const next=(state.data.agent?.mode==='actuate')?'guide':'actuate';
  await api.setPreference('agent_mode',next);
  state.data.agent={...(state.data.agent||{}),mode:next};
  const btn=$('#agent-mode-toggle');
  if(btn)btn.textContent=`Mode: ${next==='actuate'?'Actuate':'Guide'}`;
  showToast(next==='actuate'?'Agent Mode: Actuate (high-risk actions still ask confirmation).':'Agent Mode: Guide (read-only overlay).');
});

agentAbortBtn?.addEventListener('click',async()=>{
  await api.agentAbort?.('user_button');
  agentAbortBtn.classList.add('hidden');
  showToast('Agent run aborted.');
});

api.onAgentState?.(({state:agentState})=>{
  if(!agentAbortBtn)return;
  const active=agentState&&agentState!=='IDLE';
  agentAbortBtn.classList.toggle('hidden',!active);
});

api.onAgentConfirm?.((req)=>{
  if(!agentConfirmBar||!req)return;
  agentConfirmBar.innerHTML=`<strong>Confirm agent action:</strong> ${esc(req.tool)} (${esc(req.risk||'high')} risk)<small>${esc(JSON.stringify(req.args||{}))}</small><div class="proposal-actions"><button id="agent-confirm-yes" class="primary-button">Approve</button><button id="agent-confirm-no" class="quiet-button">Deny</button></div>`;
  agentConfirmBar.classList.remove('hidden');
  $('#agent-confirm-yes').onclick=async()=>{agentConfirmBar.classList.add('hidden');await api.agentConfirm?.(req.id,true);};
  $('#agent-confirm-no').onclick=async()=>{agentConfirmBar.classList.add('hidden');await api.agentConfirm?.(req.id,false);};
});
api.onDesktopTour?.(()=>{beginCoach();});
$('#hero-nodes').addEventListener('click',(event)=>{const node=event.target.closest('[data-go]');if(node)setView(node.dataset.go);});
document.addEventListener('keydown',(event)=>{
  if(event.key==='/'&&state.view==='today'&&!/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName||'')){event.preventDefault();askInput.focus();}
});
// The topbar ask works from every view. Questions answer in a floating card
// right here; write-proposals jump to Today where the confirm card lives.
const globalAnswer=$('#global-answer');
async function submitGlobalAsk(){
  const input=$('#global-ask');
  const text=input.value.trim(); if(!text)return;
  input.value='';
  if(guideAnswer(text,globalAnswer))return;
  state.busy=true;renderHero();
  try{
    await answerWithAi(text,globalAnswer,false);
  }finally{state.busy=false;renderHero();}
}
$('#global-ask-go').addEventListener('click',submitGlobalAsk);
$('#global-ask').addEventListener('keydown',(event)=>{if(event.key==='Enter')submitGlobalAsk();if(event.key==='Escape')globalAnswer.classList.add('hidden');});
document.addEventListener('click',(event)=>{if(!globalAnswer.classList.contains('hidden')&&!event.target.closest('#global-answer,.topbar-ask'))globalAnswer.classList.add('hidden');});

const APP_GUIDE=[
  {match:/rag|desktop|index|project/,go:'sources',label:'Open Knowledge',answer:'J.A.R.V.I.S automatically indexes your Desktop and project folders locally (skipping node_modules, .git, binaries, and .env secrets) so every answer knows your personal context.'},
  {match:/where.*(map|graph|brain)|mind ?map|constellation/,go:'brain',label:'Open the Map',answer:'The Map is item 02 in the rail. Every task and source is a node you can drag; scroll to zoom around your cursor, drag the canvas to pan, and Center map reframes everything.'},
  {match:/turn off|remove|disable|get rid.*(companion|knot|overlay)|companion.*(off|remove)/,go:'companion',label:'Open Knot settings',answer:'Turn off Companion, on the Knot > Companion pane, removes it completely: capture stops, the overlay closes, and the hotkeys go back to your system. It stays off across restarts until you press Turn on Companion in the same place.'},
  {match:/close|quit|exit|background|still running|stays open/,go:'companion',label:'Open Knot settings',answer:'Closing the dashboard leaves the Companion running on your desktop with every hotkey live, the same way it works after a restart. The tray icon reopens the dashboard or quits J.A.R.V.I.S entirely, and Turn off Companion on this pane removes the overlay for good.'},
  {match:/stealth|invisible|hide.*(companion|overlay|knot)/,go:'companion',label:'Open Knot settings',answer:`${MOD}+Shift+Space hides the whole Companion, ${MOD}+Shift+X stops listening and vanishes. The Knot mark alone can be hidden or shown from this pane, and this pane is always the way back.`},
  {match:/history|transcript|recording|session/,go:'history',label:'Open History',answer:'Every Companion capture session lands under Knot > History: full transcript, search, and upload into your Jarvis vault with a preview before anything is written.'},
  {match:/gemini|companion.*(key|api)|key.*companion|overlay.*key/,go:'settings',label:'Open Settings',answer:'Screen guidance uses the Companion provider when one is set, otherwise the desktop brain. The Companion AI card in Settings adds Gemini and friends for Companion answers and cloud speech fallback. For keyless voice, click Talk on the Knot and complete local voice setup.'},
  {match:/api key|anthropic|claude key|which model/,go:'settings',label:'Open Settings',answer:'Two slots, two jobs. Desktop brain: any provider in the J.A.R.V.I.S brain card in Settings. Claude Code if it is installed, or Gemini, Groq, OpenRouter, Nvidia, Ollama or a custom endpoint with its key; the free tiers work fine. It pins the model you pick in that card. Companion overlay: its own provider in the Companion AI card just below. Claude is never required.'},
  {match:/gmail/,go:'email',label:'Open Email',answer:'Gmail needs no connection: draft the email in the Email tab, then press Open in Gmail. The finished draft opens in a Gmail compose window in your browser with everything filled in, and you press send there.'},
  {match:/email|professor|outlook/,go:'email',label:'Open Email',answer:'Email has its own tab in the rail. Connect Outlook read-only for the inbox brief and your writing style; the professor drafter works even without connecting, and any draft can open straight into Gmail with the Open in Gmail button.'},
  {match:/dashboard|home page|main page|back to today/,go:'today',label:'Open Today',answer:'The dashboard is the Today tab, item 01 in the rail. If the app window is closed, the tray icon has Open J.A.R.V.I.S dashboard.'},
  {match:/chat|talk to n|ask.*question/,go:'companion',label:'Open the chat',answer:'Chat with J.A.R.V.I.S lives under Knot in the rail, on the Companion pane: a running thread that answers questions and can set up tasks, dates, and email drafts with a confirm step. The Ask bar on Today does one-shot requests from anywhere.'},
  {match:/automat|rule|repeat/,go:'automations',label:'Open Automations',answer:'Automations live under Connections. J.A.R.V.I.S proposes a rule after it sees the same kind of task twice; every rule needs your approval before it ever runs.'},
  {match:/calendar|gcal|google/,go:'calendar',label:'Open Calendar',answer:'Calendar shows confirmed deadlines, smart tasks, and Google Calendar events in one month. The mini calendar on the dashboard jumps to any day.'},
  {match:/tutorial|walkthrough|tour|how.*(use|work)/,go:'settings',label:'Open Settings',answer:'Replay the walkthrough any time from Settings, and the Knot tutorial from the Knot > Companion pane. The two tours link to each other.'},
  {match:/gpa|grade/,go:'semester',label:'Open Semester',answer:'GPA projection lives on the dashboard pulse and in Semester. It splits what is known from what is assumed, and never guesses missing weights: verify your GPA scale once in Settings.'},
  {match:/knot|companion|overlay|assistant/,go:'companion',label:'Open the Knot pane',answer:'The Knot is the on-screen Companion: it sees the screen you choose, listens when you switch it on, and answers from your briefing packs. Manage it under Knot in the rail.'},
];
function guideAnswer(query,target){
  const q=String(query||'').toLowerCase();
  const hit=APP_GUIDE.find((entry)=>entry.match.test(q));
  if(!hit)return false;
  target.innerHTML=`${esc(hit.answer)} <button type="button" class="text-button" data-guide-go="${hit.go}">${esc(hit.label)} →</button>`;
  target.classList.remove('hidden');
  target.querySelector('[data-guide-go]').addEventListener('click',()=>{setView(hit.go);target.classList.add('hidden');});
  return true;
}
// Questions get a real AI answer over the chat pipeline (qaOnly skips a second
// intent parse since the caller already ran one). Local answers remain the
// offline fallback.
async function answerWithAi(query,target,skipAi){
  target=target||askAnswer;
  if(guideAnswer(query,target))return;
  if(skipAi){answerLocally(query,target);return;}
  target.textContent='J.A.R.V.I.S is thinking…';target.classList.remove('hidden');
  setKnotSpeaking(true);
  const result=await api.chatSend([{role:'user',text:query}],{qaOnly:true}).catch(()=>null);
  setTimeout(()=>setKnotSpeaking(false),1400);
  if(!result||result.error||!result.text){answerLocally(query,target);return;}
  target.textContent=result.text;
}
function answerLocally(query,target){
  target=target||askAnswer;
  if(guideAnswer(query,target))return;
  const q=String(query||'').toLowerCase();
  const tasks=(state.data.tasks||[]).filter((t)=>!t.done);
  if(/calendar|when|due|today/.test(q)){
    const today=tasks.filter((t)=>t.due_date&&dayDistance(t.due_date)===0);
    const overdue=tasks.filter((t)=>t.due_date&&dayDistance(t.due_date)<0);
    const upcoming=tasks.filter((t)=>t.due_date&&dayDistance(t.due_date)>0);
    if(/today/.test(q)){
      target.textContent=today.length
        ?`Due today: ${today.map((t)=>t.title).join(', ')}.`
        :`Nothing is due today.${overdue.length?` ${overdue.length} overdue task${overdue.length===1?'':'s'} need attention.`:''}${upcoming.length?` Next up: ${upcoming[0].title}.`:''}`;
    }else{
      const first=upcoming[0]||today[0]||tasks[0];
      target.textContent=first?`${first.title} is ${relativeDue(first.due_date).toLowerCase()}.`:'No open tasks yet.';
    }
  }
  else if(/automate|repeat/.test(q))target.textContent=state.data.repeated_signals.length?`I found ${state.data.repeated_signals.length} repeated pattern. Open Automations to approve it.`:'I need to see a similar task twice before I suggest a rule.';
  else target.textContent=tasks[0]?`Start with ${tasks[0].title}.`:'Ask J.A.R.V.I.S about your Desktop projects or add a smart task to begin.';
  target.classList.remove('hidden');
}

// The constellation: your semester as labeled stars around the living Knot.
// Star field is generated once; nodes and edges re-render from live data.
let heroKnot3d=null;
let heroStarsSeeded=false;
// Voice chat state lives up here because renderHero and constellationItems
// read it on every paint; the machinery itself is below the chat section.
let voiceState='off'; // off | listening | transcribing | thinking | speaking
let voiceTraces=[];   // short-lived gold stars for files J.A.R.V.I.S is reading
function pulseKnot(){const orb=$('#hero-orb');if(!orb)return;orb.classList.remove('pulse');void orb.offsetWidth;orb.classList.add('pulse');setTimeout(()=>orb.classList.remove('pulse'),1400);}
let knotSpeaking=false;
function setKnotSpeaking(on){
  knotSpeaking=Boolean(on);
  const orb=$('#hero-orb');if(!orb)return;
  orb.classList.toggle('speaking',knotSpeaking);
  if(heroKnot3d)heroKnot3d.setState(knotSpeaking?'speaking':orb.dataset.knot||'idle');
}
// The Knot leans toward the cursor and brightens as it gets close.
(function heroPointer(){
  const hero=$('#nus-hero');if(!hero||reducedMotion)return;
  const wrap=hero.querySelector('.hero-knot-wrap');const orb=$('#hero-orb');
  let raf=null,pending=null;
  const apply=()=>{
    raf=null;const e=pending;if(!e||!wrap)return;
    const r=orb.getBoundingClientRect();
    const cx=r.left+r.width/2,cy=r.top+r.height/2;
    const dx=(e.clientX-cx)/Math.max(1,r.width),dy=(e.clientY-cy)/Math.max(1,r.height);
    const dist=Math.hypot(dx,dy);
    const lean=Math.max(-1,Math.min(1,dx))*9,leanY=Math.max(-1,Math.min(1,dy))*7;
    wrap.style.setProperty('--kx',`${lean.toFixed(1)}px`);
    wrap.style.setProperty('--ky',`${leanY.toFixed(1)}px`);
    orb.style.setProperty('--kglow',String(Math.max(.55,Math.min(1,1.05-dist*.35)).toFixed(2)));
  };
  hero.addEventListener('mousemove',(e)=>{pending=e;if(!raf)raf=requestAnimationFrame(apply);});
  hero.addEventListener('mouseleave',()=>{pending=null;if(wrap){wrap.style.setProperty('--kx','0px');wrap.style.setProperty('--ky','0px');}orb.style.removeProperty('--kglow');});
})();
function seedHeroStars(){
  if(heroStarsSeeded)return;
  heroStarsSeeded=true;
  const wrap=$('#hero-stars'); if(!wrap)return;
  let html='';
  for(let i=0;i<42;i++){
    const x=(i*61.7)%100, y=((i*37.3)+13)%100;             // deterministic scatter
    const size=i%9===0?2.2:1.2;
    const twinkle=i%7===0?` class="twinkle" style="animation-delay:${(i%5)*.9}s;`:' style="';
    html+=`<i${twinkle}left:${x}%;top:${y}%;width:${size}px;height:${size}px"></i>`;
  }
  wrap.innerHTML=html;
}
function constellationItems(){
  const risky=(due)=>{const d=dayDistance(due);return d!==null&&d<=2;};
  const sources=(state.data.sources||[]).slice(0,3).map((source)=>({kind:'source',label:source.title||'Source',attention:false,go:'sources'}));
  const tasks=(state.data.tasks||[]).filter((task)=>!task.done).slice(0,4).map((task)=>({kind:'task',label:task.title,attention:risky(task.due_date),go:'tasks'}));
  const items=[...sources,...tasks].slice(0,7);
  if(!items.length)items.push({kind:'source',label:'Desktop RAG',attention:false,go:'sources'});
  // Live thinking traces: files J.A.R.V.I.S is reading right now join the sky as
  // short-lived gold stars, displacing the tail so the total stays at 7.
  const traces=voiceTraces.slice(-3);
  return traces.length?[...items.slice(0,7-traces.length),...traces]:items;
}
let lastConstellationKey='';
function renderConstellation(){
  const field=$('#hero-field'); if(!field)return;
  seedHeroStars();
  if(!heroKnot3d&&window.NusKnot3D){heroKnot3d=NusKnot3D.mount($('#hero-knot'));}
  const items=constellationItems();
  const rect=field.getBoundingClientRect();
  const wPx=Math.max(1,rect.width), hPx=Math.max(1,rect.height);
  // Rebuilding the DOM restarts every node's drift animation, so skip when
  // neither the items nor the field size changed (companion state events
  // arrive constantly and must not make the labels jump).
  const key=JSON.stringify(items)+'|'+Math.round(wPx)+'x'+Math.round(hPx);
  // Skip only when the content is unchanged AND what is on screen still matches
  // it. Trusting the key alone left the constellation blank for good if anything
  // cleared the nodes, since the key still said "already painted".
  const painted=$('#hero-nodes').children.length;
  if(key===lastConstellationKey&&painted===items.length)return;
  lastConstellationKey=key;
  // Slot geometry is measured, not guessed. The clearance ring uses the radius
  // the knot is actually DRAWN at (0.33 of the canvas min side, plus tube and
  // glow headroom = 0.41), not the canvas box, which is 40px oversized.
  const knotEl=$('#hero-knot');
  const kr=knotEl?knotEl.getBoundingClientRect():{width:150,height:150};
  const knotR=Math.min(kr.width||150,kr.height||150)*0.41;
  const NODE_H=16, NODE_HALF_W=78, PAD=14;
  const cx=50,cy=46;
  // Keep nodes outside the Knot first, inside the field when possible. When
  // the field is too small for both, clearing the Knot wins and labels may
  // clip the edge instead of sitting on the mark.
  const minRy=knotR+NODE_H+PAD, maxRy=hPx*cy/100-NODE_H-2;
  const minRx=knotR+NODE_HALF_W+PAD, maxRx=wPx/2-NODE_HALF_W-6;
  const ryPx=Math.max(minRy, Math.min(maxRy, hPx*0.40));
  const rxPx=Math.max(minRx, Math.min(maxRx, wPx*0.40));
  const count=Math.max(items.length,1);
  const slots=items.map((_,index)=>{
    const angle=-Math.PI/2+0.42+(index/count)*Math.PI*2;
    return[wPx*cx/100+Math.cos(angle)*rxPx, hPx*cy/100+Math.sin(angle)*ryPx];
  });
  // One greedy pass over angular neighbours (including the wrap pair): push
  // the later node radially outward until the pair no longer overlaps.
  for(let i=0;i<slots.length&&slots.length>1;i++){
    const a=slots[i], b=slots[(i+1)%slots.length];
    const dx=Math.abs(a[0]-b[0]), dy=Math.abs(a[1]-b[1]);
    if(dx<NODE_HALF_W*2&&dy<NODE_H+6){
      const j=(i+1)%slots.length;
      const ox=slots[j][0]-wPx*cx/100, oy=slots[j][1]-hPx*cy/100;
      const len=Math.max(1,Math.hypot(ox,oy));
      const push=Math.min(NODE_HALF_W*2-dx,NODE_H+6-dy)+4;
      slots[j][0]=Math.min(wPx-NODE_HALF_W,Math.max(NODE_HALF_W,slots[j][0]+ox/len*push));
      slots[j][1]=Math.min(hPx-NODE_H,Math.max(NODE_H,slots[j][1]+oy/len*push));
    }
  }
  const pct=slots.map(([x,y])=>[(x/wPx)*100,(y/hPx)*100]);
  $('#hero-edges').innerHTML=items.map((_,index)=>{
    const[x,y]=pct[index];const bend=index%2?6:-6;
    return`<path d="M ${cx} ${cy} Q ${(cx+x)/2+bend} ${(cy+y)/2-bend} ${x} ${y}" vector-effect="non-scaling-stroke"/>`;
  }).join('');
  $('#hero-edges').setAttribute('viewBox','0 0 100 100');
  $('#hero-edges').setAttribute('preserveAspectRatio','none');
  $('#hero-nodes').innerHTML=items.map((item,index)=>{
    const[x,y]=pct[index];
    const short=String(item.label).replace(/\.[a-z0-9]+$/i,'').slice(0,17);
    return`<button type="button" class="hero-node ${item.kind}${item.attention?' attention':''}" data-go="${item.go}" style="left:${x}%;top:${y}%;--node-delay:${index*.4}s"><i></i><span>${esc(short)}</span></button>`;
  }).join('');
}
// Re-lay-out on real size changes (the render key ignores stale layouts).
if(window.ResizeObserver){
  const heroField=$('#hero-field');
  if(heroField)new ResizeObserver(()=>renderConstellation()).observe(heroField);
}

function renderHero(){
  // The agent chips now read the real Companion, not a hardcoded false. Knot
  // state: thinking (desktop busy) > listening (capturing) > ready (on screen)
  // > idle. The Today hero and the overlay Knot show the same truth.
  const cs=companionState;
  // Voice chat with the Knot overrides the companion ladder while it is live.
  const voiceKnot = voiceState==='speaking'?'speaking'
    : (voiceState==='thinking'||voiceState==='transcribing')?'thinking'
    : voiceState==='listening'?'listening':null;
  const knotState = voiceKnot || ((state.busy || cs.busy) ? 'thinking' : cs.capturing ? 'listening' : cs.visible ? 'ready' : 'idle');
  const chips=[['Idle',knotState==='idle'],['Listening',knotState==='listening'],['Thinking',knotState==='thinking'],['Speaking',knotState==='speaking'],['Ready',knotState==='ready']];
  $('#hero-chips').innerHTML=chips.map(([label,on])=>`<span class="hero-chip${on?` on state-${knotState}`:''}">${label}</span>`).join('');
  const orb=$('#hero-orb'); orb.dataset.knot=knotState; orb.classList.toggle('working',Boolean(state.busy));
  orb.classList.toggle('voice-live',voiceState!=='off');
  $('#nus-hero')?.classList.toggle('busy',Boolean(state.busy));
  renderConstellation();
  if(heroKnot3d)heroKnot3d.setState(knotSpeaking&&!voiceKnot?'speaking':knotState);
  const bubbles=[];
  const ragFiles=(state.data.rag&&state.data.rag.files)||0;
  if(ragFiles)bubbles.push(`${ragFiles} Desktop file${ragFiles===1?'':'s'} indexed`);
  if((state.data.gcal_events||[]).length||state.data.integrations.some((i)=>i.provider==='calendar_file'&&i.status==='connected'))bubbles.push('Calendar synced');
  const openTasks=(state.data.tasks||[]).filter((t)=>!t.done).length;
  if(bubbles.length<4&&openTasks)bubbles.push(`${openTasks} open task${openTasks===1?'':'s'}`);
  bubbles.push(`Mode: ${state.data.agent?.mode==='actuate'?'Actuate':'Guide'}`);
  $('#hero-bubbles').innerHTML=bubbles.slice(0,4).map((b)=>`<span>${esc(b)}</span>`).join('');
}

function relativeTime(iso){if(!iso)return'';const mins=Math.round((Date.now()-new Date(iso+(iso.endsWith('Z')||iso.includes('+')?'':'Z')))/60000);if(mins<1)return'now';if(mins<60)return`${mins}m ago`;if(mins<1440)return`${Math.round(mins/60)}h ago`;return`${Math.round(mins/1440)}d ago`;}

let lastActivityId=null;
function renderActivity(){
  const feed=state.data.activity||[];
  const glyphs={done:'✓',review:'✦',waiting:'○'};
  $('#activity-feed').innerHTML=feed.length?feed.slice(0,6).map((row,index)=>`<div class="feed-row" style="--i:${index}"><span class="feed-glyph ${esc(row.status)}">${glyphs[row.status]||'✓'}</span><div><strong>${esc(row.summary)}</strong>${row.detail?`<small>${esc(row.detail)}</small>`:''}</div><span class="feed-time">${relativeTime(row.created_at)}</span></div>`).join(''):'<div class="empty-state">J.A.R.V.I.S has not acted yet. Ask it to handle something above.</div>';
  const newest=(state.data.activity||[])[0]?.id??null;
  if(lastActivityId!==null&&newest!==null&&newest!==lastActivityId)pulseKnot();
  lastActivityId=newest;
}

// ---- Companion control panel (Jarvis rail) ----
let companionState = { running: false, visible: false, capturing: false, stealth: false };

function renderCompanionPanel(){
  api.companionStatus?.().then((s)=>{ if(s) companionState=s; paintCompanionPanel(); }).catch(()=>paintCompanionPanel());
  paintCompanionPanel();
}
function paintCompanionPanel(){
  const badge=$('#companion-state-badge'); const title=$('#companion-state-title');
  if(!badge) return;
  const s=companionState;
  const off = s.enabled===false;
  const label = off ? 'Turned off' : !s.running ? 'Off' : s.capturing ? 'Listening' : s.visible ? 'On screen' : (s.stealth?'Stealth':'Hidden');
  badge.textContent=label;
  badge.className='status-badge'+(off?'':(s.capturing?' live':(s.visible?' good':'')));
  title.textContent = off ? 'Companion is turned off' : s.capturing ? 'Companion is listening' : s.visible ? 'Companion is on screen' : 'Companion';
  const power=$('#companion-power'); if(power) power.textContent = off ? 'Turn on Companion' : 'Turn off Companion';
  // With the Companion off there is nothing to show, hide, listen with, or tour.
  ['#companion-show','#companion-hide','#companion-knot','#companion-capture','#companion-tutorial'].forEach((sel)=>{
    const b=$(sel); if(b) b.disabled=off;
  });
  const cap=$('#companion-capture'); if(cap) cap.textContent = s.capturing ? 'Stop listening' : 'Start listening';
  const knot=$('#companion-knot'); if(knot) knot.textContent = s.knotHidden ? 'Show Knot mark' : 'Hide Knot mark';
}
function bindCompanion(action){ return async()=>{ const s=await api.companionControl?.(action); if(s) companionState=s; paintCompanionPanel(); }; }
$('#companion-show')?.addEventListener('click', bindCompanion('show'));
$('#companion-hide')?.addEventListener('click', bindCompanion('hide'));
$('#companion-tutorial')?.addEventListener('click',async()=>{await api.companionControl?.('tour');});
$('#companion-knot')?.addEventListener('click', bindCompanion('knot'));
$('#companion-power')?.addEventListener('click', async()=>{
  const off=companionState.enabled===false;
  // Killing a live capture mid-meeting deserves one question. Turning it back
  // on, or off while idle, is a single click.
  if(!off&&companionState.capturing&&!confirm('The Companion is listening right now. Turn it off and end this capture session?'))return;
  const s=await api.companionControl?.(off?'enable':'disable');
  if(s) companionState=s;
  paintCompanionPanel(); renderHero();
  showToast(off?'Companion is back on your desktop.':'Companion removed. Hotkeys released. Turn it back on here any time.');
});
$('#companion-capture')?.addEventListener('click', async()=>{ const s=await api.companionControl?.(companionState.capturing?'capture-stop':'capture-start'); if(s?.error)reportAiError(s);if(s) companionState=s; paintCompanionPanel(); });
api.onCompanionState?.((s)=>{ if(s){ companionState=s; if(state.view==='companion') paintCompanionPanel(); renderHero(); } });

// ---- Knot-pane chat: a persistent thread over the same AI pipeline. ----
// Actionable requests come back with a proposal; the confirm buttons run the
// same assistantExecute as the Ask bar, so chat never writes silently.
try{state.chat=JSON.parse(localStorage.getItem('nus-chat')||'[]').slice(-50);}catch{state.chat=[];}
let chatPending=false, chatProposal=null;
function persistChat(){localStorage.setItem('nus-chat',JSON.stringify(state.chat.slice(-50).map(({role,text})=>({role,text}))));}
function renderChat(){
  const thread=$('#chat-thread'); if(!thread) return;
  const actions=chatProposal?'<div class="chat-actions"><button id="chat-confirm" class="primary-button" type="button">Confirm</button><button id="chat-cancel" class="quiet-button" type="button">Not now</button></div>':'';
  thread.innerHTML=state.chat.length
    ?state.chat.map((m)=>`<div class="chat-bubble ${m.role==='nus'?'nus':'you'}">${esc(m.text)}</div>`).join('')+actions+(chatPending?'<div class="chat-bubble nus pending">J.A.R.V.I.S is thinking…</div>':'')
    :'<div class="empty-state">Ask about deadlines, or tell J.A.R.V.I.S to add a task, move a date, or draft an email. It talks it through and confirms before it touches anything.</div>';
  thread.scrollTop=thread.scrollHeight;
}
async function sendChat(){
  const input=$('#chat-input'); const text=(input?.value||'').trim();
  if(!text||chatPending) return;
  input.value='';
  chatProposal=null; // a new message supersedes any unconfirmed proposal
  state.chat.push({role:'user',text});
  state.chat=state.chat.slice(-50);
  chatPending=true; $('#chat-send')?.setAttribute('disabled','');
  renderChat();
  try{
    const result=await api.chatSend(state.chat.slice(-12));
    if(result?.error){reportAiError(result);state.chat.pop();}
    else{
      state.chat.push({role:'nus',text:result.text||'…'});
      chatProposal=result.proposal||null;
    }
    persistChat();
  }finally{
    chatPending=false; $('#chat-send')?.removeAttribute('disabled');
    renderChat();
  }
}
$('#chat-send')?.addEventListener('click',sendChat);
$('#chat-input')?.addEventListener('keydown',(e)=>{if(e.key==='Enter')sendChat();});
$('#chat-thread')?.addEventListener('click',async(e)=>{
  const b=e.target.closest('button'); if(!b)return;
  if(b.id==='chat-cancel'){chatProposal=null;state.chat.push({role:'nus',text:'Okay, holding off. Anything else?'});persistChat();renderChat();return;}
  if(b.id!=='chat-confirm'||!chatProposal)return;
  const proposal=chatProposal;chatProposal=null;renderChat();
  const result=await api.assistantExecute(proposal);
  if(result?.error){state.chat.push({role:'nus',text:aiError(result.error,result.detail)});}
  else{
    state.chat.push({role:'nus',text:result.message||'Done.'});
    await load();
  }
  persistChat();renderChat();
});
api.onCompanionMessage?.((m)=>{ if(state.view==='history' && state.historySession===m.sessionId) renderHistoryDetail(state.historySession); });

// ---- Voice: talk to the Knot. ----
// Click the Knot (or the mic button) and just talk: local whisper turns speech
// into text, the reply streams back token by token, and the constellation
// grows gold trace stars for every file J.A.R.V.I.S reads while thinking. Speaking
// during the spoken reply interrupts it (barge-in).
let voiceOn=false, voicePendingAsk=false, voiceProposal=null, voiceJarvisLine=null;
let voiceTurns=[];
let voiceCtx=null, voiceStream=null, voiceSrcNode=null, voiceProc=null;
let voiceTraceTimer=null, voiceLevelAt=0;
const VAD={START:0.02,START_TTS:0.035,STOP:0.012,HANG_MS:900,PREROLL_MS:350,MIN_MS:300,MAX_MS:15000};
let vadChunks=[],vadPre=[],vadPreSamples=0,vadHot=0,vadSpeaking=false,vadSilenceAt=0,vadStartAt=0;

function setVoiceState(next){
  if(voiceState===next)return;
  voiceState=next;
  const hint=$('#voice-hint');
  if(hint){
    hint.textContent={listening:'Listening. Just talk.',transcribing:'Heard you. Writing it down…',thinking:'J.A.R.V.I.S is thinking…',speaking:'J.A.R.V.I.S is speaking. Talk over it to interrupt.'}[next]||'';
    hint.classList.toggle('live',next==='listening');
  }
  renderHero();
}

// Spoken replies reuse the Companion's free neural-voice picking.
let voiceTts=null;
function pickTtsVoice(){
  const vs=window.speechSynthesis?speechSynthesis.getVoices().filter((v)=>v.lang.startsWith('en')):[];
  voiceTts=vs.find((v)=>/Natural/i.test(v.name)&&/Guy|Andrew|Brian|Christopher|Ryan/i.test(v.name))||vs.find((v)=>/Natural|Online/i.test(v.name))||vs[0]||null;
}
if(window.speechSynthesis){speechSynthesis.onvoiceschanged=pickTtsVoice;pickTtsVoice();}
function plainify(text){return String(text||'').replace(/```[\s\S]*?```/g,' code block omitted ').replace(/[#*_`>[\]]/g,'').replace(/\(https?:[^)]+\)/g,'');}
function speakReply(text){
  if(!voiceOn)return;
  const enabled=$('#voice-speak')?.checked&&window.speechSynthesis;
  const plain=enabled?plainify(text||'').slice(0,2200):'';
  if(!plain.trim()){setVoiceState('listening');return;}
  speechSynthesis.cancel();
  const u=new SpeechSynthesisUtterance(plain);
  if(voiceTts)u.voice=voiceTts;
  u.rate=1.05;
  u.onstart=()=>{if(voiceOn)setVoiceState('speaking');};
  u.onend=u.onerror=()=>{if(voiceOn&&voiceState==='speaking')setVoiceState('listening');};
  setVoiceState('listening'); // safety net if the utterance never starts
  speechSynthesis.speak(u);
}

function lastVoiceUser(){for(let i=voiceTurns.length-1;i>=0;i--){if(voiceTurns[i].role==='user')return voiceTurns[i].text;}return '';}
function voiceNote(text){voiceTurns.push({role:'note',text});renderVoiceThread();}
function renderVoiceThread(){
  const thread=$('#voice-thread');if(!thread)return;
  const actions=voiceProposal?'<div class="voice-actions"><button id="voice-confirm" class="primary-button" type="button">Confirm</button><button id="voice-cancel-prop" class="quiet-button" type="button">Not now</button></div>':'';
  thread.innerHTML=(voiceTurns.length
    ?voiceTurns.map((m)=>m.role==='note'
      ?`<div class="voice-line note">${esc(m.text)}</div>`
      :`<div class="voice-line ${m.role==='nus'?'nus':'you'}${m.pending?' pending':''}">${esc(m.text)}</div>`).join('')
    :'<div class="voice-line note">Say something. J.A.R.V.I.S is listening.</div>')+actions;
  thread.scrollTop=thread.scrollHeight;
}

// Mirror finished voice turns into the Knot-pane thread so both surfaces share
// one history.
function syncVoiceIntoChat(userText,nusText){
  if(userText)state.chat.push({role:'user',text:userText});
  if(nusText)state.chat.push({role:'nus',text:nusText});
  state.chat=state.chat.slice(-50);persistChat();renderChat();
}

// -- constellation thinking traces --
function addVoiceTrace(label){
  const short=String(label||'').replace(/\.[a-z0-9]+$/i,'').slice(0,18).trim();
  if(!short||voiceTraces.some((t)=>t.label===short))return;
  voiceTraces.push({kind:'trace',label:short,attention:false,go:'today',addedAt:Date.now()});
  voiceTraces=voiceTraces.slice(-3);
  renderConstellation();
  if(!voiceTraceTimer)voiceTraceTimer=setInterval(()=>{
    const before=voiceTraces.length;
    voiceTraces=voiceTraces.filter((t)=>Date.now()-t.addedAt<6000);
    if(voiceTraces.length!==before)renderConstellation();
    if(!voiceTraces.length){clearInterval(voiceTraceTimer);voiceTraceTimer=null;}
  },1500);
}

// -- mic capture: same shape as the Companion (no sampleRate pin; some
// Windows drivers reject a forced rate, the worklet downsamples to 16kHz) --
async function startVoiceMic(){
  voiceStream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,channelCount:1}});
  voiceCtx=new AudioContext();
  if(voiceCtx.state==='suspended')await voiceCtx.resume();
  await voiceCtx.audioWorklet.addModule('../companion/renderer/pcm-processor.js');
  voiceSrcNode=voiceCtx.createMediaStreamSource(voiceStream);
  voiceProc=new AudioWorkletNode(voiceCtx,'pcm-processor',{processorOptions:{targetRate:16000}});
  voiceProc.port.onmessage=(e)=>onVoicePcm(e.data);
  const sink=voiceCtx.createGain();sink.gain.value=0;
  voiceSrcNode.connect(voiceProc);voiceProc.connect(sink);sink.connect(voiceCtx.destination);
}
function stopVoiceMic(){
  if(voiceProc){voiceProc.port.onmessage=null;voiceProc.disconnect();voiceProc=null;}
  if(voiceSrcNode){voiceSrcNode.disconnect();voiceSrcNode=null;}
  if(voiceCtx){voiceCtx.close();voiceCtx=null;}
  if(voiceStream){voiceStream.getTracks().forEach((t)=>t.stop());voiceStream=null;}
}

// -- VAD: utterances end on ~0.9s of silence, with a 350ms pre-roll so the
// first word survives, and a raised threshold during TTS for barge-in --
function onVoicePcm({buffer,level}){
  if(!voiceOn)return;
  const chunk=new Int16Array(buffer);
  if(!chunk.length)return;
  const now=performance.now();
  if(now-voiceLevelAt>33){voiceLevelAt=now;heroKnot3d?.setLevel?.(Math.min(1,level*7));}
  const canTalk=voiceState==='listening'||voiceState==='speaking';
  if(!canTalk){vadSpeaking=false;vadChunks=[];vadHot=0;return;}
  const startThresh=voiceState==='speaking'?VAD.START_TTS:VAD.START;
  if(!vadSpeaking){
    vadPre.push(chunk);vadPreSamples+=chunk.length;
    while(vadPreSamples>16000*(VAD.PREROLL_MS/1000)&&vadPre.length>1){vadPreSamples-=vadPre[0].length;vadPre.shift();}
    vadHot=level>startThresh?vadHot+1:0;
    if(vadHot>=2){
      vadSpeaking=true;vadStartAt=now;vadSilenceAt=0;
      vadChunks=vadPre.slice();vadPre=[];vadPreSamples=0;
      if(voiceState==='speaking'){try{speechSynthesis.cancel();}catch{}setVoiceState('listening');}
    }
  }else{
    vadChunks.push(chunk);
    if(level<VAD.STOP){if(!vadSilenceAt)vadSilenceAt=now;}
    else vadSilenceAt=0;
    const dur=now-vadStartAt;
    if((vadSilenceAt&&now-vadSilenceAt>=VAD.HANG_MS)||dur>=VAD.MAX_MS){
      const chunks=vadChunks;vadChunks=[];vadSpeaking=false;vadHot=0;
      finishUtterance(chunks,dur);
    }
  }
}

// Whisper adds noise tags like [BLANK_AUDIO] and (wind blowing); strip them
// and drop utterances that were nothing but noise.
function cleanTranscript(text){
  const t=String(text||'').replace(/\[[^\]]*\]/g,'').replace(/\([^)]*\)/g,'').replace(/\s+/g,' ').trim();
  return t.length>1?t:'';
}
async function finishUtterance(chunks,durMs){
  if(!voiceOn||voicePendingAsk||durMs<VAD.MIN_MS)return;
  const total=chunks.reduce((n,c)=>n+c.length,0);
  if(total<16000*0.3)return;
  const pcm=new Int16Array(total);let off=0;for(const c of chunks){pcm.set(c,off);off+=c.length;}
  setVoiceState('transcribing');
  const res=await api.voiceTranscribe(pcm.buffer).catch(()=>null);
  if(!voiceOn)return;
  if(res&&res.error==='stt_not_installed'){renderVoiceSetup({binary:false});return;}
  const text=cleanTranscript(res&&res.text);
  if(!text){setVoiceState('listening');return;}
  voiceProposal=null; // a new request supersedes an unconfirmed proposal
  voiceTurns.push({role:'user',text});
  renderVoiceThread();
  askVoice();
}

async function askVoice(){
  voicePendingAsk=true;voiceJarvisLine=null;
  setVoiceState('thinking');
  const turns=voiceTurns.filter((t)=>t.role==='user'||t.role==='nus').slice(-12).map(({role,text})=>({role,text}));
  const result=await api.voiceAsk(turns).catch(()=>null);
  if(!voiceOn){voicePendingAsk=false;return;}
  if(!result){voicePendingAsk=false;voiceNote('J.A.R.V.I.S could not answer that one.');setVoiceState('listening');return;}
  if(result.streaming)return; // ai:event events finish this turn
  voicePendingAsk=false;
  if(result.error){voiceNote(aiError(result.error,result.detail));setVoiceState('listening');return;}
  voiceTurns.push({role:'nus',text:result.text||'Done.'});
  voiceProposal=result.proposal||null;
  renderVoiceThread();
  syncVoiceIntoChat(lastVoiceUser(),result.text||'');
  speakReply(result.text);
}

api.onAiEvent?.((ev)=>{
  if(!ev)return;
  if(ev.type==='setup'||ev.type==='setup-engine'){
    const label=ev.type==='setup'?`Downloading voice model… ${ev.pct}%`:(ev.stage==='engine-done'?'Finishing the voice engine…':'Downloading the voice engine…');
    const el=$('#voice-setup-status');if(el)el.textContent=label;
    const settingsEl=$('#voice-setup-result');if(settingsEl)settingsEl.textContent=label;
    return;
  }
  if(!voiceOn||!voicePendingAsk)return; // a stream that outlived voice mode
  if(ev.type==='tool'){addVoiceTrace(ev.label);return;}
  if(ev.type==='delta'){
    if(!voiceJarvisLine){voiceJarvisLine={role:'nus',text:'',pending:true};voiceTurns.push(voiceJarvisLine);}
    voiceJarvisLine.text+=ev.text||'';renderVoiceThread();return;
  }
  if(ev.type==='done'){
    const text=String(ev.text||(voiceJarvisLine&&voiceJarvisLine.text)||'').trim()||'Done.';
    if(!voiceJarvisLine){voiceJarvisLine={role:'nus',text};voiceTurns.push(voiceJarvisLine);}
    voiceJarvisLine.text=text;delete voiceJarvisLine.pending;
    voiceJarvisLine=null;voicePendingAsk=false;
    renderVoiceThread();
    syncVoiceIntoChat(lastVoiceUser(),text);
    speakReply(text);
    return;
  }
  if(ev.type==='error'){
    voicePendingAsk=false;voiceJarvisLine=null;
    voiceNote(aiError(ev.error,ev.detail));
    setVoiceState('listening');
  }
});


// -- Settings: voice setup card --
async function renderVoiceState(){
  const badge=$('#voice-badge'); if(!badge)return;
  const status=await api.voiceStatus?.().catch(()=>null);
  const engine=Boolean(status&&status.binary),model=Boolean(status&&status.model);
  const engineEl=$('#voice-engine-status'),modelEl=$('#voice-model-status');
  if(engineEl){engineEl.textContent=engine?'Installed':'Missing';engineEl.classList.toggle('ok',engine);engineEl.classList.toggle('missing',!engine);}
  if(modelEl){modelEl.textContent=model?'Downloaded':'Not downloaded';modelEl.classList.toggle('ok',model);modelEl.classList.toggle('missing',!model);}
  const available=engine&&model;
  badge.textContent=available?'Ready':'Setup needed';
  badge.classList.toggle('good',available);
  const title=$('#voice-title');if(title)title.textContent=available?'Voice is ready':'Free local voice';
  const button=$('#voice-setup-button');if(button&&!button.disabled)button.textContent=available?'Check again':'Set up voice';
}
$('#voice-setup-button')?.addEventListener('click',async()=>{
  const button=$('#voice-setup-button');const result=$('#voice-setup-result');
  button.disabled=true;if(result)result.textContent='Working…';
  const res=await api.voiceSetup?.().catch((e)=>({error:String((e&&e.message)||e)}));
  button.disabled=false;
  if(res&&res.available){if(result)result.textContent=IS_MAC?'Voice is ready. Hold Control+Option anywhere to talk.':'Voice is ready. Hold Ctrl+Alt anywhere to talk.';}
  else if(res&&res.error){if(result)result.textContent=res.error;}
  else if(result)result.textContent='Something is still missing. Check the rows above.';
  renderVoiceState();
});

// -- start / stop / setup --
function renderVoiceSetup(status){
  const thread=$('#voice-thread');if(!thread)return;
  $('#voice-panel')?.classList.remove('hidden');
  const noBinary=!status||!status.binary;
  thread.innerHTML=`<div class="voice-setup">
    <strong>Set up free local voice</strong>
    <span>J.A.R.V.I.S transcribes speech on this computer with an open source Whisper model. This local engine transcribes on this device. The Companion can also use a configured cloud speech provider as fallback.</span>
    ${noBinary
      ?(IS_MAC
        ?'<span>The local voice engine is not installed. On macOS it comes from Homebrew: run <code>brew install whisper-cpp</code>, then reopen J.A.R.V.I.S. The 57 MB model downloads here.</span><button id="voice-setup-go" class="primary-button" type="button">Download voice model (57 MB)</button>'
        :'<span>This build shipped without the voice engine, so it downloads once (whisper.cpp, free and offline) along with the 57 MB model.</span><button id="voice-setup-go" class="primary-button" type="button">Download voice engine and model</button>')
      :'<button id="voice-setup-go" class="primary-button" type="button">Download voice model (57 MB)</button>'}
    <small id="voice-setup-status"></small>
  </div>`;
}
async function beginListening(){
  try{await startVoiceMic();}
  catch(err){
    const msg=err&&err.name==='NotAllowedError'
      ?`Microphone blocked. Allow it in ${MIC_SETTINGS}, then try again.`
      :err&&err.name==='NotFoundError'
        ?'No microphone found. Plug one in and try again.'
        :'Microphone failed: '+((err&&err.message)||'unknown error');
    $('#voice-panel')?.classList.remove('hidden');
    voiceNote(msg);
    return;
  }
  voiceOn=true;
  $('#voice-panel')?.classList.remove('hidden');
  $('#voice-toggle')?.classList.add('live');
  renderVoiceThread();
  setVoiceState('listening');
  $('#voice-panel')?.scrollIntoView({behavior:'smooth',block:'nearest'});
}
async function startVoice(){
  if(voiceOn)return;
  const status=await api.voiceStatus?.().catch(()=>null);
  if(!status||!status.available){renderVoiceSetup(status);return;}
  await beginListening();
}
function stopVoice(){
  const wasOn=voiceOn;
  voiceOn=false;voicePendingAsk=false;voiceJarvisLine=null;voiceProposal=null;
  try{speechSynthesis.cancel();}catch{}
  if(wasOn)api.voiceCancel?.().catch(()=>{});
  stopVoiceMic();
  if(heroKnot3d&&heroKnot3d.setLevel)heroKnot3d.setLevel(0);
  vadChunks=[];vadPre=[];vadPreSamples=0;vadSpeaking=false;vadHot=0;
  $('#voice-panel')?.classList.add('hidden');
  $('#voice-toggle')?.classList.remove('live');
  setVoiceState('off');
}
function toggleVoice(){
  if(voiceOn){stopVoice();return;}
  if(!$('#voice-panel')?.classList.contains('hidden')){stopVoice();return;} // setup card open: close it
  startVoice();
}
$('#voice-toggle')?.addEventListener('click',toggleVoice);
$('#hero-orb')?.addEventListener('click',toggleVoice);
$('#voice-stop')?.addEventListener('click',stopVoice);
$('#voice-thread')?.addEventListener('click',async(e)=>{
  const b=e.target.closest('button');if(!b)return;
  if(b.id==='voice-setup-go'){
    b.disabled=true;
    const el=$('#voice-setup-status');if(el)el.textContent='Starting download…';
    const res=await api.voiceSetup?.().catch(()=>null);
    if(res&&res.available){await beginListening();}
    else{if(el)el.textContent=res&&res.error?res.error:'Download failed. Check your connection and try again.';b.disabled=false;renderVoiceState();}
    return;
  }
  if(b.id==='voice-cancel-prop'){voiceProposal=null;voiceTurns.push({role:'nus',text:'Okay, holding off. Anything else?'});renderVoiceThread();setVoiceState('listening');return;}
  if(b.id!=='voice-confirm'||!voiceProposal)return;
  const proposal=voiceProposal;voiceProposal=null;renderVoiceThread();
  const result=await api.assistantExecute(proposal);
  let reply;
  if(result?.error){reply=aiError(result.error,result.detail);}
  else{
    reply=result.message||'Done.';
    await load();
  }
  voiceTurns.push({role:'nus',text:reply});
  renderVoiceThread();
  syncVoiceIntoChat('',reply);
  speakReply(reply);
});

// ---- Companion session history ----
async function renderHistory(){
  const q=($('#history-search')?.value||'').trim();
  const list=$('#history-sessions'); if(!list) return;
  let sessions=await api.companionSessions?.()||[];
  if(q){
    const hits=await api.companionSearch?.(q)||[];
    const ids=new Set(hits.map((h)=>h.session_id));
    sessions=sessions.filter((s)=>ids.has(s.id));
  }
  list.innerHTML=sessions.length?sessions.map((s)=>{
    const day=new Date(s.started_at).toLocaleDateString(undefined,{month:'short',day:'numeric'});
    const t=new Date(s.started_at).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'});
    const name=esc(s.title||s.first_line||'Session');
    return `<button class="history-session${state.historySession===s.id?' active':''}" data-session="${s.id}"><strong>${name.slice(0,60)}</strong><small>${day} · ${t} · ${s.message_count||0} lines${s.pack?' · pack':''}</small></button>`;
  }).join(''):'<div class="history-empty">No sessions yet. Start the Companion listening during a meeting.</div>';
}
$('#history-sessions')?.addEventListener('click',(e)=>{const b=e.target.closest('[data-session]');if(b){state.historySession=Number(b.dataset.session);renderHistory();renderHistoryDetail(state.historySession);}});
let historySearchTimer=null;
$('#history-search')?.addEventListener('input',()=>{clearTimeout(historySearchTimer);historySearchTimer=setTimeout(renderHistory,220);});

async function renderHistoryDetail(sessionId){
  const el=$('#history-detail'); if(!el) return;
  const messages=await api.companionMessages?.(sessionId)||[];
  const sessions=await api.companionSessions?.()||[];
  const s=sessions.find((x)=>x.id===sessionId)||{};
  const roleName={you:'Me',them:'Them',nus:'J.A.R.V.I.S'};
  const rows=messages.map((m)=>{
    const t=(m.ts||'').slice(11,16);
    return `<div class="hist-line ${esc(m.channel)}"><span class="hist-who">${roleName[m.channel]||m.channel}</span><span class="hist-time">${t}</span><p>${esc(m.text)}</p></div>`;
  }).join('');
  const audio = s.audio_path ? `<span class="hist-audio">Audio retained</span>` : '';
  el.innerHTML=`<div class="hist-head"><div><h2>${esc(s.title||'Session')}</h2><small>${s.started_at?new Date(s.started_at).toLocaleString():''}${s.pack?' · briefing pack loaded':''} ${audio}</small></div>`+
    `<button id="hist-upload" class="primary-button" type="button" data-session="${sessionId}">Upload to Jarvis vault</button></div>`+
    `<div class="hist-transcript">${rows||'<div class="history-empty">This session has no transcript lines.</div>'}</div>`;
}
// Vault upload is a two-step, preview-then-write flow: it shows the exact
// markdown J.A.R.V.I.S will create before anything touches the vault, honoring the
// no-silent-side-effects rule.
$('#history-detail')?.addEventListener('click',async(e)=>{
  const up=e.target.closest('#hist-upload'); if(!up) return;
  const sessionId=Number(up.dataset.session);
  const preview=await api.companionVaultPreview?.(sessionId);
  if(!preview||preview.error){showToast(preview?.error==='session_empty'?'Nothing to upload yet.':'Could not build the note.');return;}
  showVaultPreview(sessionId, preview);
});
function showVaultPreview(sessionId, preview){
  const scrim=$('#vault-scrim');
  $('#vault-filename').textContent=preview.fileName;
  $('#vault-dir').textContent=preview.dir;
  $('#vault-body').textContent=preview.content;
  $('#vault-warn').textContent=preview.vaultOk?'':'Vault not found on this machine. Set JARVIS_VAULT to point at it.';
  scrim.classList.remove('hidden');
  $('#vault-confirm').onclick=async()=>{
    const res=await api.companionVaultWrite?.(sessionId);
    scrim.classList.add('hidden');
    showToast(res?.ok?('Saved to vault: '+res.path.split(/[\\/]/).pop()):(res?.error||'Write failed.'));
  };
}
$('#vault-cancel')?.addEventListener('click',()=>$('#vault-scrim').classList.add('hidden'));

async function submitToJarvis(text){
  state.busy=true;renderHero();
  try{
    await answerWithAi(text,askAnswer,false);
    await load();
  }finally{state.busy=false;renderHero();}
}

function renderProposal(){
  const p=state.proposal; const box=$('#nus-proposal');
  if(!p){box.classList.add('hidden');box.innerHTML='';return;}
  box.innerHTML=`<strong>J.A.R.V.I.S wants to:</strong> ${esc(p.command?.summary_for_user||'')}<div class="proposal-actions"><button id="proposal-confirm" class="primary-button">Confirm</button><button id="proposal-cancel" class="quiet-button">Cancel</button></div>`;
  box.classList.remove('hidden');
}
$('#nus-proposal').addEventListener('click',async(event)=>{
  const button=event.target.closest('button'); if(!button)return;
  if(button.dataset.wizFrom&&state.proposal){state.proposal.resolved.from=button.dataset.wizFrom;renderProposal();return;}
  if(button.id==='proposal-cancel'){state.proposal=null;renderProposal();return;}
  if(button.id!=='proposal-confirm'||!state.proposal)return;
  const proposal=state.proposal;state.proposal=null;renderProposal();
  const result=await api.assistantExecute?.(proposal);
  if(result?.error){reportAiError(result);return;}
  await load();
  showToast(result?.message||'Done.');
});
$('#today-list').addEventListener('click',async(event)=>{
  const button=event.target.closest('[data-move]'); if(!button)return;
  await api.updateTask(Number(button.dataset.move),{done:1});
  await load();showToast('Marked done.');
});
$('#view-history').addEventListener('click',()=>setView('history'));
window.nus?.onDesktopHistory?.(()=>setView('history'));
window.nus?.onDesktopVoiceSetup?.(async()=>{setView('settings');await renderVoiceState();const card=$('#voice-card');if(card){card.scrollIntoView({behavior:'smooth',block:'start'});card.classList.add('flash');setTimeout(()=>card.classList.remove('flash'),1200);}});
$('#ask-go').addEventListener('click',()=>{const value=askInput.value.trim();if(!value)return;askInput.value='';submitToJarvis(value);});
askInput.addEventListener('keydown',(event)=>{
  if(event.key==='Escape'){askAnswer.classList.add('hidden');state.proposal=null;renderProposal();return;}
  if(event.key!=='Enter'||!askInput.value.trim())return;
  const value=askInput.value.trim();askInput.value='';submitToJarvis(value);
});

const focusOptions=[
  ['Heavy course load','Five or more classes, deadlines that overlap'],
  ['Research or a lab','Weekly meetings, reading, work with no due date'],
  ['A club or org you run','Events, budgets, people waiting on you'],
  ['Job or internship hunt','Applications and interviews on their own clock'],
  ['A side project','The thing you build when coursework lets you'],
  ['Grad school applications','Essays, recommenders, hard external dates'],
  ['Working while enrolled','Shifts that do not move for your exams'],
  ['Coming back after a break','Rebuilding a rhythm that lapsed'],
];
const focusPromise={
  'Heavy course load':'rank every class against the others so you are never guessing which deadline is the expensive one',
  'Research or a lab':'keep the long-running work visible next to the graded work that tries to bury it',
  'A club or org you run':'hold org dates in the same ledger as coursework, because they compete for the same nights',
  'Job or internship hunt':'treat application dates like graded ones, since missing those costs more',
  'A side project':'show you honestly how much room the semester actually leaves for it',
  'Grad school applications':'put the external dates on the same map as the ones your professors set',
  'Working while enrolled':'plan around the shifts you cannot move instead of pretending they are flexible',
  'Coming back after a break':'start small and show only what is confirmed, so week one is not a wall',
};
const tourSteps=[
  {view:'today',rail:'today',title:'This is your Jarvis',body:'The Ask bar takes plain requests like "push the calc homework to Friday" and proposes the exact change before anything is written. Below it: your three moves, what J.A.R.V.I.S has done lately, and your inbox once email is connected.'},
  {view:'brain',rail:'brain',title:'The map is the whole point',body:'Every course, source, and open task as a node you can drag. Drag the canvas to pan, scroll to zoom around your cursor, and hit Center map to frame everything again. Your layout and viewport save locally.'},
  {view:'calendar',rail:'calendar',title:'Calendar is the month as it is',body:'Confirmed deadlines, your smart tasks, and anything you imported, in one grid. Click a day to pull its agenda up beside it.'},
  {view:'tasks',rail:'tasks',title:'Smart tasks turn pressure into steps',body:'Give J.A.R.V.I.S an outcome and it proposes a small path you can edit. Nothing schedules itself and nothing runs without you checking it off.'},
  {view:'sources',rail:'semester',title:'Knowledge is what J.A.R.V.I.S has read',body:'Under Semester, next to the overview. Courses, unfiled items, and raw imports each keep their own count, so you always know what J.A.R.V.I.S read versus what you handed it.'},
  {view:'companion',rail:'companion',title:'The Knot rides on top of everything',body:`The J.A.R.V.I.S Knot floats over your screen, answers "What should I do?" from your real semester, and listens when you ask it to. ${MOD}+Shift+Space hides it, ${MOD}+Shift+X stops and vanishes in one stroke.`,action:{label:'Show me the Knot',run:async()=>{await api.companionControl?.('tour');}}},
  {view:'history',rail:'companion',title:'Every session is kept',body:'Transcripts from the Companion land here, searchable, with the briefing pack that was live at the time. Any session can be uploaded into your Jarvis vault as a note, and you see the exact markdown before it is written.'},
  {view:'settings',rail:'settings',title:'Settings is where the wiring lives',body:'Your two AI keys, email and calendar connections, Companion options, and your school\'s GPA scale all live here. The next three steps cover the ones you actually have to do.'},
  {view:'settings',rail:'settings',title:'Key 1 of 2: the AI behind the desktop app',body:'The J.A.R.V.I.S brain card on this page. Any provider works for syllabus reading, the Ask bar and chat: Claude Code if it is installed, otherwise Gemini, Groq, OpenRouter, Nvidia, Ollama or a custom endpoint. Paste that provider key in the card and pick its model from the provider own list. Keys are stored in settings.json on this device and never leave it except to call the provider.'},
  {view:'settings',rail:'settings',title:'Key 2 of 2: Gemini, for the Companion',body:'The Companion AI key card, right below the AI provider one. The floating Knot is a separate agent: it sees your screen and listens, so it runs on its own provider to stay fast and cheap. Paste a Google Gemini key there (the free tier at aistudio.google.com/apikey is enough) and the Knot starts answering with AI. Even without it, "What should I do?" answers from your semester on this machine. The Knot\'s own gear icon sets the same key if you prefer.'},
  {view:'settings',rail:'settings',title:'Fix your GPA scale',body:'Scroll to the GPA scale card, or click Data in the left column. Every school maps percentages to letters differently, so match that table to your syllabus or the registrar once. Semester setup and every GPA projection read from it, and J.A.R.V.I.S never guesses a missing row.'},
  {view:'companion',rail:'companion',title:'Driving the Companion',action:{label:'Show me the Knot',run:()=>{api.companionControl?.('tour');}},body:`On screen: click the Knot, then press "What should I do?" or type anything. ${MOD}+Enter asks from anywhere, even with no key set. ${MOD}+Shift+Space hides or shows it, ${MOD}+Shift+X stops listening and vanishes. It keeps running with the hotkeys live after you close this dashboard, and the ${IS_MAC?'menu bar':'tray'} icon brings the dashboard back. Turn off Companion on this pane removes it entirely.`},
  {view:'today',rail:null,title:'You are set',body:'That is the tour. Anything you import lands in a review table before it is saved, so nothing enters your semester without you seeing it. You can replay this walkthrough any time from Settings.',done:true},
];

let focusPicked=[];
let tourIndex=0;
let welcomeTimer=null;

let onboardStep = 'focus';
// Personal build: nothing is transmitted, so there is no telemetry switch to
// put in front of the operator. The first-run screen says what stays local
// instead of asking a question with one answer.
function statsNoticeHtml(){
  return `<p class="onboard-stats">Nothing leaves this machine. Your semester, your notes and your transcripts stay in a local database; the only network calls are the ones your own model provider sees.</p>`;
}
function bindStatsNotice(){}
// Personal build: this was the sign-in step. There is no account to create, so
// it is now the one thing a first run should say before anything else: where the
// data lives, and what the app will reach for over the network.
function renderAuthStep(){
  onboardStep='auth';
  $('.onboard-card').dataset.step='auth';
  $('#onboard-content').innerHTML=`<div class="section-kicker">First run</div><h2>Everything stays on this machine.</h2><p>Your syllabus, notes, tasks and transcripts live in a local database next to the app. There is no account and no plan to sign up for; the app talks to the model provider you chose and nothing else.</p>${statsNoticeHtml()}`;
  $('#onboard-dots').innerHTML='';
  $('#onboard-back').style.visibility='hidden';
  $('#onboard-next').textContent='Continue';
  $('#onboard-skip').textContent='Skip setup';
  setTimeout(()=>$('#onboard-next')?.focus(),350);
}
async function advanceFromAuthStep(){
  await api.setPreference('auth_prompted',true);
  state.data.preferences.auth_prompted=true;
  onboardStep='focus';
  knotMood('thinking',900);
  swapOnboardContent(renderFocusPicker);
}
function renderFocusPicker(){
  onboardStep='focus';
  $('.onboard-card').dataset.step='focus';
  // The notice rides on this screen only when it is the first one (no auth
  // step was shown and the install is not onboarded yet), never on replays.
  const firstScreen=!state.data.preferences.onboarded&&!state.data.preferences.auth_prompted;
  $('#onboard-content').innerHTML=`<div class="section-kicker">Before we start</div><h2>What are you carrying this semester?</h2><p>Pick everything that applies. J.A.R.V.I.S will shape the first week around it.</p><div class="choice-grid">${focusOptions.map(([label,detail],index)=>`<div class="choice-card${focusPicked.includes(label)?' active':''}" data-focus="${esc(label)}" style="--i:${index}"><strong>${esc(label)}</strong><span>${esc(detail)}</span></div>`).join('')}</div>${firstScreen?statsNoticeHtml():''}`;
  bindStatsNotice();
  $('#onboard-dots').innerHTML='';
  $('#onboard-back').style.visibility='hidden';
  $('#onboard-next').textContent=focusPicked.length?`Continue with ${focusPicked.length}`:'Continue';
  $('#onboard-skip').textContent='Skip';
}
$('#onboard-content').addEventListener('click',(event)=>{
  const card=event.target.closest('[data-focus]'); if(!card)return;
  const label=card.dataset.focus;
  focusPicked=focusPicked.includes(label)?focusPicked.filter((item)=>item!==label):[...focusPicked,label];
  card.classList.toggle('active',focusPicked.includes(label));
  const next=$('#onboard-next');
  next.textContent=focusPicked.length?`Continue with ${focusPicked.length}`:'Continue';
  next.classList.remove('bump');void next.offsetWidth;next.classList.add('bump');
  knotMood('listening',700);
});

function companionWelcome(){
  const ragFiles=(state.data.rag&&state.data.rag.files)||0;
  const open=(state.data.tasks||[]).filter((task)=>!task.done).length;
  const promises=focusPicked.map((label)=>focusPromise[label]).filter(Boolean).slice(0,3);
  const paragraphs=[
    'Hey. I am your Companion, and I run on your local Desktop RAG and whatever you confirm in here.',
    promises.length
      ? `You told me you want help with ${focusPicked.slice(0,3).join(', ').toLowerCase()}. ${promises.join('; ')}.`
      : 'Desktop RAG is indexing your local projects so I already know what you are working on.',
    `Right now I see ${ragFiles} indexed Desktop file${ragFiles===1?'':'s'} and ${open} open task${open===1?'':'s'}.`,
    'Quick lay of the land. Today shows your Desktop RAG pulse and next moves. Map visualizes your sources and tasks. Calendar is your month. Smart tasks breaks an outcome into steps. Under Knot you will find me on screen and your session history.',
    'By default I run in read-only Guide Mode, and double-Esc aborts any active run immediately.',
    'Ask me about your Desktop projects or create a smart task whenever you are ready.',
  ];
  return paragraphs;
}
function streamWelcome(){
  clearInterval(welcomeTimer);
  const paragraphs=companionWelcome();
  const answer=$('#ask-answer');
  answer.innerHTML='';
  answer.classList.remove('hidden');
  let index=0;
  setKnotSpeaking(true);
  const push=()=>{
    if(index>=paragraphs.length){clearInterval(welcomeTimer);welcomeTimer=null;setTimeout(()=>setKnotSpeaking(false),900);return;}
    const p=document.createElement('p');
    p.textContent=paragraphs[index];
    answer.appendChild(p);
    answer.scrollTop=answer.scrollHeight;
    index+=1;
  };
  push();
  welcomeTimer=setInterval(push,2600);
}

function positionCoach(step){
  const card=$('#coach-card');
  const spot=$('#coach-spot');
  const scrim=$('#coach-scrim');
  $$('.nav-item').forEach((item)=>item.classList.remove('coach-target'));
  if(!step.rail){
    card.classList.add('centered');card.style.top='';card.style.left='';
    spot.classList.remove('on');scrim.classList.remove('spotlit');
    return;
  }
  card.classList.remove('centered');
  const target=$(`.nav-item[data-view="${step.rail}"]`);
  if(!target)return;
  target.classList.add('coach-target');
  const rect=target.getBoundingClientRect();
  const top=Math.max(18,Math.min(rect.top-12,window.innerHeight-card.offsetHeight-24));
  card.style.top=`${top}px`;
  card.style.left='262px';
  // The spotlight is a box-shadow cutout that glides to the next rail item.
  Object.assign(spot.style,{top:`${rect.top-4}px`,left:`${rect.left-4}px`,width:`${rect.width+8}px`,height:`${rect.height+8}px`});
  spot.classList.add('on');scrim.classList.add('spotlit');
}
let coachPainted=false;
function renderCoach(){
  const card=$('#coach-card');
  if(coachPainted&&!reducedMotion){
    card.classList.add('swapping');
    setTimeout(()=>{paintCoach();card.classList.remove('swapping');},200);
  } else paintCoach();
  coachPainted=true;
}
function paintCoach(){
  const step=tourSteps[tourIndex];
  setView(step.view);
  $('#coach-step').textContent=step.done?'Done':`Step ${tourIndex+1} of ${tourSteps.length}`;
  $('#coach-title').textContent=step.title;
  $('#coach-body').textContent=step.body;
  const actions=$('#coach-actions');
  if(actions){
    actions.innerHTML='';
    if(step.action){
      const btn=document.createElement('button');
      btn.type='button';btn.className='coach-action';btn.textContent=step.action.label;
      btn.addEventListener('click',step.action.run);
      actions.appendChild(btn);
    }
  }
  $('#coach-dots').innerHTML=tourSteps.map((_,index)=>`<i class="${index===tourIndex?'active':''}"></i>`).join('');
  $('#coach-back').style.visibility=tourIndex?'visible':'hidden';
  $('#coach-next').textContent=step.done?'Finish':tourIndex===tourSteps.length-2?'Wrap up':'Next';
  positionCoach(step);
}
function beginCoach(){
  tourIndex=0;coachPainted=false;
  $('#coach-scrim').classList.remove('hidden');
  const card=$('#coach-card');card.classList.remove('hidden','closing');
  renderCoach();
  streamWelcome();
}
let finishing=false;
async function finishOnboard(){
  if(finishing)return;finishing=true;
  clearInterval(welcomeTimer); welcomeTimer=null;
  $$('.nav-item').forEach((item)=>item.classList.remove('coach-target'));
  $('#onboard-scrim').classList.add('hidden');
  const card=$('#coach-card');
  const spot=$('#coach-spot');
  spot.classList.remove('on');
  const scrim=$('#coach-scrim');scrim.classList.remove('spotlit');
  // The card folds into the Knot, which answers with one pulse.
  if(!card.classList.contains('hidden')&&!reducedMotion){
    card.classList.add('closing');scrim.style.opacity='0';
    await new Promise((r)=>setTimeout(r,420));
    scrim.style.opacity='';
  }
  scrim.classList.add('hidden');
  card.classList.add('hidden');card.classList.remove('closing');
  setKnotSpeaking(false);
  if(state.view!=='today')setView('today');
  pulseKnot();
  await api.setPreference('onboarded',true);
  finishing=false;
}
$('#onboard-next').addEventListener('click',async()=>{
  if(onboardStep==='auth'){advanceFromAuthStep();return;}
  knotMood('thinking');
  await api.setPreference('focus_areas',focusPicked);
  $('#onboard-scrim').classList.add('hidden');
  beginCoach();
});
$('#onboard-back').addEventListener('click',()=>swapOnboardContent(renderFocusPicker));
$('#onboard-skip').addEventListener('click',finishOnboard);
$('#coach-next').addEventListener('click',()=>{
  if(tourIndex>=tourSteps.length-1){finishOnboard();return;}
  tourIndex+=1; renderCoach();
});
$('#coach-back').addEventListener('click',()=>{tourIndex=Math.max(0,tourIndex-1);renderCoach();});
$('#coach-close').addEventListener('click',finishOnboard);
$('#replay-tour').addEventListener('click',()=>{focusPicked=state.data.preferences.focus_areas||[];onboardStep='focus';mountOnboardKnot();knotMood('ready');renderFocusPicker();$('#onboard-scrim').classList.remove('hidden');});
window.addEventListener('resize',()=>{if(!$('#coach-card').classList.contains('hidden'))positionCoach(tourSteps[tourIndex]);});

// Personal build: always the local-first notice, once per install.
async function needsAuthStep(){
  return !state.data.preferences.auth_prompted;
}
let onboardKnot=null;
function mountOnboardKnot(){
  const canvas=$('#onboard-knot');
  if(!onboardKnot&&canvas&&window.NusKnot3D){onboardKnot=NusKnot3D.mount(canvas,{ground:false,scale:.31});if(onboardKnot)$('.onboard-card').classList.add('has-knot');}
  return onboardKnot;
}
function knotMood(mood,revertMs){
  if(onboardKnot)onboardKnot.setState(mood);
  if(revertMs)setTimeout(()=>onboardKnot&&onboardKnot.setState('ready'),revertMs);
}
// Cross-fade the onboarding step instead of swapping the DOM under the cursor.
function swapOnboardContent(render){
  const el=$('#onboard-content');
  if(reducedMotion||!el.innerHTML){render();return;}
  el.classList.add('swap-out');
  setTimeout(()=>{
    render();
    el.classList.remove('swap-out');el.classList.add('swap-in');
    requestAnimationFrame(()=>requestAnimationFrame(()=>el.classList.remove('swap-in')));
  },220);
}
// First launch: the Knot forms alone, then the welcome settles in around it.
function openOnboarding(renderStep){
  const scrim=$('#onboard-scrim');
  mountOnboardKnot();
  scrim.classList.remove('hidden');
  if(reducedMotion){renderStep();knotMood('ready');return;}
  scrim.classList.add('booting');
  $('#onboard-content').innerHTML='';
  knotMood('thinking');
  let ended=false;
  const end=()=>{
    if(ended)return;ended=true;
    scrim.classList.remove('booting');
    knotMood('ready');
    renderStep();
    scrim.removeEventListener('click',end);
  };
  scrim.addEventListener('click',end);
  setTimeout(end,1700);
}
async function start(){
  await load();setView('today');
  document.body.classList.add('ready');
  if(!state.data.preferences.onboarded){
    focusPicked=state.data.preferences.focus_areas||[];
    const auth=await needsAuthStep();
    openOnboarding(()=>{if(auth)renderAuthStep();else renderFocusPicker();});
  }
}
start().catch((error)=>{console.error(error);showToast('J.A.R.V.I.S could not read the local semester.');});

function createPreviewApi(){
  const today=isoDay(),plus=(days)=>{const d=new Date();d.setDate(d.getDate()+days);return isoDay(d);};
  const data={courses:[{id:1,name:'Linear Algebra',code:'MATH 2418',credit_hours:4},{id:2,name:'Computer Science II',code:'COSC 1437',credit_hours:4}],assignments:[{id:1,course_id:1,title:'Matrix transformations set',due_date:plus(1),status:'pending'},{id:2,course_id:2,title:'Linked list lab',due_date:plus(3),status:'pending'}],tasks:[{id:1,title:'Study for linear algebra midterm',course_name:'Linear Algebra',due_date:plus(5),done:0,estimated_minutes:100,steps:[{id:1,title:'Collect the exact topics and materials',done:1,estimated_minutes:20},{id:2,title:'Run a quick diagnostic without notes',done:0,estimated_minutes:20},{id:3,title:'Review the weakest two topics',done:0,estimated_minutes:20},{id:4,title:'Complete a timed practice pass',done:0,estimated_minutes:20},{id:5,title:'Write the one-page final review sheet',done:0,estimated_minutes:20}]}],sources:[{id:1,title:'Fall 2026 calendar.ics',source_type:'calendar_file'}],integrations:[['calendar_file','Calendar file','connected','12 events imported locally.'],['google_calendar','Google Calendar','needs_credentials','OAuth client ID required before live sync can be enabled.'],['canvas','Canvas','needs_credentials','Requires your school Canvas domain and an approved OAuth client.'],['blackboard','Blackboard','needs_admin','Requires an Anthology app registration and campus approval.'],['chatgpt_export','ChatGPT history','ready','Import an exported JSON or HTML archive locally.'],['claude_export','Claude history','ready','Import exported JSON, HTML, Markdown, or text locally.'],['google_docs','Google Docs','ready','Import downloaded Docs as PDF, DOCX, Markdown, or text.'],['icloud_notes','iCloud Notes','ready','Import exported notes as HTML, Markdown, or text.']].map(([provider,label,status,detail])=>({provider,label,status,detail})),automations:[{id:1,name:'Weekly calculus review',trigger_type:'weekly',enabled:1,run_count:2}],repeated_signals:[{recurrence_key:'weekly review',occurrences:3,example_title:'Weekly chapter review'}],preferences:{onboarded:true,launch_at_login:false,automations_paused:false,storage_cap_mb:512,companion_transcript_retention_days:0},activity:[{id:2,action_type:'assistant_reschedule',summary:'Assignment 3 due date updated',detail:'Changed in memory and Calendar using your Linear Algebra syllabus context.',status:'done',created_at:new Date(Date.now()-1800000).toISOString()},{id:1,action_type:'assistant_draft',summary:'Professor absence email drafted',detail:'Used "Dr. Ibarra," your section number, and your usual professional tone.',status:'review',created_at:new Date(Date.now()-3600000).toISOString()}],ranked:[{id:1,title:'Matrix transformations set',due_date:plus(1),course_name:'Linear Algebra',days_left:1,reason:'Due tomorrow in Linear Algebra.'},{id:2,title:'Linked list lab',due_date:plus(3),course_name:'Computer Science II',days_left:3,reason:'Due in 3 days.'}],gpa:{overall:3.54,courses:[{course:'Linear Algebra',letter:'A-',known_weight:30,assumed_weight:70},{course:'Computer Science II',letter:'B+',known_weight:45,assumed_weight:55}]}};
  let desktopChoice='auto';
  const desktopLabels={'claude-code':'Claude Code',anthropic:'Anthropic API',gemini:'Google Gemini',openai:'OpenAI',groq:'Groq',openrouter:'OpenRouter',nvidia:'Nvidia',opencode:'opencode go',ollama:'Ollama (local)',custom:'Custom endpoint'};
  const desktopKeys={'claude-code':false,anthropic:false,gemini:true,openai:false,groq:false,openrouter:false,nvidia:false,opencode:false,ollama:false,custom:false};
  const desktopNeedsKey={'claude-code':false,anthropic:true,gemini:true,openai:true,groq:true,openrouter:true,nvidia:true,opencode:true,ollama:false,custom:false};
  const desktopModelsSaved={gemini:'gemini-3.6-flash'};
  const desktopStatus=async()=>{const resolved=desktopChoice==='auto'?'claude-code':desktopChoice;return {cli:true,apiKey:desktopKeys.anthropic||desktopKeys.gemini,encryptionAvailable:true,provider:resolved,providerChoice:desktopChoice,model:resolved==='claude-code'?'claude-sonnet-5':(desktopModelsSaved[resolved]||''),defaultModel:resolved==='claude-code'?'claude-sonnet-5':'provider default',configured:resolved!=='none'&&(!desktopNeedsKey[resolved]||Boolean(desktopKeys[resolved])),labels:desktopLabels,needsKey:desktopNeedsKey,keys:{...desktopKeys},desktopModels:{...desktopModelsSaved},baseUrl:desktopBaseUrlValue};};
  let desktopBaseUrlValue='';
  return {getState:async()=>data,updateTask:async()=>{},updateTaskStep:async()=>{},updateAssignment:async(id)=>{data.assignments=data.assignments.filter((a)=>a.id!==id);data.ranked=data.ranked.filter((r)=>r.id!==id);},addTask:async(task)=>{task.id=Date.now();task.course_name='General';task.done=0;task.steps=[1,2,3,4,5].map((id,index)=>({id:Date.now()+id,title:['Define what done looks like','Prepare the materials','Complete the first pass','Resolve the main blocker','Review and close'][index],done:0,estimated_minutes:12}));data.tasks.unshift(task);},setPreference:async(key,value)=>{data.preferences[key]=value;},importSource:async()=>({canceled:false,imported:4,fileName:'semester.ics'}),aiStatus:desktopStatus,aiSetKey:async(value,provider)=>{const target=provider||'anthropic';desktopKeys[target]=true;return {ok:true,provider:target};},aiClearKey:async(provider)=>{const target=provider||'anthropic';desktopKeys[target]=false;return {ok:true,provider:target};},aiSetProvider:async(provider)=>{desktopChoice=provider;return {ok:true,provider};},aiSetDesktopModel:async(payload)=>{const provider=payload&&payload.provider;if(provider){if(payload.model)desktopModelsSaved[provider]=payload.model;else delete desktopModelsSaved[provider];}return {ok:true,provider,model:payload&&payload.model};},aiSetBaseUrl:async(value)=>{desktopBaseUrlValue=String(value||'');return {ok:true,baseUrl:desktopBaseUrlValue};},settingsStatus:async()=>({path:'/home/local/.config/jarvis/settings.json',read:'ok',error:'',encrypted:true,preferences:14,secrets:2}),settingsExport:async()=>({ok:true,path:'/home/local/settings-export.json',encrypted:true}),settingsResetPreferences:async()=>({ok:true,cleared:3}),dataClearCompanionTranscripts:async()=>({messages:12,sessions:2}),dataDeleteAll:async()=>({canceled:true}),aiTest:async()=>({ok:true}),syllabusImport:async()=>({sourceId:1,fileName:'COSC 1437 Syllabus.pdf',data:{course:{name:'Computer Science II',code:'COSC 1437',credit_hours:4,term:'Fall 2026'},grade_weights:[{category:'Homework',weight_pct:20},{category:'Labs',weight_pct:20},{category:'Midterm',weight_pct:25},{category:'Final',weight_pct:35}],assignments:[{title:'Linked list lab',due_date:plus(6),category:'Labs'},{title:'Homework 1: recursion',due_date:plus(9),category:'Homework'},{title:'Midterm exam',due_date:plus(30),category:'Midterm'}]}}),syllabusExtract:async()=>({error:'source_missing'}),syllabusConfirm:async()=>({ok:true,courseId:3,assignments:3,weights:4}),authConfig:async()=>({supabase:false,googleCalendar:false,outlook:true}),outlookStatus:async()=>({configured:true,connected:true,email:'you@utdallas.edu'}),outlookInbox:async()=>({messages:[{subject:'Assignment 3 deadline moved to Friday',from_name:'Dr. Lina Ibarra',from_address:'ibarra@utdallas.edu',received_at:new Date(Date.now()-3600000).toISOString(),preview:'Canvas will update tonight. The new deadline is Friday at 11:59pm.',unread:true,important:false},{subject:'Fall internship fair registration opens',from_name:'UTD Career Center',from_address:'careers@utdallas.edu',received_at:new Date(Date.now()-7200000).toISOString(),preview:'Registration opens this week for the fall fair.',unread:false,important:false}]}),styleProfile:async()=>({ready:true,exemplars:38,formality:'balanced',avgSentenceWords:16}),listActivity:async()=>data.activity,assistantParse:async(text)=>{const isQ=/\?|what|how|when|should/i.test(text);return isQ?{proposal:{command:{intent:'question',question:text,summary_for_user:''},resolved:{},notes:[],needs_confirm:false}}:{proposal:{command:{intent:'add_task',title:text.slice(0,60),due_date:plus(1),summary_for_user:`Create task "${text.slice(0,40)}" due tomorrow.`,confidence:0.9},resolved:{},notes:[],needs_confirm:true}};},assistantExecute:async()=>({ok:true,message:'Done (preview).'}),authSession:async()=>({user:null,configured:false}),syncStatus:async()=>({configured:false,authenticated:false,enabled:false}),addAutomation:async(item)=>{data.automations.unshift({...item,id:Date.now(),enabled:1,run_count:0});},updateAutomation:async()=>{},bridgeStatus:async()=>({connected:true,updated_at:new Date().toISOString()}),storageStatus:async()=>({dbBytes:4823040,sourceBytes:2411520,capBytes:536870912,usedBytes:7234560}),saveState:async()=>({ok:true,kind:null,message:null,failedSince:null}),onSaveState:()=>{},sourceText:async()=>'Professor: Dr. Lina Ibarra, ibarra@utdallas.edu',
    companionStatus:async()=>({running:true,visible:true,capturing:false,stealth:false}),
    companionControl:async(action)=>({running:true,visible:action!=='hide',capturing:action==='capture-start',stealth:false}),
    aiListModels:async()=>({ok:true,models:[{id:'claude-sonnet-5',label:'Claude Sonnet 5'},{id:'claude-haiku-4-5',label:'Claude Haiku 4.5'},{id:'gemini-3.6-flash',label:'Gemini 3.6 Flash'}]}),
    companionAiStatus:async(provider)=>({provider:provider||'gemini',keys:{gemini:true},vision:true,customBaseUrl:'',model:'gemini-3.6-flash',models:{fast:'gemini-3.6-flash',smart:'gemini-3.6-pro'}}),
    companionAiSetKey:async()=>({ok:true,provider:'gemini'}), companionAiClearKey:async()=>({ok:true}),
    companionAiListModels:async()=>({ok:true,models:[{id:'gemini-3.6-flash',label:'Gemini 3.6 Flash'},{id:'gemini-3.6-pro',label:'Gemini 3.6 Pro'}]}),
    companionAiSetModel:async()=>({ok:true}),
    voiceStatus:async()=>({binary:true,model:true,available:true}),
    voiceSetup:async()=>({binary:true,model:true,available:true}),
    companionSessions:async()=>([{id:1,started_at:new Date(Date.now()-5400000).toISOString(),ended_at:new Date(Date.now()-3600000).toISOString(),pack:'demo-brief',title:'Pricing objection walkthrough',message_count:6,first_line:'Pricing objection walkthrough'}]),
    companionMessages:async()=>([{id:1,session_id:1,ts:new Date(Date.now()-5400000).toISOString(),channel:'them',text:'The seat pricing feels steep for a student org.',mode:null},{id:2,session_id:1,ts:new Date(Date.now()-5380000).toISOString(),channel:'you',text:'What is the counter on per-seat cost?',mode:'ask'},{id:3,session_id:1,ts:new Date(Date.now()-5375000).toISOString(),channel:'nus',text:'Anchor on outcome per member, not seat: the pack shows a 3x turnaround on sponsor replies.',mode:'ask'}]),
    companionSearch:async()=>([{session_id:1}]),
    companionVaultPreview:async()=>({fileName:'2026-08-18-pricing-objection-walkthrough.md',dir:'(your vault)\\notes\\companion',vaultOk:true,content:'---\ntitle: "Companion session: Pricing objection walkthrough"\ndate: 2026-08-18\ntags: [companion, transcript, meeting]\ncategory: note\n---\n\n(preview)'}),
    companionVaultWrite:async()=>({ok:true,path:'notes/companion/2026-08-18-pricing-objection-walkthrough.md'}),
    onCompanionState:()=>{},onCompanionMessage:()=>{}};
}
