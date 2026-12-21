const $ = (selector) => document.querySelector(selector);
const state = {
  view: 'prospects', projects: [], prospects: [], clients: [], selected: null,
  key: sessionStorage.getItem('adforge-key') || (location.hostname === 'localhost' ? 'local-adforge-demo' : ''),
};

async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (state.key) headers.set('x-adforge-key', state.key);
  const response = await fetch(path, { ...options, headers });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `Request failed (${response.status})`);
  return response.headers.get('content-type')?.includes('json') ? response.json() : response.text();
}

async function load() {
  try {
    const health = await api('/health');
    state.settings = await api('/api/projects/settings');
    $('#engine-mode').textContent = `${health.mode} AI · ${health.outreach} outreach · Stripe pilot ${state.settings.pilot ? "configured" : "off"} · membership ${state.settings.membership ? "configured" : "off"} · coupon ${state.settings.coupon ? "set" : "off"} · postal address ${state.settings.postal ? "set" : "missing"}`;
    [state.projects, state.prospects, state.clients] = await Promise.all([api('/api/projects'), api('/api/prospects'), api('/api/clients')]);
    const list = currentList();
    if (!state.selected || !list.some((item) => item.id === state.selected)) state.selected = list[0]?.id || null;
    render();
  } catch (error) {
    if (String(error.message).includes('authentication')) {
      // A rejected key is forgotten so the next attempt starts clean.
      const rejected = Boolean(state.key);
      state.key = '';
      sessionStorage.removeItem('adforge-key');
      requestKey(rejected ? 'That key was not accepted. Copy it again from ADFORGE_OPERATOR_KEY in Railway.' : '');
    }
    else $('#record-list').innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`;
  }
}

function currentList() { return state.view === 'prospects' ? state.prospects : state.projects; }

function render() {
  const prospectView = state.view === 'prospects';
  $('#view-overline').textContent = prospectView ? 'Acquisition' : 'Operations';
  $('#view-title').textContent = prospectView ? 'Prospect engine' : 'Production desk';
  $('#primary-action').textContent = prospectView ? '+ Import prospects' : '+ New project';
  $('#record-label').textContent = prospectView ? 'Prospects' : 'Projects';
  $('#nav-prospects').classList.toggle('active', prospectView);
  $('#nav-production').classList.toggle('active', !prospectView);
  $('#demo-prospect').hidden = !prospectView;
  $('#create-demo').hidden = prospectView;
  $('#generate-batch').hidden = !prospectView;
  if (prospectView) renderProspects(); else renderProjects();
}

function renderProspects() {
  const prospects = state.prospects;
  const ready = prospects.filter((item) => item.status === 'preview-ready').length;
  const approved = prospects.filter((item) => item.status === 'approved').length;
  const sent = prospects.filter((item) => ['sent', 'replied', 'qualified'].includes(item.status)).length;
  const won = prospects.filter((item) => item.status === 'won');
  const mrr = won.reduce((sum, item) => sum + Number(item.conversionValue || 1500), 0);
  $('#metrics').innerHTML = metric('Total prospects', prospects.length, 'database') + metric('Previews ready', ready, 'needs approval') + metric('Outreach active', sent + approved, 'approved or sent') + metric('Won MRR', `$${mrr.toLocaleString()}`, `${won.length} customers`);
  $('#record-count').textContent = `${ready} ready`;
  $('#record-list').innerHTML = prospects.length ? prospects.map(prospectRow).join('') : '<div class="empty">No prospects yet. Import a CSV or create the complete demo.</div>';
  document.querySelectorAll('.prospect-row').forEach((button) => button.onclick = () => { state.selected = button.dataset.id; render(); });
  const prospect = prospects.find((item) => item.id === state.selected);
  renderProspectDetail(prospect);
  renderActivity(prospect);
}

function prospectRow(item) {
  const score = item.qualification ? `${item.qualification.tier} · ${item.qualification.score}` : '—';
  return `<button class="project-row prospect-row ${item.id === state.selected ? 'active' : ''}" data-id="${item.id}"><strong>${escapeHtml(item.input.companyName)}</strong><span>${escapeHtml(item.input.sourceTitle)}</span><small>${escapeHtml(item.status)} · ${score}</small><div class="progress"><i style="width:${item.qualification?.score || (item.status === 'researching' ? 35 : 5)}%"></i></div></button>`;
}

function renderProspectDetail(item) {
  if (!item) { emptyDetail('Select a prospect', 'Qualify a public source and build its personalized Campaign Preview.'); return; }
  const previewUrl = item.preview ? `/preview/${item.previewToken}` : '';
  const email = item.preview ? `<div class="email-preview"><span>Outreach draft</span><strong>${escapeHtml(item.preview.outreachSubject)}</strong><pre>${escapeHtml(item.preview.outreachBody)}</pre></div>` : '';
  const qualification = item.qualification ? `<div class="score-card"><div><span>Fit score</span><b>${item.qualification.score}</b><small>Tier ${item.qualification.tier}</small></div><ul>${item.qualification.fitReasons.map((reason) => `<li>${escapeHtml(reason)}</li>`).join('')}</ul></div>` : '<div class="empty inline">Generate a preview to qualify this prospect.</div>';
  const actions = prospectActions(item, previewUrl);
  $('#detail-panel').innerHTML = `<section class="project-detail"><div class="detail-head"><div><span class="overline">${escapeHtml(item.input.role || item.input.country || 'Expert-led B2B')}</span><h2>${escapeHtml(item.input.companyName)}</h2><p>${escapeHtml(item.input.sourceTitle)}</p></div><span class="status-pill">${escapeHtml(item.status)}</span></div><div class="detail-grid"><div class="info-card"><span>Contact</span><strong>${escapeHtml(item.input.contactName || 'Not supplied')}<br>${escapeHtml(item.input.contactEmail || 'Email required')}</strong></div><div class="info-card"><span>Source</span><strong><a href="${escapeHtml(item.input.sourceUrl)}" target="_blank" rel="noreferrer">Open public source ↗</a></strong></div>${item.sentAt ? `<div class="info-card"><span>Preview opened</span><strong>${item.engagement?.humanViews || item.previewViews ? `${item.engagement?.humanViews ?? item.previewViews}× · first ${new Date(item.engagement?.firstHumanViewAt || item.previewFirstViewedAt).toLocaleString()}` : 'Not yet'}${item.engagement?.checkoutClicks ? ` · checkout ${item.engagement.checkoutClicks}×` : ''}</strong></div>` : ''}${item.sampleProjectId ? `<div class="info-card"><span>Real sample</span><strong>Project ${escapeHtml(item.sampleProjectId.slice(0, 8))} on the preview</strong></div>` : ''}${item.appliedProjectId ? `<div class="info-card"><span>Application</span><strong>Applied · project ${escapeHtml(item.appliedProjectId.slice(0, 8))}</strong></div>` : ''}</div>${qualification}${item.preview ? `<div class="preview-angle"><span>Campaign angle</span><h3>${escapeHtml(item.preview.campaignAngle)}</h3><p>${escapeHtml(item.preview.whyNow)}</p></div>` : ''}${email}<div class="actions">${actions}</div>${item.error ? `<p style="color:var(--red)">${escapeHtml(item.error)}</p>` : ''}</section>`;
  bindProspectActions();
}

function prospectActions(item, previewUrl) {
  const actions = [];
  if (item.input.contactEmail && !['unsubscribed', 'won'].includes(item.status)) {
    if (item.firstContactAt) actions.push(`<span>First contact sent ${escapeHtml(item.firstContactAt.slice(0, 10))}</span>`);
    else if (!item.sentAt && ['imported', 'failed', 'preview-ready'].includes(item.status)) {
      actions.push(`<button data-intro="${item.id}">Draft first email</button>`);
    }
    actions.push(`<button data-stop="${item.id}">Do not contact</button>`);
  }
  if (!['sent', 'won', 'unsubscribed'].includes(item.status)) actions.push(`<button data-generate="${item.id}">${item.preview ? 'Regenerate' : 'Generate preview'}</button>`);
  if (item.preview) actions.push(`<a href="${previewUrl}" target="_blank">Open Campaign Preview</a>`);
  if (item.preview) {
    const finished = state.projects.filter((project) => project.artifacts?.guidePages?.length && (!project.prospectId || project.prospectId === item.id));
    if (item.sampleProjectId) actions.push(`<button data-sample-remove="${item.id}">Remove real sample</button>`);
    else if (finished.length) actions.push(`<select data-sample-select="${item.id}"><option value="">Attach real sample…</option>${finished.map((project) => `<option value="${project.id}">${escapeHtml(project.intake.companyName)} · ${escapeHtml(project.id.slice(0, 8))}</option>`).join('')}</select>`);
  }
  if (item.status === 'preview-ready') actions.push(`<button class="primary" data-approve-prospect="${item.id}">Approve outreach</button>`);
  if (item.status === 'approved') actions.push(`<button class="primary" data-send="${item.id}">Send approved email</button>`);
  if (['sent', 'replied'].includes(item.status)) actions.push(`<button data-status="qualified" data-id="${item.id}">Mark qualified</button>`);
  if (['sent', 'replied', 'qualified'].includes(item.status)) actions.push(`<button class="primary" data-status="won" data-id="${item.id}">Mark won</button><button data-status="lost" data-id="${item.id}">Mark lost</button>`);
  return actions.join('');
}

function renderProjects() {
  const projects = state.projects;
  const active = projects.filter((item) => !['approved', 'failed'].includes(item.status)).length;
  const review = projects.filter((item) => item.status === 'client-review').length;
  const approved = projects.filter((item) => item.status === 'approved').length;
  const average = projects.length ? Math.round(projects.reduce((sum, item) => sum + item.progress, 0) / projects.length) : 0;
  $('#metrics').innerHTML = metric('Active projects', active, 'in queue') + metric('Awaiting review', review, 'client action') + metric('Approved', approved, 'delivered') + metric('Average progress', `${average}%`, 'all projects');
  $('#record-count').textContent = `${active} active`;
  $('#record-list').innerHTML = projects.length ? projects.map(projectRow).join('') : '<div class="empty">No projects yet.</div>';
  document.querySelectorAll('.project-record').forEach((button) => button.onclick = () => { state.selected = button.dataset.id; render(); });
  const project = projects.find((item) => item.id === state.selected);
  renderProjectDetail(project);
  renderActivity(project);
}

function metric(label, value, note) { return `<div class="metric"><span>${label}</span><b>${value}</b><small>${note}</small></div>`; }
function projectRow(item) { return `<button class="project-row project-record ${item.id === state.selected ? 'active' : ''}" data-id="${item.id}"><strong>${escapeHtml(item.intake.companyName)}</strong><span>${escapeHtml(item.intake.sourceType)} · ${new Date(item.updatedAt).toLocaleDateString()}</span><small>${escapeHtml(item.status)}</small><div class="progress"><i style="width:${item.progress}%"></i></div></button>`; }

function renderProjectDetail(item) {
  if (!item) { emptyDetail('Select a project', 'Follow the source from intake to reviewed delivery.'); return; }
  const completed = Math.ceil(item.progress / 17);
  const quoteCheck = item.quality?.checks.find((check) => check.name === 'Quotes verified against source');
  const art = item.artifacts || {};
  const clips = (art.motionClips || []).length + (art.speakerClips || []).length;
  const deliverables = item.bundle ? [['Premium guide', `${item.bundle.sections.length} sections`], ['LinkedIn posts', item.bundle.linkedinPosts.length], ['Post visuals', (art.postCards || []).length || '—'], ['Carousel slides', (art.carouselSlides || []).length || '—'], ['Video clips', clips || '—'], ['Nurture emails', item.bundle.emails.length], ['Landing page', 'Ready'], ['Source references', item.bundle.sourceReferences.length]] : [['Production bundle', 'Generating']];
  const hasSource = Boolean(item.sourceFile || (item.transcript || '').trim()) || item.mode === 'demo';
  const START = { 'this-month': 'This month', 'next-month': 'Next month', exploring: 'Just exploring' };
  const mails = item.applicationEmails;
  const intakeCards = `<div class="info-card"><span>Recording</span><strong>${item.sourceFile ? 'Uploaded' : (item.transcript || '').trim() ? 'Transcript' : item.mode === 'demo' ? 'Demo source' : 'Missing: add it before payment'}</strong></div>${item.intake.sourceUrl ? `<div class="info-card"><span>Episode link</span><strong><a href="${escapeHtml(item.intake.sourceUrl)}" target="_blank" rel="noreferrer">Open ↗</a></strong></div>` : ''}${item.intake.episodeTitle ? `<div class="info-card"><span>Chosen episode</span><strong>${escapeHtml(item.intake.episodeTitle)}</strong></div>` : ''}${item.intake.startTiming ? `<div class="info-card"><span>Preferred start</span><strong>${escapeHtml(START[item.intake.startTiming] || item.intake.startTiming)}</strong></div>` : ''}${mails ? `<div class="info-card"><span>Application emails</span><strong>Client ${escapeHtml(mails.confirmation)} · you ${escapeHtml(mails.operator)}</strong></div>` : ''}${item.refundedAt ? '<div class="info-card"><span>Payment</span><strong>Refunded · guide page down</strong></div>' : ''}`;
  const payment = paymentControls(item, hasSource);
  const actions = payment + (item.artifacts ? `<a href="/api/projects/${item.id}/download/deliveryZip" data-download>Download bundle</a><a href="/review/${item.reviewToken}" target="_blank">Open client review</a><button class="primary" data-approve-project="${item.id}">Approve</button>` : `${hasSource && !item.refundedAt && ['intake', 'failed'].includes(item.status) && (item.paidAt || item.mode === 'demo') ? `<button class="primary" data-run="${item.id}">Run production</button>` : ''}<button${hasSource ? '' : ' class="primary"'} data-add-file="${item.id}">${hasSource ? 'Replace recording' : 'Add recording'}</button><button data-add-transcript="${item.id}">Paste transcript</button>`);
  $('#detail-panel').innerHTML = `<section class="project-detail"><div class="detail-head"><div><span class="overline">${escapeHtml(item.intake.sourceType)}</span><h2>${escapeHtml(item.intake.companyName)}</h2><p>${escapeHtml(item.bundle?.campaignAngle || item.intake.offer)}</p></div><span class="status-pill">${escapeHtml(item.status)}</span></div><div class="stage-track">${[0,1,2,3,4,5].map((index) => `<i class="stage ${index < completed ? 'done' : ''}"></i>`).join('')}</div><div class="detail-grid">${intakeCards}<div class="info-card"><span>Audience</span><strong>${escapeHtml(item.intake.audience)}</strong></div><div class="info-card"><span>Primary CTA</span><strong>${escapeHtml(item.intake.callToAction)}</strong></div><div class="info-card"><span>Quality gate</span><strong>${item.quality ? `${item.quality.score}/100 · ${item.quality.blockers.length ? 'Blocked' : 'Passed'}` : 'Waiting for content'}</strong></div>${item.status === 'intake' ? `<div class="info-card"><span>Next step</span><strong>${hasSource ? 'Confirm fit, then run production' : 'Get the recording or a transcript, then run production'}</strong></div>` : ''}${item.prospectId ? '<div class="info-card"><span>Lead source</span><strong>Campaign Preview outreach</strong></div>' : ''}${quoteCheck ? `<div class="info-card"><span>Quote check</span><strong>${escapeHtml(quoteCheck.detail)}</strong></div>` : ''}<div class="info-card"><span>Production mode</span><strong>${item.mode === 'live' ? 'Live OpenAI pipeline' : 'Deterministic demo'}</strong></div></div>${memoryCard(item)}<div class="deliverables">${deliverables.map(([name,count]) => `<div class="deliverable"><span>${name}</span><b>${count}</b></div>`).join('')}</div><div class="actions">${actions}</div>${art.designSummary ? `<p class="meta-note">Design: ${escapeHtml(art.designSummary)}</p>` : ''}${(art.notes || []).map((note) => `<p class="meta-note warn">${escapeHtml(note)}</p>`).join('')}${item.error ? `<p style="color:var(--red)">${escapeHtml(item.error)}</p>` : ''}</section>`;
  bindProjectActions();
}

function memoryCard(project) {
  const client = state.clients.find((item) => item.id === project.clientId);
  if (!client) return '';
  const { memory } = client;
  const summary = `${memory.voiceExamples.length} voice examples · ${memory.terminology.length} terms · ${memory.bannedPhrases.length} banned · ${memory.styleNotes.length} style notes · ${client.campaigns.length} approved months`;
  return `<div class="info-card" style="margin-top:12px;min-height:0"><span>Brand memory · ${escapeHtml(client.domain)}</span><strong>${escapeHtml(summary)}</strong><div class="actions" style="margin-top:12px"><button data-edit-memory="${client.id}">Edit brand memory</button></div></div>`;
}

function openMemory(clientId) {
  const client = state.clients.find((item) => item.id === clientId);
  if (!client) return;
  const form = $('#memory-form');
  form.dataset.clientId = client.id;
  $('#memory-title').textContent = client.companyName;
  form.terminology.value = client.memory.terminology.join('\n');
  form.bannedPhrases.value = client.memory.bannedPhrases.join('\n');
  form.styleNotes.value = client.memory.styleNotes.join('\n');
  form.voiceExamples.value = client.memory.voiceExamples.join('\n---\n');
  $('#memory-dialog').showModal();
}

function lines(value) { return value.split('\n').map((line) => line.trim()).filter((line) => line.length >= 2); }

function renderActivity(item) { $('#activity').innerHTML = item ? [...item.events].reverse().map((event) => `<div class="event ${event.type}"><time>${new Date(event.at).toLocaleString()}</time><p>${escapeHtml(event.message)}</p></div>`).join('') : '<div class="empty">Events appear here.</div>'; }
function emptyDetail(title, copy) { $('#detail-panel').innerHTML = `<div class="empty-detail"><span class="forge-icon">A</span><h2>${title}</h2><p>${copy}</p></div>`; }

function postJson(path, data) {
  return api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
}

function bindProspectActions() {
  document.querySelectorAll('[data-intro]').forEach((button) => button.onclick = async () => {
    const id = button.dataset.intro;
    const observation = prompt('Write one verified observation from the episode. Mention the episode or timestamp. No links.');
    if (!observation) return;
    try {
      const result = await postJson(`/api/prospects/${id}/intro`, { observation });
      await showManualSend(id, result.email, observation);
    } catch (error) { alert(error.message); }
  });
  document.querySelectorAll('[data-stop]').forEach((button) => button.onclick = async () => {
    const value = state.prospects.find(item => item.id === button.dataset.stop)?.input.contactEmail;
    if (!value || !confirm(`Stop all outreach to ${value}?`)) return;
    try { await postJson('/api/suppressions', { value }); await load(); }
    catch (error) { alert(error.message); }
  });
  document.querySelectorAll('[data-generate]').forEach((button) => button.onclick = () => act(`/api/prospects/${button.dataset.generate}/generate`));
  document.querySelectorAll('[data-approve-prospect]').forEach((button) => button.onclick = () => act(`/api/prospects/${button.dataset.approveProspect}/approve`));
  const setSample = async (id, projectId) => {
    try { await api(`/api/prospects/${id}/sample`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId }) }); }
    catch (error) { alert(error.message); }
    await load();
  };
  document.querySelectorAll('[data-sample-select]').forEach((select) => select.onchange = () => { if (select.value) void setSample(select.dataset.sampleSelect, select.value); });
  document.querySelectorAll('[data-sample-remove]').forEach((button) => button.onclick = () => setSample(button.dataset.sampleRemove, null));
  document.querySelectorAll('[data-send]').forEach((button) => button.onclick = async () => {
    const id = button.dataset.send;
    try {
      const result = await api(`/api/prospects/${id}/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }) });
      if (result.status === 'manual' && result.email) await showManualSend(id, result.email);
    } catch (error) { alert(error.message); }
    await load();
  });
  document.querySelectorAll('[data-status]').forEach((button) => button.onclick = async () => {
    const status = button.dataset.status;
    const note = prompt(status === 'won' ? 'Optional note or customer detail' : `Note for ${status}`, '') || '';
    await api(`/api/prospects/${button.dataset.id}/status`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status, note, conversionValue: status === 'won' ? 1500 : undefined }) });
    await load();
  });
}

