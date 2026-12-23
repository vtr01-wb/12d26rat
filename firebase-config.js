import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyCT54HlC8cah6_cdFygIBvg-LzovNwlhOk",
  authDomain: "rat-kubsai.firebaseapp.com",
  projectId: "rat-kubsai",
  storageBucket: "rat-kubsai.firebasestorage.app",
  messagingSenderId: "488786282113",
  appId: "1:488786282113:web:3422076857fa38a32c6f80"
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