import { ctFetch, esc, fmtTime, fmtUsd } from '../shared/api.js';
import { confirmActionDialog, statusPill } from '../shared/components.js';

export async function renderApprovalsView(root, ctx) {
  const filter = ctx.approvalsStatusFilter || '';
  const data = await ctFetch(filter ? `/approvals?status=${encodeURIComponent(filter)}` : '/approvals');
  const items = data.approvals || [];

  root.innerHTML = `
    <div class="view-header">
      <div>
        <h2>Central Approval Center</h2>
        <p class="muted">Unified human gate routing through backend atomic version checks, single-admin policy, and immutable audit trail.</p>
      </div>
      <div class="filter-bar">
        <select id="approval-status-filter" class="input-sm" aria-label="Filter approvals">
          <option value="">All Decisions</option>
          <option value="awaiting_approval" ${filter === 'awaiting_approval' ? 'selected' : ''}>Awaiting Approval</option>
          <option value="approved" ${filter === 'approved' ? 'selected' : ''}>Approved (Episodes/Series)</option>
          <option value="approved_ready_for_manual_publish" ${filter === 'approved_ready_for_manual_publish' ? 'selected' : ''}>Approved (Shorts)</option>
          <option value="rejected" ${filter === 'rejected' ? 'selected' : ''}>Rejected</option>
          <option value="regeneration_required" ${filter === 'regeneration_required' ? 'selected' : ''}>Regeneration Requested</option>
        </select>
      </div>
    </div>

    <div class="approvals-grid depth-grid">
      ${
        items.length === 0
          ? '<section class="panel"><p class="muted">No approval items match this filter.</p></section>'
          : items
              .map(
                (item) => `
                <article class="panel depth-card approval-card">
                  <div class="panel-head">
                    <div>
                      <span class="muted mono">${esc(item.platform.toUpperCase())} · ${esc(item.workflow)}</span>
                      <h3>${esc(item.title)}</h3>
                    </div>
                    ${statusPill(item.status)}
                  </div>
                  <div class="run-meta-row">
                    <span>Version: <code class="mono">v${item.version}</code></span>
                    <span>Target: <code>${esc(item.targetAccount)}</code></span>
                    <span>Cost Impact: <code>${fmtUsd(item.costImpactUsd)}</code></span>
                    <span>Updated: ${esc(fmtTime(item.updatedAt))}</span>
                  </div>
                  <p class="muted"><strong>Proposed Action:</strong> ${esc(item.proposedAction)} · <strong>Risk:</strong> ${esc(item.riskLevel)}</p>
                  ${item.previewUrl ? `<video class="approval-video" controls preload="metadata" src="${esc(item.previewUrl)}"></video>` : '<p class="muted">No signed B2 preview video attached yet.</p>'}
                  <div class="btn-group">
                    ${item.status === 'awaiting_approval'
                      ? `
                        <button type="button" class="btn btn-primary btn-sm" data-app-act="approve" data-type="${esc(item.targetType)}" data-id="${esc(item.id)}" data-ver="${item.version}">Approve</button>
                        <button type="button" class="btn btn-danger btn-sm" data-app-act="reject" data-type="${esc(item.targetType)}" data-id="${esc(item.id)}" data-ver="${item.version}">Reject</button>
                        <button type="button" class="btn btn-sm" data-app-act="regenerate" data-type="${esc(item.targetType)}" data-id="${esc(item.id)}" data-ver="${item.version}">Request Revision</button>
                      `
                      : ''}
                    ${item.targetType === 'legacy_video' && item.status === 'delivery_failed'
                      ? `<button type="button" class="btn btn-sm" data-retry-tg="${esc(item.id)}">Retry Telegram Delivery</button>`
                      : ''}
                  </div>
                </article>`
              )
              .join('')
      }
    </div>
  `;

  root.querySelector('#approval-status-filter')?.addEventListener('change', (e) => {
    ctx.approvalsStatusFilter = e.target.value;
    void ctx.refreshCurrentView();
  });

  root.querySelectorAll('[data-app-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.appAct;
      const targetType = btn.dataset.type;
      const id = btn.dataset.id;
      const version = Number(btn.dataset.ver);

      const dialogRes = await confirmActionDialog({
        title: `${action.toUpperCase()} ${targetType} ${id} (v${version})?`,
        message:
          action === 'approve'
            ? 'Confirm human approval. Version lock and single-admin audit checks will run atomically.'
            : action === 'reject'
              ? 'Rejecting blocks publishing for this version without affecting other episodes.'
              : 'Provide revision instructions for targeted regeneration.',
        confirmLabel: action === 'approve' ? 'Approve' : action === 'reject' ? 'Reject' : 'Request Regeneration',
        danger: action === 'reject',
        inputLabel: action === 'approve' ? null : action === 'reject' ? 'Rejection reason (optional)' : 'Revision instructions',
        inputPlaceholder: action === 'regenerate' ? 'Specify visual, script, or voice adjustment...' : 'Optional note',
      });
      if (!dialogRes.confirmed) return;

      await ctFetch(`/approvals/${encodeURIComponent(targetType)}/${encodeURIComponent(id)}/decision`, {
        method: 'POST',
        body: JSON.stringify({
          action,
          version,
          reason: action === 'reject' ? dialogRes.inputValue : undefined,
          instructions: action === 'regenerate' ? dialogRes.inputValue : undefined,
        }),
      });
      await ctx.refreshCurrentView();
    });
  });

  root.querySelectorAll('[data-retry-tg]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await ctFetch(`/approvals/${encodeURIComponent(btn.dataset.retryTg)}/retry-delivery`, { method: 'POST', body: '{}' });
      await ctx.refreshCurrentView();
    });
  });
}

