
import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js';
import { getAuth, signInAnonymously } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js';
import { getDatabase, ref, set, remove, push, onValue, onChildAdded, onDisconnect } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-database.js';
import { firebaseConfig, iceServers } from './firebase-config.js';

const $ = id => document.getElementById(id);
const toast = msg => {
  $('toast').textContent = msg;
  $('toast').style.display = 'block';
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => $('toast').style.display = 'none', 5000);
};

const randomRoom = () =>
  [...crypto.getRandomValues(new Uint8Array(16))]
    .map(x => x.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();

const validRoom = code => /^[A-F0-9]{32}$/.test(code);
const roomFromHash = () => new URLSearchParams(location.hash.slice(1)).get('room')?.toUpperCase();
const normalizeColor = color => /^#[0-9a-fA-F]{6}$/.test(color || '') ? color : '#0575e6';

let app, auth, db, uid, room, name, color, joinedAt;
let map, selfMarker, watchId, timer;
let peers = new Map();
let participantNames = new Map();
let participantColors = new Map();
let lastPositions = new Map();
let markerLayers = new Map();
let records = { markers: {}, alerts: {} };
let unsubscribers = [];

let currentLocation = null;

$('name').value = localStorage.getItem('sar-name') || '';
const pending = roomFromHash();
if (pending && validRoom(pending)) $('roomInput').value = pending;

$('create').onclick = () => start(randomRoom());
$('join').onclick = () => start($('roomInput').value.trim().toUpperCase());

$('copyLink').onclick = async () => {
  try {
    await navigator.clipboard.writeText(location.href);
    toast('Invitation link copied');
  } catch {
    toast('Copy the address from your browser');
  }
};

$('leave').onclick = () => {
  location.hash = '';
  location.reload();
};

$('locate').onclick = () => {
  if (currentLocation) map.setView([currentLocation.lat, currentLocation.lon], 16);
  else toast('Waiting for GPS permission/location');
};

$('interval').onchange = () => startTimer();

$('addMarker').onclick = () => {
  const title = prompt('Marker description:');
  if (!title?.trim()) return;

  const c = map.getCenter();
  addRecord('markers', {
    id: crypto.randomUUID(),
    by: name,
    lat: c.lat,
    lon: c.lng,
    text: title.trim().slice(0, 200),
    ts: Date.now()
  });

  toast('Marker placed at map center');
};

$('sendAlert').onclick = () => {
  const text = $('alertText').value.trim();
  if (!text) return;

  addRecord('alerts', {
    id: crypto.randomUUID(),
    by: name,
    text: text.slice(0, 400),
    lat: currentLocation?.lat ?? null,
    lon: currentLocation?.lon ?? null,
    ts: Date.now()
  });

  $('alertText').value = '';
  toast('Alert sent to connected peers');
};

// Settings modal
$('settings').onclick = () => {
  $('settingsName').value = name || '';
  $('settingsColor').value = color || '#0575e6';
  $('colorValue').textContent = $('settingsColor').value.toUpperCase();
  $('settingsDialog').showModal();
};

$('settingsColor').oninput = () => {
  $('colorValue').textContent = $('settingsColor').value.toUpperCase();
};

$('closeSettings').onclick = () => $('settingsDialog').close();
$('cancelSettings').onclick = () => $('settingsDialog').close();

$('saveSettings').onclick = async () => {
  const newName = $('settingsName').value.trim().slice(0, 30) || 'Searcher';
  const newColor = normalizeColor($('settingsColor').value);

  try {
    name = newName;
    color = newColor;

    localStorage.setItem('sar-name', name);
    localStorage.setItem('sar-color', color);

    participantNames.set(uid, name);
    participantColors.set(uid, color);

    // Update our participant record in Firebase.
    await set(ref(db, `rooms/${room}/participants/${uid}`), {
      name,
      color,
      joined: joinedAt
    });

    // Immediately update our own map dot and Team list.
    if (currentLocation) {
      updateLocation(uid, name, currentLocation, color);
    } else {
      updateParticipantDot(uid);
      renderParticipants();
    }

    // Immediately tell every connected peer about the changes.
    broadcast({ type: 'identity', name, color });

    // Also include the new identity in the next location update.
    sendMyLocation();

    $('settingsDialog').close();
    toast('Settings updated and shared with the team');
  } catch (e) {
    console.error('Settings update failed:', e);
    toast('Could not save settings: ' + e.message);
  }
};

async function start(code) {
  if (!validRoom(code)) {
    toast('Room code must be 32 hexadecimal characters');
    return;
  }

  name = $('name').value.trim().slice(0, 30) || 'Searcher';
  color = normalizeColor(localStorage.getItem('sar-color'));
  joinedAt = Date.now();

  localStorage.setItem('sar-name', name);

  if (firebaseConfig.apiKey === 'REPLACE_ME') {
    toast('Firebase is not configured. See README.md');
    return;
  }

  $('create').disabled = $('join').disabled = true;

  try {
    app = initializeApp(firebaseConfig);
    auth = getAuth(app);
    db = getDatabase(app);

    const credential = await signInAnonymously(auth);
    uid = credential.user.uid;
    room = code;

    location.hash = 'room=' + room;
    $('roomCode').textContent = room;
    $('lobby').hidden = true;
    $('session').hidden = false;

    setupMap();

    records = JSON.parse(
      localStorage.getItem('sar-room-' + room) || '{"markers":{},"alerts":{}}'
    );
    renderRecords();

    const mine = ref(db, `rooms/${room}/participants/${uid}`);
    await onDisconnect(mine).remove();
    await set(mine, { name, color, joined: joinedAt });

    const sharedAlerts = ref(db, `rooms/${room}/alerts`);

    unsubscribers.push(onValue(sharedAlerts, snapshot => {
      const saved = snapshot.val() || {};

      for (const item of Object.values(saved)) {
        if (item?.id) addRecord('alerts', item, false, false);
      }

      for (const item of Object.values(records.alerts)) {
        if (!saved[item.id]) {
          set(ref(db, `rooms/${room}/alerts/${item.id}`), item)
            .catch(e => console.error('Alert migration failed', e));
        }
      }
    }));

    const participantsRef = ref(db, `rooms/${room}/participants`);

    unsubscribers.push(onValue(participantsRef, snapshot => {
      const users = snapshot.val() || {};

      participantNames = new Map(
        Object.entries(users).map(([id, p]) => [id, p.name || 'Searcher'])
      );

      participantColors = new Map(
        Object.entries(users).map(([id, p]) => [id, normalizeColor(p.color)])
      );

      // Update the colors of participants already visible on the map.
      for (const id of markerLayers.keys()) updateParticipantDot(id);

      for (const id of Object.keys(users)) {
        if (id !== uid && !peers.has(id)) makePeer(id);
      }

      for (const id of [...peers.keys()]) {
        if (!users[id]) closePeer(id);
      }

      renderParticipants();
    }));

    const inbox = ref(db, `rooms/${room}/signals/${uid}`);

    unsubscribers.push(onChildAdded(inbox, async snapshot => {
      const signal = snapshot.val();
      if (!signal) return;

      try {
        if (signal.from !== uid && participantNames.has(signal.from)) {
          await receiveSignal(signal);
        }
      } catch (e) {
        console.error('Signal error', e);
      } finally {
        remove(snapshot.ref).catch(console.error);
      }
    }));

    $('status').textContent = 'Room active';
    startLocation();
    startTimer();

  } catch (e) {
    console.error(e);
    toast('Connection failed: ' + e.message);
    $('create').disabled = $('join').disabled = false;
  }
}

function setupMap() {
  map = L.map('map').setView([35.5, -97.5], 6);

  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors'
  }).addTo(map);

  setTimeout(() => map.invalidateSize(), 100);
}

