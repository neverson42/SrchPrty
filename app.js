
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
const randomRoom = () => [...crypto.getRandomValues(new Uint8Array(16))]
  .map(x => x.toString(16).padStart(2, '0')).join('').toUpperCase();
const validRoom = code => /^[A-F0-9]{32}$/.test(code);
const roomFromHash = () => new URLSearchParams(location.hash.slice(1)).get('room')?.toUpperCase();
const DEFAULT_COLOR = '#0575e6';
const validColor = value => /^#[0-9a-f]{6}$/i.test(value || '');

let app, auth, db, uid, room, name, joinedAt, map, watchId, timer;
let peers = new Map(), participantNames = new Map(), participantColors = new Map();
let lastPositions = new Map(), markerLayers = new Map();
let records = { markers: {}, alerts: {}, deletedMarkers: {} };
let unsubscribers = [], currentLocation = null;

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
  const center = map.getCenter();
  addRecord('markers', {
    id: crypto.randomUUID(), by: name, color: participantColors.get(uid) || DEFAULT_COLOR,
    lat: center.lat, lon: center.lng, text: title.trim().slice(0, 200), ts: Date.now()
  });
  toast('Marker placed at map center');
};
$('sendAlert').onclick = () => {
  const text = $('alertText').value.trim();
  if (!text) return;
  addRecord('alerts', {
    id: crypto.randomUUID(), by: name, text: text.slice(0, 400),
    lat: currentLocation?.lat ?? null, lon: currentLocation?.lon ?? null, ts: Date.now()
  });
  $('alertText').value = '';
  toast('Alert sent to connected peers');
};

installSettingsUI();
installMarkerDeleteHandler();

function installSettingsUI() {
  const toolbar = document.querySelector('.toolbar');
  if (!toolbar || $('settingsButton')) return;

  const button = document.createElement('button');
  button.id = 'settingsButton';
  button.className = 'secondary';
  button.textContent = 'Settings';
  toolbar.insertBefore(button, $('leave'));

  const style = document.createElement('style');
  style.textContent = `
    #srchSettings { border:1px solid #42606a; border-radius:14px; padding:22px;
      width:min(390px,calc(100vw - 28px)); background:#172e38; color:#e9f2f3;
      box-shadow:0 18px 60px #0009; }
    #srchSettings::backdrop { background:#0009; }
    #srchSettings h2 { margin:0 0 14px; }
    #srchSettings label { display:block; margin:14px 0 8px; color:#b4c8ce; }
    #srchSettings input { display:block; width:100%; margin-top:6px; }
    #srchSettings input[type=color] { height:48px; padding:4px; }
    #srchSettings .settingsActions { display:flex; justify-content:flex-end; gap:8px; margin-top:20px; }
  `;
  document.head.append(style);

  const dialog = document.createElement('dialog');
  dialog.id = 'srchSettings';
  dialog.innerHTML = `
    <h2>Searcher settings</h2>
    <label>Display name<input id="settingName" maxlength="30" autocomplete="nickname"></label>
    <label>Map dot color<input id="settingColor" type="color" value="${DEFAULT_COLOR}"></label>
    <div class="settingsActions">
      <button type="button" class="secondary" id="settingsCancel">Cancel</button>
      <button type="button" id="settingsSave">Save changes</button>
    </div>`;
  document.body.append(dialog);

  button.onclick = () => {
    $('settingName').value = name || $('name').value || 'Searcher';
    $('settingColor').value = participantColors.get(uid) || DEFAULT_COLOR;
    dialog.showModal();
  };
  $('settingsCancel').onclick = () => dialog.close();
  $('settingsSave').onclick = async () => {
    const nextName = $('settingName').value.trim().slice(0, 30) || 'Searcher';
    const nextColor = validColor($('settingColor').value) ? $('settingColor').value : DEFAULT_COLOR;
    name = nextName;
    localStorage.setItem('sar-name', name);
    localStorage.setItem('sar-color', nextColor);
    $('name').value = name;
    participantNames.set(uid, name);
    participantColors.set(uid, nextColor);
    if (db && room && uid) {
      try {
        await set(ref(db, `rooms/${room}/participants/${uid}`), {
          name, joined: joinedAt, color: nextColor
        });
      } catch (error) {
        console.error('Profile update failed', error);
        toast('Could not save profile: ' + error.message);
        return;
      }
    }
    broadcast({ type: 'profile', name, color: nextColor });
    if (currentLocation) updateLocation(uid, name, currentLocation);
    renderParticipants();
    dialog.close();
    toast('Settings saved and shared');
  };
}

