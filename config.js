// Paste your Firebase web-app config here (Firebase console > Project settings > Your apps > Web app > Config).
// These values are NOT secret: access is controlled by firestore.rules, not by hiding this.
export const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyA-h7Iskjw9BTAOgH4Q-aOrr9TAM8HGLqo',
  authDomain: 'final-track-d9842.firebaseapp.com',
  projectId: 'final-track-d9842',
  storageBucket: 'final-track-d9842.firebasestorage.app',
  messagingSenderId: '1049850643013',
  appId: '1:1049850643013:web:d1e73074ea5566023b192c',
  measurementId: 'G-RRYWYK4M6D'
};

// The Apps Script web app URL (ends in /exec). Public, but every call also needs your Google sign-in token.
export const BACKEND_URL = 'https://script.google.com/macros/s/AKfycbwNKGX2VW_SsKjYVJFcjIL989L_iNgAyZoKUVu3q8CQzm2V5a73p0e-pzfpqgENZ3W5fA/exec';

// Bump together with SCHEMA_VERSION in apps-script/Code.gs when the data layout changes.
export const SCHEMA = 10;
