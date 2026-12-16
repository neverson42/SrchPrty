import { initializeApp, getApp, getApps } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js';
import { getAuth, signInAnonymously } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js';
import {
  getDatabase, ref, set, remove, push, onValue, onChildAdded, onDisconnect, runTransaction, get
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-database.js';
import { firebaseConfig, iceServers } from './firebase-config.js';

const $ = id => document.getElementById(id);
const DEFAULT_COLOR = '#0575e6';
const validRoom = code => /^[A-Za-z0-9]{6}$/.test(code) || /^[A-F0-9]{32}$/.test(code);
const newRoomCode = () => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let code = '';
  while (code.length < 6) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    for (const byte of bytes) {
      if (byte < 248) code += alphabet[byte % alphabet.length];
      if (code.length === 6) break;
    }
  }
  return code;
};
const PASSWORD_ITERATIONS = 310000;
const TRAIL_RETENTION_MS = 2 * 60 * 60 * 1000;
const MIN_TRAIL_DISTANCE_METERS = 5;
const MAX_TRAIL_ACCURACY_METERS = 50;
const LIVE_BROADCAST_MIN_MS = 5000;
const validColor = value => /^#[0-9a-f]{6}$/i.test(value || '');
const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
);

let db, uid, room, name, joinedAt, map, watchId = null, pollTimer = null, throttleTimer = null;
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
let locationMode = localStorage.getItem('sar-location-mode') === 'battery' ? 'battery' : 'live';
let lastLocationBroadcastAt = 0;
let pendingLiveLocation = null;
let lastRecordedTrailPosition = null;
let trailData = {};
let trailLayers = [];
let selectedTrailUid = null;
let showAreaCoverage = false;
let followTargetUid = null;
let participantTab = 'team';
let participantRefreshTimer = null;
let roomMeta = {};
let pendingDeleteRequestAt = 0;
let deleteResultUnsubscribe = null;
let participantConnected = new Map();
let isObserver = false;
let participantObservers = new Map();
let locationStatusTimer = null;
let locationHealthTimer = null;
let lastGpsSuccessAt = 0;

function toast(message) {
  $('toast').textContent = message;
  $('toast').style.display = 'block';
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => $('toast').style.display = 'none', 4500);
}

function roomFromHash() {
  return new URLSearchParams(location.hash.slice(1)).get('room') || '';
}

$('name').value = localStorage.getItem('sar-name') || '';

const LOCATION_INTERVALS = ['10000', '30000', '60000', '300000'];
const savedInterval = localStorage.getItem('sar-interval');
$('settingsInterval').value = LOCATION_INTERVALS.includes(savedInterval)
  ? savedInterval
  : '30000';
$('settingsMode').value = locationMode;
$('intervalSetting').hidden = locationMode !== 'battery';

const pendingRoom = roomFromHash();
if (pendingRoom && validRoom(pendingRoom)) $('roomInput').value = pendingRoom;

$('create').addEventListener('click', async () => {
  const password = $('roomPassword').value;
  const confirmation = $('roomPasswordConfirm').value;

  if (password !== confirmation) {
    toast('Passwords do not match.');
    $('roomPasswordConfirm').focus();
    return;
  }

  await start(newRoomCode(), { create: true, password, observer: $('joinAsObserver').checked });
});

$('join').addEventListener('click', () => start($('roomInput').value.trim(), { observer: $('joinAsObserver').checked }));

$('copyLink').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(location.href);
    toast('Invitation link copied');
  } catch {
    toast('Copy the address from your browser');
  }
});

$('leave').addEventListener('click', async () => {
  leavingRoom = true;

  stopGpsMode();

  if (participantRefreshTimer !== null) {
    clearInterval(participantRefreshTimer);
    participantRefreshTimer = null;
  }

  for (const timerId of peerRetryTimers.values()) {
    clearTimeout(timerId);
  }
  peerRetryTimers.clear();

  for (const id of [...peers.keys()]) {
    closePeer(id);
  }

  for (const unsubscribe of unsubscribers) {
    unsubscribe();
  }
  unsubscribers = [];

  try {
    const mine = ref(db, `rooms/${room}/participants/${uid}`);
    await onDisconnect(mine).cancel();
    await remove(mine);
  } catch (error) {
    console.error('Could not cleanly leave room:', error);
  }

  location.hash = '';
  location.reload();
});

$('locate').addEventListener('click', () => {
  if (isObserver) {
    toast('Observers do not share a location');
    return;
  }

  if (followTargetUid === uid) {
    cancelFollowMode();
    return;
  }

  if (!currentLocation) {
    toast('Waiting for GPS location');
    return;
  }

  followTargetUid = uid;
  updateFollowButton();
  map.setView([currentLocation.lat, currentLocation.lon], 16);
});

$('retryLocation').addEventListener('click', retryLocation);
$('continueAsObserver').addEventListener('click', continueAsObserver);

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
    markRoomActivity();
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
    lat: !isObserver ? (currentLocation?.lat ?? null) : null,
    lon: !isObserver ? (currentLocation?.lon ?? null) : null,
    ts: Date.now()
  };

  try {
    await set(ref(db, `rooms/${room}/alerts/${alert.id}`), alert);
    markRoomActivity();
    $('alertText').value = '';
    toast('Alert shared with the room');
  } catch (error) {
    console.error(error);
    toast('Could not send alert: ' + error.message);
  }
});