function paymentControls(item, hasSource) {
  if (item.refundedAt || item.mode === 'demo') return '';
  if (item.paidAt) {
    const handoff = item.artifacts && !item.reviewSentAt
      ? `<button data-handoff="${item.id}">Mark review link sent</button>${item.pilotHandoffEmail === 'receipt' ? '<span>Receipt emailed</span>' : ''}`
      : item.reviewSentAt
        ? `<span>${item.pilotHandoffEmail === 'review' ? 'Review link emailed' : 'Review link sent'}</span>`
        : '';
    return `<span class="paid-pill">Paid</span>${handoff}`;
  }
  if (!hasSource && !item.artifacts) return '';
  const token = encodeURIComponent(item.reviewToken);
  const url = escapeHtml(`${state.settings.base}/pay/${token}?plan=pilot`);
  const checkout = state.settings.pilot
    ? `<button data-checkout="${url}">Copy $499 payment link</button>
       <a href="mailto:${encodeURIComponent(item.intake.contactEmail)}?subject=Afterword%20pilot&amp;body=${encodeURIComponent('Here is your $499 first campaign checkout link. Your 72-hour review window starts after payment and complete intake. ' + state.settings.base + '/pay/' + token + '?plan=pilot')}">Draft payment email</a>`
    : '<span>Stripe pilot not configured</span>';
  const sample = ['intake', 'failed'].includes(item.status)
    ? `<button data-sample-run="${item.id}">Run unpaid private sample</button>` : '';
  return `<span>Awaiting payment</span>${checkout}<button data-mark-paid="${item.id}">Confirm external payment</button>${sample}`;
}

