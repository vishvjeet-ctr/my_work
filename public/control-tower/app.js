import { ctFetch, esc, fmtTime, fmtUsd } from './shared/api.js';
import { confirmActionDialog, statusPill } from './shared/components.js';
import { ControlTowerSseClient } from './shared/sse.js';
import { VirtualOffice3DEngine } from './office/officeScene.js';
import { renderEmployeeInspector } from './office/inspectorPanel.js';
import {
  renderLiveExecutionView,
  renderRunInspectorView,
  renderWorkflowsView,
} from './views/operationsViews.js';
import {
  renderAnalyticsView,
  renderApprovalsView,
  renderAuditView,
  renderErrorsView,
  renderPlatformsView,
  renderSettingsView,
} from './views/governanceViews.js';

const ctx = {
  officeState: null,
  selectedAgentId: null,
  inspectedRunId: null,
  usageRange: '30d',
  runsFilterStatus: '',
  runsFilterQuery: '',
  approvalsStatusFilter: '',
  errorsClassFilter: '',
  liveEvents: [],
  activeGovTab: 'approvals',
  refreshOffice: () => loadOfficeState(),
  closeInspector: () => {
    ctx.selectedAgentId = null;
    const panel = document.getElementById('hq-inspector');
    if (panel) panel.hidden = true;
    engine?.selectAgentHighlight(null);
  },
  openRunInspector(runId) {
    this.inspectedRunId = runId;
    openGovernanceModal('run-inspector');
  },
  refreshCurrentView: () => renderGovTab(ctx.activeGovTab),
  refreshAll: async () => {
    await loadOfficeState();
    const dlg = document.getElementById('hq-gov-dialog');
    if (dlg?.open) await renderGovTab(ctx.activeGovTab);
  },
  triggerEmergencyStop: () => handleEmergencyStop(),
};

let engine = null;
let sse = null;
let refreshTimer = null;

function renderTopBar(state) {
  const m = state.topMetrics;
  const healthEl = document.getElementById('hq-sys-health');
  const activeEl = document.getElementById('hq-active-agents');
  const wfEl = document.getElementById('hq-running-wf');
  const failEl = document.getElementById('hq-failed-tasks');
  const appEl = document.getElementById('hq-pending-approvals');
  const spendEl = document.getElementById('hq-today-spend');
  const workerEl = document.getElementById('hq-workers-state');
  const pauseBtn = document.getElementById('hq-pause-all-btn');
  const estopBtn = document.getElementById('hq-estop-btn');
  const syncEl = document.getElementById('hq-last-sync');

  if (healthEl) healthEl.innerHTML = `HQ ${statusPill(m.systemHealth)}`;
  if (activeEl) activeEl.textContent = `Active: ${m.activeAgents}/${m.configuredAgents}`;
  if (wfEl) wfEl.textContent = `Workflows: ${m.runningWorkflows}`;
  if (failEl) failEl.textContent = `Failed: ${m.failedTasks}`;
  if (appEl) appEl.textContent = `Approvals: ${m.pendingApprovals}`;
  if (spendEl) spendEl.textContent = `Today: ${fmtUsd(m.todayActualSpendUsd)}`;
  if (workerEl) workerEl.textContent = `Workers: ${m.workersOnline}/${m.workersTotal}`;
  if (syncEl) syncEl.textContent = `Synced ${new Date(state.syncedAt).toLocaleTimeString()}`;

  if (pauseBtn) {
    pauseBtn.textContent = m.automationPaused ? 'Resume Workflows' : 'Pause Workflows';
  }
  if (estopBtn) {
    estopBtn.textContent = m.emergencyStop ? 'EMERGENCY STOPPED' : 'Emergency Stop';
    estopBtn.classList.toggle('estop-active', Boolean(m.emergencyStop));
  }
}

function renderLiveAgentsStrip(state) {
  const strip = document.getElementById('hq-live-strip');
  if (!strip || !state?.employees) return;

  const priorityOrder = {
    RUNNING: 0,
    THINKING: 1,
    RETRYING: 2,
    WAITING_FOR_APPROVAL: 3,
    WAITING: 4,
    FAILED: 5,
    COMPLETED: 6,
    PAUSED: 7,
    IDLE: 8,
  };

  const active = [...state.employees]
    .filter((e) => e.officeState !== 'IDLE')
    .sort((a, b) => (priorityOrder[a.officeState] ?? 9) - (priorityOrder[b.officeState] ?? 9));

  if (active.length === 0) {
    strip.innerHTML = `<span class="hq-live-pill"><strong>All ${state.employees.length} Agents Idle</strong><span class="hq-live-action">Ready for next production run</span></span>`;
    return;
  }

  strip.innerHTML = active
    .slice(0, 6)
    .map((e) => {
      const actionText =
        e.currentTask?.action ||
        e.latestError?.errorMessage ||
        e.latestEvent?.outputSummary ||
        e.role;
      return `
        <button type="button" class="hq-live-pill" data-strip-agent="${esc(e.agentId)}">
          ${statusPill(e.officeState)}
          <strong>${esc(e.name.replace(/\s+Agent$/, ''))}</strong>
          <span class="hq-live-action" title="${esc(actionText)}">${esc(actionText)}</span>
        </button>`;
    })
    .join('');

  strip.querySelectorAll('[data-strip-agent]').forEach((btn) => {
    btn.addEventListener('click', () => selectEmployee(btn.dataset.stripAgent, true));
  });
}