$('settings').addEventListener('click', () => {
  $('settingsName').value = name || $('name').value || 'Searcher';
  $('settingsObserver').checked = isObserver;
  $('settingsColor').value = participantColors.get(uid) || DEFAULT_COLOR;
  $('settingsInterval').value = LOCATION_INTERVALS.includes(localStorage.getItem('sar-interval'))
    ? localStorage.getItem('sar-interval')
    : '30000';
  $('settingsMode').value = locationMode;
  $('intervalSetting').hidden = locationMode !== 'battery';
  $('deleteRoom').hidden = roomMeta.type !== 'permanent';
  $('colorValue').textContent = $('settingsColor').value.toUpperCase();
  $('settingsDialog').showModal();
});

$('settingsMode').addEventListener('change', () => {
  $('intervalSetting').hidden = $('settingsMode').value !== 'battery';
});

$('settingsColor').addEventListener('input', () => {
  $('colorValue').textContent = $('settingsColor').value.toUpperCase();
});

$('closeSettings').addEventListener('click', () => $('settingsDialog').close());

$('deleteRoom').addEventListener('click', async () => {
  if (roomMeta.type !== 'permanent') {
    toast('Temporary rooms expire automatically after 48 hours of inactivity.');
    return;
  }

  const enteredPassword = prompt(
    'Deletion is processed by the next scheduled maintenance run and may take up to 24 hours. The room remains accessible until then. Once processed, it stays in trash for 30 days before permanent deletion.\n\nEnter the room deletion password:'
  );
  if (enteredPassword === null) return;

  const password = enteredPassword;
  try {
    const nonce = bytesToBase64(crypto.getRandomValues(new Uint8Array(24)));
    const verifier = await derivePasswordVerifier(password, roomMeta.salt, roomMeta.iterations || PASSWORD_ITERATIONS);
    const proof = await makePasswordProof(verifier, nonce);
    pendingDeleteRequestAt = Date.now();
    await set(ref(db, `deleteRequests/${room}/${uid}`), {
      nonce,
      proof,
      requestedAt: pendingDeleteRequestAt
    });
    toast('Deletion request submitted. The room will be deleted if the password is correct.');
    $('settingsDialog').close();
  } catch (error) {
    console.error(error);
    toast('Could not submit deletion request: ' + error.message);
  }
});

$('cancelSettings').addEventListener('click', () => $('settingsDialog').close());

$('saveSettings').addEventListener('click', async () => {
  const nextName = $('settingsName').value.trim().slice(0, 30) || 'Searcher';
  const nextColor = validColor($('settingsColor').value)
    ? $('settingsColor').value
    : DEFAULT_COLOR;
  const nextInterval = LOCATION_INTERVALS.includes($('settingsInterval').value)
    ? $('settingsInterval').value
    : '30000';
  const nextMode = $('settingsMode').value === 'battery' ? 'battery' : 'live';
  const nextObserver = $('settingsObserver').checked;
  const previousObserver = isObserver;

  name = nextName;
  localStorage.setItem('sar-name', name);
  localStorage.setItem('sar-color', nextColor);
  localStorage.setItem('sar-interval', nextInterval);
  localStorage.setItem('sar-location-mode', nextMode);
  $('name').value = name;
  locationMode = nextMode;

  if (nextObserver && !isObserver) {
    isObserver = true;
    stopGpsMode();
    currentLocation = null;
    lastGpsSuccessAt = 0;
    lastRecordedTrailPosition = null;
    pendingLiveLocation = null;
    lastPositions.delete(uid);
    const ownLayer = locationLayers.get(uid);
    if (ownLayer && map?.hasLayer(ownLayer)) map.removeLayer(ownLayer);
    locationLayers.delete(uid);
    cancelFollowMode();
    selectedTrailUid = selectedTrailUid === uid ? null : selectedTrailUid;
    trailData[uid] = {};
    drawTrails();
    renderParticipants();
  } else if (!nextObserver && isObserver) {
    isObserver = false;
    currentLocation = null;
    lastGpsSuccessAt = 0;
    lastRecordedTrailPosition = null;
  }

  participantNames.set(uid, name);
  participantColors.set(uid, nextColor);

  try {
    // Delete the trail before publishing observer status. Local GPS is already stopped.
    if (isObserver) {
      await remove(ref(db, `rooms/${room}/trails/${uid}`));
      trailData[uid] = {};
      lastRecordedTrailPosition = null;
      drawTrails();
    }

    const mine = ref(db, `rooms/${room}/participants/${uid}`);
    await onDisconnect(mine).set({
      name,
      joined: joinedAt,
      color: nextColor,
      connected: false,
      observer: isObserver
    });

    await set(mine, {
      name,
      joined: joinedAt,
      color: nextColor,
      connected: true,
      observer: isObserver
    });

    participantObservers.set(uid, isObserver);
    broadcast({ type: 'profile', name, color: nextColor, observer: isObserver });

    if (!isObserver) startGpsMode();
    else hideLocationPrompt();
    if (currentLocation) updateLocation(uid, name, currentLocation);
    renderParticipants();
    drawTrails();
    $('settingsDialog').close();
    toast('Settings saved and shared');
  } catch (error) {
    console.error(error);
    if (isObserver !== previousObserver) {
      isObserver = previousObserver;
      if (!isObserver) startGpsMode();
      participantObservers.set(uid, isObserver);
      renderParticipants();
    }
    toast('Could not save settings: ' + error.message);
  }
});

