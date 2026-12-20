import { ctFetch, esc, fmtMs, fmtTime, fmtUsd } from '../shared/api.js';
import { confirmActionDialog, statusPill } from '../shared/components.js';

/**
 * Renders the contextual right-side Employee Inspector drawer for a selected 3D AI employee.
 */
export async function renderEmployeeInspector(panelEl, agentId, ctx, options = {}) {
  if (!panelEl) return;
  const silent = Boolean(options.silent);
  if (silent && panelEl.dataset.activeAgentId === agentId) {
    const activeEl = document.activeElement;
    if (activeEl && panelEl.contains(activeEl)) {
      return; // Do not steal focus while operator types in inspector inputs/search
    }
  }
  panelEl.hidden = false;
  if (!silent || panelEl.dataset.activeAgentId !== agentId) {
    panelEl.innerHTML = `<div class="inspector-loading">Loading telemetry for <code>${esc(agentId)}</code>...</div>`;
  }
  panelEl.dataset.activeAgentId = agentId;

  try {
    const [detail, empSummary] = [
      await ctFetch(`/agents/${encodeURIComponent(agentId)}/inspector`),
      ctx.officeState?.employees?.find((e) => e.agentId === agentId) || null,
    ];

    const a = detail.agent;
    const p = empSummary?.performance || {
      totalJobs: a.metrics.totalExecutions,
      successfulJobs: a.metrics.successfulExecutions,
      failedJobs: a.metrics.failedExecutions,
      qaPassRate: a.reliability.distinctMetrics.qaApprovedRate,
      userApprovalRate: a.reliability.distinctMetrics.userApprovedRate,
      avgLatencyMs: a.metrics.avgLatencyMs,
      p50LatencyMs: a.metrics.p50LatencyMs,
      p95LatencyMs: a.metrics.p95LatencyMs,
      retryRate: a.reliability.distinctMetrics.retryRate,
      sampleSize: a.reliability.sampleSize,
      confidence: a.reliability.confidence,
      reliabilityScore: a.reliability.score,
      methodology: a.reliability.methodology,
    };
    const u = empSummary?.usage || {
      inputTokens: a.metrics.inputUnits,
      outputTokens: a.metrics.outputUnits,
      apiRequests: a.metrics.apiRequests,
      imagesGenerated: 0,
      neuronsConsumed: 0,
      ttsUnits: 0,
      estimatedCostUsd: a.metrics.actualCostUsd,
      actualToolCostUsd: null,
      budgetLimitUsd: a.costLimitUsd,
      budgetRemainingUsd: Math.max(0, a.costLimitUsd - a.metrics.actualCostUsd),
    };
    const task = empSummary?.currentTask || null;
    const officeState = empSummary?.officeState || (!a.enabled || a.paused ? 'PAUSED' : 'IDLE');
    const latestTool = detail.toolCalls[0] || null;
    const latestEvent = detail.events[0] || null;

    panelEl.innerHTML = `
      <header class="insp-head">
        <div>
          <span class="insp-dept">${esc(detail.department.toUpperCase())} DEPARTMENT</span>
          <h2>${esc(a.name)}</h2>
          <code class="mono muted">${esc(a.agentId)}</code>
        </div>
        <div class="insp-head-right">
          ${statusPill(officeState)}
          <button type="button" class="btn btn-xs" id="insp-close-btn" aria-label="Close inspector">Close</button>
        </div>
      </header>

      <div class="insp-body">
        <!-- Controls Bar -->
        <section class="insp-card">
          <h3>Live Backend Controls</h3>
          <div class="btn-group">
            ${a.paused
              ? `<button type="button" class="btn btn-xs btn-primary" data-insp-act="resume">Resume Agent</button>`
              : `<button type="button" class="btn btn-xs" data-insp-act="pause">Pause Agent</button>`}
            ${a.enabled
              ? `<button type="button" class="btn btn-xs btn-danger" data-insp-act="disable">Disable</button>`
              : `<button type="button" class="btn btn-xs btn-primary" data-insp-act="enable">Enable</button>`}
            <button type="button" class="btn btn-xs btn-danger" data-insp-act="stop-task">Stop Active Task</button>
            <button type="button" class="btn btn-xs" data-insp-act="retry-failed">Retry Failed Stage</button>
          </div>
          <form id="insp-config-form" class="insp-form-grid">
            <label>Concurrency <input type="number" min="1" max="20" name="concurrency" value="${a.concurrency}" /></label>
            <label>Timeout (ms) <input type="number" min="5000" max="600000" step="1000" name="timeoutMs" value="${a.timeoutMs}" /></label>
            <label>Max Retries <input type="number" min="0" max="10" name="maxRetries" value="${a.maxRetries}" /></label>
            <label>Budget ($) <input type="number" min="0" max="100" step="0.1" name="costLimitUsd" value="${a.costLimitUsd}" /></label>
            <button type="submit" class="btn btn-xs btn-primary">Save Config</button>
          </form>
        </section>

        <!-- Identity -->
        <section class="insp-card">
          <h3>Identity & Assignment</h3>
          <p class="muted">${esc(a.description)}</p>
          <dl class="insp-kv">
            <div><dt>Role</dt><dd>${esc(a.role)}</dd></div>
            <div><dt>Platform</dt><dd><code>${esc(a.platform)}</code></dd></div>
            <div><dt>Provider / Model</dt><dd><code>${esc(a.provider)} / ${esc(a.modelName)}</code></dd></div>
            <div><dt>Workflow</dt><dd><code class="mono">${esc(a.workflowKey)}</code></dd></div>
            <div><dt>Queue</dt><dd><code class="mono">${esc(a.queueName)}</code></dd></div>
            <div><dt>Current Worker</dt><dd><code class="mono">${esc(empSummary?.currentWorkerId || 'Not reported')}</code></dd></div>
          </dl>
        </section>

        <!-- Current Work -->
        <section class="insp-card">
          <h3>Current Work</h3>
          ${
            !task
              ? `<p class="muted">No active task right now (${esc(officeState)}).</p>`
              : `
              <dl class="insp-kv">
                <div><dt>Run ID</dt><dd class="mono">${esc(task.runId)}</dd></div>
                <div><dt>Parent Workflow</dt><dd class="mono">${esc(task.parentRunId || task.workflowName)}</dd></div>
                <div><dt>Stage</dt><dd class="mono">${esc(task.stageId || 'Not reported')}</dd></div>
                <div><dt>Progress</dt><dd>${task.progressPct !== null ? task.progressPct + '%' : 'Not reported'}</dd></div>
                <div><dt>Started</dt><dd>${esc(fmtTime(task.startedAt))}</dd></div>
                <div><dt>Elapsed</dt><dd>${fmtMs(task.elapsedMs)}</dd></div>
              </dl>
              <p class="muted">${esc(task.action || '')}</p>`
          }
        </section>

        <!-- Real-time Operations -->
        <section class="insp-card">
          <h3>Real-Time Operations & Latest Tool Call</h3>
          ${
            !latestTool && !latestEvent
              ? '<p class="muted">No tool calls or events persisted for this agent yet.</p>'
              : `
              <dl class="insp-kv">
                <div><dt>Latest Event</dt><dd class="mono">${esc(latestEvent ? `${latestEvent.eventType} (${latestEvent.severity})` : 'Not reported')}</dd></div>
                <div><dt>Tool Call</dt><dd class="mono">${esc(latestTool ? `${latestTool.provider}/${latestTool.toolName}` : 'Not reported')}</dd></div>
                <div><dt>Request Duration</dt><dd>${latestTool ? fmtMs(latestTool.durationMs) : 'Not reported'}</dd></div>
                <div><dt>Retry Attempt</dt><dd>${latestTool?.retryAttempt ?? latestEvent?.retryAttempt ?? 0}</dd></div>
                <div><dt>Artifact</dt><dd class="mono">${esc(latestTool?.artifactKeys?.[0] || latestEvent?.b2ArtifactKey || 'None')}</dd></div>
              </dl>
              ${latestTool?.inputSummary ? `<div class="insp-snippet"><strong>In:</strong> ${esc(latestTool.inputSummary)}</div>` : ''}
              ${latestTool?.outputSummary ? `<div class="insp-snippet"><strong>Out:</strong> ${esc(latestTool.outputSummary)}</div>` : ''}
              ${detail.failures[0] ? `<div class="alert-box"><strong>Latest Error (${esc(detail.failures[0].errorClassification || 'ERROR')}):</strong> ${esc(detail.failures[0].errorMessage || 'Unknown')}<br/><small>${esc(detail.failures[0].recoverySuggestion || '')}</small></div>` : ''}
            `
          }
        </section>

        <!-- Performance -->
        <section class="insp-card">
          <h3>Performance & Reliability</h3>
          <dl class="insp-kv">
            <div><dt>Jobs (OK / Fail)</dt><dd>${p.totalJobs} (${p.successfulJobs} / ${p.failedJobs})</dd></div>
            <div><dt>QA Pass Rate</dt><dd>${p.qaPassRate !== null ? p.qaPassRate + '%' : 'Not reported'}</dd></div>
            <div><dt>User Approval Rate</dt><dd>${p.userApprovalRate !== null ? p.userApprovalRate + '%' : 'Not reported'}</dd></div>
            <div><dt>Avg / P50 / P95</dt><dd>${fmtMs(p.avgLatencyMs)} / ${fmtMs(p.p50LatencyMs)} / ${fmtMs(p.p95LatencyMs)}</dd></div>
            <div><dt>Retry Rate</dt><dd>${p.retryRate !== null ? p.retryRate + '%' : 'Not reported'}</dd></div>
            <div><dt>Reliability Score</dt><dd>${p.reliabilityScore !== null ? p.reliabilityScore + '%' : 'Insufficient data'} (n=${p.sampleSize}, ${esc(p.confidence)})</dd></div>
          </dl>
          <p class="muted methodology-note">${esc(p.methodology)}</p>
        </section>

        <!-- Cost & Usage -->
        <section class="insp-card">
          <h3>Cost & Resource Usage</h3>
          <dl class="insp-kv">
            <div><dt>Tokens / Units (In/Out)</dt><dd>${u.inputTokens} / ${u.outputTokens}</dd></div>
            <div><dt>API Requests</dt><dd>${u.apiRequests}</dd></div>
            <div><dt>Images / Neurons</dt><dd>${u.imagesGenerated} imgs / ${u.neuronsConsumed} neurons</dd></div>
            <div><dt>TTS Units</dt><dd>${u.ttsUnits}</dd></div>
            <div><dt>Estimated Spend</dt><dd class="mono">${fmtUsd(u.estimatedCostUsd)}</dd></div>
            <div><dt>Actual Tool Cost</dt><dd class="mono">${u.actualToolCostUsd !== null ? fmtUsd(u.actualToolCostUsd) : 'Unavailable'}</dd></div>
            <div><dt>Budget Remaining</dt><dd class="mono">${fmtUsd(u.budgetRemainingUsd)} / ${fmtUsd(u.budgetLimitUsd)}</dd></div>
          </dl>
        </section>

        <!-- Searchable History -->
        <section class="insp-card">
          <div class="panel-head">
            <h3>Execution Timeline & Tool History</h3>
            <input id="insp-log-search" class="input-sm" type="search" placeholder="Filter events & tool calls..." aria-label="Filter agent history" />
          </div>
          <div id="insp-history-list" class="trace-list">
            ${renderHistoryItems(detail.events, detail.toolCalls, '')}
          </div>
        </section>
      </div>
    `;

    panelEl.querySelector('#insp-close-btn')?.addEventListener('click', () => {
      ctx.closeInspector();
    });

    panelEl.querySelector('#insp-log-search')?.addEventListener('input', (e) => {
      const q = e.target.value.trim().toLowerCase();
      const box = panelEl.querySelector('#insp-history-list');
      if (box) box.innerHTML = renderHistoryItems(detail.events, detail.toolCalls, q);
    });

    panelEl.querySelectorAll('[data-insp-act]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const act = btn.dataset.inspAct;
        if (['disable', 'stop-task'].includes(act)) {
          const ok = await confirmActionDialog({
            title: `${act === 'disable' ? 'Disable' : 'Stop active tasks for'} ${a.name}?`,
            message:
              act === 'disable'
                ? 'This agent will stop claiming new jobs until re-enabled.'
                : 'Active runs assigned to this agent will be marked CANCELLED while keeping checkpoints.',
            confirmLabel: 'Confirm',
            danger: true,
          });
          if (!ok.confirmed) return;
        }
        await ctFetch(`/agents/${encodeURIComponent(agentId)}/${act}`, {
          method: 'POST',
          body: JSON.stringify({}),
        });
        await ctx.refreshOffice();
        await renderEmployeeInspector(panelEl, agentId, ctx);
      });
    });

    panelEl.querySelector('#insp-config-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      await ctFetch(`/agents/${encodeURIComponent(agentId)}/config`, {
        method: 'POST',
        body: JSON.stringify({
          concurrency: Number(fd.get('concurrency')),
          timeoutMs: Number(fd.get('timeoutMs')),
          maxRetries: Number(fd.get('maxRetries')),
          costLimitUsd: Number(fd.get('costLimitUsd')),
        }),
      });
      await ctx.refreshOffice();
      await renderEmployeeInspector(panelEl, agentId, ctx);
    });
  } catch (err) {
    panelEl.innerHTML = `<div class="insp-head"><h2>Inspector Error</h2><button type="button" class="btn btn-xs" id="insp-close-err">Close</button></div><div class="alert-box">${esc(err.message)}</div>`;
    panelEl.querySelector('#insp-close-err')?.addEventListener('click', () => ctx.closeInspector());
  }
}