export async function renderPlatformsView(root, ctx) {
  const data = await ctFetch('/platforms');
  const platforms = data.platforms || [];

  root.innerHTML = `
    <div class="view-header">
      <div>
        <h2>Platform Integrations</h2>
        <p class="muted">Real health checks for YouTube OAuth plus adapter interface declarations for LinkedIn, Instagram, and Email.</p>
      </div>
    </div>

    <div class="runs-3d-grid depth-grid">
      ${platforms
        .map(
          (p) => `
          <article class="panel depth-card">
            <div class="panel-head">
              <h3>${esc(p.displayName)}</h3>
              ${statusPill(p.status)}
            </div>
            <div class="subgrid-metrics">
              <div><span class="muted">Account:</span> <strong>${esc(p.accountIdentity || 'Not connected')}</strong></div>
              <div><span class="muted">Channel ID:</span> <code class="mono">${esc(p.channelId || 'Not reported')}</code></div>
              <div><span class="muted">Policy:</span> <strong>${esc(p.publishingPolicy)}</strong></div>
              <div><span class="muted">Rate Limits:</span> <span>${esc(p.rateLimits || 'Not reported')}</span></div>
            </div>
            <p class="muted"><strong>Capabilities:</strong> ${p.capabilities.map((c) => `<code>${esc(c)}</code>`).join(' ')}</p>
            <p class="muted"><strong>Required Scopes:</strong> ${p.requiredScopes.map((s) => `<code>${esc(s)}</code>`).join(' ')}</p>
            ${p.lastError ? `<div class="alert-box">${esc(p.lastError)}</div>` : ''}
            <div class="btn-group">
              <button type="button" class="btn btn-sm btn-primary" data-plat-verify="${esc(p.platformId)}">Run Live Check</button>
              <button type="button" class="btn btn-sm" data-plat-toggle="${esc(p.platformId)}" data-plat-next="${!p.enabled}">
                ${p.enabled ? 'Disable Platform' : 'Enable Platform'}
              </button>
            </div>
          </article>`
        )
        .join('')}
    </div>
  `;

  root.querySelectorAll('[data-plat-verify]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await ctFetch(`/platforms/${encodeURIComponent(btn.dataset.platVerify)}/verify`, { method: 'POST', body: '{}' });
      await ctx.refreshCurrentView();
    });
  });

  root.querySelectorAll('[data-plat-toggle]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await ctFetch(`/platforms/${encodeURIComponent(btn.dataset.platToggle)}/toggle`, {
        method: 'POST',
        body: JSON.stringify({ enabled: btn.dataset.platNext === 'true' }),
      });
      await ctx.refreshCurrentView();
    });
  });
}

