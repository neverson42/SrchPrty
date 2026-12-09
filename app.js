import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js';
import { getAuth, signInAnonymously } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js';
import {
  getDatabase, ref, set, remove, push, onValue, onChildAdded, onDisconnect
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-database.js';
import { firebaseConfig, iceServers } from './firebase-config.js';

const $ = id => document.getElementById(id);
const DEFAULT_COLOR = '#0575e6';
const validRoom = code => /^[A-F0-9]{32}$/.test(code);
const validColor = value => /^#[0-9a-f]{6}$/i.test(value || '');
const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
);
const randomRoom = () => [...crypto.getRandomValues(new Uint8Array(16))]
  .map(x => x.toString(16).padStart(2, '0')).join('').toUpperCase();

let db, uid, room, name, joinedAt, map, watchId, timer;
let currentLocation = null;
let peers = new Map();
let peerRetryTimers = new Map();
let peerRetryCounts = new Map();
let leavingRoom = false;
let pendingSignals = [];
let participantNames = new Map();
let participantColors = new Map();
let lastPositions = new Map();
let locationLayers = new Map();
let markerLayers = new Map();
let markers = {};
let deletedMarkers = {};
let alerts = {};
let unsubscribers = [];
let markerReady = false;
let alertReady = false;

function toast(message) {
  $('toast').textContent = message;
  $('toast').style.display = 'block';
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => $('toast').style.display = 'none', 4500);
}

function roomFromHash() {
  return new URLSearchParams(location.hash.slice(1)).get('room')?.toUpperCase();
}

$('name').value = localStorage.getItem('sar-name') || '';

const LOCATION_INTERVALS = ['10000', '30000', '60000', '300000'];
const savedInterval = localStorage.getItem('sar-interval');
$('settingsInterval').value = LOCATION_INTERVALS.includes(savedInterval)
  ? savedInterval
  : '30000';

const pendingRoom = roomFromHash();
if (pendingRoom && validRoom(pendingRoom)) $('roomInput').value = pendingRoom;

$('create').addEventListener('click', () => start(randomRoom()));
$('join').addEventListener('click', () => start($('roomInput').value.trim().toUpperCase()));

$('copyLink').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(location.href);
    toast('Invitation link copied');
  } catch {
    toast('Copy the address from your browser');
  }
});

$('leave').addEventListener('click', () => {
  location.hash = '';
  location.reload();
});

$('locate').addEventListener('click', () => {
  if (currentLocation) map.setView([currentLocation.lat, currentLocation.lon], 16);
  else toast('Waiting for GPS location');
});

$('addMarker').addEventListener('click', async () => {
  if (!map || !room) return;
  const text = prompt('Marker description:');
  if (!text?.trim()) return;

  const center = map.getCenter();
  const marker = {
    id: crypto.randomUUID(),
    by: name,
    lat: center.lat,
    lon: center.lng,
    text: text.trim().slice(0, 200),
    ts: Date.now()
  };

  try {
    await set(ref(db, `rooms/${room}/markers/${marker.id}`), marker);
    toast('Marker shared with the room');
  } catch (error) {
    console.error(error);
    toast('Could not save marker: ' + error.message);
  }
});

$('sendAlert').addEventListener('click', async () => {
  const text = $('alertText').value.trim();
  if (!text) return;

  const alert = {
    id: crypto.randomUUID(),
    by: name,
    text: text.slice(0, 400),
    lat: currentLocation?.lat ?? null,
    lon: currentLocation?.lon ?? null,
    ts: Date.now()
  };

  try {
    await set(ref(db, `rooms/${room}/alerts/${alert.id}`), alert);
    $('alertText').value = '';
    toast('Alert shared with the room');
  } catch (error) {
    console.error(error);
    toast('Could not send alert: ' + error.message);
  }
});

// Use the settings dialog already present in index.html.
$('settings').addEventListener('click', () => {
  $('settingsName').value = name || $('name').value || 'Searcher';
  $('settingsColor').value = participantColors.get(uid) || DEFAULT_COLOR;
  $('settingsInterval').value = LOCATION_INTERVALS.includes(localStorage.getItem('sar-interval'))
    ? localStorage.getItem('sar-interval')
    : '30000';
  $('colorValue').textContent = $('settingsColor').value.toUpperCase();
  $('settingsDialog').showModal();
});