function populateSearchAndDeptMenus(state) {
  const searchSel = document.getElementById('hq-emp-search');
  if (searchSel) {
    const prev = searchSel.value;
    searchSel.innerHTML =
      `<option value="">Locate Employee...</option>` +
      state.employees
        .map(
          (e) =>
            `<option value="${esc(e.agentId)}">${esc(e.name)} (${esc(e.officeState)})</option>`
        )
        .join('');
    if (prev) searchSel.value = prev;
  }

  const deptSel = document.getElementById('hq-dept-control');
  if (deptSel) {
    deptSel.innerHTML =
      `<option value="">Dept Control...</option>` +
      state.departments
        .map(
          (d) =>
            `<option value="${esc(d.id)}:${d.enabled ? 'pause' : 'enable'}">${d.enabled ? 'Pause' : 'Enable'} ${esc(d.name)}</option>`
        )
        .join('');
  }
}

function renderActivityFeed(state) {
  const events = [...ctx.liveEvents, ...(state.recentEvents || [])]
    .filter((ev, i, arr) => arr.findIndex((x) => x.eventId === ev.eventId) === i)
    .slice(0, 30);

  const countEl = document.getElementById('hq-activity-count');
  const listEl = document.getElementById('hq-activity-list');
  if (countEl) countEl.textContent = String(events.length);
  if (!listEl) return;

  listEl.innerHTML =
    events.length === 0
      ? '<div class="muted">No telemetry events captured yet.</div>'
      : events
          .map(
            (ev) => `
          <button type="button" class="hq-event-item" data-ev-agent="${esc(ev.agentId || '')}" data-ev-run="${esc(ev.runId || '')}">
            <div class="hq-event-top">
              <strong>${esc(ev.agentId || 'system')}</strong>
              ${statusPill(ev.severity || 'INFO')}
            </div>
            <div class="mono">${esc(ev.eventType)} · ${esc(ev.runId || '')}</div>
            <div class="muted">${esc(String(ev.errorMessage || ev.outputSummary || '').slice(0, 68))}</div>
          </button>`
          )
          .join('');

  listEl.querySelectorAll('.hq-event-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const aid = btn.dataset.evAgent;
      if (aid) {
        selectEmployee(aid, true);
      } else if (btn.dataset.evRun) {
        ctx.openRunInspector(btn.dataset.evRun);
      }
    });
  });
}

function render2DFallback(state) {
  const grid = document.getElementById('hq-2d-grid');
  if (!grid || !state) return;
  grid.innerHTML = state.employees
    .map(
      (e) => `
      <button type="button" class="hq-2d-card" data-2d-agent="${esc(e.agentId)}">
        <div class="panel-head">
          <strong>${esc(e.name)}</strong>
          ${statusPill(e.officeState)}
        </div>
        <div class="muted">${esc(e.department.toUpperCase())} · ${esc(e.role)}</div>
        <div class="mono muted">${esc(e.provider)} / ${esc(e.modelName)}</div>
        <div>${esc(e.currentTask ? `Run: ${e.currentTask.runId}` : `Total Jobs: ${e.performance.totalJobs}`)}</div>
      </button>`
    )
    .join('');

  grid.querySelectorAll('[data-2d-agent]').forEach((btn) => {
    btn.addEventListener('click', () => selectEmployee(btn.dataset['2dAgent'], false));
  });
}

async function loadOfficeState() {
  try {
    const state = await ctFetch('/office/state');
    ctx.officeState = state;
    renderTopBar(state);
    renderLiveAgentsStrip(state);
    populateSearchAndDeptMenus(state);
    renderActivityFeed(state);
    render2DFallback(state);
    engine?.syncOfficeState(state);

    if (ctx.selectedAgentId) {
      const panel = document.getElementById('hq-inspector');
      if (panel && !panel.hidden) {
        await renderEmployeeInspector(panel, ctx.selectedAgentId, ctx, { silent: true });
      }
    }
  } catch (err) {
    if (err.authRequired) {
      showAuthDialog();
    }
  }
}