function bindProjectActions() {
  document.querySelectorAll('[data-checkout]').forEach(button => button.onclick = async () => {
    try { await navigator.clipboard.writeText(button.dataset.checkout); button.textContent = 'Copied'; }
    catch { prompt('Copy this private payment link', button.dataset.checkout); }
  });
  document.querySelectorAll('[data-handoff]').forEach(button => button.onclick = () => {
    if (confirm('Have you sent the first review link? This starts the 14-day credit window.')) return act(`/api/projects/${button.dataset.handoff}/review-sent`);
  });
  document.querySelectorAll('[data-sample-run]').forEach(button => button.onclick = async () => {
    if (!confirm('Produce an unpaid sample? This uses production credits.')) return;
    try { await postJson(`/api/projects/${button.dataset.sampleRun}/run`, { sample: true }); await load(); }
    catch (error) { alert(error.message); }
  });
  document.querySelectorAll('[data-run]').forEach((button) => button.onclick = () => act(`/api/projects/${button.dataset.run}/run`));
  document.querySelectorAll('[data-add-file]').forEach((button) => button.onclick = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'audio/*,video/*';
    input.onchange = async () => {
      if (!input.files?.[0]) return;
      const body = new FormData();
      body.set('sourceFile', input.files[0]);
      button.textContent = 'Uploading…';
      try { await api(`/api/projects/${button.dataset.addFile}/source`, { method: 'POST', body }); } catch (error) { alert(error.message); }
      await load();
    };
    input.click();
  });
  document.querySelectorAll('[data-add-transcript]').forEach((button) => button.onclick = async () => {
    const transcript = prompt('Paste the full transcript (at least 200 characters)', '');
    if (!transcript) return;
    try { await api(`/api/projects/${button.dataset.addTranscript}/source`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ transcript }) }); } catch (error) { alert(error.message); }
    await load();
  });
  document.querySelectorAll('[data-edit-memory]').forEach((button) => button.onclick = () => openMemory(button.dataset.editMemory));
  document.querySelectorAll('[data-mark-paid]').forEach((button) => button.onclick = () => confirm('Have you verified receipt of external payment? This unlocks downloads.') && act(`/api/projects/${button.dataset.markPaid}/mark-paid`));
  document.querySelectorAll('[data-approve-project]').forEach((button) => button.onclick = () => act(`/api/projects/${button.dataset.approveProject}/approve`));
  document.querySelectorAll('[data-download]').forEach((link) => link.onclick = (event) => { event.preventDefault(); fetch(link.href, { headers: { 'x-adforge-key': state.key } }).then((response) => { if (!response.ok) throw new Error('Download failed'); return response.blob(); }).then((blob) => { const url = URL.createObjectURL(blob); const anchor = document.createElement('a'); anchor.href = url; anchor.download = 'afterword-delivery.zip'; anchor.click(); URL.revokeObjectURL(url); }); });
}