$('settingsColor').addEventListener('input', () => {
  $('colorValue').textContent = $('settingsColor').value.toUpperCase();
});

$('closeSettings').addEventListener('click', () => $('settingsDialog').close());
$('cancelSettings').addEventListener('click', () => $('settingsDialog').close());

$('saveSettings').addEventListener('click', async () => {
  const nextName = $('settingsName').value.trim().slice(0, 30) || 'Searcher';
  const nextColor = validColor($('settingsColor').value)
    ? $('settingsColor').value
    : DEFAULT_COLOR;
  const nextInterval = LOCATION_INTERVALS.includes($('settingsInterval').value)
    ? $('settingsInterval').value
    : '30000';

  name = nextName;
  localStorage.setItem('sar-name', name);
  localStorage.setItem('sar-color', nextColor);
  localStorage.setItem('sar-interval', nextInterval);
  $('name').value = name;
  startTimer();

  participantNames.set(uid, name);
  participantColors.set(uid, nextColor);

  try {
    await set(ref(db, `rooms/${room}/participants/${uid}`), {
      name,
      joined: joinedAt,
      color: nextColor
    });

    broadcast({ type: 'profile', name, color: nextColor });

    if (currentLocation) updateLocation(uid, name, currentLocation);
    renderParticipants();
    $('settingsDialog').close();
    toast('Settings saved and shared');
  } catch (error) {
    console.error(error);
    toast('Could not save settings: ' + error.message);
  }
});

// Delete buttons are handled here, including buttons added later by rendering.
$('markers').addEventListener('click', async event => {
  const button = event.target.closest('[data-delete-marker]');
  if (!button) return;

  const id = button.dataset.deleteMarker;
  const marker = markers[id];
  if (!marker) return;

  if (!confirm(`Delete this marker for everyone?\n\n"${marker.text}"`)) return;

  button.disabled = true;
  try {
    // Write the permanent deletion record first. New markers with this ID
    // are rejected by the database rules after this record exists.
    await set(ref(db, `rooms/${room}/markerDeletions/${id}`), {
      by: name,
      ts: Date.now()
    });

    await remove(ref(db, `rooms/${room}/markers/${id}`));
    toast('Marker deleted for everyone');
  } catch (error) {
    console.error(error);
    button.disabled = false;
    toast('Could not delete marker: ' + error.message);
  }
});

async function start(code) {
  if (!validRoom(code)) {
    toast('Room code must be 32 hexadecimal characters');
    return;
  }

  if (!firebaseConfig?.apiKey || firebaseConfig.apiKey === 'REPLACE_ME') {
    toast('Firebase is not configured. Check firebase-config.js');
    return;
  }

  name = $('name').value.trim().slice(0, 30) || 'Searcher';
  localStorage.setItem('sar-name', name);

  $('create').disabled = true;
  $('join').disabled = true;

  try {
    const app = initializeApp(firebaseConfig);
    const auth = getAuth(app);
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

    const savedColor = localStorage.getItem('sar-color') || DEFAULT_COLOR;
    participantColors.set(uid, validColor(savedColor) ? savedColor : DEFAULT_COLOR);
    participantNames.set(uid, name);

    const mine = ref(db, `rooms/${room}/participants/${uid}`);
    await onDisconnect(mine).remove();
    await set(mine, {
      name,
      joined: joinedAt,
      color: participantColors.get(uid)
    });

    subscribeToMarkers();
    subscribeToMarkerDeletions();
    subscribeToAlerts();
    subscribeToParticipants();
    subscribeToSignals();

    $('status').textContent = 'Room active';
    startLocation();
    startTimer();
  } catch (error) {
    console.error(error);
    toast('Connection failed: ' + error.message);
    $('create').disabled = false;
    $('join').disabled = false;
  }
}