$('markers').addEventListener('click', async event => {
  const button = event.target.closest('[data-delete-marker]');
  if (!button) return;

  const id = button.dataset.deleteMarker;
  const marker = markers[id];
  if (!marker) return;

  if (!confirm(`Delete this marker for everyone?\n\n"${marker.text}"`)) return;

  button.disabled = true;
  try {
    await set(ref(db, `rooms/${room}/markerDeletions/${id}`), {
      by: name,
      ts: Date.now()
    });

    await remove(ref(db, `rooms/${room}/markers/${id}`));
    markRoomActivity();
    toast('Marker deleted for everyone');
  } catch (error) {
    console.error(error);
    button.disabled = false;
    toast('Could not delete marker: ' + error.message);
  }
});

// Clicking a marker feed entry centers the map and cancels follow mode.
// Clicking its Delete button is handled separately above.
$('markers').addEventListener('click', event => {
  if (event.target.closest('[data-delete-marker]')) return;

  const entry = event.target.closest('[data-marker-id]');
  if (!entry) return;

  const marker = markers[entry.dataset.markerId];
  if (!marker) return;

  cancelFollowMode();
  map.panTo([marker.lat, marker.lon]);
});

async function start(code, options = {}) {
  if (!validRoom(code)) {
    toast('Enter a 6-character room code (or a legacy 32-character code)');
    return;
  }

  if (!firebaseConfig?.apiKey || firebaseConfig.apiKey === 'REPLACE_ME') {
    toast('Firebase is not configured. Check firebase-config.js');
    return;
  }

  name = $('name').value.trim().slice(0, 30) || 'Searcher';
  isObserver = options.observer === true;
  localStorage.setItem('sar-name', name);

  $('create').disabled = true;
  $('join').disabled = true;

  let creationStage = 'initializing Firebase';

  try {
    const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
    const auth = getAuth(app);
    db = getDatabase(app);

    creationStage = 'signing in anonymously';
    const credential = await signInAnonymously(auth);
    uid = credential.user.uid;
    room = code;
    joinedAt = Date.now();
    leavingRoom = false;

    if (options.create) {
      creationStage = 'reserving the room code';
      await reserveRoomCode(room);
    } else {
      creationStage = 'checking whether the room exists';
      const [metaSnapshot, participantsSnapshot] = await Promise.all([
        get(ref(db, `rooms/${room}/meta`)),
        get(ref(db, `rooms/${room}/participants`))
      ]);
      if (!metaSnapshot.exists() && !participantsSnapshot.exists()) {
        throw new Error('Room not found. Check the code, including capitalization.');
      }
    }

    if (isObserver) {
      creationStage = 'removing any previous location history for observer mode';
      await remove(ref(db, `rooms/${room}/trails/${uid}`));
    }

    location.hash = 'room=' + room;
    $('roomCode').textContent = room;
    $('lobby').hidden = true;
    $('session').hidden = false;

    setupMap();

    const savedColor = localStorage.getItem('sar-color') || DEFAULT_COLOR;
    participantColors.set(uid, validColor(savedColor) ? savedColor : DEFAULT_COLOR);
    participantNames.set(uid, name);
    participantObservers.set(uid, isObserver);

    const mine = ref(db, `rooms/${room}/participants/${uid}`);

    creationStage = 'registering participant disconnect status';
    await onDisconnect(mine).set({
      name,
      joined: joinedAt,
      color: participantColors.get(uid) || DEFAULT_COLOR,
      connected: false,
      observer: isObserver
    });

    creationStage = 'registering the participant';
    await set(mine, {
      name,
      joined: joinedAt,
      color: participantColors.get(uid),
      connected: true,
      observer: isObserver
    });

    if (options.create) {
      creationStage = options.password
        ? 'creating room metadata and password protection'
        : 'creating room metadata';
      await createRoomMetadata(options.password || '');
    }

    selectedTrailUid = null;
    subscribeToRoomMeta();
    subscribeToDeleteResults();
    subscribeToTrails();
    subscribeToMarkers();
    subscribeToMarkerDeletions();
    subscribeToAlerts();
    subscribeToParticipants();
    subscribeToSignals();
    subscribeToConnectionState();

    if (participantRefreshTimer === null) {
      participantRefreshTimer = setInterval(renderParticipants, 60000);
    }

    $('status').textContent = isObserver ? 'Observer mode' : 'Room active';
    if (isObserver) hideLocationPrompt();
    startGpsMode();
  } catch (error) {
    console.error(error);
    toast(`Connection failed during ${creationStage}: ${error.message}`);
    $('create').disabled = false;
    $('join').disabled = false;
    $('lobby').hidden = false;
    $('session').hidden = true;
    location.hash = '';
    if (db && room && uid) remove(ref(db, `rooms/${room}/participants/${uid}`)).catch(() => {});
  }
}

async function reserveRoomCode(code) {
  const codeRef = ref(db, `usedRoomCodes/${code}`);
  const result = await runTransaction(codeRef, current => {
    if (current !== null) return;
    return { uid, createdAt: Date.now() };
  }, { applyLocally: false });
  if (!result.committed) throw new Error('That room code is already in use. Please create another room.');
}

function bytesToBase64(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function derivePasswordVerifier(password, saltBase64, iterations = PASSWORD_ITERATIONS) {
  const salt = Uint8Array.from(atob(saltBase64), c => c.charCodeAt(0));
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    material,
    256
  );
  return bytesToBase64(new Uint8Array(bits));
}

async function makePasswordProof(verifierBase64, nonce) {
  const raw = Uint8Array.from(atob(verifierBase64), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    'raw',
    raw,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(nonce));
  return bytesToBase64(new Uint8Array(signature));
}

