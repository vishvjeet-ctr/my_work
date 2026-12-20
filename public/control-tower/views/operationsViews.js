import { ctFetch, esc, fmtMs, fmtTime, fmtUsd } from '../shared/api.js';
import { confirmActionDialog, statusPill } from '../shared/components.js';

export async function renderLiveExecutionView(root, ctx) {
  const statusFilter = ctx.runsFilterStatus || '';
  const queryText = ctx.runsFilterQuery || '';
  const params = new URLSearchParams({ limit: '40' });
  if (statusFilter) params.set('status', statusFilter);
  if (queryText) params.set('q', queryText);

  const [runsData, eventsData] = await Promise.all([
    ctFetch(`/runs?${params.toString()}`),
    ctFetch('/events?limit=35'),
  ]);

  const allEvents = [...(ctx.liveEvents || []), ...(eventsData.events || [])]
    .filter((evt, idx, arr) => arr.findIndex((x) => x.eventId === evt.eventId) === idx)
    .slice(0, 40);

  root.innerHTML = `
    <div class="view-header">
      <div>
        <h2>Live Execution Monitor</h2>
        <p class="muted">Real checkpoint progress, agent hierarchy, and live SSE event stream across active & historical runs.</p>
      </div>
      <div class="filter-bar">
        <select id="live-status-filter" class="input-sm" aria-label="Filter runs by status">
          <option value="">All Statuses</option>
          ${['QUEUED', 'RUNNING', 'WAITING_FOR_APPROVAL', 'PAUSED', 'RETRYING', 'COMPLETED', 'FAILED', 'CANCELLED']
            .map((s) => `<option value="${s}" ${statusFilter === s ? 'selected' : ''}>${s}</option>`)
            .join('')}
        </select>
        <input id="live-search-input" class="input-sm" type="search" value="${esc(queryText)}" placeholder="Search Run ID or title..." aria-label="Search runs" />
        <button type="button" class="btn btn-sm" id="live-refresh-btn">Apply</button>
      </div>
    </div>

    <div class="runs-3d-grid depth-grid">
      ${
        runsData.runs.length === 0
          ? '<section class="panel"><p class="muted">No matching executions found.</p></section>'
          : runsData.runs
              .map(
                (r) => `
                <article class="panel depth-card run-card">
                  <div class="panel-head">
                    <div>
                      <button type="button" class="link-btn mono run-title-link" data-inspect-run="${esc(r.runId)}">${esc(r.runId)}</button>
                      <div class="muted">${esc(r.workflowName)} · ${esc(r.platform)}</div>
                    </div>
                    ${statusPill(r.status)}
                  </div>
                  <div class="run-meta-row">
                    <span>Stage: <code class="mono">${esc(r.currentStage || 'Not reported')}</code></span>
                    <span>Checkpoints: <b>${r.stageCounts.completed}</b>/${Math.max(r.stageCounts.total, r.totalStages || 1)} (${r.progressPct}%)</span>
                    <span>Cost: <code>${fmtUsd(r.actualCostUsd)}</code></span>
                    <span>Started: <span>${esc(fmtTime(r.startedAt))}</span></span>
                  </div>
                  <div class="progress-track" aria-label="Run progress ${r.progressPct}%">
                    <div class="progress-fill" style="width:${r.progressPct}%"></div>
                  </div>
                  <p class="run-action-line">${esc(r.currentAction || 'No active action description')}</p>
                  <div class="btn-group">
                    <button type="button" class="btn btn-xs" data-inspect-run="${esc(r.runId)}">Inspect Trace</button>
                    ${r.status === 'PAUSED'
                      ? `<button type="button" class="btn btn-xs" data-run-act="resume" data-run-id="${esc(r.runId)}">Resume</button>`
                      : r.status === 'RUNNING' || r.status === 'QUEUED'
                        ? `<button type="button" class="btn btn-xs" data-run-act="pause" data-run-id="${esc(r.runId)}">Pause</button>`
                        : ''}
                    ${['FAILED', 'RETRYING', 'DEAD_LETTER'].includes(r.status)
                      ? `<button type="button" class="btn btn-xs" data-run-act="retry" data-run-id="${esc(r.runId)}">Retry Failed Stages</button>`
                      : ''}
                    ${!['COMPLETED', 'CANCELLED'].includes(r.status)
                      ? `<button type="button" class="btn btn-xs btn-danger" data-run-act="cancel" data-run-id="${esc(r.runId)}">Cancel</button>`
                      : ''}
                  </div>
                </article>`
              )
              .join('')
      }
    </div>

    <section class="panel">
      <div class="panel-head">
        <h3>Live Telemetry Stream (SSE + MongoDB)</h3>
        <span class="muted">${allEvents.length} recent events</span>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>Time</th><th>Severity</th><th>Event</th><th>Run ID</th><th>Agent</th><th>Summary</th></tr></thead>
          <tbody>
            ${
              allEvents.length === 0
                ? '<tr><td colspan="6" class="muted">No telemetry events captured yet.</td></tr>'
                : allEvents
                    .map(
                      (ev) => `
                      <tr>
                        <td class="mono">${esc(fmtTime(ev.timestamp))}</td>
                        <td>${statusPill(ev.severity)}</td>
                        <td class="mono">${esc(ev.eventType)}</td>
                        <td><button type="button" class="link-btn mono" data-inspect-run="${esc(ev.runId)}">${esc(ev.runId)}</button></td>
                        <td class="mono">${esc(ev.agentId || 'system')}</td>
                        <td>${esc(ev.errorMessage || ev.outputSummary || 'Not reported')}</td>
                      </tr>`
                    )
                    .join('')
            }
          </tbody>
        </table>
      </div>
    </section>
  `;

  root.querySelector('#live-refresh-btn')?.addEventListener('click', () => {
    ctx.runsFilterStatus = root.querySelector('#live-status-filter').value;
    ctx.runsFilterQuery = root.querySelector('#live-search-input').value.trim();
    void ctx.refreshCurrentView();
  });

  root.querySelectorAll('[data-inspect-run]').forEach((btn) => {
    btn.addEventListener('click', () => ctx.openRunInspector(btn.dataset.inspectRun));
  });

  root.querySelectorAll('[data-run-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const runId = btn.dataset.runId;
      const act = btn.dataset.runAct;
      if (act === 'cancel') {
        const res = await confirmActionDialog({
          title: `Cancel Run ${runId}?`,
          message: 'Cancelling stops remaining stage claims while preserving completed checkpoints.',
          confirmLabel: 'Cancel Run',
          danger: true,
        });
        if (!res.confirmed) return;
      }
      await ctFetch(`/runs/${encodeURIComponent(runId)}/${act}`, { method: 'POST', body: JSON.stringify({}) });
      await ctx.refreshCurrentView();
    });
  });
}

