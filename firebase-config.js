// Paste the Firebase Web app configuration from Firebase Console here.
// This configuration is public; access is controlled by database.rules.json.
export const firebaseConfig = {
  apiKey: "REPLACE_ME",
  authDomain: "REPLACE_ME.firebaseapp.com",
  databaseURL: "https://REPLACE_ME-default-rtdb.firebaseio.com",
  projectId: "REPLACE_ME",
  appId: "REPLACE_ME"
};
// Optional: add your own TURN service for cellular networks where direct P2P fails.
export const iceServers = [{ urls: "stun:stun.l.google.com:19302" }];
