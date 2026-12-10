import admin from 'firebase-admin';
import { createHmac, timingSafeEqual } from 'node:crypto';

const serviceAccountText = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
const databaseURL = process.env.FIREBASE_DATABASE_URL;
const mode = process.env.JOB_MODE || 'daily';

if (!serviceAccountText || !databaseURL) {
  throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON and FIREBASE_DATABASE_URL must be configured.');
}

const serviceAccount = JSON.parse(serviceAccountText);
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL
});

const db = admin.database();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const TEMP_ROOM_IDLE_MS = 48 * HOUR;
const TRASH_RETENTION_MS = 30 * DAY;
const TRAIL_RETENTION_MS = 2 * HOUR;

function log(...values) {
  console.log(new Date().toISOString(), ...values);
}

function safeEqualBase64(expected, actual) {
  try {
    const a = Buffer.from(expected, 'base64');
    const b = Buffer.from(actual, 'base64');
    return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function verifyDeletionProof(secret, request) {
  if (!secret?.verifier || !request?.nonce || !request?.proof) return false;
  const expected = createHmac('sha256', Buffer.from(secret.verifier, 'base64'))
    .update(String(request.nonce))
    .digest('base64');
  return safeEqualBase64(expected, String(request.proof));
}

async function reserveLegacyCode(code, roomData, now) {
  const registryRef = db.ref(`usedRoomCodes/${code}`);
  const existing = await registryRef.get();
  if (existing.exists()) return;
  const meta = roomData?.meta || {};
  await registryRef.set({
    uid: meta.ownerUid || 'maintenance',
    createdAt: Number(meta.createdAt) || now,
    roomType: meta.type || 'legacy'
  });
  log('Registered previously untracked room code:', code);
}

async function moveRoomToTrash(code, roomData, deletedBy, now) {
  if (!roomData) return false;

  const trashRef = db.ref(`trash/${code}`);
  const existingTrash = await trashRef.get();
  if (existingTrash.exists()) {
    log('Refusing to overwrite an existing trash entry for room:', code);
    return false;
  }

  const deletedRoom = {
    ...roomData,
    _deletedAt: now,
    _expiresAt: now + TRASH_RETENTION_MS,
    _deletedBy: deletedBy
  };

  const updates = {};
  updates[`trash/${code}`] = deletedRoom;
  updates[`rooms/${code}`] = null;
  updates[`deleteRequests/${code}`] = null;
  await db.ref().update(updates);
  log('Moved room to trash:', code, 'deleted by', deletedBy);
  return true;
}

async function processDeletionRequests(now) {
  const requestsSnapshot = await db.ref('deleteRequests').get();
  const allRequests = requestsSnapshot.val() || {};

  for (const [code, userRequests] of Object.entries(allRequests)) {
    if (!userRequests || typeof userRequests !== 'object') continue;

    const roomSnapshot = await db.ref(`rooms/${code}`).get();
    const roomData = roomSnapshot.val();
    if (!roomData) {
      await db.ref(`deleteRequests/${code}`).remove();
      continue;
    }

    const meta = roomData.meta || {};
    if (meta.type !== 'permanent') {
      await db.ref(`deleteRequests/${code}`).remove();
      continue;
    }

    const secretSnapshot = await db.ref(`roomSecrets/${code}`).get();
    const secret = secretSnapshot.val();

    for (const [uid, request] of Object.entries(userRequests)) {
      if (!request || typeof request !== 'object') continue;
      const requestedAt = Number(request.requestedAt) || now;

      // Old queued requests are discarded rather than acted on indefinitely.
      if (now - requestedAt > DAY) {
        await db.ref(`deleteRequests/${code}/${uid}`).remove();
        continue;
      }

      if (verifyDeletionProof(secret, request)) {
        const moved = await moveRoomToTrash(code, roomData, uid, now);
        if (moved) {
          await db.ref(`deleteRequestResults/${code}/${uid}`).set({ status: 'approved', ts: now });
        }
        break;
      }

      const updates = {};
      updates[`deleteRequests/${code}/${uid}`] = null;
      updates[`deleteRequestResults/${code}/${uid}`] = { status: 'rejected', ts: now };
      await db.ref().update(updates);
      log('Rejected room deletion request:', code, 'from', uid);
    }
  }
}

async function pruneActiveTrails(now) {
  const cutoff = now - TRAIL_RETENTION_MS;
  const roomsSnapshot = await db.ref('rooms').get();
  const rooms = roomsSnapshot.val() || {};
  const updates = {};
  let removed = 0;

  for (const [code, roomData] of Object.entries(rooms)) {
    const trails = roomData?.trails || {};
    for (const [uid, samples] of Object.entries(trails)) {
      if (!samples || typeof samples !== 'object') continue;
      for (const [sampleId, sample] of Object.entries(samples)) {
        if (!sample || !Number.isFinite(Number(sample.ts)) || Number(sample.ts) < cutoff) {
          updates[`rooms/${code}/trails/${uid}/${sampleId}`] = null;
          removed++;
        }
      }
    }
  }

  if (removed) {
    await db.ref().update(updates);
    log('Pruned expired trail samples:', removed);
  }
}

async function runDailyMaintenance(now) {
  const roomsSnapshot = await db.ref('rooms').get();
  const rooms = roomsSnapshot.val() || {};

  for (const [code, roomData] of Object.entries(rooms)) {
    await reserveLegacyCode(code, roomData, now);

    const meta = roomData?.meta || {};
    if (meta.type !== 'temporary') continue;

    const lastActivity = Number(meta.lastActivity) || Number(meta.createdAt) || 0;
    if (lastActivity && now - lastActivity >= TEMP_ROOM_IDLE_MS) {
      await moveRoomToTrash(code, roomData, 'automatic-expiration', now);
    }
  }

  const trashSnapshot = await db.ref('trash').get();
  const trash = trashSnapshot.val() || {};
  for (const [code, roomData] of Object.entries(trash)) {
    const expiresAt = Number(roomData?._expiresAt) ||
      ((Number(roomData?._deletedAt) || 0) + TRASH_RETENTION_MS);
    if (expiresAt && expiresAt <= now) {
      const updates = {};
      updates[`trash/${code}`] = null;
      updates[`roomSecrets/${code}`] = null;
      updates[`deleteRequests/${code}`] = null;
      updates[`deleteRequestResults/${code}`] = null;
      await db.ref().update(updates);
      // usedRoomCodes is intentionally never removed: codes are never reused.
      log('Permanently purged expired room:', code);
    }
  }

  await pruneActiveTrails(now);
}

try {
  const now = Date.now();
  if (mode === 'requests') {
    await processDeletionRequests(now);
    await pruneActiveTrails(now);
  } else {
    await processDeletionRequests(now);
    await runDailyMaintenance(now);
  }
  log('Maintenance completed:', mode);
} finally {
  await admin.app().delete();
}
