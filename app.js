'use strict';
const $ = id => document.getElementById(id);
const KARACHI = [24.8607, 67.0011];
const STATUS = { new: 'New', progress: 'In progress', fixed: 'Fixed' };
const COLOR = { new: '#e53935', progress: '#fbc02d', fixed: '#2e9e44' };

/* ---------- Storage (swap these two functions to use a real database) ---------- */
function load(key) {
  try { return JSON.parse(localStorage.getItem(key)) || []; } catch { return []; }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; }
  catch { alert('Browser storage is full or blocked. Clear data in the Admin tab.'); return false; }
}
const getSetting = k => { try { return localStorage.getItem(k) || ''; } catch { return ''; } };

// Escape user text before putting it into HTML
const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/* ---------- Maps ---------- */
function makeMap(id) {
  const m = L.map(id).setView(KARACHI, 11);
  L.tileLayer('https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '&copy; OpenStreetMap contributors &copy; CARTO'
  }).addTo(m);
  return m;
}

const reportHTML = r => `
  <span class="tag s-${r.status}">${STATUS[r.status]}</span>
  ${r.urgency ? `<span class="tag u-${esc(r.urgency)}">${esc(r.urgency)} urgency</span>` : ''}
  <strong>${esc(r.type)}</strong>
  <div>${esc(r.note)}</div>
  ${r.reason ? `<div class="muted">🤖 ${esc(r.reason)}</div>` : ''}
  <div class="muted">${new Date(r.time).toLocaleString()}</div>
  ${r.photo ? `<img class="photo" src="${esc(r.photo)}" alt="${esc(r.type)}">` : ''}`;

const waiting = () => load('tankers').filter(t => !t.done).sort((a, b) => a.time - b.time);