export async function renderAnalyticsView(root, ctx) {
  const range = ctx.usageRange || '30d';
  const data = await ctFetch(`/usage?range=${encodeURIComponent(range)}`);

  root.innerHTML = `
    <div class="view-header">
      <div>
        <h2>Analytics & Cost Center</h2>
        <p class="muted">Real API request volume, Gemini tokens, Cloudflare image usage, and budget utilization.</p>
      </div>
      <div class="btn-group">
        ${['24h', '7d', '30d']
          .map((r) => `<button type="button" class="btn btn-sm ${r === range ? 'active' : ''}" data-usage-range="${r}">${r.toUpperCase()}</button>`)
          .join('')}
        <a class="btn btn-sm" href="/api/control-tower/usage?range=${encodeURIComponent(range)}&format=csv">Export CSV</a>
        <a class="btn btn-sm" href="/api/control-tower/usage?range=${encodeURIComponent(range)}">Export JSON</a>
      </div>
    </div>

    ${(data.warnings || []).map((w) => `<div class="alert-box">${esc(w)}</div>`).join('')}

    <div class="kpi-grid">
      <div class="kpi-card"><span class="kpi-label">Total Period Spend</span><strong class="kpi-val">${fmtUsd(data.totalCostUsd)}</strong></div>
      <div class="kpi-card"><span class="kpi-label">Global Budget Cap</span><strong class="kpi-val">${fmtUsd(data.globalBudgetUsd)}</strong></div>
      <div class="kpi-card"><span class="kpi-label">Budget Remaining</span><strong class="kpi-val">${fmtUsd(data.budgetRemainingUsd)}</strong></div>
      <div class="kpi-card"><span class="kpi-label">Logged API Calls</span><strong class="kpi-val">${data.entriesCount}</strong></div>
    </div>

    <div class="split-2">
      <section class="panel">
        <h3>By Provider</h3>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Provider</th><th>Requests</th><th>Input Units</th><th>Output Units</th><th>Spend</th></tr></thead>
            <tbody>
              ${Object.entries(data.byProvider || {}).length === 0
                ? '<tr><td colspan="5" class="muted">No non-mock provider usage recorded.</td></tr>'
                : Object.entries(data.byProvider)
                    .map(([k, v]) => `<tr><td><code>${esc(k)}</code></td><td>${v.requests}</td><td>${v.inputUnits}</td><td>${v.outputUnits}</td><td class="mono">${fmtUsd(v.costUsd)}</td></tr>`)
                    .join('')}
            </tbody>
          </table>
        </div>
      </section>

      <section class="panel">
        <h3>By Agent</h3>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Agent</th><th>Requests</th><th>Compute (ms)</th><th>Spend</th></tr></thead>
            <tbody>
              ${Object.entries(data.byAgent || {}).length === 0
                ? '<tr><td colspan="4" class="muted">No per-agent spend recorded.</td></tr>'
                : Object.entries(data.byAgent)
                    .map(([k, v]) => `<tr><td class="mono">${esc(k)}</td><td>${v.requests}</td><td>${v.computeTimeMs}</td><td class="mono">${fmtUsd(v.costUsd)}</td></tr>`)
                    .join('')}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  `;

  root.querySelectorAll('[data-usage-range]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ctx.usageRange = btn.dataset.usageRange;
      void ctx.refreshCurrentView();
    });
  });
}

