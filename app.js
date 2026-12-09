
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

let app, auth, db, uid, room, name, map, watchId, timer;
let peers = new Map();
let participantNames = new Map();
let lastPositions = new Map();
let markerLayers = new Map();
let records = { markers: {}, alerts: {}, deletedMarkers: {} };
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

// The same delete control is used in the marker feed and map popups.
document.addEventListener('click', event => {
  const button = event.target.closest('[data-delete-marker]');
  if (!button) return;
  event.preventDefault();
  event.stopPropagation();
  deleteMarker(button.dataset.deleteMarker);
});

async function start(code) {
  if (!validRoom(code)) {
    toast('Room code must be 32 hexadecimal characters');
    return;
  }

  name = $('name').value.trim().slice(0, 30) || 'Searcher';
  localStorage.setItem('sar-name', name);

  if (!firebaseConfig.apiKey || firebaseConfig.apiKey === 'REPLACE_ME' || firebaseConfig.apiKey === 'YOUR_API_KEY') {
    toast('Firebase is not configured. Check firebase-config.js');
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

    const saved = JSON.parse(
      localStorage.getItem('sar-room-' + room) ||
      '{"markers":{},"alerts":{},"deletedMarkers":{}}'
    );

    records = {
      markers: saved.markers || {},
      alerts: saved.alerts || {},
      deletedMarkers: saved.deletedMarkers || {}
    };

    for (const id of Object.keys(records.deletedMarkers)) {
      delete records.markers[id];
    }

    saveRecords();
    renderRecords();

    const mine = ref(db, `rooms/${room}/participants/${uid}`);
    await onDisconnect(mine).remove();
    await set(mine, { name, joined: Date.now() });

    // Firebase is authoritative for marker history and marker deletions.
    const sharedMarkers = ref(db, `rooms/${room}/markers`);

    unsubscribers.push(onValue(sharedMarkers, snapshot => {
      const savedMarkers = snapshot.val() || {};

      for (const item of Object.values(savedMarkers)) {
        if (item?.id) addRecord('markers', item, false, false);
      }

      // Migrate markers saved by earlier versions of the app.
      for (const item of Object.values(records.markers)) {
        if (item?.id && !savedMarkers[item.id] && !records.deletedMarkers[item.id]) {
          set(ref(db, `rooms/${room}/markers/${item.id}`), item)
            .catch(e => console.error('Marker migration failed', e));
        }
      }
    }));

    const markerDeletions = ref(db, `rooms/${room}/markerDeletions`);

    unsubscribers.push(onValue(markerDeletions, snapshot => {
      const savedDeletions = snapshot.val() || {};

      for (const [id, deletion] of Object.entries(savedDeletions)) {
        applyMarkerDeletion(id, deletion, false, false);

        // Tombstones are authoritative; remove any leftover marker record.
        remove(ref(db, `rooms/${room}/markers/${id}`))
          .catch(e => console.error('Marker cleanup failed', e));
      }

      // Carry forward deletion records from browsers used before this update.
      for (const [id, deletion] of Object.entries(records.deletedMarkers)) {
        if (!savedDeletions[id]) {
          set(ref(db, `rooms/${room}/markerDeletions/${id}`), deletion)
            .then(() => remove(ref(db, `rooms/${room}/markers/${id}`)))
            .catch(e => console.error('Deletion migration failed', e));
        }
      }
    }));

    const sharedAlerts = ref(db, `rooms/${room}/alerts`);

    unsubscribers.push(onValue(sharedAlerts, snapshot => {
      const savedAlerts = snapshot.val() || {};

      for (const item of Object.values(savedAlerts)) {
        if (item?.id) addRecord('alerts', item, false, false);
      }

      for (const item of Object.values(records.alerts)) {
        if (item?.id && !savedAlerts[item.id]) {
          set(ref(db, `rooms/${room}/alerts/${item.id}`), item)
            .catch(e => console.error('Alert migration failed', e));
        }
      }
    }));

    const participantsRef = ref(db, `rooms/${room}/participants`);

    unsubscribers.push(onValue(participantsRef, snapshot => {
      const users = snapshot.val() || {};

      participantNames = new Map(
        Object.entries(users).map(([id, p]) => [id, p.name])
      );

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

    updateLocation(uid, name, currentLocation);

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
  if (currentLocation) {
    broadcast({ type: 'location', name, ...currentLocation });
  }

  renderParticipants();
}

function updateLocation(id, label, pos) {
  lastPositions.set(id, pos);

  let layer = markerLayers.get(id);

  if (!layer) {
    layer = L.circleMarker([pos.lat, pos.lon], {
      radius: 9,
      color: id === uid ? '#0575e6' : '#f08730',
      fillOpacity: 0.85
    }).addTo(map);

    markerLayers.set(id, layer);
  } else {
    layer.setLatLng([pos.lat, pos.lon]);
  }

  layer.bindPopup(
    `${escapeHTML(label)}<br>Last update: ${new Date(pos.ts).toLocaleTimeString()}`
  );

  renderParticipants();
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

    return `<div class="person">
      <span class="dot ${stale ? 'stale' : ''}"></span>
      ${escapeHTML(n)}${id === uid ? ' (you)' : ''}
      <small> ${pos
        ? 'Location ' + Math.round((Date.now() - pos.ts) / 1000) + 's ago'
        : 'Location pending'}</small>
    </div>`;
  });

  $('count').textContent = participantNames.size;
  $('participants').innerHTML = rows.join('') || 'Waiting for participants';
}

function saveRecords() {
  localStorage.setItem('sar-room-' + room, JSON.stringify(records));
}

function addRecord(kind, item, relay = true, persist = true) {
  if (!item?.id || !records[kind]) return;
  if (kind === 'markers' && records.deletedMarkers[item.id]) return;
  if (records[kind][item.id]) return;

  records[kind][item.id] = item;
  saveRecords();
  renderRecords();

  if (relay) broadcast({ type: 'record', kind, item });

  if (persist && db && room && (kind === 'markers' || kind === 'alerts')) {
    set(ref(db, `rooms/${room}/${kind}/${item.id}`), item)
      .catch(e => {
        console.error(`${kind} persistence failed`, e);
        toast(`${kind === 'markers' ? 'Marker' : 'Alert'} could not be saved to Firebase: ${e.message}`);
      });
  }

  if (kind === 'alerts' && !relay) {
    toast('⚠ ALERT: ' + item.text);
  }
}

async function deleteMarker(id) {
  const marker = records.markers[id];
  if (!marker || records.deletedMarkers[id]) return;

  if (!confirm(`Delete this marker?\n\n"${marker.text}"\n\nThis will remove it for everyone in the search.`)) {
    return;
  }

  const deletion = { by: name, ts: Date.now() };

  try {
    // Write the permanent tombstone first. It prevents stale copies being re-added.
    await set(ref(db, `rooms/${room}/markerDeletions/${id}`), deletion);
    await remove(ref(db, `rooms/${room}/markers/${id}`));

    applyMarkerDeletion(id, deletion, false, false);
    broadcast({ type: 'marker-delete', id, deletion });

    toast('Marker deleted for everyone');

  } catch (e) {
    console.error('Marker deletion failed', e);
    toast('Could not delete marker for everyone: ' + e.message);
  }
}

function applyMarkerDeletion(id, deletion, relay = false, persist = true) {
  if (!id) return;

  const alreadyDeleted = Boolean(records.deletedMarkers[id]);

  records.deletedMarkers[id] = records.deletedMarkers[id] ||
    deletion || { by: 'Searcher', ts: Date.now() };

  delete records.markers[id];

  saveRecords();
  renderRecords();

  if (!alreadyDeleted && persist && db && room) {
    set(ref(db, `rooms/${room}/markerDeletions/${id}`), records.deletedMarkers[id])
      .then(() => remove(ref(db, `rooms/${room}/markers/${id}`)))
      .catch(e => {
        console.error('Marker deletion sync failed', e);
        toast('Marker deletion could not be saved to Firebase: ' + e.message);
      });
  }

  if (relay && !alreadyDeleted) {
    broadcast({
      type: 'marker-delete',
      id,
      deletion: records.deletedMarkers[id]
    });
  }
}

function renderRecords() {
  // Participant location markers use markerLayers and are not touched here.
  for (const layer of (renderRecords.markers || [])) {
    map.removeLayer(layer);
  }
  renderRecords.markers = [];

  const ms = Object.values(records.markers)
    .filter(m => !records.deletedMarkers[m.id])
    .sort((a, b) => a.ts - b.ts);

  for (const m of ms) {
    const layer = L.marker([m.lat, m.lon]).addTo(map);

    layer.bindPopup(`
      <b>${escapeHTML(m.text)}</b><br>
      ${escapeHTML(m.by)}
      <br>
      <button type="button" data-delete-marker="${escapeHTML(m.id)}">
        Delete marker
      </button>
    `);

    renderRecords.markers.push(layer);
  }

  $('markers').innerHTML = ms.slice().reverse().map(m => `
    <div class="entry">
      📍 ${escapeHTML(m.text)}
      <small>${escapeHTML(m.by)} · ${new Date(m.ts).toLocaleTimeString()}</small>
      <button type="button" data-delete-marker="${escapeHTML(m.id)}">
        Delete
      </button>
    </div>
  `).join('') || '<p class="hint">No markers yet</p>';

  $('alerts').innerHTML = Object.values(records.alerts)
    .sort((a, b) => b.ts - a.ts)
    .map(a => `
      <div class="entry">
        ⚠ ${escapeHTML(a.text)}
        <small>${escapeHTML(a.by)} · ${new Date(a.ts).toLocaleTimeString()}</small>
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

  pc.onicecandidate = e => {
    if (e.candidate) signal(id, 'ice', e.candidate.toJSON());
  };

  pc.onconnectionstatechange = () => {
    if (['failed', 'closed'].includes(pc.connectionState)) {
      closePeer(id);
    }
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

function attachChannel(id, channel) {
  const state = peers.get(id);
  if (!state) return;

  state.channel = channel;

  channel.onopen = () => {
    send(id, { type: 'sync', records });
    sendMyLocation();
    toast('Peer connected: ' + (participantNames.get(id) || 'Searcher'));
  };

  channel.onmessage = e => {
    try {
      const message = JSON.parse(e.data);

      if (
        message.type === 'location' &&
        Number.isFinite(message.lat) &&
        Number.isFinite(message.lon)
      ) {
        updateLocation(
          id,
          participantNames.get(id) || message.name,
          { lat: message.lat, lon: message.lon, ts: message.ts }
        );
      }

      if (
        message.type === 'record' &&
        ['markers', 'alerts'].includes(message.kind) &&
        message.item?.id
      ) {
        addRecord(message.kind, message.item, false);
      }

      if (message.type === 'marker-delete' && message.id) {
        applyMarkerDeletion(message.id, message.deletion, true, true);
      }

      if (message.type === 'sync') {
        // Apply deletions before old marker copies to prevent resurrection.
        for (const [markerId, deletion] of Object.entries(
          message.records?.deletedMarkers || {}
        )) {
          applyMarkerDeletion(markerId, deletion, true, true);
        }

        for (const kind of ['markers', 'alerts']) {
          for (const item of Object.values(message.records?.[kind] || {})) {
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
