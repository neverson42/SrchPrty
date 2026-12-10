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
const TRAIL_REFRESH_INTERVAL_MS = 60 * 1000;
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
let trailRefreshTimer = null;
let roomMeta = {};
let pendingDeleteRequestAt = 0;
let deleteResultUnsubscribe = null;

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
  const entered = prompt('Optional room deletion password. Leave blank for a temporary room that expires after 48 hours of inactivity.');
  if (entered === null) return;
  const password = entered.trim();
  if (password && password.length < 8) {
    toast('Use at least 8 characters for a deletion password, or leave it blank.');
    return;
  }
  await start(newRoomCode(), { create: true, password });
});
$('join').addEventListener('click', () => start($('roomInput').value.trim()));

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
    lat: currentLocation?.lat ?? null,
    lon: currentLocation?.lon ?? null,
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

// Use the settings dialog already present in index.html.
$('settings').addEventListener('click', () => {
  $('settingsName').value = name || $('name').value || 'Searcher';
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
  const enteredPassword = prompt('Enter the room deletion password:');
  if (enteredPassword === null) return;
  const password = enteredPassword.trim();
  try {
    const nonce = bytesToBase64(crypto.getRandomValues(new Uint8Array(24)));
    const verifier = await derivePasswordVerifier(password, roomMeta.salt, roomMeta.iterations || PASSWORD_ITERATIONS);
    const proof = await makePasswordProof(verifier, nonce);
    pendingDeleteRequestAt = Date.now();
    await set(ref(db, `deleteRequests/${room}/${uid}`), { nonce, proof, requestedAt: pendingDeleteRequestAt });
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

  name = nextName;
  localStorage.setItem('sar-name', name);
  localStorage.setItem('sar-color', nextColor);
  localStorage.setItem('sar-interval', nextInterval);
  localStorage.setItem('sar-location-mode', nextMode);
  $('name').value = name;
  locationMode = nextMode;
  startGpsMode();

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
    drawTrails();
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
    markRoomActivity();
    toast('Marker deleted for everyone');
  } catch (error) {
    console.error(error);
    button.disabled = false;
    toast('Could not delete marker: ' + error.message);
  }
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
  localStorage.setItem('sar-name', name);

  $('create').disabled = true;
  $('join').disabled = true;

  let stage = 'initializing Firebase';
  let participantWritten = false;
  let sessionStarted = false;

  const failAt = (operation, path, error) => {
    console.error('[ROOM DEBUG]', {
      operation,
      path,
      code: error?.code || 'unknown',
      message: error?.message || String(error),
      room,
      uid
    });

    const detail = error?.code
      ? `${error.code}: ${error.message}`
      : error?.message || String(error);

    throw new Error(`${operation} (${path}): ${detail}`);
  };

  const attempt = async (operation, path, callback) => {
    stage = operation;
    try {
      return await callback();
    } catch (error) {
      failAt(operation, path, error);
    }
  };

  try {
    const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
    const auth = getAuth(app);
    db = getDatabase(app);

    const credential = await attempt(
      'Anonymous Firebase sign-in',
      'Firebase Authentication',
      () => signInAnonymously(auth)
    );

    uid = credential.user.uid;
    room = code;
    joinedAt = Date.now();

    if (options.create) {
      await attempt(
        'Reserve room code',
        `usedRoomCodes/${room}`,
        () => reserveRoomCode(room)
      );
    } else {
      const [metaSnapshot, participantsSnapshot] = await attempt(
        'Check whether room exists',
        `rooms/${room}/meta and rooms/${room}/participants`,
        () => Promise.all([
          get(ref(db, `rooms/${room}/meta`)),
          get(ref(db, `rooms/${room}/participants`))
        ])
      );

      if (!metaSnapshot.exists() && !participantsSnapshot.exists()) {
        throw new Error(
          'Room not found. Check the code, including capitalization.'
        );
      }
    }

    location.hash = 'room=' + room;
    $('roomCode').textContent = room;
    $('lobby').hidden = true;
    $('session').hidden = false;

    setupMap();
    sessionStarted = true;

    const savedColor = localStorage.getItem('sar-color') || DEFAULT_COLOR;
    participantColors.set(
      uid,
      validColor(savedColor) ? savedColor : DEFAULT_COLOR
    );
    participantNames.set(uid, name);

    const mine = ref(db, `rooms/${room}/participants/${uid}`);

    // Register the participant first. This ensures any rules requiring
    // an existing participant can be satisfied before onDisconnect.
    await attempt(
      'Register participant',
      `rooms/${room}/participants/${uid}`,
      () => set(mine, {
        name,
        joined: joinedAt,
        color: participantColors.get(uid)
      })
    );

    participantWritten = true;

    await attempt(
      'Register participant disconnect cleanup',
      `rooms/${room}/participants/${uid}`,
      () => onDisconnect(mine).remove()
    );

    if (options.create) {
      await createRoomMetadata(options.password || '', attempt);
    }

    // Do not automatically select the current user's trail.
    // A trail is displayed only after a participant row is selected,
    // or when area coverage is enabled.

    stage = 'Subscribe to room metadata';
    subscribeToRoomMeta();

    stage = 'Subscribe to deletion results';
    subscribeToDeleteResults();

    stage = 'Subscribe to trails';
    subscribeToTrails();

    stage = 'Subscribe to markers';
    subscribeToMarkers();

    stage = 'Subscribe to marker deletions';
    subscribeToMarkerDeletions();

    stage = 'Subscribe to alerts';
    subscribeToAlerts();

    stage = 'Subscribe to participants';
    subscribeToParticipants();

    stage = 'Subscribe to signals';
    subscribeToSignals();

    $('status').textContent = 'Room active';
    startGpsMode();

    // Historical time labels advance as the clock moves, even when
    // no new GPS samples arrive. Redraw once per minute.
    clearInterval(trailRefreshTimer);
    trailRefreshTimer = setInterval(() => {
      if (!leavingRoom && map) drawTrails();
    }, TRAIL_REFRESH_INTERVAL_MS);

    console.info('[ROOM DEBUG] Room successfully started', {
      room,
      uid,
      created: !!options.create,
      passwordProtected: !!options.password
    });

  } catch (error) {
    console.error('[ROOM DEBUG] Room startup failed', {
      stage,
      room,
      uid,
      error
    });

    toast(`Connection failed during ${stage}: ${error.message}`);

    $('create').disabled = false;
    $('join').disabled = false;
    $('lobby').hidden = false;
    $('session').hidden = true;
    location.hash = '';

    // Only remove the participant if its write actually succeeded.
    if (participantWritten && db && room && uid) {
      try {
        await remove(ref(db, `rooms/${room}/participants/${uid}`));
      } catch (cleanupError) {
        console.error('[ROOM DEBUG] Participant cleanup failed', cleanupError);
      }
    }

    if (sessionStarted && map) {
      try {
        map.remove();
      } catch (mapError) {
        console.error('[ROOM DEBUG] Map cleanup failed', mapError);
      }
      map = null;
    }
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
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, material, 256);
  return bytesToBase64(new Uint8Array(bits));
}

async function makePasswordProof(verifierBase64, nonce) {
  const raw = Uint8Array.from(atob(verifierBase64), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(nonce));
  return bytesToBase64(new Uint8Array(signature));
}


async function createRoomMetadata(password, attempt) {
  const metaRef = ref(db, `rooms/${room}/meta`);
  const createdAt = Date.now();

  const baseMeta = {
    createdAt,
    lastActivity: createdAt,
    type: 'temporary',
    ownerUid: uid
  };

  await attempt(
    'Create initial temporary room metadata',
    `rooms/${room}/meta`,
    () => set(metaRef, baseMeta)
  );

  if (!password) return;

  const salt = bytesToBase64(
    crypto.getRandomValues(new Uint8Array(16))
  );

  let verifier;

  try {
    verifier = await derivePasswordVerifier(
      password,
      salt,
      PASSWORD_ITERATIONS
    );
  } catch (error) {
    console.error('[ROOM DEBUG] Password verifier generation failed', error);
    throw new Error(`Generate password verifier: ${error.message}`);
  }

  await attempt(
    'Save password verifier',
    `roomSecrets/${room}`,
    () => set(ref(db, `roomSecrets/${room}`), {
      verifier,
      algorithm: 'PBKDF2-SHA256 + HMAC-SHA256',
      iterations: PASSWORD_ITERATIONS
    })
  );

  await attempt(
    'Upgrade room metadata to permanent',
    `rooms/${room}/meta`,
    () => set(metaRef, {
      ...baseMeta,
      type: 'permanent',
      salt,
      iterations: PASSWORD_ITERATIONS
    })
  );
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
      setTimeout(() => { location.hash = ''; location.reload(); }, 1200);
    }
  }, error => console.error('Deletion result error', error));
  unsubscribers.push(deleteResultUnsubscribe);
}