export async function renderErrorsView(root, ctx) {
  const clsFilter = ctx.errorsClassFilter || '';
  const data = await ctFetch(clsFilter ? `/errors?classification=${encodeURIComponent(clsFilter)}` : '/errors');
  const classes = Object.keys(data.classificationSummary || {});

  root.innerHTML = `
    <div class="view-header">
      <div>
        <h2>Errors & Alert Center</h2>
        <p class="muted">Actionable failure taxonomy and recommended operator recovery steps.</p>
      </div>
      <div class="filter-bar">
        <select id="error-class-filter" class="input-sm" aria-label="Filter errors by classification">
          <option value="">All Error Classes</option>
          ${classes.map((c) => `<option value="${esc(c)}" ${clsFilter === c ? 'selected' : ''}>${esc(c)} (${data.classificationSummary[c]})</option>`).join('')}
        </select>
      </div>
    </div>

    <section class="panel">
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>Time</th><th>Severity</th><th>Classification</th><th>Run / Agent</th><th>Error & Recovery Action</th></tr></thead>
          <tbody>
            ${
              data.errors.length === 0
                ? '<tr><td colspan="5" class="muted">No warnings or errors recorded.</td></tr>'
                : data.errors
                    .map(
                      (e) => `
                      <tr>
                        <td class="mono">${esc(fmtTime(e.timestamp))}</td>
                        <td>${statusPill(e.severity)}</td>
                        <td class="mono">${esc(e.errorClassification || 'UNKNOWN_ERROR')}</td>
                        <td><button type="button" class="link-btn mono" data-inspect-run="${esc(e.runId)}">${esc(e.runId)}</button><div class="muted mono">${esc(e.agentId || 'system')}</div></td>
                        <td><div>${esc(e.errorMessage || e.outputSummary)}</div><small class="muted">Recovery: ${esc(e.recoverySuggestion || 'Inspect Run Trace')}</small></td>
                      </tr>`
                    )
                    .join('')
            }
          </tbody>
        </table>
      </div>
    </section>
  `;

  root.querySelector('#error-class-filter')?.addEventListener('change', (e) => {
    ctx.errorsClassFilter = e.target.value;
    void ctx.refreshCurrentView();
  });

  root.querySelectorAll('[data-inspect-run]').forEach((btn) => {
    btn.addEventListener('click', () => ctx.openRunInspector(btn.dataset.inspectRun));
  });
}

export async function renderAuditView(root) {
  const data = await ctFetch('/audit?limit=100');
  const audits = data.audits || [];

  root.innerHTML = `
    <div class="view-header">
      <div>
        <h2>Immutable Audit Logs</h2>
        <p class="muted">Append-only record of every agent, workflow, approval, platform, and emergency-stop control action.</p>
      </div>
    </div>

    <section class="panel">
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Target</th><th>Reason</th><th>State Diff</th></tr></thead>
          <tbody>
            ${
              audits.length === 0
                ? '<tr><td colspan="6" class="muted">No operator actions audited yet.</td></tr>'
                : audits
                    .map(
                      (a) => `
                      <tr>
                        <td class="mono">${esc(fmtTime(a.createdAt))}</td>
                        <td class="mono">${esc(a.actor)}</td>
                        <td><code>${esc(a.action)}</code></td>
                        <td class="mono">${esc(a.targetType)}:${esc(a.targetId)}</td>
                        <td>${esc(a.reason || '—')}</td>
                        <td><code class="mono">${esc(JSON.stringify(a.newState || {}))}</code></td>
                      </tr>`
                    )
                    .join('')
            }
          </tbody>
        </table>
      </div>
    </section>
  `;
}