function selectEmployee(agentId, tightZoom = false) {
  ctx.selectedAgentId = agentId;
  engine?.focusAgent(agentId, tightZoom);
  const panel = document.getElementById('hq-inspector');
  if (panel) {
    void renderEmployeeInspector(panel, agentId, ctx);
  }
}

async function handleEmergencyStop() {
  const isStopped = Boolean(ctx.officeState?.topMetrics?.emergencyStop);
  if (isStopped) {
    const res = await confirmActionDialog({
      title: 'Clear Global Emergency Stop?',
      message: 'Workers and schedulers will be permitted to resume eligible workflows.',
      confirmLabel: 'Clear Emergency Stop',
    });
    if (!res.confirmed) return;
    await ctFetch('/emergency-stop/reset', { method: 'POST', body: JSON.stringify({ reason: 'Operator reset via 3D HQ' }) });
    await ctx.refreshAll();
    return;
  }

  const res = await confirmActionDialog({
    title: 'Activate Global Emergency Stop?',
    message:
      'Immediately pauses all workers, blocks queued jobs & scheduled triggers, and logs an immutable audit event. Ongoing external API requests cannot be rolled back mid-flight.',
    confirmLabel: 'ACTIVATE EMERGENCY STOP',
    danger: true,
    inputLabel: 'Reason',
    inputPlaceholder: 'e.g. Unexpected provider spend or failing video pipeline',
  });
  if (!res.confirmed) return;
  await ctFetch('/emergency-stop', {
    method: 'POST',
    body: JSON.stringify({ reason: res.inputValue || 'Emergency stop via 3D HQ' }),
  });
  await ctx.refreshAll();
}

async function openGovernanceModal(tabName = 'approvals') {
  const dlg = document.getElementById('hq-gov-dialog');
  if (!dlg) return;
  ctx.activeGovTab = tabName;
  if (!dlg.open) dlg.showModal();
  await renderGovTab(tabName);
}

async function renderGovTab(tabName) {
  ctx.activeGovTab = tabName;
  document.querySelectorAll('[data-gov-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.govTab === tabName);
  });
  const body = document.getElementById('hq-gov-body');
  if (!body) return;
  body.innerHTML = '<div class="muted">Loading real backend telemetry...</div>';

  switch (tabName) {
    case 'approvals':
      await renderApprovalsView(body, ctx);
      break;
    case 'live-execution':
      await renderLiveExecutionView(body, ctx);
      break;
    case 'run-inspector':
      await renderRunInspectorView(body, ctx);
      break;
    case 'platforms':
      await renderPlatformsView(body, ctx);
      break;
    case 'workflows':
      await renderWorkflowsView(body, ctx);
      break;
    case 'analytics':
      await renderAnalyticsView(body, ctx);
      break;
    case 'errors':
      await renderErrorsView(body, ctx);
      break;
    case 'audit':
      await renderAuditView(body);
      break;
    case 'settings':
      await renderSettingsView(body, ctx);
      break;
    default:
      await renderApprovalsView(body, ctx);
  }
}

function showAuthDialog() {
  const dlg = document.getElementById('ct-auth-dialog');
  if (dlg && !dlg.open) dlg.showModal();
}

function show2DFallback(reason) {
  const wrap3d = document.getElementById('hq-stage-wrap');
  const fallback = document.getElementById('hq-2d-fallback');
  if (wrap3d) wrap3d.hidden = true;
  if (fallback) {
    fallback.hidden = false;
    if (reason) {
      const h = fallback.querySelector('h2');
      if (h) h.textContent = `AI Agent HQ — Accessible 2D Roster (${reason})`;
    }
  }
}

