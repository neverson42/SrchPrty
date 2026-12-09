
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

const DEFAULT_COLOR = '#0575e6';

let app, auth, db, uid, room, name, map, watchId, timer;
let color = localStorage.getItem('sar-color') || DEFAULT_COLOR;
let joinedAt = Date.now();

let peers = new Map();
let participantNames = new Map();
let participantColors = new Map();
let lastPositions = new Map();
let markerLayers = new Map();

let records = { markers: {}, alerts: {} };
let unsubscribers = [];
let currentLocation = null;

$('name').value = localStorage.getItem('sar-name') || '';
$('settingsColor').value = validColor(color) ? color : DEFAULT_COLOR;
$('colorValue').textContent = $('settingsColor').value.toUpperCase();

const pending = roomFromHash();
if (pending && validRoom(pending)) {
  $('roomInput').value = pending;
}

$('settingsColor').addEventListener('input', () => {
  $('colorValue').textContent = $('settingsColor').value.toUpperCase();
});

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
  if (currentLocation) {
    map.setView([currentLocation.lat, currentLocation.lon], 16);
  } else {
    toast('Waiting for GPS permission/location');
  }
};

$('interval').onchange = () => startTimer();

$('addMarker').onclick = () => {
  const title = prompt('Marker description:');
  if (!title?.trim()) return;

  const center = map.getCenter();

  addRecord('markers', {
    id: crypto.randomUUID(),
    by: name,
    lat: center.lat,
    lon: center.lng,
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

$('saveSettings').onclick = saveSettings;

function validColor(value) {
  return /^#[0-9a-fA-F]{6}$/.test(value || '');
}

function saveSettings() {
  const newName = $('settingsName').value.trim().slice(0, 30);
  const newColor = $('settingsColor').value;

  if (!newName) {
    toast('Please enter a display name');
    $('settingsName').focus();
    return;
  }

  if (!validColor(newColor)) {
    toast('Please choose a valid dot color');
    return;
  }

  name = newName;
  color = newColor.toLowerCase();

  localStorage.setItem('sar-name', name);
  localStorage.setItem('sar-color', color);

  // Update the participant's Firebase presence record.
  if (db && room && uid) {
    set(ref(db, `rooms/${room}/participants/${uid}`), {
      name,
      color,
      joined: joinedAt
    }).catch(error => {
      console.error('Settings update failed', error);
      toast('Could not update shared settings: ' + error.message);
    });
  }

  participantNames.set(uid, name);
  participantColors.set(uid, color);

  // Update our map dot immediately.
  if (currentLocation) {
    updateLocation(uid, name, {
      ...currentLocation,
      color
    });
  }

  // Let connected peers update immediately as well.
  broadcast({
    type: 'profile',
    name,
    color
  });

  sendMyLocation();
  renderParticipants();

  toast('Settings saved');
}

document.addEventListener('click', event => {
  const button = event.target.closest('[data-delete-marker]');
  if (!button) return;

  event.preventDefault();
  event.stopPropagation();

  const id = button.dataset.deleteMarker;
  const marker = records.markers[id];

  if (!marker) return;

  if (!confirm(`Delete this marker?\n\n"${marker.text}"`)) return;

  delete records.markers[id];
  localStorage.setItem('sar-room-' + room, JSON.stringify(records));
  renderRecords();

  broadcast({ type: 'delete-marker', id });
  toast('Marker removed');
});

async function start(code) {
  if (!validRoom(code)) {
    toast('Room code must be 32 hexadecimal characters');
    return;
  }

  name = $('name').value.trim().slice(0, 30) || 'Searcher';
  color = validColor(localStorage.getItem('sar-color'))
    ? localStorage.getItem('sar-color')
    : DEFAULT_COLOR;

  localStorage.setItem('sar-name', name);
  localStorage.setItem('sar-color', color);

  if (
    !firebaseConfig.apiKey ||
    firebaseConfig.apiKey === 'REPLACE_ME' ||
    firebaseConfig.apiKey === 'YOUR_API_KEY'
  ) {
    toast('Firebase is not configured. See firebase-config.js');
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

    $('settingsName').value = name;
    $('settingsColor').value = color;
    $('colorValue').textContent = color.toUpperCase();

    setupMap();

    records = JSON.parse(
      localStorage.getItem('sar-room-' + room) ||
      '{"markers":{},"alerts":{}}'
    );

    renderRecords();

    const mine = ref(db, `rooms/${room}/participants/${uid}`);

    await onDisconnect(mine).remove();

    await set(mine, {
      name,
      color,
      joined: joinedAt
    });

    const sharedAlerts = ref(db, `rooms/${room}/alerts`);

    unsubscribers.push(onValue(sharedAlerts, snapshot => {
      const saved = snapshot.val() || {};

      for (const item of Object.values(saved)) {
        if (item?.id) addRecord('alerts', item, false, false);
      }

      // Migrate locally stored alerts to Firebase.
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

      participantNames = new Map(
        Object.entries(users).map(([id, participant]) => [
          id,
          participant.name || 'Searcher'
        ])
      );

      participantColors = new Map(
        Object.entries(users).map(([id, participant]) => [
          id,
          validColor(participant.color) ? participant.color : DEFAULT_COLOR
        ])
      );

      // Refresh existing map dots when a participant changes their color.
      for (const [id, pos] of lastPositions.entries()) {
        updateLocation(
          id,
          participantNames.get(id) || 'Searcher',
          {
            ...pos,
            color: participantColors.get(id) || DEFAULT_COLOR
          }
        );
      }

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
      ts: Date.now(),
      color
    };

    updateLocation(uid, name, currentLocation);

    if (first) {
      map.setView(
        [currentLocation.lat, currentLocation.lon],
        15
      );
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
  if (currentLocation) {
    broadcast({
      type: 'location',
      name,
      color,
      ...currentLocation
    });
  }

  renderParticipants();
}

function updateLocation(id, label, pos) {
  lastPositions.set(id, pos);

  const dotColor = validColor(pos.color)
    ? pos.color
    : participantColors.get(id) || DEFAULT_COLOR;

  let layer = markerLayers.get(id);

  if (!layer) {
    layer = L.circleMarker([pos.lat, pos.lon], {
      radius: 9,
      color: dotColor,
      fillColor: dotColor,
      fillOpacity: 0.9,
      weight: 2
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
    const dotColor = participantColors.get(id) || DEFAULT_COLOR;

    return `<div class="person">
      <span class="dot ${stale ? 'stale' : ''}"
        style="--participant-color:${dotColor}"></span>
      ${escapeHTML(participantName)}${id === uid ? ' (you)' : ''}
      <small>${pos
        ? 'Location ' + Math.round((Date.now() - pos.ts) / 1000) + 's ago'
        : 'Location pending'}</small>
    </div>`;
  });

  $('count').textContent = participantNames.size;
  $('participants').innerHTML =
    rows.join('') || 'Waiting for participants';
}

function addRecord(kind, item, relay = true, persist = true) {
  if (!item?.id || !records[kind]) return;
  if (records[kind][item.id]) return;

  records[kind][item.id] = item;

  localStorage.setItem('sar-room-' + room, JSON.stringify(records));
  renderRecords();

  if (relay) {
    broadcast({ type: 'record', kind, item });
  }

  // Alerts are persisted centrally in Firebase.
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

  if (kind === 'alerts' && !relay) {
    toast('⚠ ALERT: ' + item.text);
  }
}

function renderRecords() {
  for (const layer of (renderRecords.markers || [])) {
    map.removeLayer(layer);
  }

  renderRecords.markers = [];

  const markers = Object.values(records.markers)
    .sort((a, b) => a.ts - b.ts);

  for (const marker of markers) {
    const layer = L.marker([marker.lat, marker.lon])
      .addTo(map)
      .bindPopup(
        `<b>${escapeHTML(marker.text)}</b><br>${escapeHTML(marker.by)}`
      );

    renderRecords.markers.push(layer);
  }

  $('markers').innerHTML = markers.slice().reverse().map(marker => `
    <div class="entry">
      📍 ${escapeHTML(marker.text)}
      <small>${escapeHTML(marker.by)} · ${new Date(marker.ts).toLocaleTimeString()}</small>
    </div>
  `).join('') || '<p class="hint">No markers yet</p>';

  $('alerts').innerHTML = Object.values(records.alerts)
    .sort((a, b) => b.ts - a.ts)
    .map(alert => `
      <div class="entry">
        ⚠ ${escapeHTML(alert.text)}
        <small>${escapeHTML(alert.by)} · ${new Date(alert.ts).toLocaleTimeString()}</small>
      </div>
    `).join('') || '<p class="hint">No alerts yet</p>';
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

  pc.onicecandidate = event => {
    if (event.candidate) {
      signal(id, 'ice', event.candidate.toJSON());
    }
  };

  pc.onconnectionstatechange = () => {
    if (['failed', 'closed'].includes(pc.connectionState)) {
      closePeer(id);
    }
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

    toast('Peer connected: ' + (participantNames.get(id) || 'Searcher'));
  };

  channel.onmessage = event => {
    try {
      const message = JSON.parse(event.data);

      if (
        message.type === 'location' &&
        Number.isFinite(message.lat) &&
        Number.isFinite(message.lon)
      ) {
        if (message.name) participantNames.set(id, message.name);
        if (validColor(message.color)) {
          participantColors.set(id, message.color);
        }

        updateLocation(
          id,
          participantNames.get(id) || message.name || 'Searcher',
          {
            lat: message.lat,
            lon: message.lon,
            ts: message.ts,
            color: message.color
          }
        );
      }

      if (message.type === 'profile') {
        if (message.name) participantNames.set(id, message.name);
        if (validColor(message.color)) {
          participantColors.set(id, message.color);
        }

        const position = lastPositions.get(id);

        if (position) {
          updateLocation(
            id,
            message.name || 'Searcher',
            { ...position, color: message.color }
          );
        }

        renderParticipants();
      }

      if (
        message.type === 'record' &&
        ['markers', 'alerts'].includes(message.kind) &&
        message.item?.id
      ) {
        addRecord(message.kind, message.item, false);
      }

      if (message.type === 'delete-marker' && message.id) {
        delete records.markers[message.id];
        localStorage.setItem('sar-room-' + room, JSON.stringify(records));
        renderRecords();
      }

      if (message.type === 'sync') {
        for (const kind of ['markers', 'alerts']) {
          for (const item of Object.values(message.records?.[kind] || {})) {
            if (item?.id) addRecord(kind, item, false);
          }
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
    if (state.remoteReady) {
      await pc.addIceCandidate(payload);
    } else {
      state.pending.push(payload);
    }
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
  for (const id of peers.keys()) {
    send(id, message);
  }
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
  if (watchId != null) {
    navigator.geolocation.clearWatch(watchId);
  }

  clearInterval(timer);

  for (const id of [...peers.keys()]) {
    closePeer(id);
  }

  for (const unsubscribe of unsubscribers) {
    unsubscribe();
  }
});