function installMarkerDeleteHandler() {
  $('markers').addEventListener('click', event => {
    const button = event.target.closest('[data-delete-marker]');
    if (!button) return;
    const id = button.dataset.deleteMarker;
    const marker = records.markers[id];
    if (!marker) return;
    if (!confirm(`Delete this marker for everyone?\n\n"${marker.text}"`)) return;

    records.deletedMarkers[id] = true;
    delete records.markers[id];
    saveRecords();
    renderRecords();
    broadcast({ type: 'delete-marker', id });
    toast('Marker deleted for connected participants');
  });
}

function normalizeRecords(saved) {
  return {
    markers: saved?.markers || {},
    alerts: saved?.alerts || {},
    deletedMarkers: saved?.deletedMarkers || {}
  };
}
function saveRecords() {
  localStorage.setItem('sar-room-' + room, JSON.stringify(records));
}

async function start(code) {
  if (!validRoom(code)) {
    toast('Room code must be 32 hexadecimal characters');
    return;
  }
  name = $('name').value.trim().slice(0, 30) || 'Searcher';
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
    joinedAt = Date.now();

    location.hash = 'room=' + room;
    $('roomCode').textContent = room;
    $('lobby').hidden = true;
    $('session').hidden = false;
    setupMap();

    records = normalizeRecords(JSON.parse(localStorage.getItem('sar-room-' + room) || '{}'));
    renderRecords();

    const mine = ref(db, `rooms/${room}/participants/${uid}`);
    await onDisconnect(mine).remove();
    const myColor = localStorage.getItem('sar-color') || DEFAULT_COLOR;
    participantColors.set(uid, validColor(myColor) ? myColor : DEFAULT_COLOR);
    participantNames.set(uid, name);
    await set(mine, { name, joined: joinedAt, color: participantColors.get(uid) });

    const sharedAlerts = ref(db, `rooms/${room}/alerts`);
    unsubscribers.push(onValue(sharedAlerts, snapshot => {
      const saved = snapshot.val() || {};
      for (const item of Object.values(saved)) {
        if (item?.id) addRecord('alerts', item, false, false);
      }
      for (const item of Object.values(records.alerts)) {
        if (!saved[item.id]) {
          set(ref(db, `rooms/${room}/alerts/${item.id}`), item)
            .catch(error => console.error('Alert migration failed', error));
        }
      }
    }));

    const participantsRef = ref(db, `rooms/${room}/participants`);
    unsubscribers.push(onValue(participantsRef, snapshot => {
      const users = snapshot.val() || {};
      participantNames = new Map(Object.entries(users).map(([id, person]) => [id, person.name || 'Searcher']));
      participantColors = new Map(Object.entries(users).map(([id, person]) =>
        [id, validColor(person.color) ? person.color : (id === uid ? DEFAULT_COLOR : '#f08730')]));
      for (const [id, pos] of lastPositions) {
        const layer = markerLayers.get(id);
        if (layer) layer.setStyle({ color: participantColors.get(id), fillColor: participantColors.get(id) });
      }
      for (const id of Object.keys(users)) if (id !== uid && !peers.has(id)) makePeer(id);
      for (const id of [...peers.keys()]) if (!users[id]) closePeer(id);
      renderParticipants();
    }));

    const inbox = ref(db, `rooms/${room}/signals/${uid}`);
    unsubscribers.push(onChildAdded(inbox, async snapshot => {
      const signal = snapshot.val();
      if (!signal) return;
      try {
        if (signal.from !== uid && participantNames.has(signal.from)) await receiveSignal(signal);
      } catch (error) {
        console.error('Signal error', error);
      } finally {
        remove(snapshot.ref).catch(console.error);
      }
    }));

    $('status').textContent = 'Room active';
    startLocation();
    startTimer();
  } catch (error) {
    console.error(error);
    toast('Connection failed: ' + error.message);
    $('create').disabled = $('join').disabled = false;
  }
}