async function createRoomMetadata(password) {
  const metaRef = ref(db, `rooms/${room}/meta`);
  const createdAt = Date.now();
  const baseMeta = { createdAt, lastActivity: createdAt, type: 'temporary', ownerUid: uid };
  await set(metaRef, baseMeta);
  if (!password) return;

  const salt = bytesToBase64(crypto.getRandomValues(new Uint8Array(16)));
  const verifier = await derivePasswordVerifier(password, salt, PASSWORD_ITERATIONS);
  await set(ref(db, `roomSecrets/${room}`), {
    verifier,
    algorithm: 'PBKDF2-SHA256 + HMAC-SHA256',
    iterations: PASSWORD_ITERATIONS
  });
  await set(metaRef, {
    ...baseMeta,
    type: 'permanent',
    salt,
    iterations: PASSWORD_ITERATIONS
  });
}

function markRoomActivity() {
  if (!db || !room) return;
  set(ref(db, `rooms/${room}/meta/lastActivity`), Date.now()).catch(error => {
    console.error('Could not update room activity', error);
  });
}

function subscribeToRoomMeta() {
  unsubscribers.push(onValue(ref(db, `rooms/${room}/meta`), snapshot => {
    roomMeta = snapshot.val() || {};
    $('deleteRoom').hidden = roomMeta.type !== 'permanent';
  }, error => console.error('Room metadata error', error)));
}

function subscribeToConnectionState() {
  const connectionRef = ref(db, '.info/connected');
  const mine = ref(db, `rooms/${room}/participants/${uid}`);

  let wasDisconnected = false;
  let restoringPresence = false;

  const unsubscribe = onValue(connectionRef, async snapshot => {
    const connected = snapshot.val() === true;

    if (!connected) {
      wasDisconnected = true;
      return;
    }

    if (!wasDisconnected || leavingRoom || restoringPresence) return;

    wasDisconnected = false;
    restoringPresence = true;

    try {
      await onDisconnect(mine).update({ connected: false });

      await set(mine, {
        name,
        joined: joinedAt,
        color: participantColors.get(uid) || DEFAULT_COLOR,
        connected: true,
        observer: isObserver
      });

      console.info('Participant presence restored after reconnection');
    } catch (error) {
      console.error('Could not restore participant presence:', error);
      toast('Reconnected, but could not restore your Team status');
    } finally {
      restoringPresence = false;
    }
  }, error => {
    console.error('Connection state listener error:', error);
  });

  unsubscribers.push(unsubscribe);
}

function subscribeToDeleteResults() {
  const resultRef = ref(db, `deleteRequestResults/${room}/${uid}`);
  deleteResultUnsubscribe = onValue(resultRef, snapshot => {
    const result = snapshot.val();
    if (!result || !pendingDeleteRequestAt || Number(result.ts) < pendingDeleteRequestAt) return;
    if (result.status === 'rejected') {
      pendingDeleteRequestAt = 0;
      toast('Room deletion password was incorrect.');
    } else if (result.status === 'approved') {
      pendingDeleteRequestAt = 0;
      toast('Room deleted.');
      setTimeout(() => {
        location.hash = '';
        location.reload();
      }, 1200);
    }
  }, error => console.error('Deletion result error', error));
  unsubscribers.push(deleteResultUnsubscribe);
}

function subscribeToTrails() {
  unsubscribers.push(onValue(ref(db, `rooms/${room}/trails`), snapshot => {
    trailData = snapshot.val() || {};
    const ownSamples = Object.values(trailData[uid] || {})
      .filter(point =>
        point &&
        Number.isFinite(point.lat) &&
        Number.isFinite(point.lon) &&
        Number.isFinite(point.ts)
      )
      .sort((a, b) => a.ts - b.ts);
    lastRecordedTrailPosition = ownSamples[ownSamples.length - 1] || null;
    renderParticipants();
    drawTrails();
  }, error => {
    console.error(error);
    toast('Could not load GPS trails: ' + error.message);
  }));
}

function haversineMeters(a, b) {
  const toRad = value => value * Math.PI / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function recordTrailPoint(position) {
  if (isObserver || leavingRoom) return;
  const accuracy = Number(position.coords.accuracy);
  if (Number.isFinite(accuracy) && accuracy > MAX_TRAIL_ACCURACY_METERS) return;

  const point = {
    lat: position.coords.latitude,
    lon: position.coords.longitude,
    ts: Date.now(),
    accuracy: Number.isFinite(accuracy) ? accuracy : null,
    name: name || 'Searcher',
    color: participantColors.get(uid) || DEFAULT_COLOR
  };

  if (lastRecordedTrailPosition &&
      haversineMeters(lastRecordedTrailPosition, point) < MIN_TRAIL_DISTANCE_METERS) return;

  lastRecordedTrailPosition = point;
  const pointRef = push(ref(db, `rooms/${room}/trails/${uid}`));
  set(pointRef, point).catch(error => {
    console.error('Could not save trail point', error);
    toast('Could not save GPS trail point');
  });
}

function clearTrailLayers() {
  for (const layer of trailLayers) {
    if (map?.hasLayer(layer)) map.removeLayer(layer);
  }
  trailLayers = [];
}

function interpolateTrailPoint(points, targetTs) {
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (a.ts <= targetTs && b.ts >= targetTs) {
      const gap = b.ts - a.ts;
      if (gap <= 0 || gap > 5 * 60 * 1000) return null;
      const ratio = (targetTs - a.ts) / gap;
      return {
        lat: a.lat + (b.lat - a.lat) * ratio,
        lon: a.lon + (b.lon - a.lon) * ratio
      };
    }
  }
  return null;
}

