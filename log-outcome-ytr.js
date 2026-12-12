// YTR Log Outcome popup (live). Loaded in GHL agency Custom JS by a small loader that only runs in
// the YTR subaccount. Saves through the Signal "log-outcome" edge function; holds no keys.
// Cards are matched to appointments by date + time + calendar name + GHL status (GHL puts no
// appointment id on the card). Calendly twin copies share one outcome (handled server-side).
(function () {
  // ─── CONFIG ───────────────────────────────────────────────────────────────
  const LOCATION_ID = "02LZUyzUyYJtMyHPefKF";        // YouTube Rainmakers subaccount
  const API = "https://rjldtbrwguftbacpbhhr.supabase.co/functions/v1/log-outcome";
  // Contact Notes = person-written GHL notes (sent by the log-outcome function; workflow notes skipped).
  const DEBUG = true;

  // No "Rescheduled": GHL records reschedules itself (same appt moves; Calendly = cancel + new appt).
  // No "Scheduled": the popup logs what happened on a call; "not happened yet" is just no log.
  const CALL_STATUS_OPTIONS  = ['Showed', 'No Show', 'Cancelled'];
  const CALL_OUTCOME_OPTIONS = ['WON', 'PIF', 'Deposit Made', 'Follow Up Scheduled', 'Need To Follow Up', 'Not Sold', 'Not Qualified'];
  const SETTER_OPTIONS       = ['Stephanie Witzkoski'];
  const CLOSER_OPTIONS       = ['Jeff Hampton', 'Mike Hollen'];
  const LEAD_QUALITY_OPTIONS = ['High Value', 'Qualified', 'So-So', 'Low Quality', 'Bad Lead'];
  const CALL_QUALITY_OPTIONS = ['Excellent Call', 'Good Call', 'Average Call', 'Weak Call', 'Bad Call'];

  const PILL_COLORS = {
    'Showed':    { bg: '#dcfce7', fg: '#166534' },
    'No Show':   { bg: '#fee2e2', fg: '#991b1b' },
    'Cancelled': { bg: '#f3f4f6', fg: '#4b5563' },
    'Rescheduled': { bg: '#fef3c7', fg: '#92400e' },
  };

  if (window.__ytrLogOutcomeV1) return;
  window.__ytrLogOutcomeV1 = true;

  function log(...args) { if (DEBUG) console.log('[YTRLogOutcome]', ...args); }
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // Re-checked on every call, so switching subaccounts inside GHL works without a reload.
  function onYtr() { return window.location.pathname.match(/location\/([^\/]+)/)?.[1] === LOCATION_ID; }
  function getContactId() {
    const m = window.location.pathname.match(/contacts\/detail\/([A-Za-z0-9]+)/);
    return m ? m[1] : null;
  }

  // ─── MONEY FORMATTING ──────────────────────────────────────────────────────
  function formatMoneyLive(raw) {
    let v = String(raw).replace(/[^0-9.]/g, '');
    const dot = v.indexOf('.');
    if (dot !== -1) v = v.slice(0, dot + 1) + v.slice(dot + 1).replace(/\./g, '');
    let [int, dec] = v.split('.');
    const intFmt = int ? int.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : (dec !== undefined ? '0' : '');
    return dec !== undefined ? `${intFmt}.${dec.slice(0, 2)}` : intFmt;
  }
  function finalizeMoney(raw) {
    const n = parseFloat(String(raw).replace(/[^0-9.]/g, ''));
    if (isNaN(n)) return '';
    return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function attachMoneyFormatting(el) {
    if (!el) return;
    el.addEventListener('input', () => { el.value = formatMoneyLive(el.value); });
    el.addEventListener('blur',  () => { el.value = finalizeMoney(el.value); });
  }

  // ─── CAPTURE: appointment id from GHL URLs (status-change auto-open) ──
  let currentAppointmentId = null;
  function extractApptIdFromUrl(url) {
    const match = String(url).match(/appointments\/([a-zA-Z0-9]{15,})/);
    if (match) currentAppointmentId = match[1];
  }
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    try { if (onYtr()) extractApptIdFromUrl(url); } catch (e) {}
    return origOpen.apply(this, arguments);
  };
  const origFetch = window.fetch;
  window.fetch = function (input) {
    const result = origFetch.apply(this, arguments);
    try {
      const url = typeof input === 'string' ? input : input?.url || '';
      if (onYtr()) extractApptIdFromUrl(url);
    } catch (e) {}
    return result;
  };

  // ─── DATA FROM SIGNAL ──────────────────────────────────────────────────────
  const notesByContact = {};   // contactId -> [{ date_added, body }] or null if GHL notes failed
  let locationTz = 'America/Chicago';
  const apptsByContact = {};   // contactId -> { at, list, promise }
  async function loadAppts(contactId, force) {
    const cached = apptsByContact[contactId];
    if (!force && cached && (cached.list || cached.promise) && Date.now() - cached.at < 120000) {
      return cached.list || cached.promise;
    }
    const promise = (async () => {
      const res = await origFetch(`${API}?location_id=${LOCATION_ID}&contact_id=${encodeURIComponent(contactId)}`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      notesByContact[contactId] = body.contact_notes ?? null;
      if (body.timezone) locationTz = body.timezone;
      return body.appointments || [];
    })();
    apptsByContact[contactId] = { at: Date.now(), promise };
    try {
      const list = await promise;
      apptsByContact[contactId] = { at: Date.now(), list };
      return list;
    } catch (e) {
      delete apptsByContact[contactId];
      throw e;
    }
  }

  // ─── CARD MATCHING ─────────────────────────────────────────────────────────
  const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const GHL_LABEL = { confirmed: 'Confirmed', showed: 'Showed', noshow: 'No Show', cancelled: 'Cancelled', new: 'Unconfirmed', invalid: 'Invalid' };
  function cardDateTimeKey(startLocal) {
    const m = String(startLocal).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
    if (!m) return null;
    const h = parseInt(m[4], 10);
    return { date: `${MONTHS[parseInt(m[2], 10) - 1]} ${parseInt(m[3], 10)}, ${m[1]}`, time: `${(h % 12) || 12}:${m[5]} ${h >= 12 ? 'pm' : 'am'}` };
  }
  function leafTexts(card) {
    return [...card.querySelectorAll('p, span, div')]
      .filter(e => e.children.length === 0 && !e.closest('.ytrlo-log-btn'))
      .map(e => e.textContent.trim()).filter(Boolean);
  }
  function pillEl(card) { return card.querySelector('#appointment-status-tag'); }
  function pillTextEl(pill) {
    if (!pill) return null;
    const leaves = [...pill.querySelectorAll('*')].filter(e => e.children.length === 0 && e.textContent.trim());
    return leaves[0] || pill;
  }
  // GHL's own label for the pill, even after we relabel it.
  function ghlPillLabel(card) {
    const pill = pillEl(card);
    const t = pillTextEl(pill);
    if (!t) return '';
    const now = t.textContent.trim();
    if (pill.dataset.ytrloSet && now === pill.dataset.ytrloSet) return pill.dataset.ytrloOrig || now;
    pill.dataset.ytrloOrig = now;
    delete pill.dataset.ytrloSet;
    return now;
  }
  function cardClock(leaves) {
    for (const s of leaves) {
      const m = s.match(/(?:^|[^\d])(\d{1,2}):(\d{2})\s*(am|pm)\b/);
      if (m) return `${parseInt(m[1], 10)}:${m[2]} ${m[3]}`;
    }
    return null;
  }
  function matchCard(card, list) {
    const leaves = leafTexts(card).map(s => s.toLowerCase());
    const status = ghlPillLabel(card).toLowerCase();
    const clock = cardClock(leaves);
    const hits = list.filter(a => {
      const k = cardDateTimeKey(a.start_local);
      if (!k) return false;
      const hasDate = leaves.some(s => s.includes(k.date.toLowerCase()));
      const hasTime = clock === k.time;
      const hasCal = !!a.calendar_name && leaves.some(s => s === a.calendar_name.toLowerCase());
      const label = (GHL_LABEL[a.ghl_status] || a.ghl_status || '').toLowerCase();
      return hasDate && hasTime && hasCal && (!status || status === label);
    });
    return hits.length === 1 ? hits[0] : null;
  }

  function clearPill(pill, t) {
    if (!pill.dataset.ytrloSet) return;
    if (t.textContent.trim() === pill.dataset.ytrloSet && pill.dataset.ytrloOrig) t.textContent = pill.dataset.ytrloOrig;
    delete pill.dataset.ytrloSet;
    pill.style.background = ''; pill.style.color = ''; t.style.color = '';
  }
  function relabelPill(card, appt) {
    const pill = pillEl(card);
    const t = pillTextEl(pill);
    if (!pill || !t) return;
    const want = appt && appt.effective_status;
    const ghlLabel = appt && (GHL_LABEL[appt.ghl_status] || appt.ghl_status);
    if (!appt || !want || want === ghlLabel) { clearPill(pill, t); return; }
    if (t.textContent.trim() === want) return;
    pill.dataset.ytrloOrig = ghlLabel;
    pill.dataset.ytrloSet = want;
    t.textContent = want;
    const c = PILL_COLORS[want];
    if (c) { pill.style.background = c.bg; pill.style.color = c.fg; t.style.color = c.fg; }
  }

  // ─── STYLES ───────────────────────────────────────────────────────────────
  const style = document.createElement('style');
  style.textContent = `
    #ytrlo-overlay {
      position: fixed; inset: 0; background: rgba(0,0,0,0.45);
      display: flex; align-items: center; justify-content: center;
      z-index: 999999; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      animation: ytrloFadeIn 0.18s ease;
    }
    @keyframes ytrloFadeIn { from { opacity:0 } to { opacity:1 } }
    #ytrlo-modal {
      background: #fff; border-radius: 12px; width: 600px; max-width: 95vw;
      max-height: 90vh; overflow-y: auto; box-shadow: 0 20px 60px rgba(0,0,0,0.25);
      animation: ytrloSlideUp 0.2s ease;
    }
    @keyframes ytrloSlideUp { from { transform: translateY(16px); opacity:0 } to { transform: translateY(0); opacity:1 } }
    #ytrlo-modal .om-header {
      padding: 20px 24px 16px; border-bottom: 1px solid #f0f0f0;
      display: flex; align-items: center; gap: 10px;
    }
    #ytrlo-modal .om-close {
      margin-left: auto; background: none; border: none; cursor: pointer;
      color: #9ca3af; padding: 4px; border-radius: 5px; font-size: 20px;
      transition: color 0.15s, background 0.15s; flex-shrink: 0;
    }
    #ytrlo-modal .om-close:hover { color: #374151; background: #f3f4f6; }
    #ytrlo-modal .om-icon {
      width: 36px; height: 36px; border-radius: 8px; background: #f0fdfa;
      display: flex; align-items: center; justify-content: center; flex-shrink: 0;
    }
    #ytrlo-modal .om-icon svg { width:18px; height:18px; }
    #ytrlo-modal .om-header h2 { margin: 0; font-size: 16px; font-weight: 600; color: #111827; }
    #ytrlo-modal .om-appt-name { margin: 3px 0 0; font-size: 13px; color: #0d9488; font-weight: 500; }
    #ytrlo-modal .om-appt-time { margin: 1px 0 0; font-size: 12px; color: #9ca3af; }
    #ytrlo-modal .om-body { padding: 20px 24px; }
    #ytrlo-modal .om-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
    #ytrlo-modal .om-field { display: flex; flex-direction: column; gap: 5px; }
    #ytrlo-modal .om-field.full { grid-column: 1 / -1 !important; }
    #ytrlo-modal .om-section {
      grid-column: 1 / -1 !important; font-size: 11px; font-weight: 700; color: #9ca3af;
      text-transform: uppercase; letter-spacing: 0.06em; padding-top: 6px;
      border-top: 1px solid #f0f0f0; margin-top: 2px; width: 100%;
    }
    #ytrlo-modal .om-field label { font-size: 13px; font-weight: 500; color: #374151; }
    #ytrlo-modal .om-field select,
    #ytrlo-modal .om-field input,
    #ytrlo-modal .om-field textarea {
      padding: 8px 11px; border: 1.5px solid #e5e7eb; border-radius: 7px;
      font-size: 14px; color: #111827; background: #fff; outline: none;
      transition: border-color 0.15s, box-shadow 0.15s;
      font-family: inherit; width: 100%; box-sizing: border-box;
    }
    #ytrlo-modal .om-field select:focus,
    #ytrlo-modal .om-field input:focus,
    #ytrlo-modal .om-field textarea:focus {
      border-color: #0d9488; box-shadow: 0 0 0 3px rgba(13,148,136,0.12);
    }
    #ytrlo-modal .om-field textarea { resize: vertical; min-height: 72px; }
    #ytrlo-modal .om-notes {
      background: #f9fafb; border: 1.5px solid #e5e7eb; border-radius: 7px;
      max-height: 220px; overflow-y: auto; padding: 4px 11px; font-size: 13px; color: #374151;
    }
    #ytrlo-modal .om-note { padding: 8px 0; }
    #ytrlo-modal .om-note + .om-note { border-top: 1px solid #e5e7eb; }
    #ytrlo-modal .om-note-date { font-size: 12px; font-weight: 600; color: #6b7280; margin-bottom: 3px; }
    #ytrlo-modal .om-note-body { white-space: pre-wrap; word-break: break-word; }
    #ytrlo-modal .om-notes-empty { padding: 8px 0; color: #9ca3af; }
    #ytrlo-modal .om-notes-retry {
      background: none; border: none; padding: 0; font: inherit; font-weight: 600;
      color: #0d9488; text-decoration: underline; cursor: pointer;
    }
    #ytrlo-modal .om-notes-retry:disabled { color: #9ca3af; cursor: wait; text-decoration: none; }
    /* GHL strips the native select arrow, so draw our own chevron */
    #ytrlo-modal .om-field select {
      appearance: none; -webkit-appearance: none; -moz-appearance: none;
      padding-right: 32px;
      background-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%236b7280' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'><polyline points='6 9 12 15 18 9'/></svg>");
      background-repeat: no-repeat; background-position: right 11px center;
      cursor: pointer;
    }
    #ytrlo-modal .om-footer {
      padding: 16px 24px; border-top: 1px solid #f0f0f0;
      display: flex; justify-content: flex-end; gap: 10px;
    }
    #ytrlo-modal .om-btn {
      padding: 9px 22px; border-radius: 7px; font-size: 14px; font-weight: 600;
      cursor: pointer; border: none; transition: all 0.15s; font-family: inherit;
    }
    #ytrlo-modal .om-btn:disabled { opacity: 0.6; cursor: wait; }
    #ytrlo-modal .om-btn-primary { background: #0d9488; color: #fff; }
    #ytrlo-modal .om-btn-primary:hover { background: #0f766e; }
    #ytrlo-modal .om-btn-cancel { background: none; color: #374151; border: 1.5px solid #e5e7eb; }
    #ytrlo-modal .om-btn-cancel:hover { background: #f9fafb; }
    #ytrlo-modal .om-msg {
      display: none; padding: 10px 14px; border-radius: 7px; font-size: 13px; font-weight: 500; margin-bottom: 16px;
    }
    #ytrlo-modal .om-msg.info  { display: block; background: #f0fdfa; border: 1px solid #99f6e4; color: #115e59; }
    #ytrlo-modal .om-msg.error { display: block; background: #fef2f2; border: 1px solid #fecaca; color: #991b1b; }
    .ytrlo-log-btn {
      width: 100%; margin-top: 10px; padding: 7px 0;
      background: #f0fdfa; border: none; border-radius: 7px;
      font-size: 13px; font-weight: 600; color: #0f766e;
      cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 6px;
      transition: background 0.15s;
    }
    .ytrlo-log-btn:hover { background: #ccfbf1; }
  `;
  document.head.appendChild(style);

  function formatStartLocal(startLocal) {
    const k = cardDateTimeKey(startLocal);
    return k ? `${k.date} · ${k.time.toUpperCase()}` : '';
  }

  // ─── BUILD MODAL HTML (option lists are fixed strings; all data goes in via .value) ──
  function buildModal(apptName, apptDateTime) {
    const o = (options) => options.map(opt => `<option>${esc(opt)}</option>`).join('');
    const overlay = document.createElement('div');
    overlay.id = 'ytrlo-overlay';
    overlay.innerHTML = `
      <div id="ytrlo-modal">
        <div class="om-header">
          <div class="om-icon">
            <svg viewBox="0 0 24 24" fill="none" stroke="#0d9488" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11"/>
            </svg>
          </div>
          <div>
            <h2>Log Call Outcome</h2>
            ${apptName     ? `<p class="om-appt-name">${esc(apptName)}</p>` : ''}
            ${apptDateTime ? `<p class="om-appt-time">${esc(apptDateTime)}</p>` : ''}
          </div>
          <button class="om-close" id="ytrlo-close-btn">&#x2715;</button>
        </div>
        <div class="om-body">
          <div class="om-msg" id="ytrlo-msg"></div>
          <div class="om-grid">

            <div class="om-section">Call</div>
            <div class="om-field">
              <label>Call Status</label>
              <select id="ytrlo-call-status"><option value="">Select...</option>${o(CALL_STATUS_OPTIONS)}</select>
            </div>
            <div class="om-field">
              <label>Call Outcome</label>
              <select id="ytrlo-call-outcome"><option value="">Select...</option>${o(CALL_OUTCOME_OPTIONS)}</select>
            </div>

            <div class="om-section">Team</div>
            <div class="om-field">
              <label>Setter</label>
              <select id="ytrlo-setter"><option value="">Select...</option>${o(SETTER_OPTIONS)}</select>
            </div>
            <div class="om-field">
              <label>Closer</label>
              <select id="ytrlo-closer"><option value="">Select...</option>${o(CLOSER_OPTIONS)}</select>
            </div>

            <div class="om-section">Payment</div>
            <div class="om-field">
              <label>Cash Collected</label>
              <input type="text" inputmode="decimal" id="ytrlo-cash-collected" placeholder="e.g. 12,500" />
            </div>
            <div class="om-field">
              <label>Total Price</label>
              <input type="text" inputmode="decimal" id="ytrlo-total-price" placeholder="e.g. 12,500" />
            </div>

            <div class="om-section">Quality</div>
            <div class="om-field">
              <label>Lead Quality</label>
              <select id="ytrlo-lead-quality"><option value="">Select...</option>${o(LEAD_QUALITY_OPTIONS)}</select>
            </div>
            <div class="om-field">
              <label>Call Quality</label>
              <select id="ytrlo-call-quality"><option value="">Select...</option>${o(CALL_QUALITY_OPTIONS)}</select>
            </div>

            <div class="om-section">Notes</div>
            <div class="om-field full">
              <label>Contact Notes <span style="color:#9ca3af;font-weight:400;text-transform:none;letter-spacing:0;">(from GHL, read only)</span></label>
              <div class="om-notes" id="ytrlo-contact-notes"></div>
            </div>
            <div class="om-field full">
              <label>Appointment Notes</label>
              <textarea id="ytrlo-notes" placeholder="Any notes..."></textarea>
            </div>

            <div class="om-section">Recordings</div>
            <div class="om-field full">
              <label>Setter Call Recording</label>
              <input type="url" id="ytrlo-setter-recording" placeholder="https://..." />
            </div>
            <div class="om-field full">
              <label>Sales Call Recording</label>
              <input type="url" id="ytrlo-sales-recording" placeholder="https://..." />
            </div>

          </div>
        </div>
        <div class="om-footer">
          <button class="om-btn om-btn-cancel" id="ytrlo-skip-btn">Skip for now</button>
          <button class="om-btn om-btn-primary" id="ytrlo-submit-btn">Save Outcome</button>
        </div>
      </div>
    `;
    return overlay;
  }

  // Select a value; if it's not in the list (legacy/off-list), add it so nothing is lost.
  function setSelect(id, value) {
    const el = document.getElementById(id);
    if (!el || value == null || value === '') return;
    if (![...el.options].some(op => op.value === value)) {
      const op = document.createElement('option');
      op.value = value; op.textContent = value;
      el.appendChild(op);
    }
    el.value = value;
  }
  function moneyText(n) { return n == null || n === '' ? '' : finalizeMoney(String(n)); }

  function showMsg(kind, text) {
    const msg = document.getElementById('ytrlo-msg');
    if (!msg) return;
    msg.className = `om-msg ${kind}`;
    msg.textContent = text;
    msg.scrollIntoView({ block: 'nearest' });
  }

  function formatNoteDate(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
      timeZone: locationTz, month: 'short', day: 'numeric', year: 'numeric',
      hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    }).formatToParts(d).map(p => [p.type, p.value]));
    return `${parts.month} ${parts.day}, ${parts.year} · ${parts.hour}:${parts.minute} ${parts.dayPeriod} ${parts.timeZoneName}`;
  }
  // Newest first: date + time line, the note under it, a divider before the next one.
  function renderNotes(box, notes, contactId) {
    if (!box) return;
    box.textContent = '';
    if (notes === null) {
      const fail = document.createElement('div');
      fail.className = 'om-notes-empty';
      fail.textContent = "Couldn't load the team's notes right now. ";
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'om-notes-retry';
      retry.textContent = 'Try again';
      // Reloads only the notes, never the cached appointment list (a save may have just refreshed it).
      retry.addEventListener('click', async () => {
        retry.disabled = true;
        retry.textContent = 'Loading...';
        let fresh = null;
        try {
          const res = await origFetch(`${API}?location_id=${LOCATION_ID}&contact_id=${encodeURIComponent(contactId)}`);
          const body = await res.json().catch(() => ({}));
          if (res.ok) fresh = body.contact_notes ?? null;
        } catch (e) { log('notes retry failed', e.message); }
        if (fresh !== null) notesByContact[contactId] = fresh;
        if (box.isConnected) renderNotes(box, fresh, contactId);
      });
      fail.appendChild(retry);
      box.appendChild(fail);
      return;
    }
    if (!Array.isArray(notes) || !notes.length) {
      const empty = document.createElement('div');
      empty.className = 'om-notes-empty';
      empty.textContent = 'No notes written by the team yet.';
      box.appendChild(empty);
      return;
    }
    notes.forEach(n => {
      const item = document.createElement('div');
      item.className = 'om-note';
      const date = document.createElement('div');
      date.className = 'om-note-date';
      date.textContent = formatNoteDate(n.date_added);
      const body = document.createElement('div');
      body.className = 'om-note-body';
      body.textContent = n.body;
      item.append(date, body);
      box.appendChild(item);
    });
  }

  // ─── SHOW MODAL ───────────────────────────────────────────────────────────
  function showModal(contactId, appt, subtitle, statusOverride) {
    if (document.getElementById('ytrlo-overlay')) return;
    log('Showing modal | contactId:', contactId, '| appointmentId:', appt && appt.id);
    const overlay = buildModal(subtitle || '', appt ? formatStartLocal(appt.start_local) : '');
    document.body.appendChild(overlay);

    let saving = false;
    const close = () => { if (!saving) overlay.remove(); };
    document.getElementById('ytrlo-close-btn').addEventListener('click', close);
    document.getElementById('ytrlo-skip-btn').addEventListener('click', close);
    attachMoneyFormatting(document.getElementById('ytrlo-cash-collected'));
    attachMoneyFormatting(document.getElementById('ytrlo-total-price'));
    renderNotes(document.getElementById('ytrlo-contact-notes'), notesByContact[contactId], contactId);

    const submit = document.getElementById('ytrlo-submit-btn');
    if (!appt) {
      showMsg('error', "Can't tell which appointment this card is, so nothing can be saved here. Refresh the page and try again, or tell Ed which contact this was.");
      submit.disabled = true;
      return;
    }

    const p = appt.outcome || {};
    setSelect('ytrlo-call-status', p.call_status);
    setSelect('ytrlo-call-outcome', p.call_outcome);
    setSelect('ytrlo-setter', p.setter);
    setSelect('ytrlo-closer', p.closer);
    setSelect('ytrlo-lead-quality', p.lead_quality);
    setSelect('ytrlo-call-quality', p.call_quality);
    document.getElementById('ytrlo-cash-collected').value = moneyText(p.cash_collected);
    document.getElementById('ytrlo-total-price').value = moneyText(p.total_price);
    document.getElementById('ytrlo-notes').value = p.notes || '';
    document.getElementById('ytrlo-setter-recording').value = p.setter_recording || '';
    // Empty box: fill from the read.ai recording Signal already attached to this call (still editable).
    const salesRec = document.getElementById('ytrlo-sales-recording');
    // Only before the first save, so a link someone cleared on purpose stays cleared.
    const readaiRec = /^https?:\/\//i.test(appt.recording_url || '') && appt.recording_url.length <= 1000 ? appt.recording_url : '';
    salesRec.value = appt.outcome ? (p.sales_recording || '') : readaiRec;
    if (!appt.outcome && readaiRec) salesRec.title = 'Filled in from the read.ai recording in Signal';
    if (appt.outcome && appt.outcome.updated_at) {
      showMsg('info', `Last saved ${new Date(appt.outcome.updated_at).toLocaleString()}${p.logged_by ? ' by ' + p.logged_by : ''}.`);
    }
    if (statusOverride) {
      const el = document.getElementById('ytrlo-call-status');
      for (const opt of el.options) {
        if (opt.text.toLowerCase() === String(statusOverride).toLowerCase()) { opt.selected = true; break; }
      }
    }

    submit.addEventListener('click', async () => {
      if (saving) return;
      if (!onYtr() || getContactId() !== contactId) {
        showMsg('error', 'You moved to another contact or account. Close this and open Log Outcome again.');
        return;
      }
      // New id per click: the disabled button stops double sends, and an edited retry is a new save.
      const requestId = (crypto.randomUUID && crypto.randomUUID()) || `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
      const v = (id) => document.getElementById(id).value;
      const payload = {
        location_id: LOCATION_ID,
        contact_id: contactId,
        appointment_id: appt.id,
        request_id: requestId,
        logged_by: '',
        fields: {
          call_status: v('ytrlo-call-status'),
          call_outcome: v('ytrlo-call-outcome'),
          setter: v('ytrlo-setter'),
          closer: v('ytrlo-closer'),
          cash_collected: v('ytrlo-cash-collected'),
          total_price: v('ytrlo-total-price'),
          lead_quality: v('ytrlo-lead-quality'),
          call_quality: v('ytrlo-call-quality'),
          setter_recording: v('ytrlo-setter-recording').trim(),
          sales_recording: v('ytrlo-sales-recording').trim(),
          notes: v('ytrlo-notes'),
        },
      };
      saving = true;
      submit.disabled = true;
      submit.textContent = 'Saving...';
      try {
        const res = await origFetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body.ok) throw new Error(body.error || `HTTP ${res.status}`);
        log('Saved', body);
        const failed = (body.ghl || []).filter(g => String(g.result).startsWith('failed'));
        const noteFailed = String(body.note || '').startsWith('failed');
        const both = (body.linked || []).length > 1 ? ' (both calendar copies)' : '';
        const problems = [failed.length ? 'the status change' : null, noteFailed ? 'the note on the Notes tab' : null].filter(Boolean);
        showMsg(problems.length ? 'error' : 'info',
          problems.length
            ? `Saved${both}, but GHL didn't accept ${problems.join(' or ')}. Tell Ed.`
            : `Saved${both}.`);
        if (noteFailed) failed.push({ result: 'note failed' });
        await loadAppts(contactId, true).catch(() => {});
        refreshPills();
        saving = false;
        if (!failed.length) setTimeout(close, 1200);
        else { submit.textContent = 'Save Outcome'; submit.disabled = false; }
      } catch (e) {
        console.error('[YTRLogOutcome] save failed', e);
        saving = false;
        showMsg('error', `Not saved: ${e.message}`);
        submit.textContent = 'Save Outcome';
        submit.disabled = false;
      }
    });
  }

  async function openForCard(card, statusOverride) {
    const contactId = getContactId();
    if (!contactId) return;
    const subtitle = leafTexts(card)[0] || 'Sales Call';
    try {
      let list = await loadAppts(contactId, notesByContact[contactId] === null);
      let appt = matchCard(card, list);
      if (!appt) { list = await loadAppts(contactId, true); appt = matchCard(card, list); }
      if (!onYtr() || getContactId() !== contactId) return;
      showModal(contactId, appt, subtitle, statusOverride);
    } catch (e) {
      console.error('[YTRLogOutcome] load failed', e);
      notesByContact[contactId] = null;
      showModal(contactId, null, subtitle, statusOverride);
      showMsg('error', `Couldn't load this contact's appointments (${e.message}). Close this and click Log Outcome again.`);
    }
  }

  // ─── STATUS CHANGE DETECTION (auto-open modal after status update) ─────────
  let pendingStatus = null;
  let pendingStatusTime = 0;
  function setPending(status) { pendingStatus = status; pendingStatusTime = Date.now(); log('Pending status:', status); }
  function consumePending() {
    if (!pendingStatus) return null;
    if (Date.now() - pendingStatusTime > 60000) { pendingStatus = null; return null; }
    const s = pendingStatus; pendingStatus = null; return s;
  }
  const STATUS_VALUES = ['show', 'showed', 'no show', 'no-show', 'rescheduled', 'canceled', 'cancelled', 'booked'];

  document.addEventListener('change', (e) => {
    if (!onYtr()) return;
    const el = e.target;
    if (el.tagName !== 'SELECT' || el.closest('#ytrlo-overlay')) return;
    const v = (el.value || '').toLowerCase().trim();
    if (STATUS_VALUES.some(s => v.includes(s))) setPending(el.value);
  }, true);
  document.addEventListener('click', (e) => {
    if (!onYtr()) return;
    const text = e.target.textContent?.trim();
    if (!text) return;
    const lower = text.toLowerCase();
    if (STATUS_VALUES.some(s => lower.includes(s))) {
      const isOption = e.target.closest('ul, [role="listbox"], [class*="dropdown"], [class*="select-option"], [class*="list-item"]');
      if (isOption) setPending(text);
    }
  }, true);

  const listenedButtons = new WeakSet();
  function attachSaveListeners() {
    document.querySelectorAll('button').forEach(btn => {
      const text = btn.textContent.trim();
      if ((text === 'Save' || text === 'Save Changes') && !listenedButtons.has(btn)) {
        listenedButtons.add(btn);
        btn.addEventListener('click', () => {
          if (!onYtr()) return;
          const status = consumePending();
          const contactId = getContactId();
          if (!status || !contactId || !currentAppointmentId) return;
          setTimeout(async () => {
            try {
              const list = await loadAppts(contactId, true);
              const appt = list.find(a => a.id === currentAppointmentId) || null;
              showModal(contactId, appt, 'Appointment status updated', status);
            } catch (e) { console.error('[YTRLogOutcome] auto-open failed', e); }
          }, 700);
        }, true);
      }
    });
  }

  // ─── LOG OUTCOME BUTTONS + PILLS ───────────────────────────────────────────
  function cards() { return [...document.querySelectorAll('.contact-appointment-card')]; }

  function injectLogButtons() {
    cards().forEach(card => {
      if (card.querySelector('.ytrlo-log-btn')) return;
      const btn = document.createElement('button');
      btn.className = 'ytrlo-log-btn';
      btn.innerHTML = `
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
          <path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11"/>
        </svg>
        Log Outcome
      `;
      btn.addEventListener('click', (e) => { e.stopPropagation(); openForCard(card, null); });
      card.appendChild(btn);
    });
  }

  let pillTimer = null;
  function refreshPills() {
    const contactId = getContactId();
    if (!contactId || !cards().length) return;
    const cached = apptsByContact[contactId];
    if (!cached || !cached.list) {
      loadAppts(contactId).then(() => refreshPills()).catch(e => log('pill load failed', e.message));
      return;
    }
    cards().forEach(card => relabelPill(card, matchCard(card, cached.list)));
  }

  // ─── OBSERVE DOM ──────────────────────────────────────────────────────────
  // Coalesce: at most one scan per 250ms, even while GHL keeps re-rendering.
  const observer = new MutationObserver(() => {
    if (pillTimer || !onYtr()) return;
    pillTimer = setTimeout(() => {
      pillTimer = null;
      if (!onYtr()) return;
      attachSaveListeners();
      injectLogButtons();
      refreshPills();
    }, 250);
  });
  function start() {
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    if (onYtr()) { attachSaveListeners(); injectLogButtons(); refreshPills(); }
    log('Script loaded.');
  }
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
})();
