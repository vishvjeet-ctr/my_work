const contentEl = document.getElementById('content');
const titleEl = document.getElementById('view-title');
const healthEl = document.getElementById('health-pill');
const toastEl = document.getElementById('toast');

let activeView = 'overview';
let selectedRunId = '';

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  setTimeout(() => toastEl.classList.add('hidden'), 4500);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function loadHealth() {
  try {
    const h = await api('/api/health');
    healthEl.textContent = `Storage: ${h.storageProvider.toUpperCase()} (${h.bucket}) · Mode: ${h.pipelineMode}`;
  } catch (err) {
    healthEl.textContent = `API error: ${err.message}`;
  }
}

async function selectJobOrDefault() {
  const { jobs } = await api('/api/jobs');
  if (!selectedRunId && jobs.length > 0) {
    const completed = jobs.find((j) => j.status === 'completed');
    selectedRunId = (completed || jobs[0]).runId;
  }
  return jobs;
}

const views = {
  async overview() {
    const d = await api('/api/overview');
    contentEl.innerHTML = `
      <div class="grid">
        <div class="card"><h3>Enabled Categories</h3><div class="stat">${d.categoriesEnabled}</div></div>
        <div class="card"><h3>Awaiting Topic Approval</h3><div class="stat">${d.awaitingTopicsCount}</div></div>
        <div class="card"><h3>Queued Topics</h3><div class="stat">${d.queuedTopicsCount}</div></div>
        <div class="card"><h3>Completed Videos</h3><div class="stat">${d.completedJobs} / ${d.totalJobs}</div></div>
        <div class="card"><h3>Total Tracked Spend</h3><div class="stat">$${d.totalCostUsd.toFixed(4)}</div></div>
      </div>
      <div class="card" style="margin-top:14px">
        <h3>Recent Jobs</h3>
        <table>
          <thead><tr><th>Run ID</th><th>Category</th><th>Mode</th><th>Stage</th><th>Status</th><th>Cost</th></tr></thead>
          <tbody>
            ${d.recentJobs.map((j) => `
              <tr>
                <td><a href="#" data-jump-run="${esc(j.runId)}" style="color:var(--accent)">${esc(j.runId)}</a></td>
                <td>${esc(j.topicSnapshot?.categoryKey || 'general')}</td>
                <td>${esc(j.mode)}</td>
                <td>${esc(j.currentStage)}</td>
                <td><span class="badge ${j.status === 'completed' ? 'ok' : j.status === 'failed' ? 'danger' : 'warn'}">${esc(j.status)}</span></td>
                <td>$${Number(j.totalCostUsd || 0).toFixed(4)}</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>`;
    contentEl.querySelectorAll('[data-jump-run]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        selectedRunId = el.getAttribute('data-jump-run');
        switchView('preview');
      });
    });
  },

  async radar() {
    const { categories } = await api('/api/categories');
    const { topics } = await api('/api/topics?view=trending');
    contentEl.innerHTML = `
      <div class="card toolbar">
        <select id="radar-cat"><option value="">All Enabled Categories</option>
          ${categories.map((c) => `<option value="${esc(c.key)}">${esc(c.name)}</option>`).join('')}
        </select>
        <select id="radar-mode"><option value="mock">Mock Mode ($0)</option><option value="live">Live Mode</option></select>
        <button class="btn" id="run-radar">Discover Emerging Topics</button>
      </div>
      <div class="card">
        <h3>Discovered Topics</h3>
        <table>
          <thead><tr><th>Score</th><th>Category</th><th>Title &amp; Angle</th><th>Status</th><th>Actions</th></tr></thead>
          <tbody>
            ${topics.map((t) => `
              <tr>
                <td><strong>${t.explainableScore?.overall ?? '-'}</strong></td>
                <td>${esc(t.categoryKey || 'general')}</td>
                <td><div><strong>${esc(t.title)}</strong></div><div style="color:var(--muted);font-size:12px">${esc(t.suggestedShortsAngle || t.goal || '')}</div></td>
                <td><span class="badge ${t.status === 'awaiting_approval' ? 'warn' : t.status === 'queued' ? 'ok' : ''}">${esc(t.status)}</span></td>
                <td>
                  ${t.status === 'awaiting_approval' ? `<button class="btn ok" data-approve="${esc(t._id)}">Approve</button>` : ''}
                  ${t.status === 'queued' ? `<button class="btn" data-enqueue="${esc(t._id)}">Enqueue 30s Short</button>` : ''}
                </td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>`;
    document.getElementById('run-radar').onclick = async () => {
      const categoryKey = document.getElementById('radar-cat').value || undefined;
      const mode = document.getElementById('radar-mode').value;
      const rep = await api('/api/radar/discover', { method: 'POST', body: JSON.stringify({ categoryKey, mode, forceRefresh: true }) });
      showToast(`Radar complete: $${Number(rep.estimatedCostUsd || 0).toFixed(4)}`);
      views.radar();
    };
    contentEl.querySelectorAll('[data-approve]').forEach((b) => {
      b.onclick = async () => {
        await api(`/api/topics/${b.getAttribute('data-approve')}/approve`, { method: 'POST', body: '{}' });
        showToast('Topic approved');
        views.radar();
      };
    });
    contentEl.querySelectorAll('[data-enqueue]').forEach((b) => {
      b.onclick = async () => {
        const res = await api(`/api/topics/${b.getAttribute('data-enqueue')}/enqueue`, { method: 'POST', body: JSON.stringify({ targetDurationSec: 30 }) });
        showToast(`Enqueued job ${res.job.runId}`);
        views.radar();
      };
    });
  },

  async categories() {
    const { categories } = await api('/api/categories');
    contentEl.innerHTML = `<div class="card"><table>
      <thead><tr><th>Key</th><th>Name</th><th>Sources</th><th>Human Gate</th><th>Enabled</th></tr></thead>
      <tbody>${categories.map((c) => `
        <tr>
          <td><code>${esc(c.key)}</code></td>
          <td>${esc(c.name)}</td>
          <td>${esc((c.sources || []).join(', '))}</td>
          <td>${c.approvalRequired ? '<span class="badge warn">Required</span>' : 'Configurable'}</td>
          <td><button class="btn secondary" data-toggle-cat="${esc(c.key)}" data-next="${!c.enabled}">${c.enabled ? 'Enabled' : 'Disabled'}</button></td>
        </tr>`).join('')}</tbody>
    </table></div>`;
    contentEl.querySelectorAll('[data-toggle-cat]').forEach((b) => {
      b.onclick = async () => {
        await api(`/api/categories/${b.getAttribute('data-toggle-cat')}`, {
          method: 'PATCH',
          body: JSON.stringify({ enabled: b.getAttribute('data-next') === 'true' }),
        });
        views.categories();
      };
    });
  },

  async approvals() {
    const { topics } = await api('/api/topics?view=awaiting_approval');
    contentEl.innerHTML = `<div class="card">
      <h3>Sensitive &amp; Gated Topics (Politics, World News, Review Queue)</h3>
      ${topics.length === 0 ? '<p style="color:var(--muted)">No topics awaiting approval.</p>' : `
      <table><thead><tr><th>Category</th><th>Title</th><th>Sources</th><th>Actions</th></tr></thead>
      <tbody>${topics.map((t) => `
        <tr>
          <td>${esc(t.categoryKey)}</td>
          <td><strong>${esc(t.title)}</strong></td>
          <td>${(t.sourceUrls || []).slice(0, 2).map((u) => `<div><a href="${esc(u)}" target="_blank" style="color:var(--accent)">${esc(u.slice(0, 50))}</a></div>`).join('')}</td>
          <td>
            <button class="btn ok" data-ok="${esc(t._id)}">Approve</button>
            <button class="btn danger" data-rej="${esc(t._id)}">Reject</button>
          </td>
        </tr>`).join('')}</tbody></table>`}
    </div>`;
    contentEl.querySelectorAll('[data-ok]').forEach((b) => {
      b.onclick = async () => { await api(`/api/topics/${b.getAttribute('data-ok')}/approve`, { method: 'POST', body: '{}' }); showToast('Approved'); views.approvals(); };
    });
    contentEl.querySelectorAll('[data-rej]').forEach((b) => {
      b.onclick = async () => { await api(`/api/topics/${b.getAttribute('data-rej')}/reject`, { method: 'POST', body: JSON.stringify({ reason: 'Rejected in dashboard' }) }); showToast('Rejected'); views.approvals(); };
    });
  },

  async jobs() {
    const jobs = await selectJobOrDefault();
    const details = selectedRunId ? await api(`/api/jobs/${encodeURIComponent(selectedRunId)}`) : null;
    contentEl.innerHTML = `
      <div class="toolbar card">
        <label>Select Run:</label>
        <select id="job-select">${jobs.map((j) => `<option value="${esc(j.runId)}" ${j.runId === selectedRunId ? 'selected' : ''}>${esc(j.runId)} (${esc(j.status)})</option>`).join('')}</select>
      </div>
      ${details ? `<div class="card"><h3>Stage Runs (${details.stages.length})</h3><table>
        <thead><tr><th>Stage</th><th>Unit</th><th>Status</th><th>Attempts</th><th>Duration/Note</th></tr></thead>
        <tbody>${details.stages.map((s) => `<tr><td>${esc(s.stageName)}</td><td><code>${esc(s.workUnitKey)}</code></td><td><span class="badge ${s.status === 'completed' ? 'ok' : s.status === 'failed' ? 'danger' : ''}">${esc(s.status)}</span></td><td>${s.attempt}</td><td>${esc(s.errorMessage || 'OK')}</td></tr>`).join('')}</tbody>
      </table></div>` : ''}`;
    const sel = document.getElementById('job-select');
    if (sel) sel.onchange = () => { selectedRunId = sel.value; views.jobs(); };
  },

  async hooks() {
    contentEl.innerHTML = `
      <div class="card">
        <h3>Score Any Opening 3-Second Shorts Hook (Heuristic 0.6*Mean + 0.4*Min)</h3>
        <textarea id="hook-input" placeholder="Enter your 1-sentence opening hook...">3 out of 4 AI agents silently loop forever unless one database lease blocks duplicate runs.</textarea>
        <div class="toolbar" style="margin-top:10px">
          <button class="btn" id="score-hook-btn">Score Hook</button>
          <button class="btn secondary" id="gen5-hook-btn">Generate 5 Candidates (Mock)</button>
        </div>
        <pre id="hook-out">Click Score Hook to evaluate...</pre>
      </div>`;
    document.getElementById('score-hook-btn').onclick = async () => {
      const hookText = document.getElementById('hook-input').value;
      const out = await api('/api/hooks/score', { method: 'POST', body: JSON.stringify({ hookText, generateFive: false }) });
      document.getElementById('hook-out').textContent = JSON.stringify(out, null, 2);
    };
    document.getElementById('gen5-hook-btn').onclick = async () => {
      const hookText = document.getElementById('hook-input').value;
      const out = await api('/api/hooks/score', { method: 'POST', body: JSON.stringify({ hookText, topic: hookText, generateFive: true, mode: 'mock' }) });
      document.getElementById('hook-out').textContent = JSON.stringify(out, null, 2);
    };
  },

  async script() {
    await selectJobOrDefault();
    if (!selectedRunId) { contentEl.innerHTML = '<div class="card">No jobs yet.</div>'; return; }
    const d = await api(`/api/jobs/${encodeURIComponent(selectedRunId)}`);
    const latestScript = d.scripts[0]?.scriptDocument;
    contentEl.innerHTML = `
      <div class="card"><h3>${esc(latestScript?.workingTitle || selectedRunId)}</h3>
        <p><strong>Hook:</strong> ${esc(latestScript?.hook || '')}</p>
        <h4>Scenes (${d.scenes.length})</h4>
        <table><thead><tr><th>#</th><th>Strategy</th><th>On-Screen</th><th>Narration</th></tr></thead>
        <tbody>${d.scenes.map((s) => `<tr><td>${s.sceneIndex + 1}</td><td><span class="badge">${esc(s.visualStrategy)}</span></td><td>${esc(s.onScreenText)}</td><td>${esc(s.narrationText)}</td></tr>`).join('')}</tbody></table>
      </div>`;
  },

  async voices() {
    const { profiles } = await api('/api/voice-profiles');
    contentEl.innerHTML = `<div class="card"><table>
      <thead><tr><th>Key</th><th>Name</th><th>Lang</th><th>WPM</th><th>Categories</th><th>Tone</th></tr></thead>
      <tbody>${profiles.map((p) => `<tr><td><code>${esc(p.key)}</code></td><td>${esc(p.name)}</td><td>${esc(p.language)}</td><td>${p.speakingPaceWpm}</td><td>${esc((p.categoryKeys || []).join(', '))}</td><td>${esc(p.tone)}</td></tr>`).join('')}</tbody>
    </table></div>`;
  },

  async motion() {
    const m = await api('/api/motion/templates');
    contentEl.innerHTML = `<div class="card">
      <div class="toolbar"><span class="badge ok">Offline GSAP Bundled: ${m.offlineGsapBundled}</span><span class="badge ok">Anti-PPT Gate: Active</span></div>
      <table><thead><tr><th>Template ID</th><th>Style</th><th>Matched Categories</th></tr></thead>
      <tbody>${m.templates.map((t) => `<tr><td><code>${esc(t.id)}</code></td><td>${esc(t.name)}</td><td>${esc(t.categories.join(', '))}</td></tr>`).join('')}</tbody></table>
    </div>`;
  },

  async packaging() {
    contentEl.innerHTML = `
      <div class="card">
        <h3>Title + Cover Pairing Linter</h3>
        <div class="toolbar">
          <input id="pkg-title" style="flex:1;min-width:260px" value="Why 73% of AI Agents Loop Until You Add This Lock" />
          <input id="pkg-thumb" placeholder="Cover text (max 3 words)" value="STOP INFINITE LOOPS" />
          <button class="btn" id="lint-btn">Lint Packaging</button>
        </div>
        <pre id="lint-out">Run linter...</pre>
      </div>`;
    document.getElementById('lint-btn').onclick = async () => {
      const title = document.getElementById('pkg-title').value;
      const thumbnailText = document.getElementById('pkg-thumb').value;
      const out = await api('/api/packaging/lint', { method: 'POST', body: JSON.stringify({ title, thumbnailText }) });
      document.getElementById('lint-out').textContent = JSON.stringify(out, null, 2);
    };
  },

  async qa() {
    await selectJobOrDefault();
    if (!selectedRunId) { contentEl.innerHTML = '<div class="card">No jobs yet.</div>'; return; }
    const d = await api(`/api/jobs/${encodeURIComponent(selectedRunId)}`);
    const vv = d.videoVersion;
    contentEl.innerHTML = `
      <div class="grid">
        <div class="card"><h3>Technical QA</h3><pre>${esc(JSON.stringify(vv?.qaReport || {}, null, 2))}</pre></div>
        <div class="card"><h3>Creative QA + Contact Sheet</h3>
          <img class="contact-sheet-img" src="/api/jobs/${encodeURIComponent(selectedRunId)}/contact-sheet" onerror="this.style.display='none'" />
          <pre>${esc(JSON.stringify(vv?.creativeQaReport || { note: 'No Creative QA report yet' }, null, 2))}</pre>
        </div>
      </div>`;
  },

  async preview() {
    const jobs = await selectJobOrDefault();
    if (!selectedRunId) { contentEl.innerHTML = '<div class="card">No completed videos yet.</div>'; return; }
    const d = await api(`/api/jobs/${encodeURIComponent(selectedRunId)}`);
    let playbackInfo = { url: '', provider: '', error: '' };
    try {
      playbackInfo = await api(`/api/jobs/${encodeURIComponent(selectedRunId)}/playback?kind=preview`);
    } catch (e) {
      playbackInfo.error = e.message;
    }

    contentEl.innerHTML = `
      <div class="toolbar card">
        <label>Video Run:</label>
        <select id="prev-job">${jobs.map((j) => `<option value="${esc(j.runId)}" ${j.runId === selectedRunId ? 'selected' : ''}>${esc(j.runId)} (${esc(j.status)})</option>`).join('')}</select>
      </div>
      <div class="preview-split">
        <div class="phone-frame">
          ${playbackInfo.url ? `<video controls playsinline src="${esc(playbackInfo.url)}"></video>` : `<div style="padding:20px;color:var(--muted)">No playable presigned video yet: ${esc(playbackInfo.error)}</div>`}
        </div>
        <div class="card">
          <h3>Human Video Approval Gate (No Auto-Publish)</h3>
          <p><strong>Title:</strong> ${esc(d.videoVersion?.videoTitle || d.job.topicSnapshot.topic)}</p>
          <p><strong>Storage:</strong> ${esc(playbackInfo.provider || d.videoVersion?.storageProvider || '-')} (${esc(playbackInfo.key || '')})</p>
          <textarea id="rev-notes" placeholder="Feedback saved to VideoLearning if rejected or revised..."></textarea>
          <div class="toolbar" style="margin-top:10px">
            <button class="btn ok" data-vdec="approved_for_manual_publish">Approve for Manual Upload</button>
            <button class="btn secondary" data-vdec="revision_requested">Request Revision</button>
            <button class="btn danger" data-vdec="rejected">Reject Video</button>
          </div>
        </div>
      </div>`;
    document.getElementById('prev-job').onchange = (e) => { selectedRunId = e.target.value; views.preview(); };
    contentEl.querySelectorAll('[data-vdec]').forEach((b) => {
      b.onclick = async () => {
        const decision = b.getAttribute('data-vdec');
        const notes = document.getElementById('rev-notes').value;
        await api(`/api/jobs/${encodeURIComponent(selectedRunId)}/video-decision`, {
          method: 'POST',
          body: JSON.stringify({ decision, notes }),
        });
        showToast(`Decision recorded: ${decision} (autoPublishEnabled=false)`);
      };
    });
  },

  async retention() {
    contentEl.innerHTML = `
      <div class="card">
        <h3>Paste YouTube Studio Audience Retention CSV</h3>
        <textarea id="ret-csv">Position,Retention\n0,100%\n5,82%\n10,68%\n25,65%\n50,49%\n80,44%\n100,40%</textarea>
        <div class="toolbar" style="margin-top:10px">
          <input id="ret-dur" type="number" value="30" style="width:90px" /> <span>sec duration</span>
          <button class="btn" id="ret-btn">Analyze Retention Leaks</button>
        </div>
        <pre id="ret-out">Run analysis...</pre>
      </div>`;
    document.getElementById('ret-btn').onclick = async () => {
      const csvText = document.getElementById('ret-csv').value;
      const durationSec = Number(document.getElementById('ret-dur').value);
      const out = await api('/api/retention/analyze', { method: 'POST', body: JSON.stringify({ csvText, durationSec, isShorts: true }) });
      document.getElementById('ret-out').textContent = JSON.stringify(out, null, 2);
    };
  },

  async audit() {
    const { audit } = await api('/api/audit');
    contentEl.innerHTML = `<div class="card"><h3>Channel &amp; Factory Audit</h3><pre>${esc(JSON.stringify(audit, null, 2))}</pre></div>`;
  },

  async calendar() {
    const { calendar } = await api('/api/calendar?hours=6');
    contentEl.innerHTML = `<div class="card">
      <p>${esc(calendar.capacityNote)}</p>
      <table><thead><tr><th>Day</th><th>Category</th><th>Title</th><th>Status</th><th>Gate</th></tr></thead>
      <tbody>${calendar.plannedSlots.map((s) => `<tr><td>${esc(s.dayLabel)}</td><td>${esc(s.categoryKey)}</td><td>${esc(s.workingTitle)}</td><td><span class="badge">${esc(s.readinessStatus)}</span></td><td>${s.approvalRequired ? 'Approval Required' : 'Standard'}</td></tr>`).join('')}</tbody></table>
    </div>`;
  },

  async costs() {
    const c = await api('/api/costs');
    contentEl.innerHTML = `
      <div class="grid">
        <div class="card"><h3>By Provider</h3><pre>${esc(JSON.stringify(c.byProvider, null, 2))}</pre></div>
        <div class="card"><h3>By Stage</h3><pre>${esc(JSON.stringify(c.byStage, null, 2))}</pre></div>
      </div>`;
  },

  async telegram() {
    const [status, listRes] = await Promise.all([
      api('/api/telegram/status'),
      api('/api/telegram/approvals'),
    ]);
    const approvals = listRes.approvals || [];
    const s = status.scheduler || {};
    const c = status.counts || {};
    const w = status.webhook || {};

    contentEl.innerHTML = `
      <div class="grid">
        <div class="card">
          <h3>Telegram Connection</h3>
          <div><span class="badge ${status.telegramConfigured ? 'ok' : 'danger'}">${status.telegramConfigured ? 'Configured' : 'Disabled / Missing Token'}</span></div>
          <div style="margin-top:6px;font-size:12px;color:var(--muted)">Admin Chat: ${status.adminChatConfigured ? `Single Private Admin (${esc(status.adminChatHint)})` : 'Not Configured'}</div>
        </div>
        <div class="card">
          <h3>Webhook / Transport</h3>
          <div><span class="badge ${w.secretConfigured ? 'ok' : 'warn'}">${esc((w.mode || 'polling').toUpperCase())}</span></div>
          <div style="margin-top:6px;font-size:12px;color:var(--muted)">Secret: ${w.secretConfigured ? 'Configured' : 'Missing'} · URL: ${esc(w.publicUrl || 'Local Polling')}</div>
        </div>
        <div class="card">
          <h3>Daily Scheduler</h3>
          <div><span class="badge ${s.paused ? 'danger' : 'ok'}">${s.paused ? 'PAUSED' : 'ACTIVE'}</span> · ${esc(s.dailyTargetCount)}/day</div>
          <div style="margin-top:6px;font-size:12px;color:var(--muted)">Next Run: ${esc(s.nextScheduledRunFormatted || s.dailyScheduleCron)}</div>
        </div>
        <div class="card">
          <h3>Approval Queue</h3>
          <div style="font-size:13px">Pending: <strong>${c.awaitingApproval || 0}</strong> · Approved: <strong>${c.approved || 0}</strong> · Rejected: <strong>${c.rejected || 0}</strong> · Failed: <strong>${c.deliveryFailed || 0}</strong></div>
        </div>
      </div>

      <div class="card toolbar" style="margin-top:14px">
        <button class="btn" id="tg-probe-btn">Probe Live Bot &amp; Webhook</button>
        <button class="btn secondary" id="tg-pause-btn" ${s.paused ? 'disabled' : ''}>Pause Automation</button>
        <button class="btn ok" id="tg-resume-btn" ${!s.paused ? 'disabled' : ''}>Resume Automation</button>
        <span style="margin-left:auto;font-size:12px;color:var(--muted)">Dashboard controls never bypass Telegram admin approval security.</span>
      </div>
      <div id="tg-live-box" class="card" style="display:none;margin-top:10px"><pre id="tg-live-pre"></pre></div>

      <div class="card" style="margin-top:14px">
        <h3>Telegram Video Approvals &amp; Delivery Failures (${approvals.length})</h3>
        ${approvals.length === 0 ? '<p style="color:var(--muted)">No Telegram approval records yet.</p>' : `
        <table>
          <thead><tr><th>Approval ID</th><th>Run / Ver</th><th>Title &amp; Category</th><th>Status</th><th>Cost / B2</th><th>Actions</th></tr></thead>
          <tbody>
            ${approvals.map((a) => `
              <tr>
                <td><code>${esc(a.approvalId)}</code></td>
                <td><code>${esc(a.runId)}</code> v${a.versionNumber}</td>
                <td><div><strong>${esc(a.videoTitle)}</strong></div><div style="color:var(--muted);font-size:12px">${esc(a.categoryKey)} · ${((a.durationMs || 0) / 1000).toFixed(1)}s</div></td>
                <td><span class="badge ${a.status === 'approved_ready_for_manual_publish' ? 'ok' : a.status === 'rejected' || a.status === 'delivery_failed' ? 'danger' : 'warn'}">${esc(a.status)}</span></td>
                <td style="font-size:12px">$${Number(a.costUsd || 0).toFixed(4)}<br/>${a.b2Verified ? 'B2 Verified' : 'Pending'}</td>
                <td>
                  <button class="btn secondary" data-inspect-apr="${esc(a.approvalId)}">Inspect History</button>
                  ${a.status === 'delivery_failed' ? `<button class="btn ok" data-retry-apr="${esc(a.approvalId)}">Retry Delivery</button>` : ''}
                </td>
              </tr>`).join('')}
          </tbody>
        </table>`}
      </div>

      <div id="apr-inspect-box" class="card" style="display:none;margin-top:14px">
        <h3>Approval Record &amp; History</h3>
        <pre id="apr-inspect-pre"></pre>
      </div>`;

    document.getElementById('tg-probe-btn').onclick = async () => {
      const probed = await api('/api/telegram/status?probe=true');
      const box = document.getElementById('tg-live-box');
      box.style.display = 'block';
      document.getElementById('tg-live-pre').textContent = JSON.stringify(
        { liveBot: probed.liveBot, liveError: probed.liveError, webhook: probed.webhook },
        null,
        2
      );
    };

    document.getElementById('tg-pause-btn').onclick = async () => {
      await api('/api/automation/pause', { method: 'POST', body: '{}' });
      showToast('Daily automation paused');
      views.telegram();
    };

    document.getElementById('tg-resume-btn').onclick = async () => {
      await api('/api/automation/resume', { method: 'POST', body: '{}' });
      showToast('Daily automation resumed');
      views.telegram();
    };

    contentEl.querySelectorAll('[data-retry-apr]').forEach((b) => {
      b.onclick = async () => {
        const id = b.getAttribute('data-retry-apr');
        const res = await api(`/api/telegram/approvals/${encodeURIComponent(id)}/retry`, { method: 'POST', body: '{}' });
        showToast(`Retry result: ${res.approval.status}`);
        views.telegram();
      };
    });

    contentEl.querySelectorAll('[data-inspect-apr]').forEach((b) => {
      b.onclick = async () => {
        const id = b.getAttribute('data-inspect-apr');
        const res = await api(`/api/telegram/approvals/${encodeURIComponent(id)}`);
        const box = document.getElementById('apr-inspect-box');
        box.style.display = 'block';
        document.getElementById('apr-inspect-pre').textContent = JSON.stringify(res.approval, null, 2);
      };
    });
  },

  async stories() {
    const [{ series }, calRes] = await Promise.all([
      api('/api/series'),
      api('/api/series/calendar'),
    ]);
    const list = series || [];
    const selectedId = list[0]?.seriesId;
    const detail = selectedId ? await api(`/api/series/${encodeURIComponent(selectedId)}`) : null;

    const statusBadge = (st) => {
      if (['approved', 'scheduled', 'published', 'qa_passed', 'uploaded_private'].includes(st)) return 'ok';
      if (['rejected', 'failed', 'qa_failed', 'regeneration_required', 'invalidated'].includes(st)) return 'danger';
      return 'warn';
    };

    const timelineSteps = [
      'Research', 'Story Bible', 'Scripts', 'Character Art', 'Scene Production',
      'Animation', 'Voice & Audio', 'Rendering', 'QA', 'Telegram Approval',
      'YouTube Upload', 'Scheduled Release', 'Published',
    ];
    const currentStatus = detail?.series?.productionStatus || 'researching';
    const stepMap = {
      researching: 0, generating_bible: 1, generating_characters: 3, producing_episodes: 5,
      qa_pending: 8, awaiting_approval: 9, approved: 10, uploading_youtube: 10,
      scheduled: 11, published: 12,
    };
    const activeIdx = stepMap[currentStatus] ?? 0;

    contentEl.innerHTML = `
      <div class="card toolbar">
        <select id="series-select" style="min-width:280px">
          ${list.length === 0 ? '<option value="">No 5-episode series yet</option>' : list.map((s) => `<option value="${esc(s.seriesId)}">${esc(s.seriesId)} — ${esc(s.englishTitle)} (${esc(s.productionStatus)})</option>`).join('')}
        </select>
        <select id="series-mode"><option value="mock">Mock Mode ($0)</option><option value="live">Live Mode</option></select>
        <button class="btn" id="trigger-series-btn">Produce Daily 5-Episode Series</button>
      </div>

      ${detail ? `
      <div class="card" style="margin-top:14px">
        <h3>Series Pipeline Timeline</h3>
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px">
          ${timelineSteps.map((st, idx) => `<span class="badge ${idx <= activeIdx ? 'ok' : ''}">${idx + 1}. ${esc(st)}</span>`).join('')}
        </div>
      </div>

      <div class="grid" style="margin-top:14px">
        <div class="card"><h3>Series Title</h3><div><strong>${esc(detail.series.title)}</strong></div><div style="font-size:12px;color:var(--muted)">${esc(detail.series.englishTitle)} · v${detail.series.currentVersion}</div></div>
        <div class="card"><h3>Production Status</h3><span class="badge ${statusBadge(detail.series.productionStatus)}">${esc(detail.series.productionStatus)}</span></div>
        <div class="card"><h3>Telegram Approval</h3><span class="badge ${statusBadge(detail.series.approvalStatus)}">${esc(detail.series.approvalStatus)}</span></div>
        <div class="card"><h3>Tracked Cost</h3><div class="stat">$${Number(detail.series.totalActualCost || 0).toFixed(4)}</div></div>
      </div>

      <div class="grid" style="margin-top:14px">
        <div class="card">
          <h3>Selected Theme &amp; Originality</h3>
          <p><strong>${esc(detail.series.theme?.themeTitle || '')}</strong></p>
          <p style="font-size:12px;color:var(--muted)">${esc(detail.series.theme?.whySelected || '')}</p>
          <p style="font-size:12px">${esc(detail.series.originalityReport?.inspirationSummary || '')}</p>
        </div>
        <div class="card">
          <h3>Story Bible &amp; Visual Style Lock</h3>
          <p><strong>Concept:</strong> ${esc(detail.series.storyBible?.oneLineConcept || '')}</p>
          <p style="font-size:12px"><strong>Style:</strong> ${esc(detail.series.visualStyleLock?.artStyle || '')}</p>
          <p style="font-size:12px;color:var(--muted)">Palette: ${esc((detail.series.visualStyleLock?.colourPaletteHexes || []).join(', '))}</p>
        </div>
      </div>

      <div class="card" style="margin-top:14px">
        <h3>Character Reference Sheets (${detail.characters.length})</h3>
        <div class="grid">
          ${detail.characters.map((ch) => `
            <div class="card">
              ${ch.referenceUrl ? `<img src="${esc(ch.referenceUrl)}" style="width:100%;max-height:220px;object-fit:cover;border-radius:8px;margin-bottom:8px" />` : ''}
              <div><strong>${esc(ch.name)}</strong> (${esc(ch.role)})</div>
              <div style="font-size:12px;color:var(--muted)">Voice: ${esc(ch.voiceProfile?.kokoroVoiceId || '')} · Seed: ${esc(ch.visualConsistencyData?.fixedSeed || '')}</div>
              <div style="font-size:12px;margin-top:4px">${esc(ch.description?.clothesAndAccessories || ch.description?.fullAppearanceDescription || '')}</div>
            </div>`).join('')}
        </div>
      </div>

      <div class="card" style="margin-top:14px">
        <h3>Five Connected Episodes (${detail.episodes.length})</h3>
        <div class="grid">
          ${detail.episodes.map((ep) => `
            <div class="card">
              <div><strong>Ep ${ep.episodeNumber}: ${esc(ep.title)}</strong> <span class="badge ${statusBadge(ep.productionStatus)}">${esc(ep.productionStatus)}</span></div>
              <div style="font-size:12px;color:var(--muted);margin:4px 0">Duration: ${Number(ep.duration || 0).toFixed(1)}s · Render v${ep.renderVersion} · YT: ${esc(ep.youtubeUploadStatus)} ${ep.youtubeVideoId ? `(${esc(ep.youtubeVideoId)})` : ''}</div>
              <p style="font-size:12px">${esc(ep.synopsis)}</p>
              ${ep.previewUrl ? `<video controls playsinline style="width:100%;max-height:300px;border-radius:8px" src="${esc(ep.previewUrl)}"></video>` : (ep.thumbnailUrl ? `<img src="${esc(ep.thumbnailUrl)}" style="width:100%;max-height:220px;object-fit:cover;border-radius:8px" />` : '')}
              <div style="font-size:11px;margin-top:6px">
                TechQA: ${ep.technicalQa?.passed ? 'PASS' : 'FAIL'} · Creative: ${ep.creativeQa?.passed ? 'PASS' : 'FAIL'} (${esc(ep.creativeQa?.evaluationMode || '')}) · Audio: ${ep.audioQa?.passed ? 'PASS' : 'FAIL'} · Copyright: ${ep.copyrightQa?.passed ? 'PASS' : 'FAIL'}
              </div>
              ${ep.scheduledPublishAt ? `<div style="font-size:11px;color:var(--accent)">Scheduled: ${esc(new Date(ep.scheduledPublishAt).toLocaleString())}</div>` : ''}
            </div>`).join('')}
        </div>
      </div>
      ` : ''}

      <div class="card" style="margin-top:14px">
        <h3>YouTube Publication Calendar (${esc(calRes.timeZone)})</h3>
        ${(calRes.calendar || []).length === 0 ? '<p style="color:var(--muted)">No episodes scheduled yet. Approve a series in Telegram to trigger private upload &amp; sequential scheduling.</p>' : `
        <table><thead><tr><th>Series</th><th>Ep</th><th>Title</th><th>YouTube ID</th><th>Status</th><th>Scheduled At</th></tr></thead>
        <tbody>${calRes.calendar.map((c) => `<tr><td><code>${esc(c.seriesKey)}</code></td><td>${c.episodeNumber}</td><td>${esc(c.title)}</td><td><code>${esc(c.youtubeVideoId || '-')}</code></td><td><span class="badge ${statusBadge(c.youtubeUploadStatus)}">${esc(c.youtubeUploadStatus)}</span></td><td>${esc(c.scheduledPublishAt ? new Date(c.scheduledPublishAt).toLocaleString() : '-')}</td></tr>`).join('')}</tbody></table>`}
      </div>`;

    document.getElementById('trigger-series-btn').onclick = async () => {
      const mode = document.getElementById('series-mode').value;
      showToast('Starting 5-episode animated story series generation...');
      const out = await api('/api/series/trigger', { method: 'POST', body: JSON.stringify({ mode }) });
      showToast(`Series ${out.seriesId || ''}: ${out.status}`);
      views.stories();
    };
  },
};

async function switchView(viewName) {
  activeView = viewName;
  document.querySelectorAll('#nav button').forEach((b) => {
    b.classList.toggle('active', b.getAttribute('data-view') === viewName);
  });
  const btn = document.querySelector(`#nav button[data-view="${viewName}"]`);
  titleEl.textContent = btn ? btn.textContent : viewName;
  contentEl.innerHTML = '<div class="card">Loading...</div>';
  try {
    await views[activeView]();
  } catch (err) {
    contentEl.innerHTML = `<div class="card" style="border-color:var(--danger)">Error: ${esc(err.message)}</div>`;
  }
}

document.querySelectorAll('#nav button').forEach((b) => {
  b.addEventListener('click', () => switchView(b.getAttribute('data-view')));
});

loadHealth();
switchView('overview');