function drawTrailLabels(points, intervalMinutes) {
  const now = Date.now();
  const interval = intervalMinutes * 60 * 1000;

  for (let offset = interval; offset <= TRAIL_RETENTION_MS; offset += interval) {
    const target = now - offset;
    const point = interpolateTrailPoint(points, target);
    if (!point) continue;

    const totalMinutes = Math.round(offset / 60000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    const label = `T-${String(hours).padStart(1, '0')}:${String(minutes).padStart(2, '0')}`;

    const marker = L.marker([point.lat, point.lon], {
      interactive: false,
      keyboard: false,
      icon: L.divIcon({
        className: 'trail-label-icon',
        html: `<span class="trail-label">${label}</span>`,
        iconSize: [64, 26],
        iconAnchor: [32, 13]
      })
    }).addTo(map);

    trailLayers.push(marker);
  }
}

function drawTrails() {
  if (!map) return;
  clearTrailLayers();

  const cutoff = Date.now() - TRAIL_RETENTION_MS;
  const selected = showAreaCoverage
    ? Object.keys(trailData)
    : (selectedTrailUid ? [selectedTrailUid] : []);

  for (const id of selected) {
    if (participantObservers.get(id) === true) continue;
    const raw = trailData[id] || {};
    const points = Object.values(raw)
      .filter(point =>
        point &&
        Number.isFinite(point.lat) &&
        Number.isFinite(point.lon) &&
        Number.isFinite(point.ts) &&
        point.ts >= cutoff
      )
      .sort((a, b) => a.ts - b.ts);

    if (!points.length) continue;

    const latestPoint = points[points.length - 1];
    const color = participantColors.get(id) ||
      (validColor(latestPoint.color) ? latestPoint.color : (id === uid ? DEFAULT_COLOR : '#f08730'));

    let segment = [];

    const drawSegment = () => {
      if (segment.length > 1) {
        const coordinates = segment.map(point => [point.lat, point.lon]);
        const outer = L.polyline(coordinates, {
          color,
          weight: 8,
          opacity: 0.9,
          lineCap: 'round',
          lineJoin: 'round'
        }).addTo(map);
        const inner = L.polyline(coordinates, {
          color: '#ffffff',
          weight: 3,
          opacity: 0.95,
          lineCap: 'round',
          lineJoin: 'round'
        }).addTo(map);
        trailLayers.push(outer, inner);
      }
    };

    for (const point of points) {
      if (segment.length &&
          point.ts - segment[segment.length - 1].ts > 5 * 60 * 1000) {
        drawSegment();
        segment = [];
      }
      segment.push(point);
    }

    drawSegment();
    drawTrailLabels(points, showAreaCoverage ? 30 : 15);
  }

  const button = $('coverageToggle');
  if (button) {
    button.textContent = 'Show Area Coverage';
    button.setAttribute('aria-pressed', String(showAreaCoverage));
  }
}

function updateFollowButton() {
  const button = $('locate');
  if (!button) return;

  const followingMe = followTargetUid === uid;
  button.setAttribute('aria-pressed', String(followingMe));
  button.title = followingMe ? 'Stop following my location' : 'Follow my location';
}

function cancelFollowMode() {
  followTargetUid = null;
  updateFollowButton();
}

function stopGpsMode() {
  if (watchId !== null && navigator.geolocation) {
    navigator.geolocation.clearWatch(watchId);
  }
  watchId = null;
  clearTimeout(pollTimer);
  pollTimer = null;
  clearTimeout(throttleTimer);
  throttleTimer = null;
  clearTimeout(locationStatusTimer);
  locationStatusTimer = null;
  clearInterval(locationHealthTimer);
  locationHealthTimer = null;
  pendingLiveLocation = null;
}

function showLocationPrompt(title, message) {
  if (isObserver || leavingRoom) return;
  $('locationPromptTitle').textContent = title;
  $('locationPromptMessage').textContent = message;
  $('locationPrompt').hidden = false;
}

function hideLocationPrompt() {
  const prompt = $('locationPrompt');
  if (prompt) prompt.hidden = true;
}

function handleGpsError(error) {
  if (isObserver || leavingRoom) return;

  let title = 'Location unavailable';
  let message = 'SrchPrty is not receiving a GPS position. Retry location access or continue as an observer.';

  if (error?.code === 1) {
    title = 'Location access is blocked';
    message = 'Allow location access for this site in your browser and make sure device location services are enabled. Then retry, or continue as an observer.';
  } else if (error?.code === 2) {
    title = 'Your device cannot determine its location';
    message = 'Check that device location services are enabled and that you have a usable GPS or network signal. You can retry or continue as an observer.';
  } else if (error?.code === 3) {
    title = 'Location request timed out';
    message = 'SrchPrty has not received a GPS fix yet. Check device location services or signal, then retry or continue as an observer.';
  } else if (!navigator.geolocation) {
    title = 'Location is not supported';
    message = 'This browser does not provide location services. You can continue in this room as an observer.';
  }

  console.warn('Geolocation error:', error?.code, error?.message || error);
  showLocationPrompt(title, message);
}

function startLocationHealthMonitor() {
  clearInterval(locationHealthTimer);
  locationHealthTimer = setInterval(() => {
    if (isObserver || leavingRoom || !lastGpsSuccessAt) return;
    const configuredInterval = Number($('settingsInterval').value) || 30000;
    const staleAfter = locationMode === 'battery'
      ? configuredInterval + 120000
      : 180000;

    if (Date.now() - lastGpsSuccessAt > staleAfter) {
      showLocationPrompt(
        'Location updates have stopped',
        'SrchPrty has not received a recent GPS update. Check location access and device location services, then retry or continue as an observer.'
      );
    }
  }, 15000);
}

function startGpsMode() {
  stopGpsMode();

  if (isObserver || !room || leavingRoom) {
    hideLocationPrompt();
    return;
  }

  if (!navigator.geolocation) {
    handleGpsError(null);
    return;
  }

  if (!currentLocation) {
    locationStatusTimer = setTimeout(() => {
      locationStatusTimer = null;
      if (!isObserver && !currentLocation && !leavingRoom) {
        showLocationPrompt(
          'Waiting for your location',
          'SrchPrty has not received a GPS fix yet. Check location access and device location services, or choose to continue as an observer.'
        );
      }
    }, 25000);
  } else {
    lastGpsSuccessAt = currentLocation.ts || Date.now();
  }

  startLocationHealthMonitor();

  if (locationMode === 'live') {
    watchId = navigator.geolocation.watchPosition(handleGpsPosition, handleGpsError, {
      enableHighAccuracy: true,
      maximumAge: 15000,
      timeout: 20000
    });
  } else {
    scheduleBatteryPoll(0);
  }
}

async function retryLocation() {
  if (isObserver || leavingRoom || !room) return;

  const button = $('retryLocation');
  button.disabled = true;
  button.textContent = 'Requesting…';
  showLocationPrompt(
    'Requesting your location',
    'Waiting for your device to provide a GPS position…'
  );

  if (!navigator.geolocation) {
    handleGpsError(null);
    button.disabled = false;
    button.textContent = 'Retry Location';
    return;
  }

  if (locationMode === 'live') {
    startGpsMode();
    button.disabled = false;
    button.textContent = 'Retry Location';
    return;
  }

  stopGpsMode();
  navigator.geolocation.getCurrentPosition(position => {
    handleGpsPosition(position);
    button.disabled = false;
    button.textContent = 'Retry Location';
    startLocationHealthMonitor();
    scheduleBatteryPoll(Number($('settingsInterval').value));
  }, error => {
    handleGpsError(error);
    button.disabled = false;
    button.textContent = 'Retry Location';
    startLocationHealthMonitor();
    scheduleBatteryPoll(Number($('settingsInterval').value));
  }, {
    enableHighAccuracy: true,
    maximumAge: 0,
    timeout: 20000
  });
}

async function continueAsObserver() {
  if (isObserver || leavingRoom || !room) return;

  const button = $('continueAsObserver');
  button.disabled = true;
  const previousObserver = isObserver;

  // Stop local location acquisition immediately, before changing shared status.
  isObserver = true;
  stopGpsMode();
  currentLocation = null;
  lastGpsSuccessAt = 0;
  lastRecordedTrailPosition = null;
  pendingLiveLocation = null;
  lastPositions.delete(uid);

  const ownLayer = locationLayers.get(uid);
  if (ownLayer && map?.hasLayer(ownLayer)) map.removeLayer(ownLayer);
  locationLayers.delete(uid);
  cancelFollowMode();
  if (selectedTrailUid === uid) selectedTrailUid = null;
  trailData[uid] = {};
  drawTrails();
  renderParticipants();

  try {
    // Remove the existing trail before publishing observer status to the room.
    await remove(ref(db, `rooms/${room}/trails/${uid}`));

    const mine = ref(db, `rooms/${room}/participants/${uid}`);
    const profile = {
      name,
      joined: joinedAt,
      color: participantColors.get(uid) || DEFAULT_COLOR,
      observer: true
    };

    await onDisconnect(mine).set({ ...profile, connected: false });
    await set(mine, { ...profile, connected: true });

    participantObservers.set(uid, true);
    broadcast({
      type: 'profile',
      name,
      color: profile.color,
      observer: true
    });

    hideLocationPrompt();
    $('status').textContent = 'Observer mode';
    renderParticipants();
    drawTrails();
    toast('Continuing as observer. Your location history was removed.');
  } catch (error) {
    console.error('Could not switch to observer mode:', error);
    isObserver = previousObserver;
    participantObservers.set(uid, previousObserver);
    $('status').textContent = 'Room active';
    startGpsMode();
    renderParticipants();
    showLocationPrompt(
      'Could not switch to observer mode',
      'Your observer status could not be saved. Check your connection and try again, or use Settings to change observer mode.'
    );
    toast('Could not switch to observer mode: ' + error.message);
  } finally {
    button.disabled = false;
  }
}

function handleGpsPosition(position) {
  if (isObserver || leavingRoom) return;
  const first = !currentLocation;
  lastGpsSuccessAt = Date.now();
  clearTimeout(locationStatusTimer);
  locationStatusTimer = null;
  hideLocationPrompt();
  const retryButton = $('retryLocation');
  if (retryButton) {
    retryButton.disabled = false;
    retryButton.textContent = 'Retry Location';
  }

  currentLocation = {
    lat: position.coords.latitude,
    lon: position.coords.longitude,
    ts: Date.now()
  };

  updateLocation(uid, name, currentLocation);

  if (first) map.setView([currentLocation.lat, currentLocation.lon], 15);

  recordTrailPoint(position);

  if (locationMode === 'live') {
    queueLiveBroadcast(currentLocation);
  } else {
    broadcast({ type: 'location', name, ...currentLocation });
  }
}

function queueLiveBroadcast(location) {
  if (isObserver || leavingRoom) return;
  pendingLiveLocation = location;
  const elapsed = Date.now() - lastLocationBroadcastAt;

  if (elapsed >= LIVE_BROADCAST_MIN_MS) {
    flushLiveBroadcast();
  } else if (throttleTimer === null) {
    throttleTimer = setTimeout(flushLiveBroadcast, LIVE_BROADCAST_MIN_MS - elapsed);
  }
}

function flushLiveBroadcast() {
  throttleTimer = null;
  if (isObserver || locationMode !== 'live' || !pendingLiveLocation) return;

  const location = pendingLiveLocation;
  pendingLiveLocation = null;
  lastLocationBroadcastAt = Date.now();
  broadcast({ type: 'location', name, ...location });
}

function scheduleBatteryPoll(delay) {
  if (isObserver || locationMode !== 'battery' || leavingRoom) return;

  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (isObserver || locationMode !== 'battery' || leavingRoom) return;

    navigator.geolocation.getCurrentPosition(position => {
      handleGpsPosition(position);
      scheduleBatteryPoll(Number($('settingsInterval').value));
    }, error => {
      handleGpsError(error);
      scheduleBatteryPoll(Number($('settingsInterval').value));
    }, {
      enableHighAccuracy: true,
      maximumAge: 0,
      timeout: 20000
    });
  }, delay);
}

