# SrchPrty maintenance setup

This repository uses GitHub Actions plus the Firebase Admin SDK for server-side maintenance. It does not use Cloud Functions or require the Firebase paid plan for these scheduled jobs.

## 1. Apply the Realtime Database rules

In Firebase Console, open **Realtime Database → Rules** and replace the existing rules with the contents of `database.rules.json`. Publish the rules before deploying the updated browser app.

The rules keep room deletion verifiers and queued deletion requests unreadable to browser clients. Each participant can read only their own deletion result. The `usedRoomCodes` registry allows reading one known code at a time, not listing the registry.

## 2. Create a service-account key

In Firebase Console, open **Project settings → Service accounts** and generate a private key for the `srchprty` project. The service account must have permission to administer Realtime Database data.

Treat the downloaded JSON key as a password. Do not put it in the repository, the browser app, or `firebase-config.js`.

## 3. Add the GitHub Actions secret

In the public `neverson42/SrchPrty` repository:

1. Open **Settings → Secrets and variables → Actions**.
2. Select **New repository secret**.
3. Name it `FIREBASE_SERVICE_ACCOUNT_JSON`.
4. Paste the entire service-account JSON file as the secret value.

The Realtime Database URL is already set in the workflow file. The service-account key is the only repository secret this workflow needs.

## 4. Enable and run Actions

Make sure GitHub Actions is enabled for the repository and commit the `.github/workflows/maintenance.yml`, `maintenance/package.json`, and `maintenance/cleanup.mjs` files to the repository's default branch.

The workflow runs:

- Every five minutes: validates password-protected room deletion requests and prunes trail samples older than two hours.
- Daily at 03:17 UTC: expires temporary rooms that have had no marker or alert activity for 48 hours, and permanently purges trash entries after their 30-day retention period.

GitHub scheduled workflows can start late during busy periods, so the expiry and purge times are approximate rather than exact to the minute. A temporary room becomes eligible at 48 hours of inactivity and is moved to trash during the next daily scan.

## Room lifecycle

- A room created with no deletion password is temporary.
- A temporary room is moved to `trash/ROOMCODE` after 48 hours without marker or alert edits.
- A room created with a deletion password is permanent until someone submits the correct password through **Settings → Delete room**.
- A deleted room is retained at `trash/ROOMCODE` for 30 days with `_deletedAt`, `_expiresAt`, and `_deletedBy` fields.
- After 30 days, the room, its private deletion verifier, and its deletion request/result records are purged.
- `usedRoomCodes/ROOMCODE` is deliberately retained permanently, so a code is never reused.

A room moved to trash can be manually recovered within the 30-day retention period by moving the complete node from `trash/ROOMCODE` back to `rooms/ROOMCODE` in Realtime Database. The code registry entry remains in place.

A Google Form recovery link is not included yet because no form URL has been provided. Until then, recovery is a manual database operation. When restoring a temporary room, also set `rooms/ROOMCODE/meta/lastActivity` to the current timestamp so the next daily scan does not immediately expire it again.