async function act(path) { try { await api(path, { method: 'POST' }); } catch (error) { alert(error.message); } await load(); }
function setView(view) { state.view = view; state.selected = currentList()[0]?.id || null; render(); }
// An inline form rather than prompt(): mobile browsers often suppress dialogs that open on page load.
function requestKey(message = '') {
  $('#record-list').innerHTML = '<div class="empty">Sign in to see prospects and projects.</div>';
  $('#detail-panel').innerHTML = `<form class="key-form" id="key-form"><span class="forge-icon">A</span><h2>Operator access</h2><p>Paste the operator key (Railway → adforge-render → Variables → ADFORGE_OPERATOR_KEY).</p><input type="password" name="key" autocomplete="current-password" placeholder="Operator key" required><button type="submit">Sign in</button>${message ? `<p class="key-error">${escapeHtml(message)}</p>` : ''}</form>`;
  $('#key-form').onsubmit = (event) => {
    event.preventDefault();
    const key = new FormData(event.target).get('key').trim();
    if (!key) return;
    state.key = key;
    sessionStorage.setItem('adforge-key', key);
    void load();
  };
  $('#key-form input').focus();
}
function escapeHtml(value) { const div = document.createElement('div'); div.textContent = String(value ?? ''); return div.innerHTML; }

async function showManualSend(id, email, observation = "") {
  const form = $('#send-form');
  form.to.value = email.to;
  form.subject.value = email.subject;
  form.body.value = email.body;
  form.dataset.prospectId = id;
  form.dataset.observation = observation;
  try { await navigator.clipboard.writeText(email.body); } catch { /* clipboard may be blocked; the text stays selectable */ }
  $('#send-dialog').showModal();
}
$('#close-send-dialog').onclick = () => $('#send-dialog').close();
$('#copy-send').onclick = async () => { const form = $('#send-form'); try { await navigator.clipboard.writeText(form.body.value); } catch { form.body.select(); } };
$('#send-form').onsubmit = async (event) => {
  event.preventDefault();
  const id = event.currentTarget.dataset.prospectId;
  try {
    const observation = event.currentTarget.dataset.observation;
    if (observation) await postJson(`/api/prospects/${id}/intro`, { observation, confirm: true });
    else await api(`/api/prospects/${id}/mark-sent`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }) });
    $('#send-dialog').close();
  } catch (error) { alert(error.message); }
  await load();
};