export async function renderAgentsView(root, ctx) {
  const data = await ctFetch('/agents?days=30');
  const agents = data.agents || [];
  const selectedId = ctx.selectedAgentId || agents[0]?.agentId;
  const selected = agents.find((a) => a.agentId === selectedId) || agents[0];

  root.innerHTML = `
    <div class="view-header">
      <div>
        <h2>Agent Fleet</h2>
        <p class="muted">Server-enforced agent controls, latency percentiles, and distinct API vs QA vs Human approval reliability scores.</p>
      </div>
    </div>

    <div class="split-master-detail">
      <section class="panel">
        <h3>Registered Agents (${agents.length})</h3>
        <div class="agent-list">
          ${agents
            .map(
              (a) => `
              <button type="button" class="agent-row-btn ${a.agentId === selected?.agentId ? 'active' : ''}" data-select-agent="${esc(a.agentId)}">
                <div>
                  <strong>${esc(a.name)}</strong>
                  <div class="muted mono">${esc(a.provider)} · ${esc(a.modelName)}</div>
                </div>
                ${statusPill(!a.enabled ? 'DISABLED' : a.paused ? 'PAUSED' : 'ONLINE')}
              </button>`
            )
            .join('')}
        </div>
      </section>

      <section class="panel">
        ${
          !selected
            ? '<p class="muted">No agents registered.</p>'
            : `
            <div class="panel-head">
              <div>
                <h3>${esc(selected.name)}</h3>
                <p class="muted">${esc(selected.description)}</p>
              </div>
              <div class="btn-group">
                ${selected.paused
                  ? `<button type="button" class="btn btn-sm" data-agent-act="resume" data-agent-id="${esc(selected.agentId)}">Resume</button>`
                  : `<button type="button" class="btn btn-sm" data-agent-act="pause" data-agent-id="${esc(selected.agentId)}">Pause</button>`}
                ${selected.enabled
                  ? `<button type="button" class="btn btn-sm btn-danger" data-agent-act="disable" data-agent-id="${esc(selected.agentId)}">Disable</button>`
                  : `<button type="button" class="btn btn-sm btn-primary" data-agent-act="enable" data-agent-id="${esc(selected.agentId)}">Enable</button>`}
              </div>
            </div>

            <div class="kpi-grid">
              <div class="kpi-card"><span class="kpi-label">Reliability Score</span><strong class="kpi-val">${selected.reliability.score !== null ? selected.reliability.score + '%' : 'Insufficient data'}</strong><small class="muted">Sample: ${selected.reliability.sampleSize} (${esc(selected.reliability.confidence)})</small></div>
              <div class="kpi-card"><span class="kpi-label">Executions (OK/Fail)</span><strong class="kpi-val">${selected.metrics.totalExecutions} (${selected.metrics.successfulExecutions}/${selected.metrics.failedExecutions})</strong></div>
              <div class="kpi-card"><span class="kpi-label">Latency (Avg / P50 / P95)</span><strong class="kpi-val">${fmtMs(selected.metrics.avgLatencyMs)} / ${fmtMs(selected.metrics.p50LatencyMs)} / ${fmtMs(selected.metrics.p95LatencyMs)}</strong></div>
              <div class="kpi-card"><span class="kpi-label">Actual API Cost</span><strong class="kpi-val">${fmtUsd(selected.metrics.actualCostUsd)}</strong></div>
            </div>

            <div class="subgrid-metrics">
              <div><span class="muted">API Request Success:</span> <strong>${selected.reliability.distinctMetrics.apiRequestSuccessRate !== null ? selected.reliability.distinctMetrics.apiRequestSuccessRate + '%' : 'Not reported'}</strong></div>
              <div><span class="muted">Workflow Completion:</span> <strong>${selected.reliability.distinctMetrics.workflowStageCompletionRate !== null ? selected.reliability.distinctMetrics.workflowStageCompletionRate + '%' : 'Not reported'}</strong></div>
              <div><span class="muted">QA Approved Rate:</span> <strong>${selected.reliability.distinctMetrics.qaApprovedRate !== null ? selected.reliability.distinctMetrics.qaApprovedRate + '%' : 'Not reported'}</strong></div>
              <div><span class="muted">User Approval Rate:</span> <strong>${selected.reliability.distinctMetrics.userApprovedRate !== null ? selected.reliability.distinctMetrics.userApprovedRate + '%' : 'Not reported'}</strong></div>
              <div><span class="muted">Retry Rate:</span> <strong>${selected.reliability.distinctMetrics.retryRate !== null ? selected.reliability.distinctMetrics.retryRate + '%' : 'Not reported'}</strong></div>
              <div><span class="muted">Queue:</span> <code class="mono">${esc(selected.queueName)}</code></div>
            </div>
            <p class="muted methodology-note">${esc(selected.reliability.methodology)}</p>

            <h4>Server-Side Runtime Policy (Config v${selected.configVersion})</h4>
            <form id="agent-config-form" class="config-form">
              <label>Concurrency <input type="number" min="1" max="20" name="concurrency" value="${selected.concurrency}" /></label>
              <label>Timeout (ms) <input type="number" min="5000" max="600000" step="1000" name="timeoutMs" value="${selected.timeoutMs}" /></label>
              <label>Max Retries <input type="number" min="0" max="10" name="maxRetries" value="${selected.maxRetries}" /></label>
              <label>Cost Limit ($) <input type="number" min="0" max="100" step="0.05" name="costLimitUsd" value="${selected.costLimitUsd}" /></label>
              <button type="submit" class="btn btn-primary btn-sm">Save Policy</button>
            </form>
            ${selected.metrics.lastError ? `<div class="alert-box"><strong>Latest Error:</strong> ${esc(selected.metrics.lastError)}</div>` : ''}
          `
        }
      </section>
    </div>
  `;

  root.querySelectorAll('[data-select-agent]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ctx.selectedAgentId = btn.dataset.selectAgent;
      void ctx.refreshCurrentView();
    });
  });

  root.querySelectorAll('[data-agent-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.agentId;
      const act = btn.dataset.agentAct;
      if (act === 'disable') {
        const res = await confirmActionDialog({
          title: `Disable ${id}?`,
          message: 'Disabled agents cannot claim queued BullMQ stages until re-enabled.',
          confirmLabel: 'Disable Agent',
          danger: true,
        });
        if (!res.confirmed) return;
      }
      await ctFetch(`/agents/${encodeURIComponent(id)}/${act}`, { method: 'POST', body: JSON.stringify({}) });
      await ctx.refreshCurrentView();
    });
  });

  root.querySelector('#agent-config-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await ctFetch(`/agents/${encodeURIComponent(selected.agentId)}/config`, {
      method: 'POST',
      body: JSON.stringify({
        concurrency: Number(fd.get('concurrency')),
        timeoutMs: Number(fd.get('timeoutMs')),
        maxRetries: Number(fd.get('maxRetries')),
        costLimitUsd: Number(fd.get('costLimitUsd')),
      }),
    });
    await ctx.refreshCurrentView();
  });
}

