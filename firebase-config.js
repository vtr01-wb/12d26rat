import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyAsuVcDHcA0atfSRl0qZHQUQQIGcQ4568k",
  authDomain: "d26-9dff9.firebaseapp.com",
  projectId: "d26-9dff9",
  storageBucket: "d26-9dff9.firebasestorage.app",
  messagingSenderId: "58106592576",
  appId: "1:58106592576:web:d9818f5571f65874028ea5"
};

// Konfigurasi Cloudinary untuk upload foto galeri langsung dari web Admin
export const CLOUDINARY_CONFIG = {
  cloudName: "m1l8vh1i",
  uploadPreset: "rat_galeri" // pastikan Signing Mode di Cloudinary = Unsigned
};

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);

// Pantau status login Admin (Firebase Auth) secara global
export function initGlobalAuth(callback) {
  onAuthStateChanged(auth, (user) => {
    const isAdmin = Boolean(user);
    document.querySelectorAll(".admin-only").forEach((el) => {
      el.classList.toggle("hidden", !isAdmin);
    });
    const banner = document.getElementById("adminBanner");
    if (banner) banner.classList.toggle("hidden", !isAdmin);
    if (typeof callback === "function") callback(isAdmin);
  });
}