export async function renderSettingsView(root, ctx) {
  const [settingsData, session] = await Promise.all([ctFetch('/settings'), ctFetch('/auth/session')]);
  const s = settingsData.settings;

  root.innerHTML = `
    <div class="view-header">
      <div>
        <h2>Control Tower Settings & Safety Policies</h2>
        <p class="muted">Configure global concurrency limits, budgets, emergency stop recovery, and admin authentication.</p>
      </div>
    </div>

    <div class="split-2">
      <section class="panel">
        <h3>Operational Guardrails</h3>
        <form id="ct-settings-form" class="config-form">
          <label>Daily Target <input type="number" min="1" max="20" name="dailyTargetCount" value="${s.dailyTargetCount}" /></label>
          <label>Max Concurrent Workflows <input type="number" min="1" max="10" name="maxConcurrentWorkflows" value="${s.maxConcurrentWorkflows}" /></label>
          <label>Worker Concurrency <input type="number" min="1" max="10" name="workerConcurrency" value="${s.workerConcurrency}" /></label>
          <label>Global Budget Cap ($) <input type="number" min="1" max="500" step="1" name="globalBudgetUsd" value="${s.globalBudgetUsd}" /></label>
          <button type="submit" class="btn btn-primary btn-sm">Update Guardrails</button>
        </form>
        <div class="subgrid-metrics">
          <div><span class="muted">Schedule:</span> <code class="mono">${esc(s.dailyScheduleCron)} (${esc(s.timezone)})</code></div>
          <div><span class="muted">Next Scheduled Run:</span> <span>${esc(s.nextScheduledRunFormatted || 'Not reported')}</span></div>
          <div><span class="muted">Active Providers:</span> <code>${esc(s.imageGenProvider)} / ${esc(s.ttsProvider)} / ${esc(s.storageProvider)}</code></div>
          <div><span class="muted">Auto-Publish Gate:</span> <strong>${s.autoPublishEnabled ? 'ENABLED' : 'DISABLED (Human Approval Mandatory)'}</strong></div>
        </div>
      </section>

      <section class="panel">
        <h3>Emergency Stop & Admin Session</h3>
        <p class="muted">Status: ${s.emergencyStop ? statusPill('EMERGENCY_STOPPED') : statusPill('OPERATIONAL')}</p>
        ${s.emergencyStopReason ? `<div class="alert-box">Reason: ${esc(s.emergencyStopReason)} (${esc(fmtTime(s.emergencyStoppedAt))})</div>` : ''}
        <div class="btn-group">
          ${s.emergencyStop
            ? `<button type="button" class="btn btn-primary btn-sm" id="ct-reset-estop-btn">Clear Emergency Stop</button>`
            : `<button type="button" class="btn btn-danger btn-sm" id="ct-trigger-estop-btn">Activate Global Emergency Stop</button>`}
          ${session.authRequired ? `<button type="button" class="btn btn-sm" id="ct-logout-btn">Sign Out</button>` : ''}
        </div>
      </section>
    </div>
  `;

  root.querySelector('#ct-settings-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await ctFetch('/settings', {
      method: 'POST',
      body: JSON.stringify({
        dailyTargetCount: Number(fd.get('dailyTargetCount')),
        maxConcurrentWorkflows: Number(fd.get('maxConcurrentWorkflows')),
        workerConcurrency: Number(fd.get('workerConcurrency')),
        globalBudgetUsd: Number(fd.get('globalBudgetUsd')),
      }),
    });
    await ctx.refreshCurrentView();
  });

  root.querySelector('#ct-trigger-estop-btn')?.addEventListener('click', () => ctx.triggerEmergencyStop());
  root.querySelector('#ct-reset-estop-btn')?.addEventListener('click', async () => {
    await ctFetch('/emergency-stop/reset', { method: 'POST', body: '{}' });
    await ctx.refreshAll();
  });
  root.querySelector('#ct-logout-btn')?.addEventListener('click', async () => {
    await ctFetch('/auth/logout', { method: 'POST' });
    await ctx.refreshAll();
  });
}
