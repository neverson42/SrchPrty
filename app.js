
import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js';
import { getAuth, signInAnonymously } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js';
import {
  getDatabase, ref, set, remove, push,
  onValue, onChildAdded, onDisconnect
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-database.js';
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
const roomFromHash = () =>
  new URLSearchParams(location.hash.slice(1)).get('room')?.toUpperCase();

const normalizeColor = color =>
  /^#[0-9a-fA-F]{6}$/.test(color || '') ? color : '#0575e6';

let app, auth, db, uid, room, name, color, joinedAt;
let map, watchId, timer;
let peers = new Map();
let participantNames = new Map();
let participantColors = new Map();
let lastPositions = new Map();
let participantLayers = new Map();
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

$('interval').onchange = startTimer;

$('addMarker').onclick = async () => {
  const text = prompt('Marker description:');
  if (!text?.trim()) return;

  const center = map.getCenter();
  const item = {
    id: crypto.randomUUID(),
    by: name,
    lat: center.lat,
    lon: center.lng,
    text: text.trim().slice(0, 200),
    ts: Date.now()
  };

  try {
    await set(ref(db, `rooms/${room}/markers/${item.id}`), item);
    toast('Marker added for everyone');
  } catch (error) {
    console.error(error);
    toast('Could not save marker: ' + error.message);
  }
};

// Delete buttons are available to every participant for every marker.
$('markers').addEventListener('click', async event => {
  const button = event.target.closest('[data-delete-marker]');
  if (!button) return;

  const id = button.dataset.deleteMarker;
  const marker = records.markers[id];
  if (!marker) return;

  if (!confirm(`Delete this marker for everyone?\n\n"${marker.text}"`)) return;

  button.disabled = true;

  try {
    await remove(ref(db, `rooms/${room}/markers/${id}`));
    toast('Marker deleted for everyone');
  } catch (error) {
    button.disabled = false;
    console.error(error);
    toast('Could not delete marker: ' + error.message);
  }
});

$('sendAlert').onclick = () => {
  const text = $('alertText').value.trim();
  if (!text) return;

  addAlert({
    id: crypto.randomUUID(),
    by: name,
    text: text.slice(0, 400),
    lat: currentLocation?.lat ?? null,
    lon: currentLocation?.lon ?? null,
    ts: Date.now()
  });

  $('alertText').value = '';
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

  const previousName = name;
  const previousColor = color;

  name = newName;
  color = newColor;

  try {
    localStorage.setItem('sar-name', name);
    localStorage.setItem('sar-color', color);

    participantNames.set(uid, name);
    participantColors.set(uid, color);

    // Update the Firebase participant record.
    await set(ref(db, `rooms/${room}/participants/${uid}`), {
      name,
      color,
      joined: joinedAt
    });

    // Update our own dot immediately.
    if (currentLocation) {
      updateLocation(uid, name, currentLocation, color);
    } else {
      updateParticipantDot(uid);
      renderParticipants();
    }

    // Broadcast the identity change immediately to connected peers.
    broadcast({ type: 'identity', name, color });

    // Include the new identity in the next location update.
    sendMyLocation();

    $('settingsDialog').close();
    toast('Settings updated and shared with the team');
  } catch (error) {
    console.error(error);

    name = previousName;
    color = previousColor;
    participantNames.set(uid, name);
    participantColors.set(uid, color);

    toast('Could not save settings: ' + error.message);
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
      localStorage.getItem('sar-room-' + room) ||
      '{"markers":{},"alerts":{}}'
    );

    renderRecords();

    const mine = ref(db, `rooms/${room}/participants/${uid}`);
    await onDisconnect(mine).remove();
    await set(mine, { name, color, joined: joinedAt });

    // Shared alert history.
    const alertsRef = ref(db, `rooms/${room}/alerts`);

    unsubscribers.push(onValue(alertsRef, snapshot => {
      const saved = snapshot.val() || {};

      for (const item of Object.values(saved)) {
        if (item?.id) addAlert(item, false);
      }

      for (const item of Object.values(records.alerts)) {
        if (!saved[item.id]) {
          set(ref(db, `rooms/${room}/alerts/${item.id}`), item)
            .catch(error => console.error('Alert migration failed', error));
        }
      }
    }));

    // Firebase is the authoritative source for markers.
    const markersRef = ref(db, `rooms/${room}/markers`);
    const migrationKey = `sar-markers-migrated-${room}`;

    unsubscribers.push(onValue(markersRef, snapshot => {
      const saved = snapshot.val() || {};

      // Migrate old locally stored markers once, without resurrecting
      // markers that have subsequently been deleted from Firebase.
      if (!localStorage.getItem(migrationKey)) {
        for (const item of Object.values(records.markers)) {
          if (item?.id && !saved[item.id]) {
            set(ref(db, `rooms/${room}/markers/${item.id}`), item)
              .catch(error => console.error('Marker migration failed', error));
          }
        }
        localStorage.setItem(migrationKey, '1');
      }

      records.markers = saved;
      saveLocalRecords();
      renderRecords();
    }));

    // Participant names and colors.
    const participantsRef = ref(db, `rooms/${room}/participants`);

    unsubscribers.push(onValue(participantsRef, snapshot => {
      const users = snapshot.val() || {};

      participantNames = new Map(
        Object.entries(users).map(([id, p]) => [id, p.name || 'Searcher'])
      );

      participantColors = new Map(
        Object.entries(users).map(([id, p]) => [id, normalizeColor(p.color)])
      );

      for (const id of participantLayers.keys()) updateParticipantDot(id);

      for (const id of Object.keys(users)) {
        if (id !== uid && !peers.has(id)) makePeer(id);
      }

      for (const id of [...peers.keys()]) {
        if (!users[id]) closePeer(id);
      }

      renderParticipants();
    }));

    // WebRTC signaling inbox.
    const inbox = ref(db, `rooms/${room}/signals/${uid}`);

    unsubscribers.push(onChildAdded(inbox, async snapshot => {
      const signal = snapshot.val();
      if (!signal) return;

      try {
        if (signal.from !== uid && participantNames.has(signal.from)) {
          await receiveSignal(signal);
        }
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

  watchId = navigator.geolocation.watchPosition(position => {
    const first = !currentLocation;

    currentLocation = {
      lat: position.coords.latitude,
      lon: position.coords.longitude,
      ts: Date.now()
    };

    updateLocation(uid, name, currentLocation, color);

    if (first) {
      map.setView([currentLocation.lat, currentLocation.lon], 15);
    }
  }, error => {
    toast('Location: ' + error.message);
  }, {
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

  let layer = participantLayers.get(id);

  if (!layer) {
    layer = L.circleMarker([pos.lat, pos.lon], {
      radius: 9,
      color: dotColor,
      fillColor: dotColor,
      fillOpacity: 0.85
    }).addTo(map);

    participantLayers.set(id, layer);
  } else {
    layer.setLatLng([pos.lat, pos.lon]);
    layer.setStyle({ color: dotColor, fillColor: dotColor });
  }

  layer.bindPopup(
    `${escapeHTML(label)}<br>Last update: ${new Date(pos.ts).toLocaleTimeString()}`
  );

  renderParticipants();
}

function updateParticipantDot(id) {
  const layer = participantLayers.get(id);
  if (!layer) return;

  const dotColor = normalizeColor(participantColors.get(id));
  layer.setStyle({ color: dotColor, fillColor: dotColor });
}

function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[char]));
}

function renderParticipants() {
  const rows = [...participantNames.entries()].map(([id, participantName]) => {
    const pos = lastPositions.get(id);
    const stale = !pos || Date.now() - pos.ts > 120000;
    const dotColor = normalizeColor(participantColors.get(id));

    return `<div class="person">
      <span class="dot ${stale ? 'stale' : ''}" style="background:${dotColor}"></span>
      ${escapeHTML(participantName)}${id === uid ? ' (you)' : ''}
      <small>${pos ? 'Location ' + Math.round((Date.now() - pos.ts) / 1000) + 's ago' : 'Location pending'}</small>
    </div>`;
  });

  $('count').textContent = participantNames.size;
  $('participants').innerHTML = rows.join('') || 'Waiting for participants';
}

function saveLocalRecords() {
  localStorage.setItem('sar-room-' + room, JSON.stringify(records));
}

// Alerts retain Firebase history and peer-to-peer broadcast.
function addAlert(item, relay = true) {
  if (!item?.id || records.alerts[item.id]) return;

  records.alerts[item.id] = item;
  saveLocalRecords();
  renderRecords();

  if (relay) {
    broadcast({ type: 'record', kind: 'alerts', item });

    set(ref(db, `rooms/${room}/alerts/${item.id}`), item)
      .catch(error => {
        console.error('Alert persistence failed', error);
        toast('Alert broadcast, but Firebase save failed: ' + error.message);
      });
  } else {
    toast('⚠ ALERT: ' + item.text);
  }
}

function renderRecords() {
  for (const layer of markerLayers.values()) map.removeLayer(layer);
  markerLayers.clear();

  const markers = Object.values(records.markers || {})
    .sort((a, b) => a.ts - b.ts);

  for (const marker of markers) {
    const layer = L.marker([marker.lat, marker.lon])
      .addTo(map)
      .bindPopup(
        `<b>${escapeHTML(marker.text)}</b><br>${escapeHTML(marker.by)}`
      );

    markerLayers.set(marker.id, layer);
  }

  $('markers').innerHTML = markers.slice().reverse().map(marker =>
    `<div class="entry">
      📍 ${escapeHTML(marker.text)}
      <small>${escapeHTML(marker.by)} · ${new Date(marker.ts).toLocaleTimeString()}</small>
      <button class="delete-marker" data-delete-marker="${escapeHTML(marker.id)}">Delete</button>
    </div>`
  ).join('') || '<p class="hint">No markers yet</p>';

  $('alerts').innerHTML = Object.values(records.alerts || {})
    .sort((a, b) => b.ts - a.ts)
    .map(alert =>
      `<div class="entry">
        ⚠ ${escapeHTML(alert.text)}
        <small>${escapeHTML(alert.by)} · ${new Date(alert.ts).toLocaleTimeString()}</small>
      </div>`
    ).join('') || '<p class="hint">No alerts yet</p>';
}

// WebRTC peer connections.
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
    send(id, { type: 'identity', name, color });
    sendMyLocation();

    // Alerts sync peer-to-peer. Markers come from Firebase.
    send(id, { type: 'sync', alerts: records.alerts });

    toast('Peer connected: ' + (participantNames.get(id) || 'Searcher'));
  };

  channel.onmessage = event => {
    try {
      const message = JSON.parse(event.data);

      if (message.type === 'identity') {
        if (message.name) {
          participantNames.set(id, String(message.name).slice(0, 30));
        }

        if (message.color) {
          participantColors.set(id, normalizeColor(message.color));
        }

        updateParticipantDot(id);
        renderParticipants();
      }

      if (message.type === 'location' &&
          Number.isFinite(message.lat) &&
          Number.isFinite(message.lon)) {

        if (message.name) {
          participantNames.set(id, String(message.name).slice(0, 30));
        }

        if (message.color) {
          participantColors.set(id, normalizeColor(message.color));
        }

        updateLocation(
          id,
          participantNames.get(id) || 'Searcher',
          { lat: message.lat, lon: message.lon, ts: message.ts },
          participantColors.get(id)
        );
      }

      if (message.type === 'record' &&
          message.kind === 'alerts' &&
          message.item?.id) {
        addAlert(message.item, false);
      }

      if (message.type === 'sync') {
        for (const alert of Object.values(message.alerts || {})) {
          if (alert?.id) addAlert(alert, false);
        }
      }
    } catch (error) {
      console.error(error);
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

async function receiveSignal(signalData) {
  const id = signalData.from;

  if (!peers.has(id)) makePeer(id);

  const state = peers.get(id);
  if (!state) return;

  const { pc } = state;
  const payload = JSON.parse(signalData.payload);

  if (signalData.type === 'offer') {
    await pc.setRemoteDescription(payload);
    state.remoteReady = true;
    await flushIce(state);
    await pc.setLocalDescription(await pc.createAnswer());
    await signal(id, 'answer', pc.localDescription);
  } else if (signalData.type === 'answer') {
    await pc.setRemoteDescription(payload);
    state.remoteReady = true;
    await flushIce(state);
  } else if (signalData.type === 'ice') {
    if (state.remoteReady) await pc.addIceCandidate(payload);
    else state.pending.push(payload);
  }
}

async function flushIce(state) {
  for (const candidate of state.pending) {
    await state.pc.addIceCandidate(candidate);
  }
  state.pending = [];
}

function send(id, message) {
  const channel = peers.get(id)?.channel;
  if (channel?.readyState === 'open') {
    channel.send(JSON.stringify(message));
  }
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

  const layer = participantLayers.get(id);
  if (layer) {
    map.removeLayer(layer);
    participantLayers.delete(id);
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
