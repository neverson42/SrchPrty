# Search Party: GitHub Pages + WebRTC prototype

A static, browser-based search coordination prototype. Each device renders its own OpenStreetMap/Leaflet map and shares locations, markers and alerts over WebRTC DataChannels. Firebase Realtime Database is used for **signaling only**. No user-created accounts or profiles; Firebase anonymous authentication is invisible to users.

## Setup

1. Create a Firebase project at https://console.firebase.google.com/ .
2. Add a **Web app** in Project settings, and copy its Firebase configuration into `firebase-config.js`. Be sure to include `databaseURL`.
3. In **Authentication > Sign-in method**, enable **Anonymous**.
4. In **Realtime Database**, create a database. Open **Rules** and paste the contents of `database.rules.json`, then publish them. These rules are a prototype baseline, not a complete production security review.
5. Create a GitHub repository and upload `index.html`, `style.css`, `app.js`, `firebase-config.js`, `manifest.webmanifest` (and optionally the README and rules). Keep the file layout at the repository root.
6. In GitHub repository **Settings > Pages**, choose **Deploy from a branch**, select `main` and `/ (root)`, then save. Wait for the Pages URL to appear.
7. Open the site in two separate browsers/devices. Enter a display name, create a room on the first, and copy the invitation link to the second.
8. Allow location permissions on each device. Test with different cellular networks, not just the same Wi-Fi.

## Important limitations

- **Not ready for real rescue operations.** No guaranteed alert delivery, no offline mesh, no background tracking or push notifications, and no audited security. Keep conventional SAR communications as primary.
- The room URL contains a 128-bit random capability code. Anyone with the link can access the room's signaling metadata; share links carefully. The prototype does not verify participant identities.
- WebRTC connections may fail behind restrictive carrier NAT. The supplied STUN server does **not** relay data. Add a properly configured TURN service to `iceServers` for broader connectivity.
- Browser background suspension on iOS/Android may stop GPS updates and P2P messaging when the phone locks.
- Data is saved only in each browser's localStorage. Late joiners receive a copy from connected peers; if everyone disconnects, no central history exists. Clearing site data deletes the local copy.
- Markers are dropped at the **map center**; pan to the desired spot before pressing Drop marker.
- Only currently connected peers receive live alerts. Alert history syncs when a peer connects, but there are no delivery acknowledgments.
- No active room expiry, abuse controls, TURN credentials, message size hardening, or formal threat model. Firebase usage and third-party map tiles may incur limits or costs.
- Firebase security rules allow reading a room by knowledge of its unguessable ID. Treat the room link as a secret; do not use for sensitive operations without additional authorization and security review.
- OpenStreetMap's public tile service has a usage policy. For heavy use, use a compliant tile provider or your own tiles.

## How it works

- Room creator generates a cryptographically random 32-hex-character code.
- Each participant anonymously authenticates with Firebase and registers presence under that room.
- Peers exchange WebRTC offers, answers and ICE candidates through short-lived Firebase messages.
- DataChannels exchange location broadcasts on the chosen interval and marker/alert events immediately.
- Each device keeps its own map and a local copy of shared events.

## Testing checklist

- Two browsers join same room and connect.
- Two independent room codes don't exchange markers or alerts.
- Different cellular providers connect (TURN may be necessary).
- A late joiner receives markers and alerts from a connected peer.
- Location timestamp ages correctly when a peer stops sending.
- Phone locking/background behavior is documented per device.