$('#nav-prospects').onclick = () => setView('prospects');
$('#nav-production').onclick = () => setView('production');
$('#primary-action').onclick = () => $(state.view === 'prospects' ? '#prospect-dialog' : '#project-dialog').showModal();
$('#close-project-dialog').onclick = () => $('#project-dialog').close();
$('#close-prospect-dialog').onclick = () => $('#prospect-dialog').close();
$('#close-memory-dialog').onclick = () => $('#memory-dialog').close();
$('#memory-form').onsubmit = async (event) => {
  event.preventDefault();
  const form = event.target;
  const memory = {
    terminology: lines(form.terminology.value),
    bannedPhrases: lines(form.bannedPhrases.value),
    styleNotes: lines(form.styleNotes.value),
    voiceExamples: form.voiceExamples.value.split(/\n\s*-{3,}\s*\n/).map((post) => post.trim()).filter((post) => post.length >= 20),
  };
  try { await api(`/api/clients/${form.dataset.clientId}/memory`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(memory) }); $('#memory-dialog').close(); await load(); }
  catch (error) { alert(error.message); }
};
$('#set-key').onclick = () => requestKey();
$('#refresh').onclick = load;
$('#create-demo').onclick = async () => { await api('/api/projects/demo/create', { method: 'POST' }); await load(); };
$('#demo-prospect').onclick = async () => { const item = await api('/api/prospects/demo/create', { method: 'POST' }); state.selected = item.id; await load(); };
$('#generate-batch').onclick = async () => { await api('/api/prospects/batch/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) }); await load(); };
$('#intake-form').onsubmit = async (event) => { event.preventDefault(); await submitForm(event, '/api/intake', '#project-dialog', 'Create project →'); };
$('#prospect-form').onsubmit = async (event) => { event.preventDefault(); await submitForm(event, '/api/prospects/import', '#prospect-dialog', 'Import prospects →'); };

async function submitForm(event, path, dialogSelector, idleLabel) {
  const button = event.submitter;
  button.disabled = true;
  button.textContent = 'Working…';
  try { await api(path, { method: 'POST', body: new FormData(event.target) }); event.target.reset(); $(dialogSelector).close(); await load(); }
  catch (error) { alert(error.message); }
  finally { button.disabled = false; button.textContent = idleLabel; }
}

void load();
// Do not poll while the sign-in form is open: each refresh would clear the field being typed in.
setInterval(() => { if (!document.querySelector('#key-form')) void load(); }, 5000);
