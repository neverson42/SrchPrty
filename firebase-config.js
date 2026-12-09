// Paste the Firebase Web app configuration from Firebase Console here.
// This configuration is public; access is controlled by database.rules.json.
 const firebaseConfig = {
    databaseURL: "https://srchprty-default-rtdb.firebaseio.com/",
    apiKey: "AIzaSyB31AOPCkjaumSVbNE1DVHC3U-p4W6sTkU",
    authDomain: "srchprty.firebaseapp.com",
    projectId: "srchprty",
    storageBucket: "srchprty.firebasestorage.app",
    messagingSenderId: "829638711553",
    appId: "1:829638711553:web:1d7a493adae572faf7a300"
  };
// Optional: add your own TURN service for cellular networks where direct P2P fails.
export const iceServers = [{ urls: "stun:stun.l.google.com:19302" }];