function subscribeToTrails() {
  unsubscribers.push(onValue(ref(db, `rooms/${room}/trails`), snapshot => {
    trailData = snapshot.val() || {};
    const ownSamples = Object.values(trailData[uid] || {})
      .filter(point => point && Number.isFinite(point.lat) && Number.isFinite(point.lon) && Number.isFinite(point.ts))
      .sort((a, b) => a.ts - b.ts);
    lastRecordedTrailPosition = ownSamples[ownSamples.length - 1] || null;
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
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function recordTrailPoint(position) {
  const accuracy = Number(position.coords.accuracy);
  if (Number.isFinite(accuracy) && accuracy > MAX_TRAIL_ACCURACY_METERS) return;
  const point = {
    lat: position.coords.latitude,
    lon: position.coords.longitude,
    ts: Date.now(),
    accuracy: Number.isFinite(accuracy) ? accuracy : null
  };
  if (lastRecordedTrailPosition && haversineMeters(lastRecordedTrailPosition, point) < MIN_TRAIL_DISTANCE_METERS) return;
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

      // Do not interpolate across long periods without a recorded fix.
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
      pane: 'trailLabelPane',
      interactive: false,
      keyboard: false,
      icon: L.divIcon({
        className: 'trail-label-icon',
        html: `<span class="trail-label">${label}</span>`,
        iconSize: [54, 18],
        iconAnchor: [27, 9]
      })
    }).addTo(map);

    trailLayers.push(marker);
  }
}

function drawTrails() {
  if (!map) return;

  clearTrailLayers();

  const cutoff = Date.now() - TRAIL_RETENTION_MS;

  // Individual mode shows only a participant explicitly selected from
  // the participant list. It does not automatically show the current user.
  const selected = showAreaCoverage
    ? Object.keys(trailData)
    : (selectedTrailUid ? [selectedTrailUid] : []);

  for (const id of selected) {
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

    const color = participantColors.get(id) || (id === uid ? DEFAULT_COLOR : '#f08730');
    let segment = [];

    const drawSegment = () => {
      if (segment.length > 1) {
        const coordinates = segment.map(point => [point.lat, point.lon]);

        const outer = L.polyline(coordinates, {
          pane: 'trailPane',
          color,
          weight: 8,
          opacity: 0.9,
          lineCap: 'round',
          lineJoin: 'round'
        }).addTo(map);

        const inner = L.polyline(coordinates, {
          pane: 'trailPane',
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
      if (segment.length && point.ts - segment[segment.length - 1].ts > 5 * 60 * 1000) {
        drawSegment();
        segment = [];
      }
      segment.push(point);
    }

    drawSegment();

    // Individual trails receive labels every 15 minutes.
    // Area coverage receives labels every 30 minutes.
    drawTrailLabels(points, showAreaCoverage ? 30 : 15);
  }

  const button = $('coverageToggle');
  if (button) {
    // The label remains constant. The active state communicates whether
    // area coverage is currently enabled.
    button.textContent = 'Show Area Coverage';
    button.setAttribute('aria-pressed', String(showAreaCoverage));
    button.classList.toggle('is-active', showAreaCoverage);
  }
}

function stopGpsMode() {
  if (watchId !== null && navigator.geolocation) navigator.geolocation.clearWatch(watchId);
  watchId = null;
  clearTimeout(pollTimer);
  pollTimer = null;
  clearTimeout(throttleTimer);
  throttleTimer = null;
  pendingLiveLocation = null;
}

function startGpsMode() {
  stopGpsMode();
  if (!navigator.geolocation) {
    toast('GPS is not available in this browser');
    return;
  }

  if (locationMode === 'live') {
    watchId = navigator.geolocation.watchPosition(handleGpsPosition, error => {
      toast('Location: ' + error.message);
    }, { enableHighAccuracy: true, maximumAge: 15000, timeout: 20000 });
  } else {
    scheduleBatteryPoll(0);
  }
}

function handleGpsPosition(position) {
  const first = !currentLocation;
  currentLocation = {
    lat: position.coords.latitude,
    lon: position.coords.longitude,
    ts: Date.now()
  };
  updateLocation(uid, name, currentLocation);
  if (first) map.setView([currentLocation.lat, currentLocation.lon], 15);
  recordTrailPoint(position);

  if (locationMode === 'live') queueLiveBroadcast(currentLocation);
  else broadcast({ type: 'location', name, ...currentLocation });
}

function queueLiveBroadcast(location) {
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
  if (locationMode !== 'live' || !pendingLiveLocation) return;
  const location = pendingLiveLocation;
  pendingLiveLocation = null;
  lastLocationBroadcastAt = Date.now();
  broadcast({ type: 'location', name, ...location });
}

function scheduleBatteryPoll(delay) {
  if (locationMode !== 'battery' || leavingRoom) return;
  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (locationMode !== 'battery' || leavingRoom) return;
    navigator.geolocation.getCurrentPosition(position => {
      handleGpsPosition(position);
      scheduleBatteryPoll(Number($('settingsInterval').value));
    }, error => {
      toast('Location: ' + error.message);
      scheduleBatteryPoll(Number($('settingsInterval').value));
    }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
  }, delay);
}

function setupMap() {
  map = L.map('map').setView([35.5, -97.5], 6);

  // Dedicated panes keep trail graphics below all participant location dots.
  // Leaflet's default vector overlay pane is z-index 400.
  map.createPane('trailPane');
  map.getPane('trailPane').style.zIndex = 350;

  // Labels sit above the trail lines but remain below participant dots.
  map.createPane('trailLabelPane');
  map.getPane('trailLabelPane').style.zIndex = 375;
  map.getPane('trailLabelPane').style.pointerEvents = 'none';

  // Participant dots use a pane above the trail panes.
  map.createPane('participantPane');
  map.getPane('participantPane').style.zIndex = 450;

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

  $('coverageToggle').addEventListener('click', () => {
    showAreaCoverage = !showAreaCoverage;
    drawTrails();
  });

  // Participant selection works through event delegation, so it continues
  // working when renderParticipants replaces the list contents.
 $('participants').addEventListener('click', event => {
  const row = event.target.closest('[data-trail-user]');
  if (!row) return;

  const id = row.dataset.trailUser;
  const position = lastPositions.get(id);

  // Center on the participant's latest reported location
  // without changing the current zoom level.
  if (position) {
    map.panTo([position.lat, position.lon]);
  }

  // Tapping the selected participant again hides their trail.
  selectedTrailUid = selectedTrailUid === id ? null : id;
  showAreaCoverage = false;

  drawTrails();
});
  // Give the participant list equivalent keyboard support.
  $('participants').addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;

    const row = event.target.closest('[data-trail-user]');
    if (!row) return;

    event.preventDefault();
    selectedTrailUid = row.dataset.trailUser;
    showAreaCoverage = false;
    drawTrails();
  });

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
        layer.setStyle({ color: '#ffffff', weight: 3, fillColor: color });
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

function updateLocation(id, label, position) {
  lastPositions.set(id, position);
  const color = participantColors.get(id) || DEFAULT_COLOR;
  let layer = locationLayers.get(id);

  if (!layer) {
    layer = L.circleMarker([position.lat, position.lon], {
      pane: 'participantPane',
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
  renderParticipants();
}

function renderParticipants() {
  const rows = [...participantNames.entries()].map(([id, participantName]) => {
    const position = lastPositions.get(id);
    const stale = !position || Date.now() - position.ts > 120000;
    const color = stale
      ? '#e6a65b'
      : (participantColors.get(id) || DEFAULT_COLOR);

    return `<div class="person" data-trail-user="${escapeHTML(id)}" role="button" tabindex="0" title="Show this participant's trail">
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
    if (currentLocation) send(id, { type: 'location', name, ...currentLocation });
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

  stopGpsMode();

  clearInterval(trailRefreshTimer);
  trailRefreshTimer = null;

  for (const timerId of peerRetryTimers.values()) clearTimeout(timerId);
  peerRetryTimers.clear();

  for (const id of [...peers.keys()]) closePeer(id);
  for (const unsubscribe of unsubscribers) unsubscribe();
});