function initOfficeApp() {
  const stageWrap = document.getElementById('hq-stage-wrap');
  engine = new VirtualOffice3DEngine(stageWrap, {
    onSelectAgent: (agentId) => selectEmployee(agentId, false),
    onDeselect: () => ctx.closeInspector(),
    onWebglUnavailable: (msg) => show2DFallback(msg),
  });

  // Top bar quick drawers
  document.querySelectorAll('[data-gov]').forEach((btn) => {
    btn.addEventListener('click', () => void openGovernanceModal(btn.dataset.gov));
  });
  document.getElementById('hq-console-btn')?.addEventListener('click', () => void openGovernanceModal('approvals'));
  document.querySelectorAll('[data-gov-tab]').forEach((btn) => {
    btn.addEventListener('click', () => void renderGovTab(btn.dataset.govTab));
  });

  document.getElementById('hq-estop-btn')?.addEventListener('click', () => void handleEmergencyStop());
  document.getElementById('hq-pause-all-btn')?.addEventListener('click', async () => {
    const isPaused = Boolean(ctx.officeState?.topMetrics?.automationPaused);
    await ctFetch(`/automation/${isPaused ? 'resume-all' : 'pause-all'}`, { method: 'POST', body: '{}' });
    await loadOfficeState();
  });

  // Camera & department navigation
  document.querySelectorAll('[data-cam]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.cam === 'fit') engine?.fitOffice();
      else {
        ctx.closeInspector();
        engine?.resetCamera();
      }
    });
  });

  document.querySelectorAll('[data-dept]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ctx.closeInspector();
      engine?.focusDepartment(btn.dataset.dept);
    });
  });

  document.querySelectorAll('[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-filter]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      engine?.setFilterMode(btn.dataset.filter);
    });
  });

  document.getElementById('hq-emp-search')?.addEventListener('change', (e) => {
    if (e.target.value) selectEmployee(e.target.value, true);
  });

  document.getElementById('hq-dept-control')?.addEventListener('change', async (e) => {
    const val = e.target.value;
    if (!val) return;
    const [deptId, op] = val.split(':');
    e.target.value = '';
    const confirm = await confirmActionDialog({
      title: `${op === 'pause' ? 'Pause' : 'Enable'} ${deptId} department?`,
      message: `All AI employees assigned to ${deptId} will be ${op === 'pause' ? 'paused' : 'resumed'} server-side.`,
      confirmLabel: op === 'pause' ? 'Pause Department' : 'Enable Department',
      danger: op === 'pause',
    });
    if (!confirm.confirmed) return;
    await ctFetch(`/departments/${encodeURIComponent(deptId)}/toggle`, {
      method: 'POST',
      body: JSON.stringify({ enabled: op !== 'pause' }),
    });
    await loadOfficeState();
  });

  document.getElementById('hq-quality-select')?.addEventListener('change', (e) => {
    engine?.setQuality(e.target.value);
  });

  document.getElementById('hq-2d-toggle-btn')?.addEventListener('click', () => {
    const fb = document.getElementById('hq-2d-fallback');
    const st = document.getElementById('hq-stage-wrap');
    const showing2D = fb && !fb.hidden;
    if (fb) fb.hidden = showing2D;
    if (st) st.hidden = !showing2D;
  });

  document.getElementById('hq-return-3d-btn')?.addEventListener('click', () => {
    const fb = document.getElementById('hq-2d-fallback');
    const st = document.getElementById('hq-stage-wrap');
    if (fb) fb.hidden = true;
    if (st) st.hidden = false;
  });

  document.getElementById('hq-fullscreen-btn')?.addEventListener('click', () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => undefined);
    } else {
      document.exitFullscreen?.().catch(() => undefined);
    }
  });

  const actToggle = document.getElementById('hq-activity-toggle');
  const actList = document.getElementById('hq-activity-list');
  actToggle?.addEventListener('click', () => {
    const nextHidden = !actList.hidden;
    actList.hidden = nextHidden;
    actToggle.setAttribute('aria-expanded', String(!nextHidden));
  });

  // Keyboard shortcuts (Escape returns to overview / closes inspector)
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !document.querySelector('dialog[open]')) {
      ctx.closeInspector();
      engine?.resetCamera();
    }
  });

  // Real-time SSE client
  sse = new ControlTowerSseClient({
    onStatusChange: (status) => {
      const el = document.getElementById('hq-sse-pill');
      if (el) el.innerHTML = `SSE ${statusPill(status === 'live' ? 'LIVE' : status.toUpperCase())}`;
    },
    onEvent: (evt) => {
      ctx.liveEvents.unshift(evt);
      if (ctx.liveEvents.length > 40) ctx.liveEvents.pop();
      if (ctx.officeState) renderActivityFeed(ctx.officeState);
      if (!refreshTimer) {
        refreshTimer = setTimeout(() => {
          refreshTimer = null;
          void ctx.refreshAll();
        }, 750);
      }
    },
  });

  document.getElementById('ct-auth-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const tokenInput = document.getElementById('ct-auth-token');
    const errEl = document.getElementById('ct-auth-error');
    try {
      const loginData = await ctFetch('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ token: tokenInput.value }),
      });
      document.getElementById('ct-auth-dialog')?.close();
      tokenInput.value = '';
      if (errEl) errEl.textContent = '';
      const idEl = document.getElementById('hq-admin-id');
      if (idEl) idEl.textContent = `Admin: ${loginData.actor || 'control-tower-admin'}`;
      sse.connect();
      await loadOfficeState();
    } catch (err) {
      if (errEl) errEl.textContent = err.message;
    }
  });

  void ctFetch('/auth/session').then((s) => {
    const idEl = document.getElementById('hq-admin-id');
    if (idEl) idEl.textContent = `Admin: ${s.actor}`;
    if (s.authRequired && !s.authenticated) {
      showAuthDialog();
      return;
    }
    sse.connect();
    void loadOfficeState();
  });

  setInterval(() => void loadOfficeState(), 15_000);
}

initOfficeApp();