function startLocation() {
  if (!navigator.geolocation) {
    toast('GPS not available in this browser');
    return;
  }

  watchId = navigator.geolocation.watchPosition(p => {
    const first = !currentLocation;

    currentLocation = {
      lat: p.coords.latitude,
      lon: p.coords.longitude,
      ts: Date.now()
    };

    updateLocation(uid, name, currentLocation, color);

    if (first) map.setView([currentLocation.lat, currentLocation.lon], 15);
  }, e => toast('Location: ' + e.message), {
    enableHighAccuracy: true,
    maximumAge: 15000,
    timeout: 20000
  });
}

function startTimer() {
  clearInterval(timer);
  sendMyLocation();
  timer = setInterval(sendMyLocation, Number($('interval').value));
}

function sendMyLocation() {
  broadcast({ type: 'identity', name, color });

  if (currentLocation) {
    broadcast({ type: 'location', name, color, ...currentLocation });
  }

  renderParticipants();
}

function updateLocation(id, label, pos, participantColor) {
  lastPositions.set(id, pos);

  const dotColor = normalizeColor(
    participantColor || participantColors.get(id)
  );

  let layer = markerLayers.get(id);

  if (!layer) {
    layer = L.circleMarker([pos.lat, pos.lon], {
      radius: 9,
      color: dotColor,
      fillColor: dotColor,
      fillOpacity: 0.85
    }).addTo(map);

    markerLayers.set(id, layer);
  } else {
    layer.setLatLng([pos.lat, pos.lon]);
    layer.setStyle({
      color: dotColor,
      fillColor: dotColor
    });
  }

  layer.bindPopup(
    `${escapeHTML(label)}<br>Last update: ${new Date(pos.ts).toLocaleTimeString()}`
  );

  renderParticipants();
}

