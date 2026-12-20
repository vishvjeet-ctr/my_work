import { ctFetch, esc, fmtBytes, fmtMs, fmtTime, fmtUsd } from '../shared/api.js';
import { statusPill } from '../shared/components.js';
import { ControlTower3DScene } from '../shared/scene3d.js';

let active3dScene = null;

export function destroyOverview3D() {
  if (active3dScene) {
    active3dScene.destroy();
    active3dScene = null;
  }
}

export async function renderOverviewView(root, ctx) {
  const range = ctx.overviewRange || '24h';
  const data = await ctFetch(`/overview?range=${encodeURIComponent(range)}`);
  const k = data.kpis;

  root.innerHTML = `
    <div class="view-header">
      <div>
        <h2>Operational Overview</h2>
        <p class="muted">Real-time execution telemetry across agents, workflows, queues, storage, and expenditure.</p>
      </div>
      <div class="btn-group" role="group" aria-label="Time range">
        ${['1h', '24h', '7d', '30d']
          .map(
            (r) =>
              `<button type="button" class="btn btn-sm ${r === range ? 'active' : ''}" data-range="${r}">${r.toUpperCase()}</button>`
          )
          .join('')}
      </div>
    </div>

    <div class="kpi-grid depth-grid">
      <div class="kpi-card depth-card"><span class="kpi-label">Active Agents</span><strong class="kpi-val">${k.activeAgents} / ${k.configuredAgents}</strong></div>
      <div class="kpi-card depth-card"><span class="kpi-label">Running Workflows</span><strong class="kpi-val">${k.runningWorkflows}</strong></div>
      <div class="kpi-card depth-card"><span class="kpi-label">Running / Queued Jobs</span><strong class="kpi-val">${k.runningJobs} / ${k.queuedJobs}</strong></div>
      <div class="kpi-card depth-card"><span class="kpi-label">Completed Executions</span><strong class="kpi-val">${k.completedExecutions}</strong></div>
      <div class="kpi-card depth-card"><span class="kpi-label">Failed Executions</span><strong class="kpi-val ${k.failedExecutions > 0 ? 'text-err' : ''}">${k.failedExecutions}</strong></div>
      <div class="kpi-card depth-card"><span class="kpi-label">Success Rate</span><strong class="kpi-val">${k.successRate !== null ? k.successRate + '%' : 'Not reported'}</strong></div>
      <div class="kpi-card depth-card"><span class="kpi-label">Pending Approvals</span><strong class="kpi-val ${k.pendingApprovals > 0 ? 'text-warn' : ''}">${k.pendingApprovals}</strong></div>
      <div class="kpi-card depth-card"><span class="kpi-label">Today / Monthly Spend</span><strong class="kpi-val">${fmtUsd(k.todaySpendUsd)} / ${fmtUsd(k.monthlySpendUsd)}</strong></div>
      <div class="kpi-card depth-card"><span class="kpi-label">Cloud Storage Used</span><strong class="kpi-val">${fmtBytes(k.storageBytes)}</strong></div>
      <div class="kpi-card depth-card"><span class="kpi-label">Workers Online</span><strong class="kpi-val">${k.workersOnline} / ${k.workersTotal}</strong></div>
    </div>

    <section class="panel" id="ct-3d-stage"></section>

    <div class="split-2">
      <section class="panel">
        <div class="panel-head">
          <h3>Agent Activity</h3>
          <button type="button" class="btn btn-xs" data-nav="agents">Open Agent Fleet</button>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Agent</th><th>Provider / Model</th><th>State</th><th>Runs</th><th>Latency</th><th>Cost</th></tr></thead>
            <tbody>
              ${data.agentActivity
                .map(
                  (a) => `
                  <tr>
                    <td><button type="button" class="link-btn" data-nav-agent="${esc(a.agentId)}">${esc(a.name)}</button></td>
                    <td><code>${esc(a.provider)}</code> · <span class="muted">${esc(a.modelName)}</span></td>
                    <td>${statusPill(!a.enabled ? 'DISABLED' : a.paused ? 'PAUSED' : a.runningExecutions > 0 ? 'RUNNING' : 'IDLE')}</td>
                    <td>${a.totalExecutions}</td>
                    <td>${fmtMs(a.avgLatencyMs)}</td>
                    <td>${fmtUsd(a.actualCostUsd)}</td>
                  </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <h3>Recent Workflow Runs</h3>
          <button type="button" class="btn btn-xs" data-nav="live-execution">Live Monitor</button>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Run ID</th><th>Workflow</th><th>Stage</th><th>Status</th><th>Cost</th></tr></thead>
            <tbody>
              ${
                data.workflowActivity.length === 0
                  ? '<tr><td colspan="5" class="muted">No recorded runs in selected window.</td></tr>'
                  : data.workflowActivity
                      .slice(0, 12)
                      .map(
                        (r) => `
                        <tr>
                          <td><button type="button" class="link-btn mono" data-inspect-run="${esc(r.runId)}">${esc(r.runId)}</button></td>
                          <td>${esc(r.workflowName)}</td>
                          <td class="mono">${esc(r.currentStage || 'Not reported')}</td>
                          <td>${statusPill(r.status)}</td>
                          <td class="mono">${fmtUsd(r.actualCostUsd)}</td>
                        </tr>`
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>
      </section>
    </div>

    <div class="split-2">
      <section class="panel">
        <div class="panel-head">
          <h3>Provider Usage & Spend</h3>
          <button type="button" class="btn btn-xs" data-nav="analytics">Cost Center</button>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Provider</th><th>Requests</th><th>Input Units</th><th>Output Units</th><th>Cost</th></tr></thead>
            <tbody>
              ${
                data.providerUsage.length === 0
                  ? '<tr><td colspan="5" class="muted">No live provider usage logged in selected window.</td></tr>'
                  : data.providerUsage
                      .map(
                        (p) => `
                        <tr>
                          <td><code>${esc(p._id)}</code></td>
                          <td>${p.requests}</td>
                          <td>${p.inputUnits}</td>
                          <td>${p.outputUnits}</td>
                          <td class="mono">${fmtUsd(p.costUsd)}</td>
                        </tr>`
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <h3>Cloud Infrastructure & Recent Errors</h3>
          <button type="button" class="btn btn-xs" data-nav="errors">Error Center</button>
        </div>
        <div class="infra-row">
          <span>MongoDB: ${statusPill(data.infrastructure.mongodbConnected ? 'CONNECTED' : 'OFFLINE')}</span>
          <span>Redis: ${statusPill(data.infrastructure.redisConnected ? 'CONNECTED' : 'OFFLINE')}</span>
          <span>Storage: <code>${esc(data.infrastructure.storageProvider)}:${esc(data.infrastructure.bucket)}</code></span>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Time</th><th>Class</th><th>Message</th></tr></thead>
            <tbody>
              ${
                data.recentErrors.length === 0
                  ? '<tr><td colspan="3" class="muted">No errors recorded in this window.</td></tr>'
                  : data.recentErrors
                      .slice(0, 6)
                      .map(
                        (e) => `
                        <tr>
                          <td class="mono">${esc(fmtTime(e.timestamp))}</td>
                          <td>${statusPill(e.errorClassification || 'ERROR')}</td>
                          <td>${esc(e.errorMessage || e.outputSummary || 'Not reported')}</td>
                        </tr>`
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>
      </section>
    </div>
  `;

  root.querySelectorAll('[data-range]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ctx.overviewRange = btn.dataset.range;
      void ctx.refreshCurrentView();
    });
  });

  root.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => ctx.navigate(btn.dataset.nav));
  });

  root.querySelectorAll('[data-inspect-run]').forEach((btn) => {
    btn.addEventListener('click', () => ctx.openRunInspector(btn.dataset.inspectRun));
  });

  root.querySelectorAll('[data-nav-agent]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ctx.selectedAgentId = btn.dataset.navAgent;
      ctx.navigate('agents');
    });
  });

  destroyOverview3D();
  const stageEl = root.querySelector('#ct-3d-stage');
  if (stageEl) {
    active3dScene = new ControlTower3DScene(stageEl, {
      onSelectAgent: (agentId) => {
        ctx.selectedAgentId = agentId;
        ctx.navigate('agents');
      },
      onSelectRun: (runId) => ctx.openRunInspector(runId),
    });
    active3dScene.updateData(data.topology3d);
  }
}
