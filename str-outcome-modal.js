<script>
(function () {
  // ─── CONFIG ───────────────────────────────────────────────────────────────
  const LOCATION_ID = "juDyJd0r4rG1HB2SULYJ";        // STR Law Guys subaccount
  const WEBHOOK_URL = "https://n8n.srv1021441.hstgr.cloud/webhook/str-log-outcome";
  const SHEET_ID    = "1fbtPJNT7jcD1LBrIVsIdJePeRNwsDMAjS-ZDGqKuFOE";
  const SHEET_TAB   = "Appointments";                // single tab (gid 146168904)
  // GHL "Notes" contact custom field (contact.notes) — shown read-only in the modal
  const CONTACT_NOTES_FIELD_ID = "mvZ05Z0yNgqvh7axTG80";
  const DEBUG       = true;

  // All calendars show the Log Outcome button (no filtering).
  const SHOW_ON_ALL_CALENDARS = true;

  // Column header names exactly as they appear in the Appointments tab
  const APPT_ID_HEADER = "Appointment Id";
  const COL_HEADERS = {
    callStatus:      "Call Status",
    callOutcome:     "Call Outcome",
    cashCollected:   "Cash Collected",
    totalPrice:      "Total Price",
    setter:          "Setter",
    closer:          "Closer",
    leadQuality:     "Lead Quality",
    callQuality:     "Call Quality",
    setterRecording: "Setter Call Recording",
    salesRecording:  "Sales Call Recording",
    notes:           "Notes"
  };

  // Dropdown option sets — kept in sync with the distinct values actually present
  // in the Appointments sheet (plus a few valid future picks not yet in the data).
  const CALL_STATUS_OPTIONS  = ['Scheduled', 'Showed', 'No Show', 'Rescheduled', 'Cancelled'];
  const CALL_OUTCOME_OPTIONS = ['WON', 'PIF', 'Deposit Made', 'Follow Up Scheduled', 'Need To Follow Up', 'LTR Qualified', 'Not Sold', 'Not Qualified'];
  const SETTER_OPTIONS       = ['George Tariq', 'Lainie Roland', 'Amy Wilcox', 'Unknown'];
  const CLOSER_OPTIONS       = ['Jeff Hampton', 'Theresa Giannavola', 'Stephen Tobin', 'Gina Maura', 'Amy Wilcox', 'N/A'];
  const LEAD_QUALITY_OPTIONS = ['High Value', 'Qualified', 'So-So', 'Low Quality', 'Bad Lead'];
  const CALL_QUALITY_OPTIONS = ['Excellent Call', 'Good Call', 'Average Call', 'Weak Call', 'Bad Call'];

  function log(...args) { if (DEBUG) console.log('[STROutcomeModal]', ...args); }

  // ─── MONEY FORMATTING ──────────────────────────────────────────────────────
  // Live: digits + one decimal point, comma-group the integer part as you type.
  function formatMoneyLive(raw) {
    let v = String(raw).replace(/[^0-9.]/g, '');
    const dot = v.indexOf('.');
    if (dot !== -1) v = v.slice(0, dot + 1) + v.slice(dot + 1).replace(/\./g, '');
    let [int, dec] = v.split('.');
    const intFmt = int ? int.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : (dec !== undefined ? '0' : '');
    return dec !== undefined ? `${intFmt}.${dec.slice(0, 2)}` : intFmt;
  }
  // On blur: finalize to 2 decimals with commas (e.g. 56000 → 56,000.00).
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

  // ─── LOCATION GUARD ───────────────────────────────────────────────────────
  const pathMatch = window.location.pathname.match(/location\/([^\/]+)/)?.[1];
  const urlParam  = new URLSearchParams(window.location.search).get('location_id');
  const lsId1     = localStorage.getItem('locationId');
  const lsId2     = localStorage.getItem('___location');
  const currentLocation = pathMatch || urlParam || lsId1 || lsId2;

  if (currentLocation !== LOCATION_ID) { log('Location mismatch, exiting.'); return; }
  if (window.__outcomeModalInitSTR) { log('Already initialized, skipping.'); return; }
  window.__outcomeModalInitSTR = true;
  log('Script initialized.');

  // ─── INTERCEPT XHR + FETCH — CAPTURE APPOINTMENT IDs FROM RESPONSES ─────────
  let currentAppointmentId = null;

  // Map of appointmentId → { title, calendarId, startTime, ... }, built from GHL's own API
  const apptRegistry = {};

  function cleanApptId(rawId) {
    // GHL stores composite keys like "apptId_contactId" — strip the contact suffix
    if (!rawId) return null;
    return rawId.split('_')[0];
  }

  function storeApptData(data) {
    const items = Array.isArray(data) ? data
      : data?.appointments || data?.data || data?.events || [];
    items.forEach(item => {
      if (item?.id && item.id.length > 10) {
        const cleanId = cleanApptId(item.id);
        apptRegistry[cleanId] = { ...item, _cleanId: cleanId };
        log('Registered appointment:', cleanId, item.title || '', '| startTime:', item.startTime || item.start || '');
      }
    });
  }

  function extractApptIdFromUrl(url) {
    const match = String(url).match(/appointments\/([a-zA-Z0-9]{15,})/);
    if (match) { currentAppointmentId = match[1]; log('Captured appointment ID from URL:', currentAppointmentId); }
  }

  // contactId → Notes custom field value, captured from GHL's own contact API responses
  const contactNotesById = {};
  function captureContactNotes(data) {
    const root = data?.contact || data?.contacts || data?.data || data;
    (Array.isArray(root) ? root : [root]).forEach(ct => {
      if (!ct || typeof ct !== 'object') return;
      const cf = ct.customFields || ct.customField;
      if (Array.isArray(cf) && ct.id) {
        const note = cf.find(x => x && x.id === CONTACT_NOTES_FIELD_ID);
        if (note) {
          contactNotesById[ct.id] = note.value ?? note.fieldValue ?? note.field_value ?? '';
          log('Captured contact notes for', ct.id);
        }
      }
    });
  }

  // Intercept XHR
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this._url = url;
    extractApptIdFromUrl(url);
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    this.addEventListener('load', function () {
      try {
        if (this._url && this._url.includes('appointment')) {
          storeApptData(JSON.parse(this.responseText));
        }
      } catch (e) {}
      try {
        if (this._url && this._url.includes('contact')) {
          captureContactNotes(JSON.parse(this.responseText));
        }
      } catch (e) {}
    });
    return origSend.apply(this, arguments);
  };

  // Intercept fetch
  const origFetch = window.fetch;
  window.fetch = function (input) {
    const url = typeof input === 'string' ? input : input?.url || '';
    extractApptIdFromUrl(url);
    const result = origFetch.apply(this, arguments);
    if (url.includes('appointment')) {
      result.then(res => {
        res.clone().json().then(data => storeApptData(data)).catch(() => {});
      }).catch(() => {});
    }
    if (url.includes('contact')) {
      result.then(res => {
        res.clone().json().then(data => captureContactNotes(data)).catch(() => {});
      }).catch(() => {});
    }
    return result;
  };

  // ─── FETCH SHEET CSV (single Appointments tab) ─────────────────────────────
  async function fetchSheetCSV() {
    const url = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(SHEET_TAB)}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error('CSV fetch failed for tab: ' + SHEET_TAB);
    return res.text();
  }

  function parseCSV(text) {
    return text.split('\n').map(line => {
      const cols = [];
      let cur = '', inQuote = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') { inQuote = !inQuote; }
        else if (ch === ',' && !inQuote) { cols.push(cur.trim()); cur = ''; }
        else { cur += ch; }
      }
      cols.push(cur.trim());
      return cols;
    });
  }

  function buildColMap(headerRow) {
    const map = { apptId: -1 };
    headerRow.forEach((h, i) => {
      const clean = h.replace(/^"|"$/g, '').trim();
      if (clean === APPT_ID_HEADER) map.apptId = i;
      for (const [key, name] of Object.entries(COL_HEADERS)) {
        if (clean === name) map[key] = i;
      }
    });
    return map;
  }

  async function findRowByAppointmentId(apptId) {
    try {
      const rows = parseCSV(await fetchSheetCSV());
      if (rows.length < 2) return null;
      const colMap = buildColMap(rows[0]);
      if (colMap.apptId === -1) { log('Appointment Id column not found.'); return null; }
      for (let i = 1; i < rows.length; i++) {
        const cellVal = (rows[i][colMap.apptId] || '').replace(/^"|"$/g, '').trim();
        if (cellVal === apptId) { log('Found row at index', i); return { row: rows[i], colMap }; }
      }
    } catch (e) { log('Sheet read error:', e); }
    log('Appointment Id not found in sheet.');
    return null;
  }

  // ─── STYLES ───────────────────────────────────────────────────────────────
  const style = document.createElement('style');
  style.textContent = `
    #str-outcome-overlay {
      position: fixed; inset: 0; background: rgba(0,0,0,0.45);
      display: flex; align-items: center; justify-content: center;
      z-index: 999999; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      animation: strFadeIn 0.18s ease;
    }
    @keyframes strFadeIn { from { opacity:0 } to { opacity:1 } }
    #str-outcome-modal {
      background: #fff; border-radius: 12px; width: 600px; max-width: 95vw;
      max-height: 90vh; overflow-y: auto; box-shadow: 0 20px 60px rgba(0,0,0,0.25);
      animation: strSlideUp 0.2s ease;
    }
    @keyframes strSlideUp { from { transform: translateY(16px); opacity:0 } to { transform: translateY(0); opacity:1 } }
    #str-outcome-modal .om-header {
      padding: 20px 24px 16px; border-bottom: 1px solid #f0f0f0;
      display: flex; align-items: center; gap: 10px;
    }
    #str-outcome-modal .om-close {
      margin-left: auto; background: none; border: none; cursor: pointer;
      color: #9ca3af; padding: 4px; border-radius: 5px; font-size: 20px;
      transition: color 0.15s, background 0.15s; flex-shrink: 0;
    }
    #str-outcome-modal .om-close:hover { color: #374151; background: #f3f4f6; }
    #str-outcome-modal .om-icon {
      width: 36px; height: 36px; border-radius: 8px; background: #f0fdfa;
      display: flex; align-items: center; justify-content: center; flex-shrink: 0;
    }
    #str-outcome-modal .om-icon svg { width:18px; height:18px; }
    #str-outcome-modal .om-header h2 { margin: 0; font-size: 16px; font-weight: 600; color: #111827; }
    #str-outcome-modal .om-appt-name { margin: 3px 0 0; font-size: 13px; color: #0d9488; font-weight: 500; }
    #str-outcome-modal .om-appt-time { margin: 1px 0 0; font-size: 12px; color: #9ca3af; }
    #str-outcome-modal .om-body { padding: 20px 24px; }
    #str-outcome-modal .om-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
    #str-outcome-modal .om-field { display: flex; flex-direction: column; gap: 5px; }
    #str-outcome-modal .om-field.full { grid-column: 1 / -1 !important; }
    #str-outcome-modal .om-section {
      grid-column: 1 / -1 !important; font-size: 11px; font-weight: 700; color: #9ca3af;
      text-transform: uppercase; letter-spacing: 0.06em; padding-top: 6px;
      border-top: 1px solid #f0f0f0; margin-top: 2px; width: 100%;
    }
    #str-outcome-modal .om-field label { font-size: 13px; font-weight: 500; color: #374151; }
    #str-outcome-modal .om-field select,
    #str-outcome-modal .om-field input,
    #str-outcome-modal .om-field textarea {
      padding: 8px 11px; border: 1.5px solid #e5e7eb; border-radius: 7px;
      font-size: 14px; color: #111827; background: #fff; outline: none;
      transition: border-color 0.15s, box-shadow 0.15s;
      font-family: inherit; width: 100%; box-sizing: border-box;
    }
    #str-outcome-modal .om-field select:focus,
    #str-outcome-modal .om-field input:focus,
    #str-outcome-modal .om-field textarea:focus {
      border-color: #0d9488; box-shadow: 0 0 0 3px rgba(13,148,136,0.12);
    }
    #str-outcome-modal .om-field textarea { resize: vertical; min-height: 72px; }
    /* GHL strips the native select arrow — draw our own chevron */
    #str-outcome-modal .om-field select {
      appearance: none; -webkit-appearance: none; -moz-appearance: none;
      padding-right: 32px;
      background-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%236b7280' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'><polyline points='6 9 12 15 18 9'/></svg>");
      background-repeat: no-repeat; background-position: right 11px center;
      cursor: pointer;
    }
    #str-outcome-modal .om-footer {
      padding: 16px 24px; border-top: 1px solid #f0f0f0;
      display: flex; justify-content: flex-end; gap: 10px;
    }
    #str-outcome-modal .om-btn {
      padding: 9px 22px; border-radius: 7px; font-size: 14px; font-weight: 600;
      cursor: pointer; border: none; transition: all 0.15s; font-family: inherit;
    }
    #str-outcome-modal .om-btn-primary { background: #0d9488; color: #fff; }
    #str-outcome-modal .om-btn-primary:hover { background: #0f766e; }
    #str-outcome-modal .om-btn-primary:disabled { background: #5eead4; cursor: not-allowed; }
    #str-outcome-modal .om-btn-cancel { background: none; color: #374151; border: 1.5px solid #e5e7eb; }
    #str-outcome-modal .om-btn-cancel:hover { background: #f9fafb; }
    #str-outcome-modal .om-loading {
      padding: 10px 14px; background: #f0fdfa; border: 1px solid #99f6e4;
      border-radius: 7px; color: #0f766e; font-size: 13px; font-weight: 500; margin-bottom: 16px;
    }
    #str-outcome-modal .om-success {
      padding: 10px 14px; background: #ecfdf5; border: 1px solid #86efac;
      border-radius: 7px; color: #166534; font-size: 13px; font-weight: 500; margin-bottom: 14px; display: none;
    }
    #str-outcome-modal .om-error {
      padding: 10px 14px; background: #fef2f2; border: 1px solid #fca5a5;
      border-radius: 7px; color: #991b1b; font-size: 13px; font-weight: 500; margin-bottom: 14px; display: none;
    }
    .str-log-btn {
      width: 100%; margin-top: 10px; padding: 7px 0;
      background: #f0fdfa; border: none; border-radius: 7px;
      font-size: 13px; font-weight: 600; color: #0f766e;
      cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 6px;
      transition: background 0.15s;
    }
    .str-log-btn:hover { background: #ccfbf1; }
  `;
  document.head.appendChild(style);

  function formatApptDateTime(isoString) {
    if (!isoString) return '';
    // Parse directly from ISO string — avoid new Date() UTC conversion
    const [datePart, timePart] = isoString.split('T');
    if (!datePart) return '';
    const [y, m, d] = datePart.split('-');
    if (!timePart) return `${m}/${d}/${y}`;
    const [hStr, minStr] = timePart.split(':');
    const h    = parseInt(hStr, 10);
    const ampm = h >= 12 ? 'PM' : 'AM';
    const h12  = ((h % 12) || 12);
    const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    return `${months[parseInt(m,10)-1]} ${parseInt(d,10)}, ${y} · ${h12}:${minStr} ${ampm}`;
  }

  // ─── BUILD MODAL HTML ─────────────────────────────────────────────────────
  function buildModal(apptName, apptDateTime, prefill = {}) {
    const o = (options, val) => options.map(opt =>
      `<option${opt === val ? ' selected' : ''}>${opt}</option>`
    ).join('');

    const overlay = document.createElement('div');
    overlay.id = 'str-outcome-overlay';
    overlay.innerHTML = `
      <div id="str-outcome-modal">
        <div class="om-header">
          <div class="om-icon">
            <svg viewBox="0 0 24 24" fill="none" stroke="#0d9488" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11"/>
            </svg>
          </div>
          <div>
            <h2>Log Call Outcome</h2>
            ${apptName     ? `<p class="om-appt-name">${apptName}</p>` : ''}
            ${apptDateTime ? `<p class="om-appt-time">${apptDateTime}</p>` : ''}
          </div>
          <button class="om-close" id="str-close-btn">&#x2715;</button>
        </div>
        <div class="om-body">
          ${prefill._loading ? `<div class="om-loading" id="str-loading-msg">Fetching existing data...</div>` : ''}
          <div class="om-success" id="str-success-msg">Outcome saved successfully.</div>
          <div class="om-error" id="str-error-msg">Failed to save. Please try again.</div>
          <div class="om-grid">

            <div class="om-section">Call</div>
            <div class="om-field">
              <label>Call Status</label>
              <select id="str-call-status">
                <option value="">— Select —</option>
                ${o(CALL_STATUS_OPTIONS, prefill.callStatus)}
              </select>
            </div>
            <div class="om-field">
              <label>Call Outcome</label>
              <select id="str-call-outcome">
                <option value="">— Select —</option>
                ${o(CALL_OUTCOME_OPTIONS, prefill.callOutcome)}
              </select>
            </div>

            <div class="om-section">Team</div>
            <div class="om-field">
              <label>Setter</label>
              <select id="str-setter">
                <option value="">— Select —</option>
                ${o(SETTER_OPTIONS, prefill.setter)}
              </select>
            </div>
            <div class="om-field">
              <label>Closer</label>
              <select id="str-closer">
                <option value="">— Select —</option>
                ${o(CLOSER_OPTIONS, prefill.closer)}
              </select>
            </div>

            <div class="om-section">Payment</div>
            <div class="om-field">
              <label>Cash Collected</label>
              <input type="text" inputmode="decimal" id="str-cash-collected" placeholder="e.g. 12,500" value="${prefill.cashCollected || ''}" />
            </div>
            <div class="om-field">
              <label>Total Price</label>
              <input type="text" inputmode="decimal" id="str-total-price" placeholder="e.g. 12,500" value="${prefill.totalPrice || ''}" />
            </div>

            <div class="om-section">Quality</div>
            <div class="om-field">
              <label>Lead Quality</label>
              <select id="str-lead-quality">
                <option value="">— Select —</option>
                ${o(LEAD_QUALITY_OPTIONS, prefill.leadQuality)}
              </select>
            </div>
            <div class="om-field">
              <label>Call Quality</label>
              <select id="str-call-quality">
                <option value="">— Select —</option>
                ${o(CALL_QUALITY_OPTIONS, prefill.callQuality)}
              </select>
            </div>

            <div class="om-section">Notes</div>
            <div class="om-field full">
              <label>Contact Notes <span style="color:#9ca3af;font-weight:400;text-transform:none;letter-spacing:0;">(from GHL — read only)</span></label>
              <textarea id="str-contact-notes" readonly placeholder="No contact notes found." style="background:#f9fafb;color:#6b7280;cursor:default;">${prefill.contactNotes || ''}</textarea>
            </div>
            <div class="om-field full">
              <label>Appointment Notes</label>
              <textarea id="str-notes" placeholder="Any notes...">${prefill.notes || ''}</textarea>
            </div>

            <div class="om-section">Recordings</div>
            <div class="om-field full">
              <label>Setter Call Recording</label>
              <input type="url" id="str-setter-recording" placeholder="https://..." value="${prefill.setterRecording || ''}" />
            </div>
            <div class="om-field full">
              <label>Sales Call Recording</label>
              <input type="url" id="str-sales-recording" placeholder="https://..." value="${prefill.salesRecording || ''}" />
            </div>

          </div>
        </div>
        <div class="om-footer">
          <button class="om-btn om-btn-cancel" id="str-skip-btn">Skip for now</button>
          <button class="om-btn om-btn-primary" id="str-submit-btn">Save Outcome</button>
        </div>
      </div>
    `;
    return overlay;
  }

  // ─── SHOW MODAL ───────────────────────────────────────────────────────────
  async function showModal(contactId, appointmentId, subtitle, statusOverride) {
    if (document.getElementById('str-outcome-overlay')) return;
    log('Showing modal | contactId:', contactId, '| appointmentId:', appointmentId);

    const apptData     = apptRegistry[appointmentId] || {};
    const apptName     = subtitle || apptData.title || '';
    const apptDateTime = formatApptDateTime(apptData.startTime || apptData.start || '');

    const overlay = buildModal(apptName, apptDateTime, { _loading: true });
    document.body.appendChild(overlay);

    const submitBtn  = document.getElementById('str-submit-btn');
    const successMsg = document.getElementById('str-success-msg');
    const errorMsg   = document.getElementById('str-error-msg');
    const loadingMsg = document.getElementById('str-loading-msg');

    document.getElementById('str-close-btn').addEventListener('click', () => overlay.remove());
    document.getElementById('str-skip-btn').addEventListener('click', () => overlay.remove());

    attachMoneyFormatting(document.getElementById('str-cash-collected'));
    attachMoneyFormatting(document.getElementById('str-total-price'));

    // Contact Notes (read-only) — captured from GHL's contact API responses on the page
    const contactNotesEl = document.getElementById('str-contact-notes');
    if (contactNotesEl) contactNotesEl.value = contactNotesById[contactId] || '';

    if (appointmentId) {
      findRowByAppointmentId(appointmentId).then(result => {
        if (loadingMsg) loadingMsg.remove();
        if (result) {
          const { row, colMap } = result;
          const get = (key) => {
            const idx = colMap[key];
            return (idx !== undefined && idx !== -1) ? (row[idx] || '').replace(/^"|"$/g, '').trim() : '';
          };
          const fields = {
            'str-call-status':      get('callStatus'),
            'str-call-outcome':     get('callOutcome'),
            'str-cash-collected':   get('cashCollected'),
            'str-total-price':      get('totalPrice'),
            'str-setter':           get('setter'),
            'str-closer':           get('closer'),
            'str-lead-quality':     get('leadQuality'),
            'str-call-quality':     get('callQuality'),
            'str-setter-recording': get('setterRecording'),
            'str-sales-recording':  get('salesRecording'),
            'str-notes':            get('notes'),
          };
          const MONEY_IDS = new Set(['str-cash-collected', 'str-total-price']);
          for (const [id, val] of Object.entries(fields)) {
            const el = document.getElementById(id);
            if (!el || !val) continue;
            if (el.tagName === 'SELECT') {
              let matched = false;
              for (const opt of el.options) { if (opt.text === val) { opt.selected = true; matched = true; break; } }
              if (!matched) {
                // Legacy / off-list value (e.g. "Amy Wilcox", "Jeff Hampton") — inject it
                // as a selected option so existing data is never lost (CLAUDE.md UI standard)
                const opt = document.createElement('option');
                opt.value = val; opt.text = val; opt.selected = true;
                el.appendChild(opt);
              }
            } else if (MONEY_IDS.has(id)) {
              // Normalize sheet money ("$7,862.00") to formatted display "7,862.00"
              el.value = finalizeMoney(val);
            } else {
              el.value = val;
            }
          }
          log('Pre-filled from sheet.');
        } else {
          log('No existing row — blank modal (a new row will be created on save).');
        }
        if (statusOverride) {
          const el = document.getElementById('str-call-status');
          if (el) for (const opt of el.options) {
            if (opt.text.toLowerCase() === statusOverride.toLowerCase()) { opt.selected = true; break; }
          }
        }
      }).catch(err => {
        log('Pre-fill error:', err);
        if (loadingMsg) loadingMsg.remove();
      });
    } else {
      if (loadingMsg) loadingMsg.remove();
    }

    submitBtn.addEventListener('click', async () => {
      const payload = {
        contactId,
        appointmentId:   appointmentId || null,
        locationId:      LOCATION_ID,
        triggeredAt:     new Date().toISOString(),
        callStatus:      document.getElementById('str-call-status').value,
        callOutcome:     document.getElementById('str-call-outcome').value,
        setter:          document.getElementById('str-setter').value,
        closer:          document.getElementById('str-closer').value,
        cashCollected:   document.getElementById('str-cash-collected').value.replace(/,/g, ''),
        totalPrice:      document.getElementById('str-total-price').value.replace(/,/g, ''),
        leadQuality:     document.getElementById('str-lead-quality').value,
        callQuality:     document.getElementById('str-call-quality').value,
        setterRecording: document.getElementById('str-setter-recording').value,
        salesRecording:  document.getElementById('str-sales-recording').value,
        notes:           document.getElementById('str-notes').value,
      };

      log('Sending payload:', payload);
      submitBtn.disabled = true;
      submitBtn.textContent = 'Saving...';
      successMsg.style.display = 'none';
      errorMsg.style.display = 'none';

      try {
        const res = await fetch(WEBHOOK_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        if (res.ok) {
          successMsg.style.display = 'block';
          submitBtn.textContent = 'Saved';
          setTimeout(() => overlay.remove(), 1800);
        } else {
          throw new Error('Non-OK: ' + res.status);
        }
      } catch (err) {
        log('Webhook error:', err);
        errorMsg.style.display = 'block';
        submitBtn.disabled = false;
        submitBtn.textContent = 'Save Outcome';
      }
    });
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
    const el = e.target;
    if (el.tagName !== 'SELECT') return;
    const v = (el.value || '').toLowerCase().trim();
    if (STATUS_VALUES.some(s => v.includes(s))) setPending(el.value);
  }, true);

  document.addEventListener('click', (e) => {
    const text = e.target.textContent?.trim();
    if (!text) return;
    const lower = text.toLowerCase();
    if (STATUS_VALUES.some(s => lower.includes(s))) {
      const isOption = e.target.closest('ul, [role="listbox"], [class*="dropdown"], [class*="select-option"], [class*="list-item"]');
      if (isOption) setPending(text);
    }
  }, true);

  function getContactId() { return window.location.pathname.split('/').pop(); }

  // ─── SAVE BUTTON DETECTION ────────────────────────────────────────────────
  const listenedButtons = new WeakSet();

  function attachSaveListeners() {
    document.querySelectorAll('button').forEach(btn => {
      const text = btn.textContent.trim();
      if ((text === 'Save' || text === 'Save Changes') && !listenedButtons.has(btn)) {
        listenedButtons.add(btn);
        btn.addEventListener('click', () => {
          const status = consumePending();
          if (status) {
            setTimeout(() => showModal(getContactId(), currentAppointmentId, 'Appointment status updated', status), 700);
          }
        }, true);
      }
    });
  }

  // ─── LOG OUTCOME BUTTON INJECTION (all calendars) ──────────────────────────
  const injectedCards = new WeakSet();

  function injectLogButtons() {
    const cards = document.querySelectorAll(
      '[class*="appointment-card"], [class*="appointmentCard"], [class*="appointment-item"], [class*="appointmentItem"]'
    );
    cards.forEach(card => {
      if (injectedCards.has(card)) return;
      if (!SHOW_ON_ALL_CALENDARS) return; // reserved for future calendar filtering
      injectedCards.add(card);

      const btn = document.createElement('button');
      btn.className = 'str-log-btn';
      btn.innerHTML = `
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
          <path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11"/>
        </svg>
        Log Outcome
      `;

      function resolveApptId() {
        if (card.dataset.strApptId) return card.dataset.strApptId;
        const cardText  = card.textContent;
        const cardLower = cardText.toLowerCase();

        // Collect every registry entry whose start time matches this card's time
        const candidates = [];
        for (const [id, appt] of Object.entries(apptRegistry)) {
          const start = appt.startTime || appt.start || '';
          if (!start) continue;
          // Parse time directly from ISO string to avoid UTC conversion
          const timePart = start.split('T')[1] || '';
          const [hourStr, minStr] = timePart.split(':');
          const hour = parseInt(hourStr, 10);
          const min  = minStr || '00';
          const ampm = hour >= 12 ? 'pm' : 'am';
          const h12  = ((hour % 12) || 12);
          const timeStr = `${h12}:${min}`;
          if (cardText.includes(timeStr) || cardLower.includes(timeStr + ' ' + ampm)) {
            candidates.push([id, appt]);
          }
        }

        // Two appointments can share the same time (e.g. Cancelled + Showed).
        // Disambiguate by matching the card's status label to the appt status.
        if (candidates.length > 1) {
          const STATUS_KEYWORDS = {
            showed: 'show', confirmed: 'confirm', noshow: 'no show',
            cancelled: 'cancel', invalid: 'invalid', new: 'unconfirm'
          };
          const byStatus = candidates.find(([, appt]) => {
            const st = (appt.appointmentStatus || appt.status || '').toLowerCase();
            const kw = STATUS_KEYWORDS[st] || st;
            return kw && cardLower.includes(kw);
          });
          if (byStatus) {
            log('Matched registry by time + status:', byStatus[0], byStatus[1].appointmentStatus || byStatus[1].status);
            card.dataset.strApptId = byStatus[0];
            return byStatus[0];
          }
        }

        if (candidates.length >= 1) {
          log('Matched registry by time:', candidates[0][0]);
          card.dataset.strApptId = candidates[0][0];
          return candidates[0][0];
        }
        return currentAppointmentId;
      }

      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const apptId   = resolveApptId();
        const subtitle = card.querySelector('[class*="title"], [class*="name"]')?.textContent?.trim() || 'Strategy Session';
        log('Log Outcome button clicked | apptId:', apptId);
        showModal(getContactId(), apptId, subtitle, null);
      });
      card.appendChild(btn);
      log('Injected Log Outcome button into card.');
    });
  }

  // ─── OBSERVE DOM ──────────────────────────────────────────────────────────
  const observer = new MutationObserver(() => {
    attachSaveListeners();
    injectLogButtons();
  });
  observer.observe(document.body, { childList: true, subtree: true });
  attachSaveListeners();
  injectLogButtons();

})();
</script>