function setupMap() {
  map = L.map('map').setView([35.5, -97.5], 6);

  // Existing street map
  const streetLayer = L.tileLayer(
    'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors'
    }
  );

  // Satellite imagery
  const satelliteLayer = L.tileLayer(
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    {
      maxZoom: 19,
      attribution:
        'Imagery &copy; Esri, Vantor, Earthstar Geographics, and the GIS User Community'
    }
  );

  // Satellite imagery with roads and place labels
  const hybridSatellite = L.tileLayer(
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    {
      maxZoom: 19,
      attribution:
        'Imagery &copy; Esri, Vantor, Earthstar Geographics, and the GIS User Community'
    }
  );

  const hybridLabels = L.tileLayer(
    'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
    {
      maxZoom: 19,
      attribution: '&copy; Esri'
    }
  );

  const hybridLayer = L.layerGroup([
    hybridSatellite,
    hybridLabels
  ]);

  // Street remains the default.
  streetLayer.addTo(map);

  // Leaflet's native collapsible layers button.
  L.control.layers(
    {
      'Street': streetLayer,
      'Satellite': satelliteLayer,
      'Hybrid': hybridLayer
    },
    null,
    {
      collapsed: true,
      position: 'topright'
    }
  ).addTo(map);

  setTimeout(() => map.invalidateSize(), 150);
}

function subscribeToMarkers() {
  const markerRef = ref(db, `rooms/${room}/markers`);
  unsubscribers.push(onValue(markerRef, snapshot => {
    markers = snapshot.val() || {};
    markerReady = true;
    removeDeletedMarkersFromLocalState();
    renderRecords();
  }, error => {
    console.error(error);
    toast('Could not load markers: ' + error.message);
  }));
}

function subscribeToMarkerDeletions() {
  const deletionRef = ref(db, `rooms/${room}/markerDeletions`);
  unsubscribers.push(onValue(deletionRef, snapshot => {
    deletedMarkers = snapshot.val() || {};
    removeDeletedMarkersFromLocalState();
    renderRecords();
  }, error => {
    console.error(error);
    toast('Could not load marker deletions: ' + error.message);
  }));
}

function removeDeletedMarkersFromLocalState() {
  for (const id of Object.keys(deletedMarkers)) {
    delete markers[id];
  }
}

function subscribeToAlerts() {
  const alertRef = ref(db, `rooms/${room}/alerts`);
  unsubscribers.push(onValue(alertRef, snapshot => {
    alerts = snapshot.val() || {};
    alertReady = true;
    renderRecords();
  }, error => {
    console.error(error);
    toast('Could not load alerts: ' + error.message);
  }));
}

function subscribeToParticipants() {
  const participantsRef = ref(db, `rooms/${room}/participants`);
  unsubscribers.push(onValue(participantsRef, snapshot => {
    const users = snapshot.val() || {};

    participantNames = new Map(
      Object.entries(users).map(([id, person]) => [id, person.name || 'Searcher'])
    );

    participantColors = new Map(
      Object.entries(users).map(([id, person]) => [
        id,
        validColor(person.color) ? person.color : (id === uid ? DEFAULT_COLOR : '#f08730')
      ])
    );

    // A signaling message can arrive before the participant list has loaded.
    // Process any messages that were held until now.
    processPendingSignals();

    for (const [id, position] of lastPositions) {
      const layer = locationLayers.get(id);
      if (layer) {
        const color = participantColors.get(id) || DEFAULT_COLOR;
        layer.setStyle({ color, fillColor: color });
      }
    }

    for (const id of Object.keys(users)) {
      if (id !== uid && !peers.has(id)) makePeer(id);
    }

    for (const id of [...peers.keys()]) {
      if (!users[id]) closePeer(id, true);
    }

    renderParticipants();
  }, error => {
    console.error(error);
    toast('Could not load participants: ' + error.message);
  }));
}