function setupMap() {
  if (map) {
    map.remove();
    map = null;
  }

  map = L.map('map').setView([35.5, -97.5], 6);

  // Only an actual Leaflet drag gesture cancels follow mode.
  // Zoom gestures and programmatic map movement do not trigger dragstart.
  map.on('dragstart', cancelFollowMode);

  const streetLayer = L.tileLayer(
    'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors'
    }
  );

  const satelliteLayer = L.tileLayer(
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    {
      maxZoom: 19,
      attribution: 'Imagery &copy; Esri, Vantor, Earthstar Geographics, and the GIS User Community'
    }
  );

  const hybridSatellite = L.tileLayer(
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    {
      maxZoom: 19,
      attribution: 'Imagery &copy; Esri, Vantor, Earthstar Geographics, and the GIS User Community'
    }
  );

  const hybridLabels = L.tileLayer(
    'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
    {
      maxZoom: 19,
      attribution: '&copy; Esri'
    }
  );

  const hybridLayer = L.layerGroup([hybridSatellite, hybridLabels]);
  streetLayer.addTo(map);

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

  $('coverageToggle').addEventListener('click', () => {
    showAreaCoverage = !showAreaCoverage;
    if (!showAreaCoverage) selectedTrailUid = null;
    renderParticipants();
    drawTrails();
  });

  $('teamTab').addEventListener('click', () => setParticipantTab('team'));
  $('historyTab').addEventListener('click', () => setParticipantTab('history'));
  $('participants').addEventListener('click', handleParticipantSelection);
  $('historyParticipants').addEventListener('click', handleParticipantSelection);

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
      Object.entries(users).map(([id, person]) => [
        id,
        person.name || 'Searcher'
      ])
    );

    participantColors = new Map(
      Object.entries(users).map(([id, person]) => [
        id,
        validColor(person.color)
          ? person.color
          : (id === uid ? DEFAULT_COLOR : '#f08730')
      ])
    );

    participantConnected = new Map(
      Object.entries(users).map(([id, person]) => [
        id,
        person.connected !== false
      ])
    );

    participantObservers = new Map(
      Object.entries(users).map(([id, person]) => [id, person.observer === true])
    );

    for (const [id, observer] of participantObservers) {
      if (!observer) continue;
      trailData[id] = {};
      lastPositions.delete(id);
      const layer = locationLayers.get(id);
      if (layer && map?.hasLayer(layer)) map.removeLayer(layer);
      locationLayers.delete(id);
      if (followTargetUid === id) cancelFollowMode();
    }

    processPendingSignals();

    for (const [id, position] of lastPositions) {
      const layer = locationLayers.get(id);

      if (layer) {
        const color = participantColors.get(id) || DEFAULT_COLOR;
        layer.setStyle({
          color: '#ffffff',
          weight: 3,
          fillColor: color
        });
      }
    }

    for (const id of Object.keys(users)) {
      if (id !== uid && !peers.has(id)) makePeer(id);
    }

    for (const id of [...peers.keys()]) {
      if (!users[id]) closePeer(id, true);
    }

    renderParticipants();
    drawTrails();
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