/* ========== Report page (index.html) ========== */
if ($('reportForm')) {
  const pickMap = makeMap('pickMap');
  /* ---------- Location ---------- */
  let location_ = null, pickMarker = null;
  function setLocation(lat, lng) {
    location_ = { lat, lng };
    if (pickMarker) pickMarker.setLatLng([lat, lng]);
    else pickMarker = L.circleMarker([lat, lng], { radius: 9 }).addTo(pickMap);
    $('locText').textContent = `Selected: ${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  }
  pickMap.on('click', e => setLocation(e.latlng.lat, e.latlng.lng));
  $('gps').onclick = () => {
    if (!navigator.geolocation) { $('locText').textContent = 'GPS not available. Tap the map.'; return; }
    $('locText').textContent = 'Finding you…';
    navigator.geolocation.getCurrentPosition(
      p => { setLocation(p.coords.latitude, p.coords.longitude); pickMap.setView([p.coords.latitude, p.coords.longitude], 16); },
      () => { $('locText').textContent = 'Could not get location. Tap the map.'; },
      { enableHighAccuracy: true, timeout: 10000 });
  };

  /* ---------- Photo: shrink before saving ---------- */
  let photoData = null;
  function shrink(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file), img = new Image();
      img.onload = () => {
        const scale = Math.min(1, 800 / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = img.width * scale; c.height = img.height * scale;
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL('image/jpeg', 0.7));
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('bad image')); };
      img.src = url;
    });
  }
  $('photo').onchange = async e => {
    photoData = null; $('preview').hidden = true;
    if (!e.target.files[0]) return;
    try {
      photoData = await shrink(e.target.files[0]);
      $('preview').src = photoData; $('preview').hidden = false;
    } catch { $('reportMsg').textContent = 'This photo could not be read. Try a JPG or PNG.'; }
  };

  /* ---------- Gemini urgency ---------- */
  async function rateUrgency(dataUrl, type, note) {
    const key = getSetting('geminiKey');
    if (!key) return null;
    const model = getSetting('geminiModel') || 'gemini-3.8-flash';
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      signal: AbortSignal.timeout(30000),
      body: JSON.stringify({
        contents: [{ parts: [
          { text: `You triage water problems in Karachi. Reported type: ${type}. User note: "${note}". ` +
                  'Look at the photo and rate urgency. High = danger to people, traffic or property, or heavy water loss. ' +
                  'Give a reason under 15 words. If the photo shows no water problem, rate Low and say so.' },
          { inline_data: { mime_type: 'image/jpeg', data: dataUrl.split(',')[1] } }
        ] }],
        generationConfig: {
          responseMimeType: 'application/json',
          responseSchema: { type: 'OBJECT', required: ['urgency', 'reason'], properties: {
            urgency: { type: 'STRING', enum: ['Low', 'Medium', 'High'] },
            reason: { type: 'STRING' } } }
        }
      })
    });
    if (!res.ok) throw new Error('Gemini error ' + res.status);
    const json = await res.json();
    const out = JSON.parse(json.candidates[0].content.parts.map(p => p.text || '').join(''));
    if (!['Low', 'Medium', 'High'].includes(out.urgency)) throw new Error('Unexpected reply');
    return out;
  }

  /* ---------- Submit report ---------- */
  $('reportForm').onsubmit = async e => {
    e.preventDefault();
    if (!photoData) { $('reportMsg').textContent = 'Please add a photo.'; return; }
    if (!location_) { $('reportMsg').textContent = 'Please choose a location.'; return; }
    const btn = $('submitBtn'); btn.disabled = true;
    const report = { id: uid(), type: $('type').value, note: $('note').value.trim(),
      photo: photoData, ...location_, status: 'new', time: Date.now() };
    $('reportMsg').textContent = getSetting('geminiKey') ? 'Gemini is checking the photo…' : 'Saving…';
    let msg = 'Report submitted ✅';
    try {
      const ai = await rateUrgency(report.photo, report.type, report.note);
      if (ai) { report.urgency = ai.urgency; report.reason = ai.reason; msg += ` Urgency: ${ai.urgency}`; }
    } catch (err) { msg += ` (urgency not rated: ${err.message})`; }
    if (save('reports', [report, ...load('reports')])) {
      e.target.reset(); photoData = location_ = null; $('preview').hidden = true;
      if (pickMarker) { pickMarker.remove(); pickMarker = null; }
      $('locText').textContent = 'Or tap on the map below.';
      $('reportMsg').textContent = msg;
    } else $('reportMsg').textContent = 'Report was not saved.';
    btn.disabled = false;
  };
}

/* ========== Map page (map.html) ========== */
if ($('reportList')) {
  const map = makeMap('map');
  const markers = L.layerGroup().addTo(map);
  const render = () => {
    const reports = load('reports');
    const rank = r => (r.status === 'fixed' ? -1 : { High: 3, Medium: 2, Low: 1 }[r.urgency] || 0);
    const shown = reports
      .filter(r => $('filter').value === 'all' || r.status === $('filter').value)
      .sort((a, b) => rank(b) - rank(a) || b.time - a.time);

    markers.clearLayers();
    shown.forEach(r => L.circleMarker([r.lat, r.lng], {
      radius: r.urgency === 'High' && r.status !== 'fixed' ? 14 : 9,
      color: '#14245c', weight: 2, fillColor: COLOR[r.status], fillOpacity: 0.9
    }).bindPopup(reportHTML(r), { minWidth: 200 }).addTo(markers));

    $('reportList').innerHTML = shown.map(r => `<div class="card">${reportHTML(r)}</div>`).join('')
      || '<div class="card muted">No reports yet.</div>';
  };
  $('filter').onchange = render;
  window.addEventListener('storage', render);
  render();
}

/* ========== Tanker page (tanker.html) ========== */
if ($('tankerForm')) {
  const render = () => {
    const queue = waiting();
    $('myTankers').innerHTML = load('tankers').filter(t => t.mine).sort((a, b) => b.time - a.time).map(t => {
      const pos = queue.findIndex(q => q.id === t.id) + 1;
      return `<div class="card">${esc(t.size)} · ${esc(t.area)}
        ${t.done ? '<div class="pos">✅ Delivered</div>'
          : `<div class="pos">#${pos}</div><div class="muted">${pos - 1} request(s) ahead of you</div>`}</div>`;
    }).join('');
  };
  /* ---------- Tanker ---------- */
  $('tankerForm').onsubmit = e => {
    e.preventDefault();
    const t = { id: uid(), name: $('tName').value.trim(), area: $('tArea').value.trim(),
      size: $('tSize').value, time: Date.now(), done: false, mine: true };
    if (save('tankers', [...load('tankers'), t])) { e.target.reset(); render(); }
  };
  window.addEventListener('storage', render);
  render();
}

/* ========== Admin page (admin.html) ========== */
if ($('adminReports')) {
  const render = () => {
    const reports = load('reports');
    const queue = waiting();
    $('adminReports').innerHTML = reports.map(r => `<div class="card">${reportHTML(r)}
      <select data-status="${esc(r.id)}" aria-label="Change status">${Object.entries(STATUS).map(([k, v]) =>
        `<option value="${k}" ${k === r.status ? 'selected' : ''}>${v}</option>`).join('')}</select>
      </div>`).join('') || '<div class="card muted">No reports.</div>';
    $('adminTankers').innerHTML = queue.map((t, i) => `<div class="card"><strong>#${i + 1} ${esc(t.name)}</strong>
      <div>${esc(t.size)} · ${esc(t.area)}</div>
      <button class="btn" data-done="${esc(t.id)}">Mark delivered</button></div>`).join('')
      || '<div class="card muted">Queue is empty.</div>';
  };
  /* ---------- Admin ---------- */
  $('adminReports').onchange = e => {
    const id = e.target.dataset.status;
    if (!id) return;
    save('reports', load('reports').map(r => r.id === id ? { ...r, status: e.target.value } : r));
    render();
  };
  $('adminTankers').onclick = e => {
    const id = e.target.dataset.done;
    if (!id) return;
    save('tankers', load('tankers').map(t => t.id === id ? { ...t, done: true } : t));
    render();
  };
  $('model').value = getSetting('geminiModel') || 'gemini-3.8-flash';
  $('key').value = getSetting('geminiKey');
  $('saveKey').onclick = () => {
    try {
      localStorage.setItem('geminiKey', $('key').value.trim());
      localStorage.setItem('geminiModel', $('model').value.trim());
      alert('Saved');
    } catch { alert('Browser storage is blocked.'); }
  };
  $('seed').onclick = () => {
    const now = Date.now(), min = 60000;
    const demo = (type, note, lat, lng, status, urgency, ago) =>
      ({ id: uid(), type, note: note + ' (demo)', lat, lng, status, urgency, time: now - ago * min });
    save('reports', [...load('reports'),
      demo('Flooded street', 'Water above ankle level', 24.8615, 67.0099, 'new', 'High', 10),
      demo('Leak', 'Main line leaking', 24.9180, 67.0971, 'progress', 'Medium', 90),
      demo('Leak', 'Small leak at valve', 24.8138, 67.0300, 'fixed', 'Low', 600)]);
    save('tankers', [...load('tankers'),
      { id: uid(), name: 'Demo: Ahmed', area: 'Gulshan', size: '2000 gallons', time: now - 60 * min, done: false },
      { id: uid(), name: 'Demo: Sara', area: 'Clifton', size: '1000 gallons', time: now - 30 * min, done: false }]);
    render();
  };
  $('clear').onclick = () => {
    if (!confirm('Delete all reports and tanker requests?')) return;
    save('reports', []); save('tankers', []); render();
  };
  window.addEventListener('storage', render);
  render();
}