function renderHistoryItems(events, toolCalls, q) {
  const combined = [
    ...events.map((ev) => ({
      kind: 'EVENT',
      ts: ev.timestamp,
      title: `${ev.eventType} (${ev.severity})`,
      sub: ev.errorMessage || ev.outputSummary || ev.runId,
      raw: ev,
    })),
    ...toolCalls.map((tc) => ({
      kind: 'TOOL',
      ts: tc.createdAt,
      title: `${tc.provider}/${tc.toolName} · ${tc.status}`,
      sub: tc.errorMessage || tc.outputSummary || tc.runId,
      raw: tc,
    })),
  ]
    .sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime())
    .filter((item) => !q || JSON.stringify(item).toLowerCase().includes(q))
    .slice(0, 40);

  if (!combined.length) return '<p class="muted">No matching history records.</p>';

  return combined
    .map(
      (item) => `
      <details class="trace-item">
        <summary>
          <span class="mono">${esc(fmtTime(item.ts))}</span>
          <span class="badge ${item.kind === 'TOOL' ? 'badge-info' : 'badge-neutral'}">${item.kind}</span>
          <strong>${esc(item.title)}</strong>
          <span class="muted">${esc(String(item.sub || '').slice(0, 60))}</span>
        </summary>
        <pre class="json-viewer">${esc(JSON.stringify(item.raw, null, 2))}</pre>
      </details>`
    )
    .join('');
}