function updateLocation(id, label, position) {
  if (participantObservers.get(id) === true || (id === uid && isObserver)) return;
  lastPositions.set(id, position);
  const color = participantColors.get(id) || DEFAULT_COLOR;
  let layer = locationLayers.get(id);

  if (!layer) {
    layer = L.circleMarker([position.lat, position.lon], {
      radius: 9,
      color: '#ffffff',
      weight: 3,
      fillColor: color,
      fillOpacity: 0.95
    }).addTo(map);
    locationLayers.set(id, layer);
  } else {
    layer.setLatLng([position.lat, position.lon]);
    layer.setStyle({ color: '#ffffff', weight: 3, fillColor: color });
  }

  layer.bindPopup(
    `${escapeHTML(label)}<br>Last update: ${new Date(position.ts).toLocaleTimeString()}`
  );

  // Follow the selected participant whenever their location updates.
  if (followTargetUid === id) {
    map.panTo([position.lat, position.lon]);
  }

  renderParticipants();
}

function getRecentTrailPoints(id) {
  const cutoff = Date.now() - TRAIL_RETENTION_MS;

  return Object.values(trailData[id] || {})
    .filter(point =>
      point &&
      Number.isFinite(point.lat) &&
      Number.isFinite(point.lon) &&
      Number.isFinite(point.ts) &&
      point.ts >= cutoff
    )
    .sort((a, b) => a.ts - b.ts);
}