function subscribeToSignals() {
  const inbox = ref(db, `rooms/${room}/signals/${uid}`);
  unsubscribers.push(onChildAdded(inbox, async snapshot => {
    const signal = snapshot.val();
    if (!signal) return;

    if (signal.from === uid) {
      remove(snapshot.ref).catch(console.error);
      return;
    }

    if (!participantNames.has(signal.from)) {
      // Don't discard an offer/ICE candidate just because the participant
      // subscription hasn't delivered that person's name yet.
      pendingSignals.push({ signal, signalRef: snapshot.ref });
      return;
    }

    try {
      await receiveSignal(signal);
    } catch (error) {
      console.error('Signal error', error);
    } finally {
      remove(snapshot.ref).catch(console.error);
    }
  }));
}

async function processPendingSignals() {
  const ready = [];
  pendingSignals = pendingSignals.filter(item => {
    if (participantNames.has(item.signal.from)) {
      ready.push(item);
      return false;
    }
    return true;
  });

  for (const item of ready) {
    try {
      await receiveSignal(item.signal);
    } catch (error) {
      console.error('Queued signal error', error);
    } finally {
      remove(item.signalRef).catch(console.error);
    }
  }
}

function startLocation() {
  if (!navigator.geolocation) {
    toast('GPS is not available in this browser');
    return;
  }

  watchId = navigator.geolocation.watchPosition(position => {
    const first = !currentLocation;
    currentLocation = {
      lat: position.coords.latitude,
      lon: position.coords.longitude,
      ts: Date.now()
    };

    updateLocation(uid, name, currentLocation);
    if (first) map.setView([currentLocation.lat, currentLocation.lon], 15);
    broadcast({ type: 'location', name, ...currentLocation });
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
  timer = setInterval(sendMyLocation, Number($('settingsInterval').value));
}

function sendMyLocation() {
  if (currentLocation) {
    broadcast({ type: 'location', name, ...currentLocation });
  }
  renderParticipants();
}

function updateLocation(id, label, position) {
  lastPositions.set(id, position);
  const color = participantColors.get(id) || DEFAULT_COLOR;
  let layer = locationLayers.get(id);

  if (!layer) {
    layer = L.circleMarker([position.lat, position.lon], {
      radius: 9,
      color,
      fillColor: color,
      fillOpacity: 0.85
    }).addTo(map);
    locationLayers.set(id, layer);
  } else {
    layer.setLatLng([position.lat, position.lon]);
    layer.setStyle({ color, fillColor: color });
  }

  layer.bindPopup(
    `${escapeHTML(label)}<br>Last update: ${new Date(position.ts).toLocaleTimeString()}`
  );
  renderParticipants();
}

function renderParticipants() {
  const rows = [...participantNames.entries()].map(([id, participantName]) => {
    const position = lastPositions.get(id);
    const stale = !position || Date.now() - position.ts > 120000;
    const color = stale
      ? '#e6a65b'
      : (participantColors.get(id) || DEFAULT_COLOR);

    return `<div class="person">
      <span class="dot" style="background:${color}"></span>
      ${escapeHTML(participantName)}${id === uid ? ' (you)' : ''}
      <small>${position
        ? 'Location ' + Math.round((Date.now() - position.ts) / 1000) + 's ago'
        : 'Location pending'}</small>
    </div>`;
  });

  $('count').textContent = participantNames.size;
  $('participants').innerHTML = rows.join('') || 'Waiting for participants';
}

function renderRecords() {
  if (!map) return;

  for (const layer of markerLayers.values()) {
    if (map.hasLayer(layer)) map.removeLayer(layer);
  }
  markerLayers.clear();

  const activeMarkers = Object.values(markers)
    .filter(marker => marker?.id && !deletedMarkers[marker.id])
    .sort((a, b) => a.ts - b.ts);

  const markerContainer = $('markers');
  markerContainer.replaceChildren();

  if (!markerReady || !activeMarkers.length) {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = markerReady ? 'No markers yet' : 'Loading markers…';
    markerContainer.appendChild(empty);
  } else {
    activeMarkers.slice().reverse().forEach(marker => {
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

      const layer = L.marker([marker.lat, marker.lon])
        .addTo(map)
        .bindPopup(`<b>${escapeHTML(marker.text)}</b><br>${escapeHTML(marker.by)}`);

      markerLayers.set(marker.id, layer);
    });
  }

  const alertContainer = $('alerts');
  alertContainer.replaceChildren();

  const alertList = Object.values(alerts).sort((a, b) => b.ts - a.ts);

  if (!alertReady || !alertList.length) {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = alertReady ? 'No alerts yet' : 'Loading alerts…';
    alertContainer.appendChild(empty);
  } else {
    alertList.forEach(alert => {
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

// WebRTC is used for live participant locations, not marker persistence.
function makePeer(id) {
  if (!id || id === uid || peers.has(id) || leavingRoom) return;

  const retryTimer = peerRetryTimers.get(id);
  if (retryTimer) {
    clearTimeout(retryTimer);
    peerRetryTimers.delete(id);
  }

  let pc;
  try {
    pc = new RTCPeerConnection({ iceServers });
  } catch (error) {
    console.error('Could not create peer connection for', id, error);
    schedulePeerReconnect(id);
    return;
  }

  const state = {
    pc,
    channel: null,
    pending: [],
    remoteReady: false,
    disconnectTimer: null
  };
  peers.set(id, state);

  pc.onicecandidate = event => {
    if (event.candidate) {
      signal(id, 'ice', event.candidate.toJSON()).catch(error =>
        console.error('Could not send ICE candidate to', id, error)
      );
    }
  };

  pc.onconnectionstatechange = () => {
    // Ignore events from a peer that has already been replaced.
    if (peers.get(id) !== state) return;

    const connectionState = pc.connectionState;
    console.debug('Peer connection state:', id, connectionState);

    if (connectionState === 'connected') {
      clearTimeout(state.disconnectTimer);
      state.disconnectTimer = null;
      peerRetryCounts.delete(id);
      return;
    }

    if (connectionState === 'disconnected') {
      // "disconnected" is often temporary. Give ICE time to recover.
      if (!state.disconnectTimer) {
        state.disconnectTimer = setTimeout(() => {
          state.disconnectTimer = null;
          if (peers.get(id) === state && pc.connectionState === 'disconnected') {
            restartPeer(id, state, 'connection remained disconnected');
          }
        }, 12000);
      }
      return;
    }

    if (connectionState === 'failed' || connectionState === 'closed') {
      restartPeer(id, state, 'connection ' + connectionState);
    }
  };

  pc.oniceconnectionstatechange = () => {
    if (peers.get(id) !== state) return;
    console.debug('ICE state:', id, pc.iceConnectionState);

    if (pc.iceConnectionState === 'failed') {
      restartPeer(id, state, 'ICE failed');
    }
  };

  pc.ondatachannel = event => attachChannel(id, event.channel);

  if (uid < id) {
    attachChannel(id, pc.createDataChannel('sar', { ordered: true }));

    (async () => {
      try {
        await pc.setLocalDescription(await pc.createOffer());
        await signal(id, 'offer', pc.localDescription);
      } catch (error) {
        console.error('Could not create/send offer to', id, error);
        restartPeer(id, state, 'offer failed');
      }
    })();
  }
}

function restartPeer(id, state, reason) {
  if (peers.get(id) !== state || leavingRoom) return;

  console.warn('Restarting peer connection:', id, reason);
  closePeer(id, false);
  schedulePeerReconnect(id);
}

function schedulePeerReconnect(id) {
  if (leavingRoom || !participantNames.has(id) || peerRetryTimers.has(id)) return;

  const attempt = (peerRetryCounts.get(id) || 0) + 1;
  peerRetryCounts.set(id, attempt);
  const delay = Math.min(30000, 2000 * (2 ** Math.min(attempt - 1, 4)));

  console.warn('Will retry peer connection:', id, 'attempt', attempt, 'in', delay, 'ms');

  const timerId = setTimeout(() => {
    peerRetryTimers.delete(id);
    if (!leavingRoom && participantNames.has(id) && !peers.has(id)) {
      makePeer(id);
    }
  }, delay);

  peerRetryTimers.set(id, timerId);
}

function attachChannel(id, channel) {
  const state = peers.get(id);
  if (!state) {
    channel.close();
    return;
  }

  state.channel = channel;

  channel.onopen = () => {
    clearTimeout(state.disconnectTimer);
    state.disconnectTimer = null;
    peerRetryCounts.delete(id);
    send(id, {
      type: 'profile',
      name,
      color: participantColors.get(uid) || DEFAULT_COLOR
    });
    sendMyLocation();
    toast('Peer connected: ' + (participantNames.get(id) || 'Searcher'));
  };

  channel.onclose = () => {
    if (peers.get(id) === state && !leavingRoom) {
      console.warn('Location data channel closed:', id);
      schedulePeerReconnectAfterChannelClose(id, state);
    }
  };

  channel.onerror = error => {
    console.error('Location data channel error:', id, error);
  };

  channel.onmessage = event => {
    try {
      const message = JSON.parse(event.data);

      if (message.type === 'location' &&
          Number.isFinite(message.lat) && Number.isFinite(message.lon)) {
        updateLocation(id, participantNames.get(id) || message.name, {
          lat: message.lat,
          lon: message.lon,
          ts: message.ts
        });
      }

      if (message.type === 'profile') {
        if (typeof message.name === 'string') {
          participantNames.set(id, message.name.slice(0, 30));
        }
        if (validColor(message.color)) {
          participantColors.set(id, message.color);
        }
        const position = lastPositions.get(id);
        if (position) updateLocation(id, participantNames.get(id), position);
        renderParticipants();
      }
    } catch (error) {
      console.error(error);
    }
  };
}

function schedulePeerReconnectAfterChannelClose(id, state) {
  // Allow the peer connection's own ICE state handler to recover first.
  if (state.disconnectTimer) return;
  state.disconnectTimer = setTimeout(() => {
    state.disconnectTimer = null;
    if (peers.get(id) === state &&
        state.channel?.readyState !== 'open' &&
        !leavingRoom) {
      restartPeer(id, state, 'data channel stayed closed');
    }
  }, 12000);
}

async function signal(target, type, payload) {
  await push(ref(db, `rooms/${room}/signals/${target}`), {
    from: uid,
    type,
    payload: JSON.stringify(payload)
  });
}

async function receiveSignal(message) {
  const id = message.from;
  if (!peers.has(id)) makePeer(id);

  const state = peers.get(id);
  if (!state) return;

  const payload = JSON.parse(message.payload);
  const pc = state.pc;

  if (message.type === 'offer') {
    await pc.setRemoteDescription(payload);
    state.remoteReady = true;
    await flushIce(state);
    await pc.setLocalDescription(await pc.createAnswer());
    await signal(id, 'answer', pc.localDescription);
  } else if (message.type === 'answer') {
    await pc.setRemoteDescription(payload);
    state.remoteReady = true;
    await flushIce(state);
  } else if (message.type === 'ice') {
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

function closePeer(id, removeLocation = false) {
  const retryTimer = peerRetryTimers.get(id);
  if (retryTimer) {
    clearTimeout(retryTimer);
    peerRetryTimers.delete(id);
  }

  const state = peers.get(id);
  if (state) {
    clearTimeout(state.disconnectTimer);
    state.disconnectTimer = null;
    peers.delete(id);

    // Remove handlers before closing so intentional cleanup cannot trigger
    // another reconnect cycle.
    if (state.channel) {
      state.channel.onclose = null;
      state.channel.onerror = null;
      state.channel.close();
    }
    state.pc.onconnectionstatechange = null;
    state.pc.oniceconnectionstatechange = null;
    state.pc.close();
  }

  if (removeLocation) {
    const layer = locationLayers.get(id);
    if (layer && map?.hasLayer(layer)) map.removeLayer(layer);
    locationLayers.delete(id);
    lastPositions.delete(id);
    peerRetryCounts.delete(id);
  }

  renderParticipants();
}

window.addEventListener('pagehide', () => {
  leavingRoom = true;

  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  clearInterval(timer);

  for (const timerId of peerRetryTimers.values()) clearTimeout(timerId);
  peerRetryTimers.clear();

  for (const id of [...peers.keys()]) closePeer(id);
  for (const unsubscribe of unsubscribers) unsubscribe();
});