export async function renderWorkflowsView(root, ctx) {
  const data = await ctFetch('/workflows');
  const workflows = data.workflows || [];

  root.innerHTML = `
    <div class="view-header">
      <div>
        <h2>Workflow Builder & DAG Inspector</h2>
        <p class="muted">Real multi-agent stage graphs, trigger policies, approval gates, and validated workflow definitions.</p>
      </div>
    </div>

    ${workflows
      .map(
        (wf) => `
        <section class="panel depth-card">
          <div class="panel-head">
            <div>
              <h3>${esc(wf.name)}</h3>
              <p class="muted">${esc(wf.description)}</p>
            </div>
            <div class="btn-group">
              ${statusPill(wf.active ? 'ENABLED' : 'DISABLED')}
              <button type="button" class="btn btn-sm" data-wf-toggle="${esc(wf.key)}" data-wf-next="${!wf.active}">
                ${wf.active ? 'Disable Workflow' : 'Enable Workflow'}
              </button>
            </div>
          </div>
          <div class="run-meta-row">
            <span>Platform: <code>${esc(wf.platform)}</code></span>
            <span>Schedule: <code class="mono">${esc(wf.schedule)} (${esc(wf.timezone)})</code></span>
            <span>Budget Cap: <code>${fmtUsd(wf.budgetLimitUsd)}</code></span>
            <span>Approval Gate: <strong>${wf.approvalRequired ? 'Mandatory Human Gate' : 'None'}</strong></span>
          </div>
          <div class="dag-strip" role="list" aria-label="Workflow dependency stages">
            ${wf.nodes
              .map(
                (n, i) => `
                <div class="dag-node" role="listitem">
                  <span class="dag-step">${i + 1}</span>
                  <strong>${esc(n.label)}</strong>
                  <code class="muted">${esc(n.agentId)}</code>
                </div>
                ${i < wf.nodes.length - 1 ? '<span class="dag-arrow" aria-hidden="true">→</span>' : ''}
              `
              )
              .join('')}
          </div>
        </section>`
      )
      .join('')}
  `;

  root.querySelectorAll('[data-wf-toggle]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const key = btn.dataset.wfToggle;
      const active = btn.dataset.wfNext === 'true';
      await ctFetch(`/workflows/${encodeURIComponent(key)}/toggle`, {
        method: 'POST',
        body: JSON.stringify({ active }),
      });
      await ctx.refreshCurrentView();
    });
  });
}