function getHistoricalParticipants() {
  const historical = [];

  for (const id of Object.keys(trailData)) {
    if (participantNames.has(id) || participantObservers.get(id) === true) continue;

    const points = getRecentTrailPoints(id);
    if (!points.length) continue;

    const latest = points[points.length - 1];
    historical.push({
      id,
      name: latest.name || 'Former participant',
      color: validColor(latest.color) ? latest.color : '#f08730',
      latest,
      pointCount: points.length
    });
  }

  return historical.sort((a, b) => b.latest.ts - a.latest.ts);
}

function setParticipantTab(tab) {
  participantTab = tab === 'history' ? 'history' : 'team';
  $('teamPanel').hidden = participantTab !== 'team';
  $('historyPanel').hidden = participantTab !== 'history';
  $('teamTab').setAttribute('aria-selected', String(participantTab === 'team'));
  $('historyTab').setAttribute('aria-selected', String(participantTab === 'history'));
  $('teamTab').tabIndex = participantTab === 'team' ? 0 : -1;
  $('historyTab').tabIndex = participantTab === 'history' ? 0 : -1;
}

function renderParticipantRow(id, participantName, position, options = {}) {
  const isHistory = options.history === true;
  const inactive = !isHistory && participantConnected.get(id) === false;

  const displayName = options.showUidSuffix
    ? `${participantName} · ${id.slice(0, 4).toUpperCase()}`
    : participantName;

  const stale = !position || Date.now() - position.ts > 120000;

  const color = isHistory
    ? (options.color || '#f08730')
    : (participantColors.get(id) || DEFAULT_COLOR);

  const selected = selectedTrailUid === id && !showAreaCoverage;
  const observer = !isHistory && participantObservers.get(id) === true;

  const detail = isHistory
    ? `Last track ${Math.max(0, Math.round((Date.now() - position.ts) / 1000))}s ago`
    : (position
      ? 'Location ' + Math.max(0, Math.round((Date.now() - position.ts) / 1000)) + 's ago'
      : 'Location pending');

  return `<div class="person${selected ? ' selected' : ''}${inactive ? ' inactive' : ''}" data-trail-user="${escapeHTML(id)}" role="button" tabindex="0" aria-pressed="${selected}" title="Show this participant's trail and follow their location">
    <span class="dot" style="background:${color}"></span>
    <span class="person-name">${escapeHTML(displayName)}${id === uid ? ' (you)' : ''}${observer ? ' <span class="observer-label">👁 Observer</span>' : ''}</span>
    <small>${observer ? 'Not sharing location' : detail}</small>
  </div>`;
}

function renderParticipants() {
  const historical = getHistoricalParticipants();
  const allNames = [
    ...[...participantNames.entries()].map(([id, participantName]) => ({ id, name: participantName })),
    ...historical.map(person => ({ id: person.id, name: person.name }))
  ];

  const nameCounts = new Map();
  for (const person of allNames) {
    const key = person.name.trim().toLocaleLowerCase();
    nameCounts.set(key, (nameCounts.get(key) || 0) + 1);
  }

  const needsUidSuffix = id => {
    const person = allNames.find(item => item.id === id);
    return person && nameCounts.get(person.name.trim().toLocaleLowerCase()) > 1;
  };

  const activeRows = [...participantNames.entries()].map(([id, participantName]) => {
    const position = lastPositions.get(id);
    return renderParticipantRow(id, participantName, position, {
      showUidSuffix: needsUidSuffix(id)
    });
  });

  const historyRows = historical.map(person =>
    renderParticipantRow(person.id, person.name, person.latest, {
      history: true,
      color: person.color,
      showUidSuffix: needsUidSuffix(person.id)
    })
  );

  $('teamCount').textContent = participantNames.size;
  $('historyCount').textContent = historical.length;
  $('participants').innerHTML = activeRows.join('') || '<p class="hint">Waiting for participants</p>';
  $('historyParticipants').innerHTML = historyRows.join('') || '<p class="hint">No recent history</p>';
  setParticipantTab(participantTab);
}

function handleParticipantSelection(event) {
  const row = event.target.closest('[data-trail-user]');
  if (!row) return;

  const id = row.dataset.trailUser;

  // Selecting a participant always preserves/displays their trail
  // and makes them the active follow target.
  selectedTrailUid = id;
  showAreaCoverage = false;
  followTargetUid = id;
  updateFollowButton();

  const points = getRecentTrailPoints(id);
  const latestTrailPoint = points[points.length - 1];
  const position = lastPositions.get(id) || latestTrailPoint;

  if (position) {
    map.panTo([position.lat, position.lon]);
  }

  renderParticipants();
  drawTrails();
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
      entry.dataset.markerId = marker.id;
      entry.title = 'Center map on marker';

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
      color: participantColors.get(uid) || DEFAULT_COLOR,
      observer: isObserver
    });
    if (!isObserver && currentLocation) send(id, { type: 'location', name, ...currentLocation });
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
          participantObservers.get(id) !== true &&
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
        if (typeof message.observer === 'boolean') {
          participantObservers.set(id, message.observer);
          if (message.observer) {
            trailData[id] = {};
            lastPositions.delete(id);
            const layer = locationLayers.get(id);
            if (layer && map?.hasLayer(layer)) map.removeLayer(layer);
            locationLayers.delete(id);
            if (followTargetUid === id) cancelFollowMode();
          }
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

function resumeRoomSession() {
  if (!room || leavingRoom || document.visibilityState !== 'visible') {
    return;
  }

  if (map) {
    setTimeout(() => map.invalidateSize(), 150);
  }

  startGpsMode();
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    resumeRoomSession();
  }
});

window.addEventListener('pageshow', () => {
  resumeRoomSession();
});