function setupMap() {
  map = L.map('map').setView([35.5, -97.5], 6);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '&copy; OpenStreetMap contributors'
  }).addTo(map);
  setTimeout(() => map.invalidateSize(), 100);
}
function startLocation() {
  if (!navigator.geolocation) {
    toast('GPS not available in this browser');
    return;
  }
  watchId = navigator.geolocation.watchPosition(position => {
    const first = !currentLocation;
    currentLocation = {
      lat: position.coords.latitude, lon: position.coords.longitude, ts: Date.now()
    };
    updateLocation(uid, name, currentLocation);
    if (first) map.setView([currentLocation.lat, currentLocation.lon], 15);
  }, error => toast('Location: ' + error.message), {
    enableHighAccuracy: true, maximumAge: 15000, timeout: 20000
  });
}
function startTimer() {
  clearInterval(timer);
  sendMyLocation();
  timer = setInterval(sendMyLocation, Number($('interval').value));
}
function sendMyLocation() {
  if (currentLocation) broadcast({ type: 'location', name, ...currentLocation });
  renderParticipants();
}
function updateLocation(id, label, position) {
  lastPositions.set(id, position);
  const color = participantColors.get(id) || (id === uid ? DEFAULT_COLOR : '#f08730');
  let layer = markerLayers.get(id);
  if (!layer) {
    layer = L.circleMarker([position.lat, position.lon], {
      radius: 9, color, fillColor: color, fillOpacity: .85
    }).addTo(map);
    markerLayers.set(id, layer);
  } else {
    layer.setLatLng([position.lat, position.lon]);
    layer.setStyle({ color, fillColor: color });
  }
  layer.bindPopup(`${escapeHTML(label)}<br>Last update: ${new Date(position.ts).toLocaleTimeString()}`);
  renderParticipants();
}
function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, char =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}
function renderParticipants() {
  const rows = [...participantNames.entries()].map(([id, participantName]) => {
    const position = lastPositions.get(id);
    const stale = !position || Date.now() - position.ts > 120000;
    const color = stale ? '#e6a65b' : (participantColors.get(id) || DEFAULT_COLOR);
    return `<div class="person"><span class="dot" style="background:${color}"></span>${escapeHTML(participantName)}${id === uid ? ' (you)' : ''}<small> ${position ? 'Location ' + Math.round((Date.now() - position.ts) / 1000) + 's ago' : 'Location pending'}</small></div>`;
  });
  $('count').textContent = participantNames.size;
  $('participants').innerHTML = rows.join('') || 'Waiting for participants';
}

function addRecord(kind, item, relay = true, persist = true) {
  if (!item?.id) return;
  if (kind === 'markers' && records.deletedMarkers[item.id]) return;
  if (records[kind][item.id]) return;
  records[kind][item.id] = item;
  saveRecords();
  renderRecords();

  if (relay) broadcast({ type: 'record', kind, item });
  if (persist && kind === 'alerts' && db && room) {
    set(ref(db, `rooms/${room}/alerts/${item.id}`), item)
      .then(() => {
        if (relay) toast('Alert saved to shared search history');
      })
      .catch(error => {
        console.error('Alert persistence failed', error);
        toast('Alert broadcast, but Firebase save failed: ' + error.message);
      });
  }
  if (kind === 'alerts' && !relay) toast('⚠ ALERT: ' + item.text);
}

function renderRecords() {
  // Remove old map marker layers safely.
  for (const layer of (renderRecords.markers || [])) {
    if (map && map.hasLayer(layer)) map.removeLayer(layer);
  }
  renderRecords.markers = [];

  const markers = Object.values(records.markers)
    .sort((a, b) => a.ts - b.ts);

  for (const marker of markers) {
    if (map) {
      const layer = L.marker([marker.lat, marker.lon])
        .addTo(map)
        .bindPopup(
          `<b>${escapeHTML(marker.text)}</b><br>${escapeHTML(marker.by)}`
        );
      renderRecords.markers.push(layer);
    }
  }

  // Build marker entries using DOM elements rather than HTML strings.
  const markerContainer = $('markers');
  markerContainer.replaceChildren();

  if (!markers.length) {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = 'No markers yet';
    markerContainer.appendChild(empty);
  } else {
    markers.slice().reverse().forEach(marker => {
      const entry = document.createElement('div');
      entry.className = 'entry';

      const description = document.createElement('div');
      description.textContent = '📍 ' + marker.text;

      const details = document.createElement('small');
      details.textContent =
        `${marker.by} · ${new Date(marker.ts).toLocaleTimeString()}`;

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'delete-marker';
      button.dataset.deleteMarker = marker.id;
      button.textContent = 'Delete';
      button.setAttribute('aria-label', `Delete marker: ${marker.text}`);

      entry.append(description, details, button);
      markerContainer.appendChild(entry);
    });
  }

  // Render alerts.
  const alertContainer = $('alerts');
  alertContainer.replaceChildren();

  const alerts = Object.values(records.alerts)
    .sort((a, b) => b.ts - a.ts);

  if (!alerts.length) {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = 'No alerts yet';
    alertContainer.appendChild(empty);
  } else {
    alerts.forEach(alert => {
      const entry = document.createElement('div');
      entry.className = 'entry';

      const description = document.createElement('div');
      description.textContent = '⚠ ' + alert.text;

      const details = document.createElement('small');
      details.textContent =
        `${alert.by} · ${new Date(alert.ts).toLocaleTimeString()}`;

      entry.append(description, details);
      alertContainer.appendChild(entry);
    });
  }
}

  $('markers').innerHTML = markers.slice().reverse().map(marker =>
    `<div class="entry">📍 ${escapeHTML(marker.text)}<small>${escapeHTML(marker.by)} · ${new Date(marker.ts).toLocaleTimeString()}</small><button type="button" class="secondary" data-delete-marker="${escapeHTML(marker.id)}">Delete</button></div>`
  ).join('') || '<p class="hint">No markers yet</p>';

  $('alerts').innerHTML = Object.values(records.alerts).sort((a, b) => b.ts - a.ts).map(alert =>
    `<div class="entry">⚠ ${escapeHTML(alert.text)}<small>${escapeHTML(alert.by)} · ${new Date(alert.ts).toLocaleTimeString()}</small></div>`
  ).join('') || '<p class="hint">No alerts yet</p>';
}