export async function renderRunInspectorView(root, ctx) {
  const runsResp = await ctFetch('/runs?limit=25');
  const runs = runsResp.runs || [];
  const runId = ctx.inspectedRunId || runs[0]?.runId;

  if (!runId) {
    root.innerHTML = `<div class="view-header"><h2>Run Inspector</h2></div><section class="panel"><p class="muted">No runs recorded yet.</p></section>`;
    return;
  }

  const trace = await ctFetch(`/runs/${encodeURIComponent(runId)}/trace`);
  const r = trace.run;

  root.innerHTML = `
    <div class="view-header">
      <div>
        <h2>Run Inspector: <code class="mono">${esc(r.runId)}</code></h2>
        <p class="muted">${esc(r.workflowName)} · Redacted execution trace, tool calls, checkpoints, and episode artifacts.</p>
      </div>
      <div class="btn-group">
        <select id="inspector-run-select" class="input-sm" aria-label="Select run to inspect">
          ${runs.map((item) => `<option value="${esc(item.runId)}" ${item.runId === runId ? 'selected' : ''}>${esc(item.runId)} (${esc(item.status)})</option>`).join('')}
        </select>
        <a class="btn btn-sm" href="/api/control-tower/runs/${encodeURIComponent(runId)}/export">Export Trace JSON</a>
      </div>
    </div>

    <div class="kpi-grid">
      <div class="kpi-card"><span class="kpi-label">Status</span><div>${statusPill(r.status)}</div></div>
      <div class="kpi-card"><span class="kpi-label">Current Stage</span><strong class="kpi-val mono">${esc(r.currentStage || 'Not reported')}</strong></div>
      <div class="kpi-card"><span class="kpi-label">Checkpoints</span><strong class="kpi-val">${trace.stageCheckpoints.length}</strong></div>
      <div class="kpi-card"><span class="kpi-label">Tool Calls</span><strong class="kpi-val">${trace.toolCalls.length}</strong></div>
      <div class="kpi-card"><span class="kpi-label">Actual Spend</span><strong class="kpi-val">${fmtUsd(r.actualCostUsd)}</strong></div>
    </div>

    ${
      trace.childEpisodes.length > 0
        ? `
      <section class="panel">
        <h3>Series Episodes (5-Episode Output Matrix)</h3>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Ep</th><th>Title</th><th>Version</th><th>Production</th><th>Approval</th><th>YouTube</th><th>B2 Preview Key</th></tr></thead>
            <tbody>
              ${trace.childEpisodes
                .map(
                  (ep) => `
                  <tr>
                    <td>#${ep.episodeNumber}</td>
                    <td>${esc(ep.title)}</td>
                    <td class="mono">v${ep.renderVersion}</td>
                    <td>${statusPill(ep.productionStatus)}</td>
                    <td>${statusPill(ep.approvalStatus)}</td>
                    <td>${statusPill(ep.youtubeUploadStatus)}</td>
                    <td class="mono">${esc(ep.finalVideo?.previewKey || 'Not uploaded')}</td>
                  </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </section>`
        : ''
    }

    <section class="panel">
      <h3>Stage Checkpoints</h3>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>Stage</th><th>Agent</th><th>Work Unit</th><th>Status</th><th>Attempts</th><th>Duration</th><th>Worker</th><th>Error</th></tr></thead>
          <tbody>
            ${
              trace.stageCheckpoints.length === 0
                ? '<tr><td colspan="8" class="muted">No stage checkpoints persisted for this run.</td></tr>'
                : trace.stageCheckpoints
                    .map((s) => {
                      const dur = s.startedAt && s.completedAt ? new Date(s.completedAt) - new Date(s.startedAt) : null;
                      return `
                      <tr>
                        <td class="mono">${esc(s.stageName)}</td>
                        <td class="mono">${esc(s.agentId)}</td>
                        <td class="mono">${esc(s.workUnitKey)}</td>
                        <td>${statusPill(s.status)}</td>
                        <td>${s.attempt}/${s.maxAttempts}</td>
                        <td>${fmtMs(dur)}</td>
                        <td class="mono">${esc(s.workerId || 'Not reported')}</td>
                        <td class="text-err">${esc(s.lastError || '')}</td>
                      </tr>`;
                    })
                    .join('')
            }
          </tbody>
        </table>
      </div>
    </section>

    <section class="panel">
      <h3>Sanitized Events & Tool Calls (${trace.events.length} events, ${trace.toolCalls.length} tool calls)</h3>
      <div class="trace-list">
        ${
          trace.events.length === 0 && trace.legacyEvents.length === 0
            ? '<p class="muted">No event trace entries recorded for this run yet.</p>'
            : [...trace.events, ...trace.legacyEvents]
                .slice(0, 80)
                .map(
                  (ev) => `
                  <details class="trace-item">
                    <summary>
                      <span class="mono">${esc(fmtTime(ev.timestamp || ev.createdAt))}</span>
                      ${statusPill(ev.severity || ev.eventType)}
                      <strong class="mono">${esc(ev.eventType)}</strong>
                      <span>${esc(ev.outputSummary || ev.stageName || '')}</span>
                    </summary>
                    <pre class="json-viewer">${esc(JSON.stringify(ev, null, 2))}</pre>
                  </details>`
                )
                .join('')
        }
      </div>
    </section>
  `;

  root.querySelector('#inspector-run-select')?.addEventListener('change', (e) => {
    ctx.inspectedRunId = e.target.value;
    void ctx.refreshCurrentView();
  });
}