function updateParticipantDot(id) {
  const layer = markerLayers.get(id);
  if (!layer) return;

  const dotColor = normalizeColor(participantColors.get(id));

  layer.setStyle({
    color: dotColor,
    fillColor: dotColor
  });
}

function escapeHTML(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

function renderParticipants() {
  const rows = [...participantNames.entries()].map(([id, n]) => {
    const pos = lastPositions.get(id);
    const stale = !pos || Date.now() - pos.ts > 120000;
    const dotColor = normalizeColor(participantColors.get(id));

    return `<div class="person">
      <span class="dot ${stale ? 'stale' : ''}" style="background:${dotColor}"></span>
      ${escapeHTML(n)}${id === uid ? ' (you)' : ''}
      <small>${pos ? 'Location ' + Math.round((Date.now() - pos.ts) / 1000) + 's ago' : 'Location pending'}</small>
    </div>`;
  });

  $('count').textContent = participantNames.size;
  $('participants').innerHTML = rows.join('') || 'Waiting for participants';
}

function addRecord(kind, item, relay = true, persist = true) {
  if (records[kind][item.id]) return;

  records[kind][item.id] = item;
  localStorage.setItem('sar-room-' + room, JSON.stringify(records));
  renderRecords();

  if (relay) broadcast({ type: 'record', kind, item });

  if (persist && kind === 'alerts' && db && room) {
    set(ref(db, `rooms/${room}/alerts/${item.id}`), item)
      .then(() => {
        if (relay) toast('Alert saved to shared search history');
      })
      .catch(e => {
        console.error('Alert persistence failed', e);
        toast('Alert broadcast, but Firebase save failed: ' + e.message);
      });
  }

  if (kind === 'alerts' && !relay) toast('⚠ ALERT: ' + item.text);
}

function renderRecords() {
  for (const layer of (renderRecords.markers || [])) map.removeLayer(layer);
  renderRecords.markers = [];

  const ms = Object.values(records.markers).sort((a, b) => a.ts - b.ts);

  for (const m of ms) {
    const layer = L.marker([m.lat, m.lon])
      .addTo(map)
      .bindPopup(`<b>${escapeHTML(m.text)}</b><br>${escapeHTML(m.by)}`);

    renderRecords.markers.push(layer);
  }

  $('markers').innerHTML = ms.slice().reverse().map(m =>
    `<div class="entry">📍 ${escapeHTML(m.text)}
      <small>${escapeHTML(m.by)} · ${new Date(m.ts).toLocaleTimeString()}</small>
    </div>`
  ).join('') || '<p class="hint">No markers yet</p>';

  $('alerts').innerHTML = Object.values(records.alerts)
    .sort((a, b) => b.ts - a.ts)
    .map(a =>
      `<div class="entry">⚠ ${escapeHTML(a.text)}
        <small>${escapeHTML(a.by)} · ${new Date(a.ts).toLocaleTimeString()}</small>
      </div>`
    ).join('') || '<p class="hint">No alerts yet</p>';
}

function makePeer(id) {
  const pc = new RTCPeerConnection({ iceServers });
  const state = {
    pc,
    channel: null,
    pending: [],
    remoteReady: false
  };

  peers.set(id, state);

  pc.onicecandidate = e => {
    if (e.candidate) signal(id, 'ice', e.candidate.toJSON());
  };

  pc.onconnectionstatechange = () => {
    if (['failed', 'closed'].includes(pc.connectionState)) closePeer(id);
  };

  pc.ondatachannel = e => attachChannel(id, e.channel);

  // Stable deterministic initiator prevents simultaneous offers.
  if (uid < id) {
    const channel = pc.createDataChannel('sar', { ordered: true });
    attachChannel(id, channel);

    (async () => {
      try {
        await pc.setLocalDescription(await pc.createOffer());
        await signal(id, 'offer', pc.localDescription);
      } catch (e) {
        console.error(e);
      }
    })();
  }
}

function attachChannel(id, ch) {
  const state = peers.get(id);
  if (!state) return;

  state.channel = ch;

  ch.onopen = () => {
    send(id, { type: 'sync', records });
    send(id, { type: 'identity', name, color });
    sendMyLocation();
    toast('Peer connected: ' + (participantNames.get(id) || 'Searcher'));
  };

  ch.onmessage = e => {
    try {
      const m = JSON.parse(e.data);

      if (m.type === 'identity') {
        if (m.name) participantNames.set(id, String(m.name).slice(0, 30));
        if (m.color) participantColors.set(id, normalizeColor(m.color));

        updateParticipantDot(id);
        renderParticipants();
      }

      if (m.type === 'location' &&
          Number.isFinite(m.lat) &&
          Number.isFinite(m.lon)) {

        if (m.name) participantNames.set(id, String(m.name).slice(0, 30));
        if (m.color) participantColors.set(id, normalizeColor(m.color));

        updateLocation(
          id,
          participantNames.get(id) || m.name || 'Searcher',
          { lat: m.lat, lon: m.lon, ts: m.ts },
          participantColors.get(id)
        );
      }

      if (m.type === 'record' &&
          ['markers', 'alerts'].includes(m.kind) &&
          m.item?.id) {
        addRecord(m.kind, m.item, false);
      }

      if (m.type === 'sync') {
        for (const kind of ['markers', 'alerts']) {
          for (const item of Object.values(m.records?.[kind] || {})) {
            if (item?.id) addRecord(kind, item, false);
          }
        }
      }

    } catch (err) {
      console.error(err);
    }
  };
}

async function signal(target, type, payload) {
  if (!room) return;

  await push(ref(db, `rooms/${room}/signals/${target}`), {
    from: uid,
    type,
    payload: JSON.stringify(payload)
  });
}

async function receiveSignal(s) {
  const id = s.from;

  if (!peers.has(id)) makePeer(id);

  const state = peers.get(id);
  if (!state) return;

  const { pc } = state;
  const payload = JSON.parse(s.payload);

  if (s.type === 'offer') {
    await pc.setRemoteDescription(payload);
    state.remoteReady = true;
    await flushIce(state);
    await pc.setLocalDescription(await pc.createAnswer());
    await signal(id, 'answer', pc.localDescription);
  } else if (s.type === 'answer') {
    await pc.setRemoteDescription(payload);
    state.remoteReady = true;
    await flushIce(state);
  } else if (s.type === 'ice') {
    if (state.remoteReady) await pc.addIceCandidate(payload);
    else state.pending.push(payload);
  }
}

async function flushIce(state) {
  for (const c of state.pending) await state.pc.addIceCandidate(c);
  state.pending = [];
}

function send(id, msg) {
  const ch = peers.get(id)?.channel;
  if (ch?.readyState === 'open') ch.send(JSON.stringify(msg));
}

function broadcast(msg) {
  for (const id of peers.keys()) send(id, msg);
}

function closePeer(id) {
  const s = peers.get(id);
  if (!s) return;

  s.channel?.close();
  s.pc.close();
  peers.delete(id);

  const layer = markerLayers.get(id);
  if (layer) {
    map.removeLayer(layer);
    markerLayers.delete(id);
  }

  lastPositions.delete(id);
  renderParticipants();
}

window.addEventListener('pagehide', () => {
  if (watchId != null) navigator.geolocation.clearWatch(watchId);

  clearInterval(timer);

  for (const id of [...peers.keys()]) closePeer(id);
  for (const unsub of unsubscribers) unsub();
});