function makePeer(id) {
  const pc = new RTCPeerConnection({ iceServers });
  const state = { pc, channel: null, pending: [], remoteReady: false };
  peers.set(id, state);
  pc.onicecandidate = event => {
    if (event.candidate) signal(id, 'ice', event.candidate.toJSON());
  };
  pc.onconnectionstatechange = () => {
    if (['failed', 'closed'].includes(pc.connectionState)) closePeer(id);
  };
  pc.ondatachannel = event => attachChannel(id, event.channel);
  // Stable deterministic initiator prevents simultaneous offers.
  if (uid < id) {
    const channel = pc.createDataChannel('sar', { ordered: true });
    attachChannel(id, channel);
    (async () => {
      try {
        await pc.setLocalDescription(await pc.createOffer());
        await signal(id, 'offer', pc.localDescription);
      } catch (error) {
        console.error(error);
      }
    })();
  }
}
function attachChannel(id, channel) {
  const state = peers.get(id);
  if (!state) return;
  state.channel = channel;
  channel.onopen = () => {
    send(id, { type: 'sync', records });
    sendMyLocation();
    send(id, {
      type: 'profile', name,
      color: participantColors.get(uid) || DEFAULT_COLOR
    });
    toast('Peer connected: ' + (participantNames.get(id) || 'Searcher'));
  };
  channel.onmessage = event => {
    try {
      const message = JSON.parse(event.data);
      if (message.type === 'location' && Number.isFinite(message.lat) && Number.isFinite(message.lon)) {
        updateLocation(id, participantNames.get(id) || message.name, {
          lat: message.lat, lon: message.lon, ts: message.ts
        });
      }
      if (message.type === 'profile') {
        if (typeof message.name === 'string') participantNames.set(id, message.name.slice(0, 30));
        if (validColor(message.color)) participantColors.set(id, message.color);
        const position = lastPositions.get(id);
        if (position) updateLocation(id, participantNames.get(id), position);
        renderParticipants();
      }
      if (message.type === 'record' && ['markers', 'alerts'].includes(message.kind) && message.item?.id) {
        addRecord(message.kind, message.item, false);
      }
      if (message.type === 'delete-marker' && message.id) {
        records.deletedMarkers[message.id] = true;
        delete records.markers[message.id];
        saveRecords();
        renderRecords();
      }
      if (message.type === 'sync' && message.records) {
        Object.assign(records.deletedMarkers, message.records.deletedMarkers || {});
        for (const id of Object.keys(records.deletedMarkers)) delete records.markers[id];
        for (const kind of ['markers', 'alerts']) {
          for (const item of Object.values(message.records[kind] || {})) {
            if (item?.id) addRecord(kind, item, false);
          }
        }
        saveRecords();
        renderRecords();
      }
    } catch (error) {
      console.error(error);
    }
  };
}
async function signal(target, type, payload) {
  if (!room) return;
  await push(ref(db, `rooms/${room}/signals/${target}`), {
    from: uid, type, payload: JSON.stringify(payload)
  });
}
async function receiveSignal(signalMessage) {
  const id = signalMessage.from;
  if (!peers.has(id)) makePeer(id);
  const state = peers.get(id);
  if (!state) return;
  const { pc } = state;
  const payload = JSON.parse(signalMessage.payload);
  if (signalMessage.type === 'offer') {
    await pc.setRemoteDescription(payload);
    state.remoteReady = true;
    await flushIce(state);
    await pc.setLocalDescription(await pc.createAnswer());
    await signal(id, 'answer', pc.localDescription);
  } else if (signalMessage.type === 'answer') {
    await pc.setRemoteDescription(payload);
    state.remoteReady = true;
    await flushIce(state);
  } else if (signalMessage.type === 'ice') {
    if (state.remoteReady) await pc.addIceCandidate(payload);
    else state.pending.push(payload);
  }
}
async function flushIce(state) {
  for (const candidate of state.pending) await state.pc.addIceCandidate(candidate);
  state.pending = [];
}
function send(id, message) {
  const channel = peers.get(id)?.channel;
  if (channel?.readyState === 'open') channel.send(JSON.stringify(message));
}
function broadcast(message) {
  for (const id of peers.keys()) send(id, message);
}
function closePeer(id) {
  const state = peers.get(id);
  if (!state) return;
  state.channel?.close();
  state.pc.close();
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
  for (const unsubscribe of unsubscribers) unsubscribe();
});
