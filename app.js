import { auth, db, CLOUDINARY_CONFIG, initGlobalAuth } from "./firebase-config.js";
import {
  signInWithEmailAndPassword,
  signOut,
  EmailAuthProvider,
  reauthenticateWithCredential
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  addDoc,
  collection,
  getDocs,
  query,
  where,
  onSnapshot,
  writeBatch,
  increment
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

// ==================== STATE GLOBAL ====================
let isAdminUser = false;
let regOpen = true;
let verifiedMember = null;
let selectedWakil = null;
let allMaterials = [];
let allQaItems = [];
let selectedCategory = "ALL";
let allPresensiMembers = [];
let allAdminAccountsList = [];
let adminRegisteredList = [];
let computedProxyAnalysis = null;
let targetKuorum = 50;
let doorprizeListenerUnsub = null;
let prizesList = [];
let winnersList = [];
let bingkisanEligibleMembers = [];
let doorprizePoolCache = null;
let isDrawing = false;
let divisiRegChartInstance = null;

// ==================== CACHE HEMAT READS ====================
const ADMIN_MEMBERS_TTL_MS = 3 * 60 * 1000; // 3 menit
const MEMBERS_INDEX_CHUNK_SIZE = 400; // aman di bawah batas 1 MiB per dokumen
let adminMembersCache = { data: null, fetchedAt: 0 };
let galleryLoadedInSession = false;

// ==================== STATE PAGINATION (50 PER HALAMAN) ====================
const ITEMS_PER_PAGE = 50;
let admRegCurrentPage = 1;
let admAkunCurrentPage = 1;

const MEMBER_SESSION_KEY = "kkubsai_member_session";
const WAKIL_CACHE_KEY = "rat_members_index_cache_v2";

// Cooldown tombol Cek Pemenang Terbaru (30 detik) untuk hemat read
const WINNERS_REFRESH_COOLDOWN_SEC = 30;
let winnersCooldownTimer = null;

// ==================== HELPER UMUM ====================
function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatWaktuSekarang(withSeconds = false) {
  const options = {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  };
  if (withSeconds) options.second = "2-digit";
  return new Date().toLocaleString("id-ID", options);
}

function getLoggedMember() {
  try {
    return JSON.parse(sessionStorage.getItem(MEMBER_SESSION_KEY) || "null");
  } catch {
    return null;
  }
}

function isAnyUserAuthenticated() {
  return Boolean(getLoggedMember() || isAdminUser);
}

function invalidateAdminMembersCache() {
  adminMembersCache = { data: null, fetchedAt: 0 };
}

function normalizeNik(raw) {
  const cleaned = String(raw || "").trim().toUpperCase().replace(/[.#$\/\[\]]/g, "");
  return cleaned ? cleaned.padStart(6, "0") : "";
}

/**
 * Ekstrak NIK dari format hasil download "Nama Lengkap (100201)" atau NIK langsung "100201"
 */
function extractNikFromWakilField(raw) {
  const str = String(raw || "").trim();
  if (!str || str === "-") return "";
  const matchParen = str.match(/\(([^)]+)\)\s*$/);
  if (matchParen && matchParen[1]) {
    return normalizeNik(matchParen[1]);
  }
  const matchDigits = str.match(/(\d{4,10})/);
  if (matchDigits && matchDigits[1]) {
    return normalizeNik(matchDigits[1]);
  }
  return normalizeNik(str);
}

function isStrictNik6(raw) {
  return /^\d{6}$/.test(String(raw || "").trim());
}

/**
 * Validasi search khusus NIK 6 digit
 */
function parseStrictNikSearch(inputId, alertOnce = false) {
  const el = document.getElementById(inputId);
  const raw = (el?.value || "").trim();
  if (!raw) return { ok: true, nik: "" };
  if (!isStrictNik6(raw)) {
    if (alertOnce) {
      alert("Pencarian pada halaman ini wajib memasukkan NIK 6 digit angka (contoh: 100201).");
    }
    return { ok: false, nik: "" };
  }
  return { ok: true, nik: raw };
}

function updatePaginationUI({ total, page, infoId, numId, prevId, nextId }) {
  const totalPages = Math.max(1, Math.ceil(total / ITEMS_PER_PAGE));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const start = total === 0 ? 0 : (safePage - 1) * ITEMS_PER_PAGE + 1;
  const end = Math.min(safePage * ITEMS_PER_PAGE, total);

  const infoEl = document.getElementById(infoId);
  const numEl = document.getElementById(numId);
  const prevBtn = document.getElementById(prevId);
  const nextBtn = document.getElementById(nextId);

  if (infoEl) infoEl.textContent = `Menampilkan ${start} - ${end} dari ${total} data`;
  if (numEl) numEl.textContent = `Hal ${safePage} / ${totalPages}`;
  if (prevBtn) prevBtn.disabled = safePage <= 1;
  if (nextBtn) nextBtn.disabled = safePage >= totalPages;

  return safePage;
}

// ==================== CACHE INDEKS WAKIL TERPECAH (CHUNKED) ====================
function readStorageCache(key) {
  try {
    const raw = localStorage.getItem(key) || sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : null;
  } catch (err) {
    console.warn("[WAKIL CACHE] Gagal membaca storage lokal:", err);
    return null;
  }
}

function writeStorageCache(key, list) {
  const payload = JSON.stringify(list);
  try {
    localStorage.setItem(key, payload);
  } catch {
    try {
      sessionStorage.setItem(key, payload);
    } catch (err) {
      console.warn("Cache lokal penuh, dilewati:", err);
    }
  }
}

function clearMembersIndexCache() {
  try { localStorage.removeItem(WAKIL_CACHE_KEY); } catch {}
  try { sessionStorage.removeItem(WAKIL_CACHE_KEY); } catch {}
}

async function saveMembersIndexChunks(indexList) {
  const chunks = [];
  for (let i = 0; i < indexList.length; i += MEMBERS_INDEX_CHUNK_SIZE) {
    chunks.push(indexList.slice(i, i + MEMBERS_INDEX_CHUNK_SIZE));
  }

  const ops = [];
  chunks.forEach((list, idx) => {
    ops.push({
      type: "set",
      ref: doc(db, "cache", `membersIndex_${idx}`),
      data: { chunkIndex: idx, list, updatedAt: Date.now() }
    });
  });

  const metaSnap = await getDoc(doc(db, "cache", "membersIndex_meta"));
  const oldChunks = metaSnap.exists() ? Number(metaSnap.data().chunkCount) || 0 : 0;
  for (let i = chunks.length; i < oldChunks; i++) {
    ops.push({ type: "delete", ref: doc(db, "cache", `membersIndex_${i}`) });
  }

  ops.push({
    type: "set",
    ref: doc(db, "cache", "membersIndex_meta"),
    data: {
      chunkCount: chunks.length,
      totalMembers: indexList.length,
      updatedAt: Date.now()
    }
  });

  await commitInChunks(ops);
  writeStorageCache(WAKIL_CACHE_KEY, indexList);
  return chunks.length;
}

async function getMembersIndexCache() {
  const cached = readStorageCache(WAKIL_CACHE_KEY);
  if (cached) {
    console.info(`[WAKIL CACHE] Hit cache lokal (${cached.length} anggota).`);
    return cached;
  }

  console.warn("[WAKIL CACHE] Cache lokal kosong/tidak terbaca, mencoba baca cache/membersIndex_*...");

  try {
    const metaSnap = await getDoc(doc(db, "cache", "membersIndex_meta"));
    if (metaSnap.exists()) {
      const chunkCount = Number(metaSnap.data().chunkCount) || 0;
      if (chunkCount > 0) {
        const chunkSnaps = await Promise.all(
          Array.from({ length: chunkCount }, (_, i) => getDoc(doc(db, "cache", `membersIndex_${i}`)))
        );
        const combined = [];
        chunkSnaps.forEach((snap) => {
          if (snap.exists() && Array.isArray(snap.data().list)) {
            combined.push(...snap.data().list);
          }
        });
        if (combined.length > 0) {
          writeStorageCache(WAKIL_CACHE_KEY, combined);
          console.info(`[WAKIL CACHE] Berhasil memuat ${chunkCount} chunk (${combined.length} anggota).`);
          return combined;
        }
        console.warn("[WAKIL CACHE] Chunk membersIndex_* kosong atau tidak ditemukan.");
      } else {
        console.warn("[WAKIL CACHE] chunkCount pada membersIndex_meta bernilai 0.");
      }
    } else {
      console.warn("[WAKIL CACHE] Dokumen cache/membersIndex_meta tidak ada.");
    }

    const legacySnap = await getDoc(doc(db, "cache", "membersIndex"));
    if (legacySnap.exists() && Array.isArray(legacySnap.data().list) && legacySnap.data().list.length > 0) {
      const list = legacySnap.data().list;
      writeStorageCache(WAKIL_CACHE_KEY, list);
      console.info(`[WAKIL CACHE] Berhasil memuat cache legacy (${list.length} anggota).`);
      return list;
    }

    console.error("[WAKIL CACHE] Gagal membaca cache indeks wakil: tidak ada rekomendasi wakil yang ditampilkan.");
  } catch (err) {
    console.error("[WAKIL CACHE] Error saat membaca cache indeks wakil (rekomendasi wakil dibatalkan):", err);
  }

  return [];
}

function clearMemberSession() {
  sessionStorage.removeItem(MEMBER_SESSION_KEY);
  clearMembersIndexCache();
  verifiedMember = null;
  selectedWakil = null;
}

function maskText(str, visiblePrefix = 2) {
  const clean = String(str || "").trim();
  if (!clean) return "***";
  return clean.split(" ").map((word) => {
    if (word.length <= visiblePrefix) return word[0] + "*".repeat(Math.max(2, word.length - 1));
    return word.slice(0, visiblePrefix) + "*".repeat(word.length - visiblePrefix);
  }).join(" ");
}

async function commitInChunks(operations) {
  const CHUNK_SIZE = 450;
  const promises = [];
  for (let i = 0; i < operations.length; i += CHUNK_SIZE) {
    const batch = writeBatch(db);
    operations.slice(i, i + CHUNK_SIZE).forEach((op) => {
      if (op.type === "set") batch.set(op.ref, op.data, op.options || {});
      else if (op.type === "update") batch.update(op.ref, op.data);
      else if (op.type === "delete") batch.delete(op.ref);
    });
    promises.push(batch.commit());
  }
  await Promise.all(promises);
}

async function fetchAllMembersFresh() {
  const snap = await getDocs(collection(db, "members"));
  const list = snap.docs.map((d) => d.data());
  adminMembersCache = { data: list, fetchedAt: Date.now() };
  return list;
}

async function getMembersAdminCached(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && adminMembersCache.data && now - adminMembersCache.fetchedAt < ADMIN_MEMBERS_TTL_MS) {
    return adminMembersCache.data;
  }
  return fetchAllMembersFresh();
}

// ==================== UPDATE COUNTER HEMAT READS (INCREMENT / DECREMENT) ====================
async function adjustStatsSummary(deltaObj) {
  try {
    if (isAdminUser) {
      await setDoc(doc(db, "stats", "summary"), deltaObj, { merge: true });
    } else {
      const safeNonAdminDelta = {};
      const allowedKeys = [
        "terdaftarRegCount",
        "qaCount",
        "hadirFisikCount",
        "kuasaSahCount",
        "hadirCount"
      ];
      allowedKeys.forEach((k) => {
        if (deltaObj[k] !== undefined) safeNonAdminDelta[k] = deltaObj[k];
      });
      if (Object.keys(safeNonAdminDelta).length > 0) {
        await updateDoc(doc(db, "stats", "summary"), safeNonAdminDelta);
      }
    }
  } catch (err) {
    console.warn("Update counter stats/summary dilewati:", err);
  }
}

// ==================== SINKRONISASI COUNTER PRA-RAT ====================
async function syncRegisteredCountFromMembers(membersList = null) {
  try {
    const members = Array.isArray(membersList) ? membersList : await fetchAllMembersFresh();
    const totalTerdaftarReg = members.filter(
      (m) => m.status === "hadir" || m.status === "mewakilkan"
    ).length;

    const donutRegVal = document.getElementById("donutRegVal");
    if (donutRegVal) donutRegVal.textContent = `${totalTerdaftarReg} Orang`;

    if (isAdminUser) {
      const hadirFisikCount = members.filter(
        (m) => m.status === "hadir" && (m.checkedIn || m.hadir)
      ).length;

      await setDoc(
        doc(db, "stats", "summary"),
        {
          totalCount: members.length,
          terdaftarRegCount: totalTerdaftarReg,
          hadirFisikCount
        },
        { merge: true }
      );
    } else {
      await updateDoc(doc(db, "stats", "summary"), {
        terdaftarRegCount: totalTerdaftarReg
      });
    }

    return totalTerdaftarReg;
  } catch (err) {
    console.warn("Sinkronisasi stats/summary dilewati:", err);
    return null;
  }
}

// ==================== VERIFIKASI PASSWORD ADMIN ====================
async function verifyAdminPassword(actionLabel = "menghapus data ini") {
  const user = auth.currentUser;
  if (!isAdminUser || !user || !user.email) {
    alert("Akses ditolak: Anda harus login sebagai Admin.");
    return false;
  }
  const pass = prompt(`🔐 KONFIRMASI KEAMANAN\nMasukkan password Admin (${user.email}) untuk ${actionLabel}:`);
  if (!pass) {
    alert("Aksi dibatalkan.");
    return false;
  }
  try {
    const credential = EmailAuthProvider.credential(user.email, pass);
    await reauthenticateWithCredential(user, credential);
    return true;
  } catch {
    alert("❌ Password Admin salah! Aksi dibatalkan.");
    return false;
  }
}

// ==================== CLOUDINARY UPLOAD ====================
async function uploadToCloudinary(file) {
  if (!CLOUDINARY_CONFIG.cloudName || CLOUDINARY_CONFIG.cloudName.includes("GANTI_DENGAN")) {
    throw new Error("cloudName Cloudinary belum diisi di firebase-config.js.");
  }
  const formData = new FormData();
  formData.append("file", file);
  formData.append("upload_preset", CLOUDINARY_CONFIG.uploadPreset);

  const res = await fetch(
    `https://api.cloudinary.com/v1_1/${CLOUDINARY_CONFIG.cloudName}/image/upload`,
    { method: "POST", body: formData }
  );
  if (!res.ok) throw new Error("Gagal upload foto ke Cloudinary.");
  const data = await res.json();
  return data.secure_url;
}

// ==================== SINKRONISASI UI AUTH ====================
function syncAuthUI() {
  const m = getLoggedMember();
  const sideCard = document.getElementById("sidebarMemberCard");
  const loggedEls = document.querySelectorAll(".member-logged-only");

  const topLoginBtn = document.getElementById("btnOpenUnifiedLogin");
  const topLoginIcon = document.getElementById("topUnifiedLoginIcon");
  const topLoginText = document.getElementById("topUnifiedLoginText");
  const sideLoginBtn = document.getElementById("sideUnifiedLoginTrigger");
  const sideLoginIcon = document.getElementById("sideUnifiedLoginIcon");
  const sideLoginLabel = document.getElementById("sideUnifiedLoginLabel");

  const isAnyUserLoggedIn = isAnyUserAuthenticated();

  document.querySelectorAll(".member-nav-item").forEach((navBtn) => {
    navBtn.classList.toggle("nav-locked", !isAnyUserLoggedIn);
    const lockTag = navBtn.querySelector(".nav-lock-tag");
    if (lockTag) lockTag.classList.toggle("hidden", isAnyUserLoggedIn);
  });

  document.getElementById("guestMenuLockBanner")?.classList.toggle("hidden", isAnyUserLoggedIn);

  if (m) {
    sideCard?.classList.remove("hidden");
    document.getElementById("sideMemberNama").textContent = m.nama;
    document.getElementById("sideMemberNik").textContent = `NIK: ${m.nik}`;

    loggedEls.forEach((el) => el.classList.remove("hidden"));
    document.getElementById("topMemberInitial").textContent = (m.nama || "M").trim()[0].toUpperCase();
    document.getElementById("topMemberLabel").textContent = `${m.nama} (Anggota)`;

    const qaNamaEl = document.getElementById("qaNama");
    const qaNikEl = document.getElementById("qaNik");
    if (qaNamaEl && !qaNamaEl.value) qaNamaEl.value = m.nama;
    if (qaNikEl && !qaNikEl.value) qaNikEl.value = m.nik;
  } else {
    sideCard?.classList.add("hidden");
    loggedEls.forEach((el) => el.classList.add("hidden"));
  }

  if (isAnyUserLoggedIn) {
    if (topLoginBtn) {
      topLoginBtn.style.background = "rgba(220, 38, 38, 0.88)";
      topLoginBtn.style.borderColor = "#fca5a5";
    }
    if (topLoginIcon) {
      topLoginIcon.innerHTML = "&#128682;";
      topLoginIcon.style.background = "#fee2e2";
      topLoginIcon.style.color = "#991b1b";
    }
    if (topLoginText) topLoginText.textContent = "Sign Out / Keluar";

    if (sideLoginBtn) {
      sideLoginBtn.style.background = "rgba(220, 38, 38, 0.25)";
      sideLoginBtn.style.borderColor = "rgba(248, 113, 113, 0.5)";
      sideLoginBtn.style.color = "#fecaca";
    }
    if (sideLoginIcon) sideLoginIcon.innerHTML = "&#128682;";
    if (sideLoginLabel) sideLoginLabel.textContent = "Sign Out / Keluar";
  } else {
    if (topLoginBtn) {
      topLoginBtn.style.background = "";
      topLoginBtn.style.borderColor = "";
    }
    if (topLoginIcon) {
      topLoginIcon.innerHTML = "&#128272;";
      topLoginIcon.style.background = "";
      topLoginIcon.style.color = "";
    }
    if (topLoginText) topLoginText.textContent = "Login";

    if (sideLoginBtn) {
      sideLoginBtn.style.background = "";
      sideLoginBtn.style.borderColor = "";
      sideLoginBtn.style.color = "";
    }
    if (sideLoginIcon) sideLoginIcon.innerHTML = "&#128272;";
    if (sideLoginLabel) sideLoginLabel.textContent = "Login Anggota / Admin";
  }

  const btnStageDraw = document.getElementById("btnStageStartDraw");
  if (btnStageDraw) {
    btnStageDraw.classList.toggle("hidden", !isAdminUser);
  }

  renderRegistrasiByAuthState();
}

// ==================== LOGIN & LOGOUT TERPADU ====================
const unifiedLoginModal = document.getElementById("unifiedLoginModal");
const memberChangeModal = document.getElementById("memberChangeAccountModal");

function openUnifiedLoginPopup() {
  document.getElementById("unifiedLoginErrorMsg").classList.add("hidden");
  document.getElementById("formUnifiedLogin").reset();
  unifiedLoginModal.classList.remove("hidden");
  setTimeout(() => document.getElementById("unifiedLoginUser").focus(), 100);
}

function closeUnifiedLoginPopup() {
  unifiedLoginModal.classList.add("hidden");
}

async function handleUnifiedAuthButtonClick() {
  if (getLoggedMember()) {
    if (!confirm("Keluar (Sign Out) dari akun anggota Anda?")) return;
    clearMemberSession();
    syncAuthUI();
    switchView("home", true);
    return;
  }
  if (isAdminUser && auth.currentUser) {
    if (!confirm("Keluar (Sign Out) dari Mode Admin?")) return;
    clearMembersIndexCache();
    invalidateAdminMembersCache();
    doorprizePoolCache = null;
    if (doorprizeListenerUnsub) {
      doorprizeListenerUnsub();
      doorprizeListenerUnsub = null;
    }
    await signOut(auth);
    switchView("home", true);
    return;
  }
  openUnifiedLoginPopup();
}

document.getElementById("btnOpenUnifiedLogin")?.addEventListener("click", handleUnifiedAuthButtonClick);
document.getElementById("sideUnifiedLoginTrigger")?.addEventListener("click", handleUnifiedAuthButtonClick);
document.getElementById("btnBannerLoginNow")?.addEventListener("click", openUnifiedLoginPopup);
document.getElementById("btnRegGoLogin")?.addEventListener("click", openUnifiedLoginPopup);
document.getElementById("btnCloseUnifiedLoginModal")?.addEventListener("click", closeUnifiedLoginPopup);
document.getElementById("btnSkipUnifiedLogin")?.addEventListener("click", closeUnifiedLoginPopup);
document.getElementById("btnLogoutGlobal")?.addEventListener("click", async () => {
  if (confirm("Keluar dari Mode Admin?")) {
    clearMembersIndexCache();
    invalidateAdminMembersCache();
    doorprizePoolCache = null;
    if (doorprizeListenerUnsub) {
      doorprizeListenerUnsub();
      doorprizeListenerUnsub = null;
    }
    await signOut(auth);
    switchView("home", true);
  }
});

unifiedLoginModal?.addEventListener("click", (e) => {
  if (e.target === unifiedLoginModal) closeUnifiedLoginPopup();
});

document.getElementById("formUnifiedLogin")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("btnSubmitUnifiedLogin");
  const errEl = document.getElementById("unifiedLoginErrorMsg");
  const uInput = document.getElementById("unifiedLoginUser").value.trim();
  const pInput = document.getElementById("unifiedLoginPass").value.trim();

  errEl.classList.add("hidden");
  btn.disabled = true;
  btn.textContent = "⏳ Memeriksa Akun...";

  try {
    clearMemberSession();

    if (uInput.includes("@")) {
      await signInWithEmailAndPassword(auth, uInput, pInput);
      closeUnifiedLoginPopup();
      syncAuthUI();
      return;
    }

    if (isAdminUser && auth.currentUser) {
      await signOut(auth);
    }

    let matched = null;
    const nikAttempt = normalizeNik(uInput);
    const nikSnap = await getDoc(doc(db, "members", nikAttempt));

    if (nikSnap.exists()) {
      matched = nikSnap.data();
    } else {
      const q = query(collection(db, "members"), where("username", "==", uInput));
      const qSnap = await getDocs(q);
      if (!qSnap.empty) matched = qSnap.docs[0].data();
    }

    if (!matched) {
      errEl.textContent = "Username/NIK tidak ditemukan.";
      errEl.classList.remove("hidden");
      return;
    }

    const validPass = String(matched.password || matched.kode || matched.nik).trim();
    if (validPass !== pInput) {
      errEl.textContent = "Password salah.";
      errEl.classList.remove("hidden");
      return;
    }

    sessionStorage.setItem(MEMBER_SESSION_KEY, JSON.stringify({
      nik: matched.nik,
      nama: matched.nama,
      divisi: matched.divisi || "-",
      username: matched.username || matched.nik
    }));

    isAdminUser = false;
    closeUnifiedLoginPopup();
    syncAuthUI();
    switchView("home", true);

    if (String(matched.password || matched.nik) === String(matched.nik)) {
      if (confirm(`Selamat datang, ${matched.nama}!\nAnda masih menggunakan password default (NIK 6 digit). Ingin mengganti Username & Password sekarang?`)) {
        openMemberChangeModal();
      }
    }
  } catch (err) {
    errEl.textContent = uInput.includes("@")
      ? "Login Admin gagal: Email atau password salah."
      : "Gagal terhubung ke server: " + err.message;
    errEl.classList.remove("hidden");
  } finally {
    btn.disabled = false;
    btn.textContent = "Masuk";
  }
});

// ==================== UBAH USERNAME & PASSWORD ANGGOTA ====================
function openMemberChangeModal() {
  const m = getLoggedMember();
  if (!m) return;
  document.getElementById("editMemberNewUsername").value = m.username || m.nik;
  document.getElementById("editMemberNewPassword").value = "";
  document.getElementById("editMemberConfirmPassword").value = "";
  document.getElementById("memberChangeErrorMsg").classList.add("hidden");
  memberChangeModal.classList.remove("hidden");
}

document.getElementById("btnOpenChangePassModal")?.addEventListener("click", openMemberChangeModal);
document.getElementById("btnTopMemberProfile")?.addEventListener("click", openMemberChangeModal);
document.getElementById("btnCloseMemberChangeModal")?.addEventListener("click", () => {
  memberChangeModal.classList.add("hidden");
});
document.getElementById("btnSideMemberLogout")?.addEventListener("click", () => {
  clearMemberSession();
  syncAuthUI();
  switchView("home", true);
});

document.getElementById("formMemberChangeAccount")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const m = getLoggedMember();
  if (!m) return;

  const newUser = document.getElementById("editMemberNewUsername").value.trim();
  const newPass = document.getElementById("editMemberNewPassword").value.trim();
  const confPass = document.getElementById("editMemberConfirmPassword").value.trim();
  const errEl = document.getElementById("memberChangeErrorMsg");
  const btn = document.getElementById("btnSaveMemberChange");

  errEl.classList.add("hidden");
  if (newPass !== confPass) {
    errEl.textContent = "Konfirmasi password baru tidak sama.";
    errEl.classList.remove("hidden");
    return;
  }

  btn.disabled = true;
  btn.textContent = "⏳ Menyimpan...";

  try {
    const q = query(collection(db, "members"), where("username", "==", newUser));
    const qSnap = await getDocs(q);
    const duplicate = qSnap.docs.find((d) => d.id !== m.nik);
    if (duplicate) {
      errEl.textContent = "Username sudah digunakan anggota lain.";
      errEl.classList.remove("hidden");
      return;
    }

    await updateDoc(doc(db, "members", m.nik), {
      username: newUser,
      password: newPass,
      kode: newPass,
      isDefaultPass: false,
      updatedAt: formatWaktuSekarang(true)
    });

    m.username = newUser;
    sessionStorage.setItem(MEMBER_SESSION_KEY, JSON.stringify(m));
    memberChangeModal.classList.add("hidden");
    alert("✓ Username dan Password berhasil diperbarui!");
  } catch (err) {
    errEl.textContent = "Gagal menyimpan perubahan: " + err.message;
    errEl.classList.remove("hidden");
  } finally {
    btn.disabled = false;
    btn.textContent = "💾 Simpan Perubahan Akun";
  }
});

// ==================== NAVIGASI VIEW ====================
initGlobalAuth((adminState) => {
  isAdminUser = adminState;
  if (isAdminUser) {
    clearMemberSession();
    unifiedLoginModal.classList.add("hidden");
    const email = auth.currentUser?.email || "";
    const adminEmailEl = document.getElementById("adminEmailLabel");
    const topAdminLabel = document.getElementById("topAdminLabel");
    if (adminEmailEl) adminEmailEl.textContent = email;
    if (topAdminLabel) topAdminLabel.textContent = `Admin • ${email.split("@")[0]}`;
  }
  syncAuthUI();
  renderQaList();
  const activeNav = document.querySelector(".nav-item.active");
  const currentView = activeNav ? activeNav.dataset.view : "home";
  if (!isAdminUser && ["presensi", "bingkisan", "admin"].includes(currentView)) {
    switchView("home", true);
  } else {
    switchView(currentView, true);
  }
});

window.switchView = (viewName, bypassLoginCheck = false, forceRefresh = false) => {
  if (!bypassLoginCheck && !isAnyUserAuthenticated()) {
    openUnifiedLoginPopup();
    return;
  }
  if (["presensi", "bingkisan", "admin"].includes(viewName) && !isAdminUser) {
    alert("Menu ini hanya tersedia dalam Mode Admin.");
    return;
  }

  if (viewName !== "doorprize") {
    doorprizePoolCache = null;
    if (doorprizeListenerUnsub) {
      doorprizeListenerUnsub();
      doorprizeListenerUnsub = null;
    }
  }

  document.querySelectorAll(".nav-item[data-view]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === viewName);
  });
  document.querySelectorAll(".panel-section").forEach((sec) => {
    sec.classList.toggle("hidden", sec.id !== `view-${viewName}`);
  });

  if (viewName === "home") loadDashboardData(forceRefresh);
  else if (viewName === "registrasi") loadRegConfig();
  else if (viewName === "materi") loadMaterialsData();
  else if (viewName === "qa") loadQaData();
  else if (viewName === "doorprize") initDoorprizeView();
  else if (viewName === "presensi") {
    loadPresensiData(forceRefresh);
    setTimeout(() => document.getElementById("inputCheckInNik")?.focus(), 150);
  } else if (viewName === "bingkisan") {
    loadBingkisanData();
    setTimeout(() => document.getElementById("inputScanBingkisanNik")?.focus(), 150);
  } else if (viewName === "admin") loadAllAdminData(forceRefresh);
};

document.getElementById("quickSearchInput")?.addEventListener("keypress", (e) => {
  if (e.key === "Enter") {
    if (!isAnyUserAuthenticated()) return openUnifiedLoginPopup();
    const q = e.target.value.trim().toLowerCase();
    if (q.includes("reg") || q.includes("daftar")) switchView("registrasi");
    else if (q.includes("tanya") || q.includes("qa")) switchView("qa");
    else if (q.includes("door") || q.includes("undi")) switchView("doorprize");
    else switchView("materi");
  }
});

document.getElementById("btnRefreshAll")?.addEventListener("click", () => {
  if (!isAnyUserAuthenticated()) return openUnifiedLoginPopup();
  doorprizePoolCache = null;
  clearMembersIndexCache();
  invalidateAdminMembersCache();
  galleryLoadedInSession = false;
  const activeNav = document.querySelector(".nav-item.active");
  switchView(activeNav ? activeNav.dataset.view : "home", false, true);
});

// ==================== 1. HOME DASHBOARD & GALERI ====================
let slides = [], currentSlide = 0, slideTimer = null;

function showSlide(index) {
  if (!slides.length) return;
  currentSlide = (index + slides.length) % slides.length;
  document.querySelectorAll(".slide-item").forEach((el, i) => el.classList.toggle("active", i === currentSlide));
  document.querySelectorAll(".slide-dot").forEach((el, i) => el.classList.toggle("active", i === currentSlide));
}

function startAutoSlide() {
  if (slideTimer) clearInterval(slideTimer);
  if (slides.length > 1) slideTimer = setInterval(() => showSlide(currentSlide + 1), 4000);
}

document.getElementById("btnPrevSlide")?.addEventListener("click", () => { showSlide(currentSlide - 1); startAutoSlide(); });
document.getElementById("btnNextSlide")?.addEventListener("click", () => { showSlide(currentSlide + 1); startAutoSlide(); });
window.goToSlide = (idx) => { showSlide(idx); startAutoSlide(); };

function renderGallerySlides() {
  if (!slides.length) return;
  document.getElementById("btnPrevSlide").classList.toggle("hidden", slides.length <= 1);
  document.getElementById("btnNextSlide").classList.toggle("hidden", slides.length <= 1);

  document.getElementById("slidesTrack").innerHTML = slides.map((s, idx) => `
    <div class="slide-item ${idx === 0 ? "active" : ""}">
      <img src="${escapeHtml(s.imageUrl)}" alt="Foto RAT ${idx + 1}" />
      ${s.caption ? `<div class="slide-caption">${escapeHtml(s.caption)}</div>` : ""}
    </div>
  `).join("");

  document.getElementById("slideDots").innerHTML = slides.map((_, idx) => `
    <button type="button" class="slide-dot ${idx === 0 ? "active" : ""}" onclick="goToSlide(${idx})"></button>
  `).join("");

  currentSlide = 0;
  startAutoSlide();
}

async function loadDashboardData(forceGallery = false) {
  const tasks = [
    getDoc(doc(db, "config", "rat")),
    getDoc(doc(db, "stats", "summary"))
  ];
  const shouldFetchGallery = !galleryLoadedInSession || forceGallery;
  if (shouldFetchGallery) tasks.push(getDocs(collection(db, "gallery")));

  const results = await Promise.allSettled(tasks);
  const [cfgRes, statRes, galRes] = results;

  let rundownText = "";

  if (cfgRes.status === "fulfilled" && cfgRes.value.exists()) {
    const cfg = cfgRes.value.data();
    if (cfg.judul) document.getElementById("displayJudulAcara").textContent = cfg.judul;
    if (cfg.sambutan) document.getElementById("displaySambutan").textContent = cfg.sambutan;
    rundownText = cfg.rundown !== undefined ? cfg.rundown : "";
    targetKuorum = Number(cfg.targetKuorum) || 50;
    regOpen = cfg.regOpen !== false;
  } else {
    regOpen = true;
  }

  updateRegLockIndicators();

  const rundownLines = rundownText.split("\n").map((l) => l.trim()).filter(Boolean);
  document.getElementById("displayRundownList").innerHTML = rundownLines.length > 0
    ? rundownLines
        .map((line) => `<div class="rundown-row"><strong style="color:#16a34a;">&#9679;</strong><span>${escapeHtml(line)}</span></div>`)
        .join("")
    : `<p class="small muted">Belum ada rundown acara.</p>`;

  if (statRes.status === "fulfilled" && statRes.value.exists()) {
    const st = statRes.value.data();
    const regCount = Math.max(0, Number(st.terdaftarRegCount) || 0);
    document.getElementById("donutRegVal").textContent = `${regCount} Orang`;
    document.getElementById("donutMateriVal").textContent = `${Math.max(0, Number(st.materiCount) || 0)} File`;
    document.getElementById("donutWinnerVal").textContent = `${Math.max(0, Number(st.winnerCount) || 0)} Orang`;
    document.getElementById("kpiMateriCount").textContent = `${Math.max(0, Number(st.materiCount) || 0)} Dokumen`;
    document.getElementById("kpiQaCount").textContent = `${Math.max(0, Number(st.qaCount) || 0)} Aspirasi`;
  }

  if (shouldFetchGallery && galRes && galRes.status === "fulfilled") {
    slides = [];
    galRes.value.forEach((d) => slides.push({ id: d.id, ...d.data() }));
    slides.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    galleryLoadedInSession = true;
    renderGallerySlides();
  }
}

function updateRegLockIndicators() {
  const sideIcon = document.getElementById("sideRegIcon");
  const sideLabel = document.getElementById("sideRegLabel");
  const cardStatus = document.getElementById("regCardStatusLabel");
  const cardSub = document.getElementById("regCardSubLabel");
  const cardBtn = document.getElementById("btnCardRegAction");
  const regBadge = document.getElementById("regStatusBadge");

  if (regOpen) {
    sideIcon.textContent = "📝";
    sideLabel.textContent = "Pendaftaran RAT";
    cardStatus.textContent = "Pendaftaran RAT Dibuka";
    cardSub.textContent = "Daftar Hadir / Perwakilan Kuasa";
    cardBtn.innerHTML = "&#128221; Isi Pendaftaran RAT";
    cardBtn.className = "btn-gold-cta";
    regBadge.textContent = "Sesi Pendaftaran Dibuka";
    regBadge.className = "badge badge-success";
  } else {
    sideIcon.textContent = "🔒";
    sideLabel.textContent = "Pendaftaran (Tutup)";
    cardStatus.textContent = "🔒 Pendaftaran RAT Ditutup";
    cardSub.textContent = "Sesi pendaftaran dikunci oleh panitia";
    cardBtn.innerHTML = "&#128274; Sesi Pendaftaran Ditutup";
    cardBtn.className = "btn btn-secondary w-100";
    regBadge.textContent = "🔒 Sesi Pendaftaran Ditutup";
    regBadge.className = "badge badge-warning";
  }
  document.getElementById("regClosedAlert")?.classList.toggle("hidden", regOpen);
  renderRegistrasiByAuthState();
}

// ==================== 2. PENDAFTARAN RAT ====================
async function loadRegConfig() {
  const snap = await getDoc(doc(db, "config", "rat"));
  regOpen = !(snap.exists() && snap.data().regOpen === false);
  updateRegLockIndicators();
}

function showRegMessage(msg, isError = false) {
  const el = document.getElementById("regMessage");
  el.textContent = msg;
  el.className = isError ? "text-danger mt-1" : "text-success mt-1";
}

async function renderRegistrasiByAuthState() {
  const gateBox = document.getElementById("regLoginGateBox");
  const verifyBox = document.getElementById("verifyBox");
  const summaryCard = document.getElementById("mySummaryCard");
  if (!gateBox || !verifyBox) return;

  if (!regOpen) {
    gateBox.classList.add("hidden");
    verifyBox.classList.add("hidden");
    summaryCard?.classList.add("hidden");
    return;
  }

  const loggedMem = getLoggedMember();
  if (!loggedMem) {
    gateBox.classList.remove("hidden");
    verifyBox.classList.add("hidden");
    summaryCard?.classList.add("hidden");
    return;
  }

  gateBox.classList.add("hidden");
  await loadLoggedMemberRegistration(loggedMem.nik);
}

async function loadLoggedMemberRegistration(nik) {
  const snap = await getDoc(doc(db, "members", nik));
  document.getElementById("verifyBox").classList.remove("hidden");
  document.getElementById("regMessage").textContent = "";
  document.getElementById("hadirSelectionBox").classList.add("hidden");
  document.getElementById("proxySelectionBox").classList.add("hidden");
  document.getElementById("selectedWakilBox").classList.add("hidden");
  document.getElementById("hasilCariWakil").innerHTML = "";
  document.getElementById("verOverLimitAlert").classList.add("hidden");
  selectedWakil = null;

  if (!snap.exists()) {
    verifiedMember = null;
    document.getElementById("verNama").textContent = "TIDAK DITEMUKAN";
    document.getElementById("actionButtonsGroup").classList.add("hidden");
    showRegMessage("Data anggota tidak ditemukan dalam database aktif.", true);
    return;
  }

  verifiedMember = snap.data();
  const status = verifiedMember.status || "";
  const heldProxies = Object.values(verifiedMember.mewakiliList || {}).filter(Boolean);

  document.getElementById("verNik").textContent = verifiedMember.nik;
  document.getElementById("verNama").textContent = verifiedMember.nama;
  document.getElementById("verDivisi").textContent = verifiedMember.divisi || "-";

  const statusBadge = document.getElementById("verStatusBadge");
  const detailRow = document.getElementById("verDetailRow");
  const detailText = document.getElementById("verDetailText");

  if (heldProxies.length > 10) {
    const overAlert = document.getElementById("verOverLimitAlert");
    overAlert.classList.remove("hidden");
    overAlert.innerHTML = `⚠️ <strong>OVER LIMIT KUASA:</strong> Anda mewakili <strong>${heldProxies.length} orang</strong> (&gt;10). Harap lapor panitia.`;
  }

  if (status === "hadir") {
    statusBadge.textContent = "✓ Sudah Daftar HADIR RAT";
    statusBadge.className = "badge badge-success";
    detailRow.classList.remove("hidden");
    detailText.innerHTML = `Terdaftar hadir sendiri &bull; No. HP: <strong>${escapeHtml(verifiedMember.noHp || "-")}</strong> &bull; CDT: <strong>${escapeHtml(verifiedMember.isCdt || "-")}</strong>`;
    document.getElementById("actionButtonsGroup").classList.add("hidden");
    renderMySummary(verifiedMember, heldProxies);
    showRegMessage("Pendaftaran RAT Anda sudah tercatat.");
    return;
  }

  if (status === "mewakilkan") {
    statusBadge.textContent = "🤝 Sudah Tercatat DIWAKILKAN";
    statusBadge.className = "badge badge-gold";
    detailRow.classList.remove("hidden");
    const w = verifiedMember.diwakiliOleh || {};
    detailText.innerHTML = `Tidak hadir &bull; Diwakili oleh <strong>${escapeHtml(w.nama || "-")} (${escapeHtml(w.nik || "-")})</strong>`;
    document.getElementById("actionButtonsGroup").classList.add("hidden");
    renderMySummary(verifiedMember, heldProxies);
    showRegMessage("Status perwakilan Anda sudah tercatat.");
    return;
  }

  statusBadge.textContent = "Belum Mendaftar RAT";
  statusBadge.className = "badge badge-primary";
  detailRow.classList.add("hidden");
  document.getElementById("actionButtonsGroup").classList.remove("hidden");
}

document.getElementById("btnPilihHadir")?.addEventListener("click", () => {
  if (!verifiedMember) return;
  document.getElementById("proxySelectionBox").classList.add("hidden");
  document.getElementById("hadirSelectionBox").classList.remove("hidden");
  document.getElementById("inputHadirNoHp").value = verifiedMember.noHp || "";
  document.getElementById("selectHadirCdt").value = verifiedMember.isCdt || "";
  const chkHadir = document.getElementById("chkPernyataanHadir");
  if (chkHadir) chkHadir.checked = false;
  document.getElementById("inputHadirNoHp").focus();
});

document.getElementById("btnBatalHadir")?.addEventListener("click", () => {
  document.getElementById("hadirSelectionBox").classList.add("hidden");
});

document.getElementById("btnConfirmHadir")?.addEventListener("click", async () => {
  if (!verifiedMember || !verifiedMember.nik) return;
  const mNik = verifiedMember.nik;
  const cleanNoHp = document.getElementById("inputHadirNoHp").value.trim().replace(/[\s\-()]/g, "");
  const isCdt = document.getElementById("selectHadirCdt").value;
  const chkHadir = document.getElementById("chkPernyataanHadir");

  if (!cleanNoHp || !/^\+?\d{9,15}$/.test(cleanNoHp)) {
    return showRegMessage("Masukkan Nomor HP / WhatsApp yang valid (9–15 digit).", true);
  }
  if (!isCdt) return showRegMessage("Pilih status CDT terlebih dahulu.", true);
  if (!chkHadir?.checked) {
    return showRegMessage("Centang pernyataan kesediaan mengikuti rangkaian acara RAT sampai selesai terlebih dahulu.", true);
  }

  const btn = document.getElementById("btnConfirmHadir");
  btn.disabled = true;

  try {
    const wasRegistered = verifiedMember.status === "hadir" || verifiedMember.status === "mewakilkan";
    const waktuDaftar = formatWaktuSekarang(false);
    await updateDoc(doc(db, "members", mNik), {
      status: "hadir",
      noHp: cleanNoHp,
      isCdt,
      waktuDaftar,
      pernyataanHadirAccepted: true,
      waktuPernyataan: new Date().toISOString()
    });
    if (!wasRegistered) {
      await adjustStatsSummary({ terdaftarRegCount: increment(1) });
    }
    invalidateAdminMembersCache();
    await loadLoggedMemberRegistration(mNik);
    showRegMessage("✓ Pendaftaran RAT berhasil disimpan!");
  } catch (err) {
    showRegMessage("Gagal menyimpan: " + err.message, true);
  } finally {
    btn.disabled = false;
  }
});

document.getElementById("btnPilihTidakHadir")?.addEventListener("click", () => {
  if (!verifiedMember) return;
  document.getElementById("hadirSelectionBox").classList.add("hidden");
  document.getElementById("proxySelectionBox").classList.remove("hidden");
  document.getElementById("inputCariWakil").focus();
  getMembersIndexCache().catch((err) => {
    console.error("[WAKIL CACHE] Gagal pre-load cache saat buka form wakil:", err);
  });
});

document.getElementById("btnCariWakil")?.addEventListener("click", cariWakilAction);
document.getElementById("inputCariWakil")?.addEventListener("keypress", (e) => {
  if (e.key === "Enter") { e.preventDefault(); cariWakilAction(); }
});

async function cariWakilAction() {
  const raw = document.getElementById("inputCariWakil").value.trim();
  const resBox = document.getElementById("hasilCariWakil");
  const keyword = raw.toLowerCase();

  if (keyword.length < 2) {
    resBox.innerHTML = `<p class="small text-danger">Ketik minimal 2 huruf Nama atau 2 digit NIK.</p>`;
    return;
  }

  if (isStrictNik6(raw)) {
    resBox.innerHTML = `<p class="small muted">Mencari NIK ${escapeHtml(raw)}...</p>`;
    const snap = await getDoc(doc(db, "members", raw));
    if (!snap.exists()) {
      resBox.innerHTML = `<p class="small text-danger">Anggota dengan NIK ${escapeHtml(raw)} tidak ditemukan.</p>`;
      return;
    }
    const m = snap.data();
    if (verifiedMember && m.nik === verifiedMember.nik) {
      resBox.innerHTML = `<p class="small text-danger">Tidak dapat mewakili diri sendiri.</p>`;
      return;
    }
    resBox.innerHTML = "";
    tampilkanWakilTerpilih(m);
    return;
  }

  const btnCari = document.getElementById("btnCariWakil");
  if (btnCari) btnCari.disabled = true;
  resBox.innerHTML = `<p class="small muted">Mencari "${escapeHtml(raw)}"...</p>`;

  try {
    const list = await getMembersIndexCache();
    if (!list.length) {
      console.warn(`[WAKIL CACHE] Pencarian "${raw}" dibatalkan: cache kosong/gagal dibaca.`);
      resBox.innerHTML = `<p class="small text-danger">Gagal membaca cache indeks wakil. Rekomendasi wakil tidak ditampilkan; silakan masukkan NIK 6 digit.</p>`;
      return;
    }

    const matches = list.filter((m) => {
      if (verifiedMember && m.nik === verifiedMember.nik) return false;
      return String(m.nik || "").toLowerCase().includes(keyword) ||
             String(m.nama || "").toLowerCase().includes(keyword);
    });

    if (!matches.length) {
      resBox.innerHTML = `<p class="small text-danger">Tidak ditemukan anggota dengan nama/NIK "${escapeHtml(raw)}".</p>`;
      return;
    }

    if (matches.length === 1) {
      resBox.innerHTML = "";
      await pilihWakilDariHasil(matches[0].nik);
      return;
    }

    resBox.innerHTML = `
      <div style="max-height:220px; overflow-y:auto; border:1px solid #cbd5e1; border-radius:8px; background:#fff; margin-top:6px;">
        ${matches.slice(0, 15).map((m) => `
          <div style="display:flex; justify-content:space-between; align-items:center; padding:8px 12px; border-bottom:1px solid #f1f5f9;">
            <div>
              <strong>${escapeHtml(m.nama)}</strong>
              <div class="small muted">NIK: ${escapeHtml(m.nik)} &bull; ${escapeHtml(m.divisi || "-")}</div>
            </div>
            <button type="button" class="btn btn-sm btn-primary" onclick="pilihWakilDariHasil('${escapeHtml(m.nik)}')">Pilih</button>
          </div>
        `).join("")}
      </div>
    `;
  } catch (err) {
    console.error("[WAKIL CACHE] Error saat mencari wakil:", err);
    resBox.innerHTML = `<p class="small text-danger">Gagal membaca cache indeks wakil. Rekomendasi wakil tidak ditampilkan; silakan masukkan NIK 6 digit.</p>`;
  } finally {
    if (btnCari) btnCari.disabled = false;
  }
}

window.pilihWakilDariHasil = async (nik) => {
  const resBox = document.getElementById("hasilCariWakil");
  resBox.innerHTML = `<p class="small muted">Memuat status kuasa...</p>`;
  const snap = await getDoc(doc(db, "members", nik));
  resBox.innerHTML = "";
  if (!snap.exists()) {
    resBox.innerHTML = `<p class="small text-danger">Data anggota tidak ditemukan.</p>`;
    return;
  }
  tampilkanWakilTerpilih(snap.data());
};

function tampilkanWakilTerpilih(m) {
  const countHeld = Object.values(m.mewakiliList || {}).filter(Boolean).length;
  selectedWakil = m;

  document.getElementById("selectedWakilBox").classList.remove("hidden");
  document.getElementById("selWakilNama").textContent = m.nama;
  document.getElementById("selWakilNik").textContent = m.nik;
  document.getElementById("selWakilDivisi").textContent = m.divisi || "-";
  document.getElementById("selWakilKuota").textContent = `${countHeld + 1}/10 orang`;

  const lblKuasa = document.getElementById("lblPernyataanKuasa");
  if (lblKuasa) {
    lblKuasa.textContent = `Saya memberikan kuasa kepada '${m.nama}' untuk mewakili saya.`;
  }
  const chkKuasa = document.getElementById("chkPernyataanKuasa");
  if (chkKuasa) chkKuasa.checked = false;

  const overWarnEl = document.getElementById("selWakilOverLimitWarn");
  if (countHeld + 1 > 10) {
    overWarnEl.classList.remove("hidden");
    overWarnEl.textContent = `⚠️ Wakil ini akan memegang ${countHeld + 1} kuasa (>10).`;
  } else {
    overWarnEl.classList.add("hidden");
  }
}

document.getElementById("btnBatalWakil")?.addEventListener("click", () => {
  selectedWakil = null;
  document.getElementById("selectedWakilBox").classList.add("hidden");
  document.getElementById("inputCariWakil").value = "";
  document.getElementById("inputCariWakil").focus();
});

document.getElementById("btnConfirmTidakHadir")?.addEventListener("click", async () => {
  if (!verifiedMember || !verifiedMember.nik) {
    return showRegMessage("Sesi data anggota Anda tidak terbaca. Silakan segarkan (refresh) halaman.", true);
  }
  if (!selectedWakil || !selectedWakil.nik) {
    return alert("Pilih wakil terlebih dahulu.");
  }

  const mNik = verifiedMember.nik;
  const mNama = verifiedMember.nama || "-";
  const mDivisi = verifiedMember.divisi || "-";
  const wNik = selectedWakil.nik;
  const wNama = selectedWakil.nama || "-";
  const wDivisi = selectedWakil.divisi || "-";
  const chkKuasa = document.getElementById("chkPernyataanKuasa");

  if (!chkKuasa?.checked) {
    return showRegMessage(`Centang pernyataan pemberian kuasa kepada '${wNama}' terlebih dahulu.`, true);
  }

  const btn = document.getElementById("btnConfirmTidakHadir");
  btn.disabled = true;

  try {
    const wasRegistered = verifiedMember.status === "hadir" || verifiedMember.status === "mewakilkan";
    const waktuDaftar = formatWaktuSekarang(false);

    await updateDoc(doc(db, "members", mNik), {
      status: "mewakilkan",
      waktuDaftar,
      diwakiliOleh: { nik: wNik, nama: wNama, divisi: wDivisi },
      pernyataanKuasaAccepted: true,
      waktuPernyataan: new Date().toISOString()
    });

    await setDoc(
      doc(db, "members", wNik),
      {
        mewakiliList: {
          [mNik]: {
            nik: mNik,
            nama: mNama,
            divisi: mDivisi,
            waktu: waktuDaftar
          }
        }
      },
      { merge: true }
    );

    if (!wasRegistered) {
      await adjustStatsSummary({ terdaftarRegCount: increment(1) });
    }
    invalidateAdminMembersCache();

    await loadLoggedMemberRegistration(mNik);
    showRegMessage(`✓ Berhasil! Kehadiran Anda diwakilkan kepada ${wNama}.`);
  } catch (err) {
    showRegMessage("Gagal menyimpan: " + err.message, true);
  } finally {
    btn.disabled = false;
  }
});

function renderMySummary(m, heldProxies = []) {
  const card = document.getElementById("mySummaryCard");
  card.classList.remove("hidden");
  document.getElementById("mySummaryNama").textContent = `${m.nama} (${m.nik})`;
  const badge = document.getElementById("mySummaryBadge");
  const info = document.getElementById("mySummaryInfo");

  if (m.status === "hadir") {
    badge.textContent = "✓ Terdaftar Hadir RAT";
    badge.className = "badge badge-success";
    info.textContent = `Divisi: ${m.divisi || "-"} • No. HP: ${m.noHp || "-"} • Wajib scan ID Card saat hari-H.`;
  } else if (m.status === "mewakilkan") {
    badge.textContent = "🤝 Diwakilkan";
    badge.className = "badge badge-gold";
    info.textContent = `Diwakili oleh: ${m.diwakiliOleh?.nama || "-"} (${m.diwakiliOleh?.nik || "-"})`;
  }

  const proxyBox = document.getElementById("myProxyListBox");
  if (heldProxies.length > 0 && m.status !== "mewakilkan") {
    proxyBox.classList.remove("hidden");
    document.getElementById("myProxyCount").textContent = heldProxies.length;
    document.getElementById("myProxyUl").innerHTML = heldProxies.map((p) =>
      `<li><strong>${escapeHtml(p.nama)}</strong> (${escapeHtml(p.nik)} - ${escapeHtml(p.divisi || "-")})</li>`
    ).join("");
  } else {
    proxyBox.classList.add("hidden");
  }
}

// ==================== 3. MATERI RAT (DROPDOWN SAJA) ====================
const CATEGORY_ORDER = ["Tata Tertib RAT", "LPJ Pengurus", "Laporan Pengawas", "RK & RAPB", "Dokumen Lainnya"];

window.loadMaterialsData = async () => {
  const snap = await getDocs(collection(db, "materials"));
  allMaterials = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  allMaterials.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  document.getElementById("kpiMateriCount").textContent = `${allMaterials.length} Dokumen`;
  document.getElementById("donutMateriVal").textContent = `${allMaterials.length} File`;
  renderMaterials();
  renderMaterialsAdminTable();
};

function renderMaterials() {
  const container = document.getElementById("materiGroupedContainer");
  if (!allMaterials.length) {
    container.innerHTML = `<p class="muted">Belum ada dokumen atau materi RAT.</p>`;
    return;
  }

  const catsToShow = selectedCategory === "ALL" ? CATEGORY_ORDER : [selectedCategory];
  let html = "";

  catsToShow.forEach((cat) => {
    const items = allMaterials.filter((m) => {
      const mCat = (m.kategori || "Dokumen Lainnya").trim();
      if (cat === "Dokumen Lainnya") return !["Tata Tertib RAT", "LPJ Pengurus", "Laporan Pengawas", "RK & RAPB"].includes(mCat);
      return mCat === cat;
    });
    if (items.length > 0) {
      const isTatib = cat === "Tata Tertib RAT";
      html += `
        <div style="margin-bottom:22px;">
          <h4 style="color:#14532d; margin-bottom:10px; font-weight:800;">${isTatib ? "📜 " : ""}${cat} (${items.length})</h4>
          <div class="materi-grid">
            ${items.map((item) => `
              <div class="materi-item" style="${isTatib ? "border-left:4px solid #f59e0b; background:#fffbeb;" : ""}">
                <div>
                  <span class="badge ${isTatib ? "badge-gold" : "badge-primary"}">${escapeHtml(item.kategori || "Dokumen Lainnya")}</span>
                  <h4 class="mt-1">${escapeHtml(item.judul)}</h4>
                  <p class="small muted mt-1">${escapeHtml(item.deskripsi || "")}</p>
                </div>
                <a href="${escapeHtml(item.url || "#")}" target="_blank" rel="noopener" class="btn btn-primary btn-sm">📄 Buka / Unduh Dokumen</a>
              </div>
            `).join("")}
          </div>
        </div>
      `;
    }
  });
  container.innerHTML = html || `<p class="muted">Belum ada dokumen pada kategori ini.</p>`;
}

function applyMateriCategoryFilter(cat) {
  selectedCategory = cat || "ALL";
  const mobileSelect = document.getElementById("materiMobileSelect");
  if (mobileSelect && mobileSelect.value !== selectedCategory) {
    mobileSelect.value = selectedCategory;
  }
  renderMaterials();
}

document.getElementById("materiMobileSelect")?.addEventListener("change", (e) => {
  applyMateriCategoryFilter(e.target.value);
});

window.pilihMateriMobile = (val) => {
  applyMateriCategoryFilter(val);
};

// ==================== 4. TANYA & JAWAB ====================
window.loadQaData = async () => {
  const snap = await getDocs(collection(db, "qa"));
  allQaItems = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  allQaItems.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  document.getElementById("kpiQaCount").textContent = `${allQaItems.length} Aspirasi`;
  renderQaList();
};

document.getElementById("formQa")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("btnSubmitQa");
  const nama = document.getElementById("qaNama").value.trim();
  const nik = document.getElementById("qaNik").value.trim().toUpperCase();
  const pertanyaan = document.getElementById("qaText").value.trim();
  if (!nama || !nik || !pertanyaan) return;

  btn.disabled = true;
  try {
    await addDoc(collection(db, "qa"), {
      nama,
      nik,
      pertanyaan,
      jawaban: "",
      waktu: formatWaktuSekarang(false),
      createdAt: Date.now()
    });
    await setDoc(doc(db, "stats", "summary"), { qaCount: increment(1) }, { merge: true });
    document.getElementById("qaText").value = "";
    const fb = document.getElementById("qaFeedback");
    fb.textContent = "✓ Pertanyaan Anda berhasil dikirim.";
    fb.className = "text-success mt-1";
    await loadQaData();
  } catch (err) {
    alert("Gagal mengirim pertanyaan: " + err.message);
  } finally {
    btn.disabled = false;
  }
});

function renderQaList() {
  const container = document.getElementById("qaListContainer");
  if (!container) return;
  if (!allQaItems.length) {
    container.innerHTML = `<p class="muted mt-1">Belum ada pertanyaan yang masuk.</p>`;
    return;
  }
  container.innerHTML = allQaItems.map((q) => {
    const displayNama = isAdminUser ? escapeHtml(q.nama) : escapeHtml(maskText(q.nama, 2));
    const displayNik = isAdminUser ? escapeHtml(q.nik) : escapeHtml(maskText(q.nik, 2));
    const hasAnswer = Boolean(q.jawaban && q.jawaban.trim());

    return `
      <div class="qa-item">
        <div class="flex-between">
          <div>
            <strong>${displayNama}</strong>
            <span class="small muted"> (NIK: ${displayNik}) &bull; ${escapeHtml(q.waktu || "")}</span>
          </div>
          <span class="badge ${hasAnswer ? "badge-success" : "badge-warning"}">${hasAnswer ? "✓ Sudah Dijawab" : "Menunggu Jawaban"}</span>
        </div>
        <p class="mt-1" style="font-size:0.96rem;">${escapeHtml(q.pertanyaan)}</p>
        ${hasAnswer ? `<div class="qa-answer"><strong>Jawaban Pengurus:</strong><br/><span>${escapeHtml(q.jawaban)}</span></div>` : ""}
        ${isAdminUser ? `
          <div style="margin-top:12px; padding-top:10px; border-top:1px dashed #cbd5e1;">
            <div class="input-row mt-1">
              <input type="text" id="ansInput_${q.id}" class="form-control" value="${escapeHtml(q.jawaban || "")}" placeholder="Ketik jawaban pengurus..." />
              <button type="button" class="btn btn-success btn-sm" onclick="saveQaAnswer('${q.id}')">Simpan</button>
              <button type="button" class="btn btn-danger btn-sm" onclick="deleteQaItem('${q.id}')">Hapus</button>
            </div>
          </div>
        ` : ""}
      </div>
    `;
  }).join("");
}

window.saveQaAnswer = async (id) => {
  const input = document.getElementById(`ansInput_${id}`);
  if (!input) return;
  await updateDoc(doc(db, "qa", id), { jawaban: input.value.trim() });
  alert("✓ Jawaban disimpan!");
  await loadQaData();
};

window.deleteQaItem = async (id) => {
  if (!confirm("Hapus pertanyaan ini?")) return;
  await deleteDoc(doc(db, "qa", id));
  await setDoc(doc(db, "stats", "summary"), { qaCount: increment(-1) }, { merge: true });
  await loadQaData();
};

// ==================== 5. DOORPRIZE ====================
let localRollTimer = null;

function applyLiveDoorprizeState(st) {
  if (!st) return;
  document.getElementById("liveBatchBadge").textContent = st.batch || "STANDBY";
  document.getElementById("livePrizeName").textContent = st.hadiah || "Doorprize RAT Koperasi Konsumen Usaha Bersama SAI";

  const imgEl = document.getElementById("livePrizeImg");
  if (st.gambar) {
    imgEl.src = st.gambar;
    imgEl.classList.remove("hidden");
  } else {
    imgEl.classList.add("hidden");
  }

  if (localRollTimer) {
    clearInterval(localRollTimer);
    localRollTimer = null;
  }

  const singleStage = document.getElementById("liveSingleStage");
  const batchGrid = document.getElementById("liveBatchWinnersList");

  if (st.status === "rolling") {
    singleStage.classList.remove("hidden");
    batchGrid.classList.add("hidden");
    localRollTimer = setInterval(() => {
      document.getElementById("liveRollNik").textContent = Math.floor(100000 + Math.random() * 900000);
      document.getElementById("liveRollNama").textContent = `MENGACAK ${st.totalBatchQty || ""} PEMENANG...`;
      document.getElementById("liveRollDivisi").textContent = "Harap tunggu sebentar...";
    }, 90);
  } else if (st.status === "batch_winners" && Array.isArray(st.winners) && st.winners.length > 0) {
    singleStage.classList.add("hidden");
    batchGrid.classList.remove("hidden");
    batchGrid.innerHTML = st.winners.map((w, i) => `
      <div class="batch-winner-card">
        <div class="flex-between">
          <span class="badge badge-primary">#${i + 1} &bull; ${escapeHtml(w.nik)}</span>
          <span class="small fw-bold" style="color:#92400e;">${escapeHtml(w.hadiah)}</span>
        </div>
        <div class="fw-bold mt-1" style="font-size:1rem;">${escapeHtml(w.nama)}</div>
        <div class="small muted">${escapeHtml(w.divisi || "-")}</div>
      </div>
    `).join("");
  } else {
    singleStage.classList.remove("hidden");
    batchGrid.classList.add("hidden");
    document.getElementById("liveRollNik").textContent = st.nik || "------";
    document.getElementById("liveRollNama").textContent = st.nama || "SEDANG MENUNGGU UNDIAN";
    document.getElementById("liveRollDivisi").textContent = st.divisi || "Harap tunggu panitia memulai sesi pengundian";
  }
}

async function initDoorprizeView() {
  loadPublicWinners();

  if (isAdminUser) {
    loadDoorprizeAdmin();
    if (doorprizeListenerUnsub) return;
    doorprizeListenerUnsub = onSnapshot(doc(db, "doorprize", "liveState"), (snap) => {
      if (snap.exists()) applyLiveDoorprizeState(snap.data());
    });
  } else {
    if (doorprizeListenerUnsub) {
      doorprizeListenerUnsub();
      doorprizeListenerUnsub = null;
    }
    try {
      const snap = await getDoc(doc(db, "doorprize", "liveState"));
      if (snap.exists()) {
        applyLiveDoorprizeState(snap.data());
      } else {
        document.getElementById("liveRollDivisi").textContent =
          "Saksikan pengundian di layar panggung, lalu tekan Refresh untuk melihat hasil terbaru.";
      }
    } catch (err) {
      console.warn("Gagal memuat status doorprize:", err);
    }
  }
}

function startWinnersRefreshCooldown(btn) {
  if (!btn) return;
  let remaining = WINNERS_REFRESH_COOLDOWN_SEC;
  btn.disabled = true;
  btn.textContent = `⏳ Tunggu ${remaining}d...`;

  if (winnersCooldownTimer) clearInterval(winnersCooldownTimer);
  winnersCooldownTimer = setInterval(() => {
    remaining--;
    if (remaining <= 0) {
      clearInterval(winnersCooldownTimer);
      winnersCooldownTimer = null;
      btn.disabled = false;
      btn.textContent = "🔄 Cek Pemenang Terbaru";
    } else {
      btn.textContent = `⏳ Tunggu ${remaining}d...`;
    }
  }, 1000);
}

document.getElementById("btnRefreshWinnersParticipant")?.addEventListener("click", async () => {
  const btn = document.getElementById("btnRefreshWinnersParticipant");
  if (btn?.disabled) return;

  if (isAdminUser) {
    await initDoorprizeView();
    return;
  }

  startWinnersRefreshCooldown(btn);
  await initDoorprizeView();
});

window.loadPublicWinners = async () => {
  const snap = await getDocs(collection(db, "doorprize_winners"));
  winnersList = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  renderDoorprizeWinnersTable();
};

function renderDoorprizeWinnersTable(strictAlert = false) {
  const tbody = document.getElementById("publicWinnersBody");
  if (!tbody) return;
  const search = parseStrictNikSearch("searchWinnersDoorprize", strictAlert);

  const filtered = winnersList.filter((w) => {
    if (!search.ok) return false;
    return !search.nik || String(w.nik || "").trim() === search.nik;
  });

  const claimedCount = winnersList.filter((w) => w.claimed).length;
  const badge = document.getElementById("claimedProgressBadge");
  if (badge) badge.textContent = `${claimedCount} / ${winnersList.length} Sudah Diambil`;

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="${isAdminUser ? 8 : 7}" class="text-center muted">${search.ok ? "Belum ada pemenang doorprize." : "Masukkan NIK 6 digit untuk mencari pemenang."}</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map((w, idx) => `
    <tr class="${w.claimed ? "row-claimed" : ""}">
      <td>${idx + 1}</td>
      <td><strong>${escapeHtml(w.nik)}</strong></td>
      <td>${escapeHtml(w.nama)}</td>
      <td>${escapeHtml(w.divisi || "-")}</td>
      <td><span class="badge ${w.batch === "BATCH TAMBAHAN" ? "badge-gold" : "badge-primary"}">${escapeHtml(w.batch || "")}</span> <strong>${escapeHtml(w.hadiah)}</strong></td>
      <td>${w.gambar ? `<img src="${escapeHtml(w.gambar)}" class="winner-thumb" alt="Hadiah" />` : "-"}</td>
      <td>${w.claimed ? `<span class="badge badge-success">✅ Sudah Diambil</span>` : `<span class="badge badge-warning">⏳ Menunggu Ambil</span>`}</td>
      ${isAdminUser ? `
        <td>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            ${!w.claimed
              ? `<button type="button" class="btn btn-sm btn-success" onclick="markWinnerClaimed('${w.id}')">✅ Verifikasi</button>`
              : `<button type="button" class="btn btn-sm btn-outline" onclick="unclaimWinner('${w.id}')">Batal</button>`}
            <button type="button" class="btn btn-sm btn-danger" onclick="forfeitWinnerById('${w.id}')">Gugurkan</button>
          </div>
        </td>` : ""}
    </tr>
  `).join("");
}

document.getElementById("searchWinnersDoorprize")?.addEventListener("input", () => renderDoorprizeWinnersTable(false));
document.getElementById("searchWinnersDoorprize")?.addEventListener("change", () => renderDoorprizeWinnersTable(true));

window.markWinnerClaimed = async (id) => {
  const claimedTime = formatWaktuSekarang(true);
  await updateDoc(doc(db, "doorprize_winners", id), { claimed: true, claimedTime });
  const w = winnersList.find((item) => item.id === id);
  if (w) {
    w.claimed = true;
    w.claimedTime = claimedTime;
  }
  renderDoorprizeWinnersTable(false);
};

window.unclaimWinner = async (id) => {
  await updateDoc(doc(db, "doorprize_winners", id), { claimed: false, claimedTime: "" });
  const w = winnersList.find((item) => item.id === id);
  if (w) {
    w.claimed = false;
    w.claimedTime = "";
  }
  renderDoorprizeWinnersTable(false);
};

window.forfeitWinnerById = async (id) => {
  const target = winnersList.find((w) => w.id === id);
  if (!target) return;
  if (!confirm(`Gugurkan pemenang ${target.nama} (${target.hadiah})?\nHadiah akan otomatis masuk ke "BATCH TAMBAHAN".`)) return;

  const EXTRA_BATCH_NAME = "BATCH TAMBAHAN";
  const ops = [
    { type: "delete", ref: doc(db, "doorprize_winners", id) },
    { type: "set", ref: doc(db, "stats", "summary"), data: { winnerCount: increment(-1) }, options: { merge: true } }
  ];

  const existingExtra = prizesList.find(
    (p) => (p.batch || "").trim() === EXTRA_BATCH_NAME &&
           (p.hadiah || "").trim().toLowerCase() === (target.hadiah || "").trim().toLowerCase()
  );

  if (existingExtra) {
    ops.push({ type: "update", ref: doc(db, "doorprize_prizes", existingExtra.id), data: { qty: increment(1) } });
  } else {
    ops.push({
      type: "set",
      ref: doc(collection(db, "doorprize_prizes")),
      data: { batch: EXTRA_BATCH_NAME, hadiah: target.hadiah, qty: 1, won: 0, gambar: target.gambar || "" }
    });
  }

  await commitInChunks(ops);
  await loadDoorprizeAdmin(EXTRA_BATCH_NAME);
};

async function processClaimScan() {
  const input = document.getElementById("inputScanClaimNik");
  const alertEl = document.getElementById("scanClaimAlert");
  const raw = (input.value || "").trim();
  if (!isStrictNik6(raw)) {
    alertEl.innerHTML = `<div class="alert-danger-note">❌ Masukkan NIK 6 digit angka.</div>`;
    return;
  }
  const nik = raw;
  input.value = "";
  input.focus();

  const found = winnersList.find((w) => String(w.nik || "").trim() === nik);
  if (!found) {
    alertEl.innerHTML = `<div class="alert-danger-note">❌ NIK ${escapeHtml(nik)} tidak terdaftar sebagai pemenang doorprize.</div>`;
    return;
  }
  if (found.claimed) {
    alertEl.innerHTML = `<div style="background:#fef3c7; border:1px solid #f59e0b; padding:12px; border-radius:10px;">⚠️ Hadiah <strong>${escapeHtml(found.hadiah)}</strong> untuk <strong>${escapeHtml(found.nama)}</strong> sudah diambil (${escapeHtml(found.claimedTime || "-")}).</div>`;
    return;
  }
  await window.markWinnerClaimed(found.id);
  alertEl.innerHTML = `<div style="background:#dcfce7; border:2px solid #16a34a; padding:12px; border-radius:10px;">✅ Hadiah <strong>${escapeHtml(found.hadiah)}</strong> diserahkan kepada <strong>${escapeHtml(found.nama)} (${escapeHtml(nik)})</strong>.</div>`;
}
document.getElementById("btnVerifyClaimScan")?.addEventListener("click", processClaimScan);
document.getElementById("inputScanClaimNik")?.addEventListener("keypress", (e) => {
  if (e.key === "Enter") { e.preventDefault(); processClaimScan(); }
});

document.getElementById("btnStandbyDraw")?.addEventListener("click", async () => {
  if (!isAdminUser) return;
  await setDoc(doc(db, "doorprize", "liveState"), {
    status: "standby",
    batch: "STANDBY",
    hadiah: "Doorprize RAT Koperasi Konsumen Usaha Bersama SAI",
    gambar: "",
    nik: "------",
    nama: "SEDANG MENUNGGU UNDIAN",
    divisi: "Harap tunggu panitia memulai sesi pengundian berikutnya",
    winners: []
  });
});

document.getElementById("btnResetBatchDoorprize")?.addEventListener("click", async () => {
  const val = document.getElementById("selectResetBatch")?.value;
  if (!val || val === "none") return alert("Pilih batch yang akan direset terlebih dahulu.");
  if (!confirm(val === "ALL" ? "Reset SEMUA pemenang doorprize & hapus BATCH TAMBAHAN?" : `Reset semua pemenang pada ${val}?`)) return;
  if (!(await verifyAdminPassword(val === "ALL" ? "mereset SEMUA data doorprize" : `mereset ${val}`))) return;

  const EXTRA_BATCH_NAME = "BATCH TAMBAHAN";
  const ops = [];

  if (val === "ALL") {
    winnersList.forEach((w) => ops.push({ type: "delete", ref: doc(db, "doorprize_winners", w.id) }));
    prizesList.forEach((p) => {
      if ((p.batch || "").trim() === EXTRA_BATCH_NAME) {
        ops.push({ type: "delete", ref: doc(db, "doorprize_prizes", p.id) });
      } else {
        ops.push({ type: "update", ref: doc(db, "doorprize_prizes", p.id), data: { won: 0 } });
      }
    });
    ops.push({ type: "set", ref: doc(db, "stats", "summary"), data: { winnerCount: 0 }, options: { merge: true } });
  } else {
    const toDelete = winnersList.filter((w) => (w.batch || "").trim() === val);
    toDelete.forEach((w) => ops.push({ type: "delete", ref: doc(db, "doorprize_winners", w.id) }));
    prizesList.filter((p) => (p.batch || "").trim() === val).forEach((p) => {
      ops.push({ type: "update", ref: doc(db, "doorprize_prizes", p.id), data: { won: 0 } });
    });
    ops.push({ type: "set", ref: doc(db, "stats", "summary"), data: { winnerCount: increment(-toDelete.length) }, options: { merge: true } });
  }

  await commitInChunks(ops);
  await loadDoorprizeAdmin();
  alert("✓ Reset doorprize selesai.");
});

// ==================== 6. PRESENSI & BINGKISAN (ADMIN ONLY) ====================
function analyzeProxyChains(membersMap) {
  const finalHolderOf = {};
  const proxiesHeldBy = {};
  Object.values(membersMap).forEach((m) => {
    if (m.status === "mewakilkan" && m.diwakiliOleh?.nik) {
      const visited = new Set([m.nik]);
      const path = [m.nik];
      let currNik = m.diwakiliOleh.nik;
      while (currNik) {
        if (visited.has(currNik)) break;
        visited.add(currNik);
        path.push(currNik);
        const target = membersMap[currNik];
        if (!target) break;
        if (target.status === "mewakilkan" && target.diwakiliOleh?.nik) {
          currNik = target.diwakiliOleh.nik;
        } else {
          finalHolderOf[m.nik] = { holderNik: currNik, holderMember: target, path, broken: false };
          if (!proxiesHeldBy[currNik]) proxiesHeldBy[currNik] = [];
          proxiesHeldBy[currNik].push({ delegator: m, path });
          break;
        }
      }
    }
  });
  return { finalHolderOf, proxiesHeldBy };
}

function recalculatePresensiUI(syncStatsToFirestore = false) {
  const membersMap = {};
  allPresensiMembers.forEach((m) => { if (m?.nik) membersMap[m.nik] = m; });
  computedProxyAnalysis = analyzeProxyChains(membersMap);

  const total = allPresensiMembers.length;
  const daftarHadirCount = allPresensiMembers.filter((m) => m.status === "hadir").length;
  const diwakilkanCount = allPresensiMembers.filter((m) => m.status === "mewakilkan").length;
  const totalTerdaftarReg = daftarHadirCount + diwakilkanCount;
  const hadirFisikCount = allPresensiMembers.filter((m) => m.status === "hadir" && (m.checkedIn || m.hadir)).length;

  let kuasaSahCount = 0;
  allPresensiMembers.forEach((m) => {
    if (m.status === "mewakilkan") {
      const info = computedProxyAnalysis.finalHolderOf[m.nik];
      if (info && info.holderMember?.status === "hadir" && (info.holderMember.checkedIn || info.holderMember.hadir)) {
        kuasaSahCount++;
      }
    }
  });
  computedProxyAnalysis.sahCount = kuasaSahCount;

  const totalSuara = hadirFisikCount + kuasaSahCount;
  const persen = total > 0 ? ((totalSuara / total) * 100).toFixed(1) : 0;

  if (syncStatsToFirestore) {
    setDoc(doc(db, "stats", "summary"), {
      totalCount: total,
      terdaftarRegCount: totalTerdaftarReg,
      hadirFisikCount,
      kuasaSahCount,
      hadirCount: totalSuara
    }, { merge: true }).catch((err) => console.warn("Update stats/summary dilewati:", err));
  }

  document.getElementById("statTotal").textContent = total;
  document.getElementById("statTerdaftarReg").textContent = totalTerdaftarReg;
  document.getElementById("statSubRegDetail").textContent = `${daftarHadirCount} Daftar Hadir • ${diwakilkanCount} Kuasa`;
  document.getElementById("statHadirFisik").textContent = hadirFisikCount;
  document.getElementById("statKuorumTotal").textContent = `${totalSuara} (${persen}%)`;
  document.getElementById("statKuorumDetail").textContent = `${hadirFisikCount} Fisik + ${kuasaSahCount} Kuasa Sah`;

  const bar = document.getElementById("kuorumBar");
  bar.style.width = `${Math.min(persen, 100)}%`;
  bar.textContent = `${persen}% (${totalSuara}/${total})`;

  const statusText = document.getElementById("kuorumStatusText");
  statusText.textContent = Number(persen) >= targetKuorum
    ? `✅ KUORUM SAH TERCAPAI (${persen}% dari target ${targetKuorum}%)`
    : `⏳ Belum Kuorum — Target minimal ${targetKuorum}% (Saat ini: ${persen}%)`;
  statusText.className = Number(persen) >= targetKuorum ? "text-center mt-1 text-success" : "text-center mt-1 text-danger";

  renderProxySummary(membersMap);
  renderPresensiTable(false);
}

window.loadPresensiData = async (forceRefresh = false) => {
  const [cfgSnap, members] = await Promise.all([
    getDoc(doc(db, "config", "rat")),
    getMembersAdminCached(forceRefresh)
  ]);
  if (cfgSnap.exists() && cfgSnap.data().targetKuorum) {
    targetKuorum = Number(cfgSnap.data().targetKuorum) || 50;
  }

  allPresensiMembers = members;
  recalculatePresensiUI(forceRefresh);
};

async function processCheckInHariH() {
  const inputEl = document.getElementById("inputCheckInNik");
  const fb = document.getElementById("checkInFeedbackBox");
  const raw = (inputEl.value || "").trim();
  if (!isStrictNik6(raw)) {
    fb.innerHTML = `<div class="alert-danger-note">❌ Masukkan NIK 6 digit angka.</div>`;
    return;
  }
  const nik = raw;
  inputEl.value = "";
  inputEl.focus();

  const snap = await getDoc(doc(db, "members", nik));
  if (!snap.exists()) {
    fb.innerHTML = `<div class="alert-danger-note">❌ NIK <u>${escapeHtml(nik)}</u> tidak terdaftar.</div>`;
    return;
  }
  const m = snap.data();
  if (m.status !== "hadir") {
    fb.innerHTML = `<div class="alert-danger-note">❌ <strong>${escapeHtml(m.nama)}</strong> belum mendaftar Hadir di Tahap 1 (status: ${escapeHtml(m.status || "Belum Daftar")}).</div>`;
    return;
  }
  if (m.checkedIn || m.hadir) {
    fb.innerHTML = `<div style="background:#fef3c7; border:1px solid #f59e0b; padding:12px; border-radius:10px;">ℹ️ Sudah presensi sebelumnya pukul ${escapeHtml(m.waktuHadir || "-")}.</div>`;
    return;
  }

  const waktuHadir = formatWaktuSekarang(true);
  await updateDoc(doc(db, "members", nik), { checkedIn: true, hadir: true, waktuHadir });

  const updatedMember = { ...(allPresensiMembers.find((x) => x.nik === nik) || m), checkedIn: true, hadir: true, waktuHadir };
  const idxMem = allPresensiMembers.findIndex((x) => x.nik === nik);
  if (idxMem >= 0) {
    allPresensiMembers[idxMem] = updatedMember;
  } else {
    allPresensiMembers.push(updatedMember);
  }
  if (Array.isArray(adminMembersCache.data)) {
    const idxCache = adminMembersCache.data.findIndex((x) => x.nik === nik);
    if (idxCache >= 0) {
      adminMembersCache.data[idxCache] = updatedMember;
    }
  }
  if (Array.isArray(bingkisanEligibleMembers) && !bingkisanEligibleMembers.some((x) => x.nik === nik)) {
    bingkisanEligibleMembers.push(updatedMember);
  }
  doorprizePoolCache = null;

  const membersMapAfter = {};
  allPresensiMembers.forEach((item) => { if (item?.nik) membersMapAfter[item.nik] = item; });
  const prevKuasaSah = Number(computedProxyAnalysis?.sahCount || 0);
  const nextAnalysis = analyzeProxyChains(membersMapAfter);
  let nextKuasaSah = 0;
  allPresensiMembers.forEach((item) => {
    if (item.status === "mewakilkan") {
      const info = nextAnalysis.finalHolderOf[item.nik];
      if (info && info.holderMember?.status === "hadir" && (info.holderMember.checkedIn || info.holderMember.hadir)) {
        nextKuasaSah++;
      }
    }
  });
  nextAnalysis.sahCount = nextKuasaSah;
  const deltaKuasaSah = nextKuasaSah - prevKuasaSah;

  const statsDelta = {
    hadirFisikCount: increment(1),
    hadirCount: increment(1 + deltaKuasaSah)
  };
  if (deltaKuasaSah !== 0) {
    statsDelta.kuasaSahCount = increment(deltaKuasaSah);
  }
  await adjustStatsSummary(statsDelta);

  fb.innerHTML = `<div style="background:#dcfce7; border:2px solid #16a34a; padding:12px; border-radius:10px;">✅ PRESENSI SAH: <strong>${escapeHtml(m.nama)} (${escapeHtml(m.nik)})</strong> pukul ${waktuHadir}</div>`;
  recalculatePresensiUI(false);
}

document.getElementById("btnProcessCheckIn")?.addEventListener("click", processCheckInHariH);
document.getElementById("inputCheckInNik")?.addEventListener("keypress", (e) => {
  if (e.key === "Enter") { e.preventDefault(); processCheckInHariH(); }
});

function renderProxySummary(membersMap) {
  const tbody = document.getElementById("proxySummaryBody");
  const { proxiesHeldBy } = computedProxyAnalysis || analyzeProxyChains(membersMap);
  const entries = Object.entries(proxiesHeldBy).map(([holderNik, items]) => ({
    holderNik,
    holder: membersMap[holderNik] || { nik: holderNik, nama: "Tidak Ditemukan", divisi: "-" },
    items
  })).sort((a, b) => b.items.length - a.items.length);

  document.getElementById("totalWakilBadge").textContent = `${entries.length} Pemegang Kuasa`;
  const over = entries.filter((e) => e.items.length > 10);
  const overBadge = document.getElementById("overLimitCountBadge");
  overBadge.classList.toggle("hidden", over.length === 0);
  overBadge.textContent = `⚠️ ${over.length} Over Limit (>10)`;

  if (!entries.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="text-center muted">Belum ada anggota yang diwakilkan.</td></tr>`;
    return;
  }
  tbody.innerHTML = entries.map(({ holderNik, holder, items }) => {
    const isCheckedIn = holder.status === "hadir" && (holder.checkedIn || holder.hadir);
    const isOver = items.length > 10;
    return `
      <tr class="${isOver ? "row-overlimit" : ""}">
        <td><strong>${escapeHtml(holderNik)}</strong></td>
        <td><strong>${escapeHtml(holder.nama)}</strong><br/><span class="small muted">${escapeHtml(holder.divisi || "-")}</span></td>
        <td>${isCheckedIn ? `<span class="badge badge-success">✅ Sudah Presensi</span>` : `<span class="badge badge-warning">⏳ Belum Presensi</span>`}</td>
        <td><span class="badge ${isOver ? "badge-danger" : "badge-primary"}">${items.length} / 10 Orang</span></td>
        <td class="small">${items.map((it) => `${escapeHtml(it.delegator.nama)} (${escapeHtml(it.delegator.nik)})`).join(", ")}</td>
      </tr>
    `;
  }).join("");
}

function renderPresensiTable(strictAlert = false) {
  const search = parseStrictNikSearch("searchPresensi", strictAlert);
  const filter = document.getElementById("filterStatus")?.value || "all";
  const tbody = document.getElementById("presensiTableBody");
  const filtered = allPresensiMembers.filter((m) => {
    if (!search.ok) return false;
    const isCheckedIn = m.status === "hadir" && (m.checkedIn || m.hadir);
    const key = isCheckedIn ? "checked_in" : (m.status === "hadir" ? "daftar_hadir_belum_checkin" : (m.status === "mewakilkan" ? "mewakilkan" : "belum_daftar"));
    return (filter === "all" || key === filter) && (!search.nik || String(m.nik || "").trim() === search.nik);
  });

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="text-center muted">${search.ok ? "Tidak ada data." : "Masukkan NIK 6 digit untuk mencari."}</td></tr>`;
    return;
  }
  tbody.innerHTML = filtered.slice(0, 150).map((m) => {
    const isCheckedIn = m.status === "hadir" && (m.checkedIn || m.hadir);
    return `
      <tr class="${isCheckedIn ? "row-claimed" : ""}">
        <td><strong>${escapeHtml(m.nik)}</strong></td>
        <td>${escapeHtml(m.nama)}</td>
        <td>${escapeHtml(m.divisi || "-")}</td>
        <td class="small">${escapeHtml(m.noHp || "-")}</td>
        <td>${m.status === "hadir" ? `<span class="badge badge-primary">Daftar Hadir</span>` : (m.status === "mewakilkan" ? `<span class="badge badge-gold">Diwakilkan</span>` : `<span class="badge badge-warning">Belum Daftar</span>`)}</td>
        <td>${isCheckedIn ? `<span class="badge badge-success">✅ ${escapeHtml(m.waktuHadir || "")}</span>` : "-"}</td>
        <td class="small">${m.status === "mewakilkan" ? `Wakil: ${escapeHtml(m.diwakiliOleh?.nama || "-")}` : "-"}</td>
      </tr>
    `;
  }).join("");
}

document.getElementById("searchPresensi")?.addEventListener("input", () => renderPresensiTable(false));
document.getElementById("searchPresensi")?.addEventListener("change", () => renderPresensiTable(true));
document.getElementById("filterStatus")?.addEventListener("change", () => renderPresensiTable(false));

// ==================== 7. BINGKISAN (ADMIN ONLY) ====================
function refreshBingkisanCountersAndTable() {
  const taken = bingkisanEligibleMembers.filter((m) => m.bingkisanTaken).length;
  document.getElementById("statBingkisanEligible").textContent = bingkisanEligibleMembers.length;
  document.getElementById("statBingkisanTaken").textContent = taken;
  document.getElementById("statBingkisanRemaining").textContent = Math.max(0, bingkisanEligibleMembers.length - taken);
  renderBingkisanTable(false);
}

window.loadBingkisanData = async () => {
  const q = query(collection(db, "members"), where("checkedIn", "==", true));
  const snap = await getDocs(q);
  bingkisanEligibleMembers = snap.docs.map((d) => d.data());
  refreshBingkisanCountersAndTable();
};

function renderBingkisanTable(strictAlert = false) {
  const tbody = document.getElementById("bingkisanTableBody");
  const filter = document.getElementById("filterBingkisanStatus")?.value || "all";
  const search = parseStrictNikSearch("searchBingkisan", strictAlert);
  const filtered = bingkisanEligibleMembers.filter((m) => {
    if (!search.ok) return false;
    const taken = m.bingkisanTaken === true;
    return (filter === "all" || (filter === "sudah" ? taken : !taken)) && (!search.nik || String(m.nik || "").trim() === search.nik);
  });
  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="text-center muted">${search.ok ? "Tidak ada data." : "Masukkan NIK 6 digit untuk mencari."}</td></tr>`;
    return;
  }
  tbody.innerHTML = filtered.map((m, i) => `
    <tr class="${m.bingkisanTaken ? "row-claimed" : ""}">
      <td>${i + 1}</td>
      <td><strong>${escapeHtml(m.nik)}</strong></td>
      <td>${escapeHtml(m.nama)}</td>
      <td>${escapeHtml(m.divisi || "-")}</td>
      <td>${escapeHtml(m.waktuHadir || "-")}</td>
      <td>${m.bingkisanTaken ? `<span class="badge badge-success">✅ Sudah Diambil</span>` : `<span class="badge badge-warning">⏳ Belum</span>`}</td>
      <td>${!m.bingkisanTaken ? `<button type="button" class="btn btn-sm btn-success" onclick="markBingkisanTakenManual('${escapeHtml(m.nik)}')">Tandai Ambil</button>` : `<button type="button" class="btn btn-sm btn-outline" onclick="unmarkBingkisanTaken('${escapeHtml(m.nik)}')">Batal</button>`}</td>
    </tr>
  `).join("");
}

function updateBingkisanLocalState(nik, bingkisanTaken, waktuBingkisan) {
  const idx = bingkisanEligibleMembers.findIndex((m) => m.nik === nik);
  if (idx >= 0) {
    bingkisanEligibleMembers[idx] = { ...bingkisanEligibleMembers[idx], bingkisanTaken, waktuBingkisan };
  }
  if (Array.isArray(adminMembersCache.data)) {
    const cIdx = adminMembersCache.data.findIndex((m) => m.nik === nik);
    if (cIdx >= 0) {
      adminMembersCache.data[cIdx] = { ...adminMembersCache.data[cIdx], bingkisanTaken, waktuBingkisan };
    }
  }
  refreshBingkisanCountersAndTable();
}

async function processScanBingkisan() {
  const inputEl = document.getElementById("inputScanBingkisanNik");
  const fb = document.getElementById("bingkisanFeedbackBox");
  const raw = (inputEl.value || "").trim();
  if (!isStrictNik6(raw)) {
    fb.innerHTML = `<div class="alert-danger-note">❌ Masukkan NIK 6 digit angka.</div>`;
    return;
  }
  const nik = raw;
  inputEl.value = "";
  inputEl.focus();

  const snap = await getDoc(doc(db, "members", nik));
  if (!snap.exists() || !snap.data().checkedIn) {
    fb.innerHTML = `<div class="alert-danger-note">❌ NIK ${escapeHtml(nik)} belum Presensi Hari-H / tidak terdaftar.</div>`;
    return;
  }
  const m = snap.data();
  if (m.bingkisanTaken) {
    fb.innerHTML = `<div style="background:#fef3c7; border:1px solid #f59e0b; padding:12px; border-radius:10px;">⚠️ Bingkisan untuk <strong>${escapeHtml(m.nama)}</strong> SUDAH diambil pukul ${escapeHtml(m.waktuBingkisan || "-")}.</div>`;
    return;
  }
  const waktuBingkisan = formatWaktuSekarang(true);
  await updateDoc(doc(db, "members", nik), { bingkisanTaken: true, waktuBingkisan });
  if (!bingkisanEligibleMembers.some((x) => x.nik === nik)) {
    bingkisanEligibleMembers.push({ ...m, bingkisanTaken: true, waktuBingkisan });
  }
  updateBingkisanLocalState(nik, true, waktuBingkisan);
  fb.innerHTML = `<div style="background:#dcfce7; border:2px solid #16a34a; padding:12px; border-radius:10px;">✅ Bingkisan dicatat untuk <strong>${escapeHtml(m.nama)} (${escapeHtml(m.nik)})</strong> pukul ${waktuBingkisan}.</div>`;
}

document.getElementById("btnProcessBingkisan")?.addEventListener("click", processScanBingkisan);
document.getElementById("inputScanBingkisanNik")?.addEventListener("keypress", (e) => {
  if (e.key === "Enter") { e.preventDefault(); processScanBingkisan(); }
});
window.markBingkisanTakenManual = async (nik) => {
  const waktuBingkisan = formatWaktuSekarang(true);
  await updateDoc(doc(db, "members", nik), { bingkisanTaken: true, waktuBingkisan });
  updateBingkisanLocalState(nik, true, waktuBingkisan);
};
window.unmarkBingkisanTaken = async (nik) => {
  await updateDoc(doc(db, "members", nik), { bingkisanTaken: false, waktuBingkisan: "" });
  updateBingkisanLocalState(nik, false, "");
};
document.getElementById("filterBingkisanStatus")?.addEventListener("change", () => renderBingkisanTable(false));
document.getElementById("searchBingkisan")?.addEventListener("input", () => renderBingkisanTable(false));
document.getElementById("searchBingkisan")?.addEventListener("change", () => renderBingkisanTable(true));

// ==================== 8. MANAGEMENT ADMIN ====================
function loadAllAdminData(forceRefresh = false) {
  loadGalleryAdmin();
  loadConfigAdmin();
  loadMasterStats();
  loadMembersAccountTable(forceRefresh);
  loadRegisteredParticipantsAdmin(forceRefresh);
  loadMaterialsData();
  loadDoorprizeAdmin();
}

// ==================== GRAFIK PIE CHART REGISTRASI PER DIVISI ====================
function renderDivisiRegPieChart(members = []) {
  const canvas = document.getElementById("divisiRegPieChart");
  const selectEl = document.getElementById("filterChartDivisi");
  const summaryEl = document.getElementById("divisiRegChartSummary");
  if (!canvas) return;

  if (typeof Chart === "undefined") {
    if (summaryEl) {
      summaryEl.innerHTML = `<div class="alert-danger-note">Library Chart.js belum termuat. Pastikan koneksi internet aktif dan tag <code>&lt;script src="https://cdn.jsdelivr.net/npm/chart.js"&gt;&lt;/script&gt;</code> ada di <code>&lt;head&gt;</code> index.html.</div>`;
    }
    return;
  }

  const list = Array.isArray(members) && members.length ? members : (adminMembersCache.data || []);
  if (!list.length) {
    if (summaryEl) {
      summaryEl.innerHTML = `<p class="small muted">Data anggota belum dimuat. Klik tombol <strong>Refresh Data</strong> di atas.</p>`;
    }
    return;
  }

  const divMap = {};
  let totalBelumAll = 0;

  list.forEach((m) => {
    const rawDiv = String(m.divisi || m.DIVISI || m.bagian || "UMUM").trim();
    const div = rawDiv ? rawDiv.toUpperCase() : "UMUM";
    if (!divMap[div]) divMap[div] = { sudah: 0, belum: 0, total: 0 };

    const st = String(m.status || "").trim().toLowerCase();
    const isReg = st === "hadir" || st === "mewakilkan";
    if (isReg) {
      divMap[div].sudah++;
    } else {
      divMap[div].belum++;
      totalBelumAll++;
    }
    divMap[div].total++;
  });

  const divNames = Object.keys(divMap).sort();

  // Isi ulang dropdown dengan opsi tambahan ALL_BELUM
  if (selectEl) {
    const prevVal = selectEl.value || "ALL";
    selectEl.innerHTML =
      `<option value="ALL">Semua Divisi (${list.length})</option>` +
      `<option value="ALL_BELUM">⏳ All Belum Register per Divisi (${totalBelumAll})</option>` +
      divNames
        .map((d) => `<option value="${escapeHtml(d)}">${escapeHtml(d)} (${divMap[d].sudah}/${divMap[d].total})</option>`)
        .join("");

    selectEl.value =
      prevVal === "ALL" || prevVal === "ALL_BELUM" || divMap[prevVal]
        ? prevVal
        : "ALL";
  }

  const chosen = selectEl ? selectEl.value : "ALL";

  if (divisiRegChartInstance) {
    divisiRegChartInstance.destroy();
  }

  // ==================== MODE BARU: ALL BELUM REGISTER PER DIVISI ====================
  if (chosen === "ALL_BELUM") {
    const belumDivEntries = divNames
      .map((d) => ({ div: d, count: divMap[d].belum }))
      .filter((x) => x.count > 0)
      .sort((a, b) => b.count - a.count);

    const palette = [
      "#ef4444", "#f97316", "#f59e0b", "#eab308", "#84cc16",
      "#22c55e", "#10b981", "#14b8a6", "#06b6d4", "#0ea5e9",
      "#3b82f6", "#6366f1", "#8b5cf6", "#a855f7", "#d946ef",
      "#ec4899", "#f43f5e", "#64748b", "#78716c", "#0f766e"
    ];

    const labels = belumDivEntries.map((x) => x.div);
    const dataVals = belumDivEntries.map((x) => x.count);
    const bgColors = belumDivEntries.map((_, i) => palette[i % palette.length]);

    divisiRegChartInstance = new Chart(canvas, {
      type: "pie",
      data: {
        labels,
        datasets: [
          {
            data: dataVals,
            backgroundColor: bgColors,
            borderColor: "#ffffff",
            borderWidth: 1.5
          }
        ]
      },
      options: {
        responsive: true,
        plugins: {
          legend: { position: "bottom" },
          tooltip: {
            callbacks: {
              label: (ctx) => {
                const val = ctx.raw || 0;
                const pct = totalBelumAll > 0 ? ((val / totalBelumAll) * 100).toFixed(1) : 0;
                return ` ${ctx.label}: ${val} orang (${pct}% dari belum register)`;
              }
            }
          }
        }
      }
    });

    if (summaryEl) {
      const listHtml = belumDivEntries.length
        ? belumDivEntries
            .map((x, i) => {
              const pct = totalBelumAll > 0 ? ((x.count / totalBelumAll) * 100).toFixed(1) : 0;
              const color = palette[i % palette.length];
              return `
                <div style="display:flex; justify-content:space-between; align-items:center; padding:3px 0; font-size:0.9rem;">
                  <span><span style="display:inline-block; width:10px; height:10px; border-radius:2px; background:${color}; margin-right:6px;"></span>${escapeHtml(x.div)}</span>
                  <span><strong>${x.count}</strong> (${pct}%)</span>
                </div>
              `;
            })
            .join("")
        : `<div class="text-success small">Semua anggota sudah register!</div>`;

      summaryEl.innerHTML = `
        <div style="padding:12px; background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px;">
          <div class="fw-bold" style="margin-bottom:6px;">Sebaran Belum Register (All Divisi)</div>
          <div style="max-height:190px; overflow-y:auto; padding-right:4px;">
            ${listHtml}
          </div>
          <div style="margin-top:8px; border-top:1px dashed #cbd5e1; padding-top:6px;">
            Total Belum Register: <strong>${totalBelumAll} orang (100%)</strong>
          </div>
        </div>
      `;
    }
    return;
  }

  // ==================== MODE EXISTING: SEMUA DIVISI / PER 1 DIVISI ====================
  let sudahCount = 0;
  let belumCount = 0;

  if (chosen === "ALL") {
    Object.values(divMap).forEach((v) => {
      sudahCount += v.sudah;
      belumCount += v.belum;
    });
  } else if (divMap[chosen]) {
    sudahCount = divMap[chosen].sudah;
    belumCount = divMap[chosen].belum;
  }

  const totalCount = sudahCount + belumCount;
  const pctSudah = totalCount > 0 ? ((sudahCount / totalCount) * 100).toFixed(1) : 0;
  const pctBelum = totalCount > 0 ? ((belumCount / totalCount) * 100).toFixed(1) : 0;

  divisiRegChartInstance = new Chart(canvas, {
    type: "pie",
    data: {
      labels: ["Sudah Register", "Belum Register"],
      datasets: [
        {
          data: [sudahCount, belumCount],
          backgroundColor: ["#16a34a", "#e2e8f0"],
          borderColor: ["#15803d", "#cbd5e1"],
          borderWidth: 1.5
        }
      ]
    },
    options: {
      responsive: true,
      plugins: {
        legend: { position: "bottom" },
        tooltip: {
          callbacks: {
            label: (ctx) => {
              const val = ctx.raw || 0;
              const pct = totalCount > 0 ? ((val / totalCount) * 100).toFixed(1) : 0;
              return ` ${ctx.label}: ${val} orang (${pct}%)`;
            }
          }
        }
      }
    }
  });

  if (summaryEl) {
    summaryEl.innerHTML = `
      <div style="padding:12px; background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px;">
        <div class="fw-bold" style="margin-bottom:6px;">Ringkasan: ${chosen === "ALL" ? "Semua Divisi" : escapeHtml(chosen)}</div>
        <div>✅ Sudah Register: <strong>${sudahCount} orang (${pctSudah}%)</strong></div>
        <div>⏳ Belum Register: <strong>${belumCount} orang (${pctBelum}%)</strong></div>
        <div style="margin-top:6px; border-top:1px dashed #cbd5e1; padding-top:6px;">
          Total Anggota: <strong>${totalCount} orang</strong>
        </div>
        <div class="small muted" style="margin-top:6px;">Jumlah divisi terdeteksi: ${divNames.length} divisi</div>
      </div>
    `;
  }
}

document.getElementById("filterChartDivisi")?.addEventListener("change", async () => {
  const members = await getMembersAdminCached();
  renderDivisiRegPieChart(members);
});

async function loadGalleryAdmin() {
  const snap = await getDocs(collection(db, "gallery"));
  const container = document.getElementById("adminGalleryList");
  if (snap.empty) {
    container.innerHTML = `<p class="muted small">Belum ada foto galeri.</p>`;
    return;
  }
  const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  container.innerHTML = list.map((s) => `
    <div class="gallery-thumb-card">
      <img src="${escapeHtml(s.imageUrl)}" alt="Galeri" />
      <div class="gallery-thumb-body">
        <span>${escapeHtml(s.caption || "Tanpa keterangan")}</span>
        <button type="button" class="btn btn-danger btn-sm" onclick="deletePhoto('${s.id}')">Hapus Foto</button>
      </div>
    </div>
  `).join("");
}

window.deletePhoto = async (id) => {
  if (!confirm("Hapus foto ini dari galeri beranda?")) return;
  await deleteDoc(doc(db, "gallery", id));
  galleryLoadedInSession = false;
  await loadGalleryAdmin();
};

document.getElementById("btnUploadGalleryPhoto")?.addEventListener("click", async () => {
  const fileInput = document.getElementById("admGalleryFile");
  const file = fileInput.files[0];
  if (!file) return alert("Pilih file foto terlebih dahulu.");
  const btn = document.getElementById("btnUploadGalleryPhoto");
  btn.disabled = true;
  btn.textContent = "⏳ Mengunggah ke Cloudinary...";

  try {
    const imageUrl = await uploadToCloudinary(file);
    const caption = document.getElementById("admGalleryCaption").value.trim();
    await addDoc(collection(db, "gallery"), { imageUrl, caption, createdAt: Date.now() });
    fileInput.value = "";
    document.getElementById("admGalleryCaption").value = "";
    galleryLoadedInSession = false;
    await loadGalleryAdmin();
    alert("✓ Foto berhasil diunggah ke Cloudinary & tampil di beranda!");
  } catch (err) {
    alert("Gagal unggah foto: " + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "+ Unggah Foto ke Galeri";
  }
});

async function loadConfigAdmin() {
  const snap = await getDoc(doc(db, "config", "rat"));
  const cfg = snap.exists() ? snap.data() : {};
  document.getElementById("admJudulAcara").value = cfg.judul || "Selamat Datang, Anggota Koperasi Konsumen Usaha Bersama SAI!";
  document.getElementById("admSambutan").value = cfg.sambutan || "Portal Resmi Rapat Anggota Tahunan Koperasi Konsumen Usaha Bersama SAI";
  document.getElementById("admRundown").value = cfg.rundown !== undefined ? cfg.rundown : "";
  document.getElementById("admTargetKuorum").value = cfg.targetKuorum || 50;
  document.getElementById("admRegOpen").value = cfg.regOpen === false ? "false" : "true";
}

document.getElementById("btnSaveHomeConfig")?.addEventListener("click", async () => {
  const newRegOpen = document.getElementById("admRegOpen").value === "true";
  await setDoc(doc(db, "config", "rat"), {
    judul: document.getElementById("admJudulAcara").value.trim(),
    sambutan: document.getElementById("admSambutan").value.trim(),
    rundown: document.getElementById("admRundown").value.trim(),
    targetKuorum: Number(document.getElementById("admTargetKuorum").value) || 50,
    regOpen: newRegOpen
  }, { merge: true });
  regOpen = newRegOpen;
  updateRegLockIndicators();
  alert("✓ Pengaturan berhasil disimpan!");
});

async function loadMasterStats() {
  const snap = await getDoc(doc(db, "stats", "summary"));
  const st = snap.exists() ? snap.data() : {};
  document.getElementById("masterStatsInfo").innerHTML =
    `Total Terdaftar Master: <span class="text-success">${Math.max(0, Number(st.totalCount) || 0)} Anggota</span> &bull; Konfirmasi Pra-RAT: ${Math.max(0, Number(st.terdaftarRegCount) || 0)} &bull; Hadir Fisik: ${Math.max(0, Number(st.hadirFisikCount) || 0)} &bull; Suara Kuorum: ${Math.max(0, Number(st.hadirCount) || 0)}`;
}

// ==================== MANAJEMEN AKUN LOGIN (50 PER HALAMAN + CARI NIK / NAMA / DIVISI) ====================
window.loadMembersAccountTable = async (forceRefresh = false) => {
  allAdminAccountsList = await getMembersAdminCached(forceRefresh);
  admAkunCurrentPage = 1;
  renderAdminAkunTable();
};

function renderAdminAkunTable() {
  const tbody = document.getElementById("adminAkunTableBody");
  if (!tbody) return;
  const keyword = (document.getElementById("searchAkunAnggota")?.value || "").trim().toLowerCase();

  const filtered = allAdminAccountsList.filter((m) => {
    if (!keyword) return true;
    return String(m.nik || "").toLowerCase().includes(keyword) ||
           String(m.nama || "").toLowerCase().includes(keyword) ||
           String(m.divisi || "").toLowerCase().includes(keyword) ||
           String(m.username || "").toLowerCase().includes(keyword);
  });

  admAkunCurrentPage = updatePaginationUI({
    total: filtered.length,
    page: admAkunCurrentPage,
    infoId: "admAkunPageInfo",
    numId: "admAkunPageNum",
    prevId: "btnAdmAkunPrev",
    nextId: "btnAdmAkunNext"
  });

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="text-center muted">Tidak ada data yang cocok dengan "${escapeHtml(keyword)}".</td></tr>`;
    return;
  }

  const startIdx = (admAkunCurrentPage - 1) * ITEMS_PER_PAGE;
  const pageItems = filtered.slice(startIdx, startIdx + ITEMS_PER_PAGE);

  tbody.innerHTML = pageItems.map((m, idx) => {
    const uname = m.username || m.nik;
    const pass = m.password || m.kode || m.nik;
    const isCustom = uname !== m.nik || pass !== m.nik;
    return `
      <tr>
        <td>${startIdx + idx + 1}</td>
        <td><strong>${escapeHtml(m.nik)}</strong></td>
        <td>${escapeHtml(m.nama)}</td>
        <td>${escapeHtml(m.divisi || "-")}</td>
        <td class="small">${escapeHtml(m.noHp || "-")}</td>
        <td><code>${escapeHtml(uname)}</code></td>
        <td><code>${escapeHtml(pass)}</code></td>
        <td>${isCustom ? `<span class="badge badge-gold">Sudah Diganti</span>` : `<span class="badge badge-primary">Default NIK</span>`}</td>
        <td><button type="button" class="btn btn-sm btn-accent" onclick="resetSingleMemberAccount('${escapeHtml(m.nik)}')">Reset ke NIK</button></td>
      </tr>
    `;
  }).join("");
}

document.getElementById("searchAkunAnggota")?.addEventListener("input", () => {
  admAkunCurrentPage = 1;
  renderAdminAkunTable();
});
document.getElementById("btnAdmAkunPrev")?.addEventListener("click", () => {
  if (admAkunCurrentPage > 1) {
    admAkunCurrentPage--;
    renderAdminAkunTable();
  }
});
document.getElementById("btnAdmAkunNext")?.addEventListener("click", () => {
  admAkunCurrentPage++;
  renderAdminAkunTable();
});

window.resetSingleMemberAccount = async (nik) => {
  if (!confirm(`Reset Username & Password NIK ${nik} kembali ke ${nik}?`)) return;
  await updateDoc(doc(db, "members", nik), { username: nik, password: nik, kode: nik, isDefaultPass: true });
  invalidateAdminMembersCache();
  await loadMembersAccountTable(true);
  alert(`✓ Akun NIK ${nik} berhasil direset.`);
};

// ==================== TABEL PESERTA SUDAH DAFTAR RAT (50 PER HALAMAN + CARI NIK / NAMA / DIVISI) ====================
window.loadRegisteredParticipantsAdmin = async (forceRefresh = false) => {
  const members = await getMembersAdminCached(forceRefresh);
  adminRegisteredList = members.filter((m) => m.status === "hadir" || m.status === "mewakilkan");
  admRegCurrentPage = 1;
  renderAdminRegisteredTable();
  renderDivisiRegPieChart(members);
};

function renderAdminRegisteredTable() {
  const tbody = document.getElementById("adminRegisteredTableBody");
  const badge = document.getElementById("admRegCountBadge");
  if (!tbody) return;

  const filter = document.getElementById("filterAdmRegistered")?.value || "all";
  const keyword = (document.getElementById("searchAdmRegistered")?.value || "").trim().toLowerCase();

  const filtered = adminRegisteredList.filter((m) => {
    const matchStatus = filter === "all" || m.status === filter;
    if (!keyword) return matchStatus;
    const matchText =
      String(m.nik || "").toLowerCase().includes(keyword) ||
      String(m.nama || "").toLowerCase().includes(keyword) ||
      String(m.divisi || "").toLowerCase().includes(keyword);
    return matchStatus && matchText;
  });

  if (badge) {
    const hCount = adminRegisteredList.filter((m) => m.status === "hadir").length;
    const wCount = adminRegisteredList.filter((m) => m.status === "mewakilkan").length;
    badge.textContent = `${adminRegisteredList.length} Terdaftar (${hCount} Hadir • ${wCount} Diwakilkan)`;
  }

  admRegCurrentPage = updatePaginationUI({
    total: filtered.length,
    page: admRegCurrentPage,
    infoId: "admRegPageInfo",
    numId: "admRegPageNum",
    prevId: "btnAdmRegPrev",
    nextId: "btnAdmRegNext"
  });

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="text-center muted">Tidak ada peserta yang cocok dengan "${escapeHtml(keyword)}".</td></tr>`;
    return;
  }

  const startIdx = (admRegCurrentPage - 1) * ITEMS_PER_PAGE;
  const pageItems = filtered.slice(startIdx, startIdx + ITEMS_PER_PAGE);

  tbody.innerHTML = pageItems.map((m, idx) => `
    <tr>
      <td>${startIdx + idx + 1}</td>
      <td><strong>${escapeHtml(m.nik)}</strong></td>
      <td>${escapeHtml(m.nama)}</td>
      <td>${escapeHtml(m.divisi || "-")}</td>
      <td class="small">${escapeHtml(m.noHp || "-")}</td>
      <td>${m.status === "hadir"
        ? `<span class="badge badge-success">Hadir Sendiri</span>`
        : `<span class="badge badge-gold">Diwakilkan</span>`}</td>
      <td class="small">${m.status === "hadir"
        ? `CDT: ${escapeHtml(m.isCdt || "-")}`
        : `Wakil: ${escapeHtml(m.diwakiliOleh?.nama || "-")} (${escapeHtml(m.diwakiliOleh?.nik || "-")})`}</td>
      <td class="small">${escapeHtml(m.waktuDaftar || "-")}</td>
      <td>
        <button type="button" class="btn btn-sm btn-danger" onclick="deleteSingleRegistration('${escapeHtml(m.nik)}')">
          Hapus
        </button>
      </td>
    </tr>
  `).join("");
}

window.deleteSingleRegistration = async (nik) => {
  const target = adminRegisteredList.find((m) => m.nik === nik);
  const nama = target ? target.nama : nik;

  if (!confirm(`Hapus data registrasi RAT untuk ${nama} (${nik})?\nAnggota akan kembali berstatus "Belum Daftar" (data master anggota tetap aman).`)) {
    return;
  }

  if (!(await verifyAdminPassword(`menghapus registrasi RAT atas nama ${nama} (${nik})`))) {
    return;
  }

  try {
    const ops = [];
    const wasRegistered = target?.status === "hadir" || target?.status === "mewakilkan";
    const wasCheckedIn = Boolean(target?.checkedIn || target?.hadir);

    if (target && target.status === "mewakilkan" && target.diwakiliOleh?.nik) {
      ops.push({
        type: "update",
        ref: doc(db, "members", target.diwakiliOleh.nik),
        data: {
          [`mewakiliList.${nik}`]: null
        }
      });
    }

    ops.push({
      type: "update",
      ref: doc(db, "members", nik),
      data: {
        status: "",
        isCdt: "",
        waktuDaftar: "",
        diwakiliOleh: null,
        checkedIn: false,
        hadir: false,
        waktuHadir: ""
      }
    });

    if (wasRegistered || wasCheckedIn) {
      const statsDelta = {};
      if (wasRegistered) statsDelta.terdaftarRegCount = increment(-1);
      if (wasCheckedIn) statsDelta.hadirFisikCount = increment(-1);
      ops.push({
        type: "set",
        ref: doc(db, "stats", "summary"),
        data: statsDelta,
        options: { merge: true }
      });
    }

    await commitInChunks(ops);
    clearMembersIndexCache();
    invalidateAdminMembersCache();
    doorprizePoolCache = null;

    await loadRegisteredParticipantsAdmin(true);
    await loadMasterStats();
    alert(`✓ Data registrasi ${nama} (${nik}) berhasil dihapus.`);
  } catch (err) {
    alert("Gagal menghapus data registrasi: " + err.message);
  }
};

document.getElementById("filterAdmRegistered")?.addEventListener("change", () => {
  admRegCurrentPage = 1;
  renderAdminRegisteredTable();
});
document.getElementById("searchAdmRegistered")?.addEventListener("input", () => {
  admRegCurrentPage = 1;
  renderAdminRegisteredTable();
});
document.getElementById("btnAdmRegPrev")?.addEventListener("click", () => {
  if (admRegCurrentPage > 1) {
    admRegCurrentPage--;
    renderAdminRegisteredTable();
  }
});
document.getElementById("btnAdmRegNext")?.addEventListener("click", () => {
  admRegCurrentPage++;
  renderAdminRegisteredTable();
});

// ==================== PUSAT DOWNLOAD LAPORAN EXCEL (6 LAPORAN) ====================
document.getElementById("btnExpMasterAnggota")?.addEventListener("click", async () => {
  const members = await getMembersAdminCached();
  if (!members.length) return alert("Data master anggota kosong.");
  const rows = members.map((m, i) => ({
    No: i + 1,
    NIK: m.nik,
    Nama: m.nama || "",
    Divisi: m.divisi || "",
    No_HP: m.noHp || "",
    Username: m.username || m.nik,
    Password: m.password || m.kode || m.nik
  }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), "MasterAnggota");
  XLSX.writeFile(wb, "Master_Anggota_RAT_2026.xlsx");
});

document.getElementById("btnExpStatusRegistrasi")?.addEventListener("click", async () => {
  const members = await getMembersAdminCached();
  if (!members.length) return alert("Data anggota kosong.");

  const sudah = members.filter((m) => m.status === "hadir" || m.status === "mewakilkan").map((m, i) => ({
    No: i + 1, NIK: m.nik, Nama: m.nama || "", Divisi: m.divisi || "", No_HP: m.noHp || "",
    Status: m.status === "hadir" ? "HADIR SENDIRI" : "DIWAKILKAN", CDT: m.isCdt || "-",
    Diwakili_Oleh: m.diwakiliOleh?.nama ? `${m.diwakiliOleh.nama} (${m.diwakiliOleh.nik})` : "-", Waktu_Daftar: m.waktuDaftar || "-"
  }));

  const belum = members.filter((m) => m.status !== "hadir" && m.status !== "mewakilkan").map((m, i) => ({
    No: i + 1, NIK: m.nik, Nama: m.nama || "", Divisi: m.divisi || "", No_HP: m.noHp || "", Status: "BELUM REGISTRASI"
  }));

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sudah.length ? sudah : [{ Info: "Belum ada data" }]), "Sudah_Registrasi");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(belum.length ? belum : [{ Info: "Semua sudah registrasi" }]), "Belum_Registrasi");
  XLSX.writeFile(wb, "Laporan_Registrasi_RAT_2026.xlsx");
});

document.getElementById("btnExpSudahPresensi")?.addEventListener("click", async () => {
  const members = await getMembersAdminCached();
  const hadir = members.filter((m) => m.checkedIn || m.hadir).map((m, i) => ({
    No: i + 1, NIK: m.nik, Nama: m.nama || "", Divisi: m.divisi || "", No_HP: m.noHp || "",
    Status_Presensi: "SUDAH PRESENSI", Waktu_Hadir: m.waktuHadir || "-"
  }));
  if (!hadir.length) return alert("Belum ada peserta yang melakukan presensi.");
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(hadir), "Sudah_Presensi");
  XLSX.writeFile(wb, "Laporan_Sudah_Presensi_RAT_2026.xlsx");
});

document.getElementById("btnExpStatusBingkisan")?.addEventListener("click", async () => {
  const members = await getMembersAdminCached();
  const eligible = members.filter((m) => m.checkedIn || m.hadir);

  const sudah = eligible.filter((m) => m.bingkisanTaken === true).map((m, i) => ({
    No: i + 1, NIK: m.nik, Nama: m.nama || "", Divisi: m.divisi || "", Status: "SUDAH AMBIL", Waktu_Ambil: m.waktuBingkisan || "-"
  }));

  const belum = eligible.filter((m) => !m.bingkisanTaken).map((m, i) => ({
    No: i + 1, NIK: m.nik, Nama: m.nama || "", Divisi: m.divisi || "", Status: "BELUM AMBIL"
  }));

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sudah.length ? sudah : [{ Info: "Belum ada yang ambil" }]), "Sudah_Ambil_Bingkisan");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(belum.length ? belum : [{ Info: "Semua sudah ambil" }]), "Belum_Ambil_Bingkisan");
  XLSX.writeFile(wb, "Laporan_Bingkisan_RAT_2026.xlsx");
});

document.getElementById("btnExpStatusDoorprize")?.addEventListener("click", async () => {
  const snap = await getDocs(collection(db, "doorprize_winners"));
  const winners = snap.docs.map((d) => d.data());
  if (!winners.length) return alert("Belum ada data pemenang doorprize.");

  const sudah = winners.filter((w) => w.claimed === true).map((w, i) => ({
    No: i + 1, NIK: w.nik, Nama: w.nama || "", Divisi: w.divisi || "", Batch: w.batch || "",
    Hadiah: w.hadiah || "", Status: "SUDAH DIAMBIL", Waktu_Ambil: w.claimedTime || "-"
  }));

  const belum = winners.filter((w) => !w.claimed).map((w, i) => ({
    No: i + 1, NIK: w.nik, Nama: w.nama || "", Divisi: w.divisi || "", Batch: w.batch || "",
    Hadiah: w.hadiah || "", Status: "BELUM DIAMBIL"
  }));

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sudah.length ? sudah : [{ Info: "Belum ada yang ambil" }]), "Sudah_Ambil_Doorprize");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(belum.length ? belum : [{ Info: "Semua sudah ambil" }]), "Belum_Ambil_Doorprize");
  XLSX.writeFile(wb, "Laporan_Doorprize_RAT_2026.xlsx");
});

document.getElementById("btnExpTanyaJawab")?.addEventListener("click", async () => {
  const snap = await getDocs(collection(db, "qa"));
  const items = snap.docs.map((d) => d.data());
  if (!items.length) return alert("Belum ada data tanya jawab.");

  items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  const rows = items.map((q, i) => ({
    No: i + 1,
    Waktu: q.waktu || "-",
    NIK: q.nik || "",
    Nama: q.nama || "",
    Pertanyaan: q.pertanyaan || "",
    Status: q.jawaban && q.jawaban.trim() ? "SUDAH DIJAWAB" : "MENUNGGU JAWABAN",
    Jawaban_Pengurus: q.jawaban || "-"
  }));

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), "Tanya_Jawab");
  XLSX.writeFile(wb, "Laporan_Tanya_Jawab_RAT_2026.xlsx");
});

// ==================== TEMPLATE & EXPORT EXCEL LAINNYA ====================
document.getElementById("btnDownloadTemplateMember")?.addEventListener("click", () => {
  const ws = XLSX.utils.json_to_sheet([
    { NIK: "100201", NAMA: "Budi Santoso", DIVISI: "PRODUKSI", NO_HP: "081234567890", USERNAME: "100201", PASSWORD: "password123" },
    { NIK: "100202", NAMA: "Siti Aminah", DIVISI: "KEUANGAN", NO_HP: "081298765432", USERNAME: "", PASSWORD: "" }
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "TemplateAnggota");
  XLSX.writeFile(wb, "Template_Master_Anggota.xlsx");
});

document.getElementById("btnDownloadTemplateRegistrasi")?.addEventListener("click", () => {
  const ws = XLSX.utils.json_to_sheet([
    {
      No: 1,
      NIK: "100201",
      Nama: "Budi Santoso",
      Divisi: "PRODUKSI",
      No_HP: "081234567890",
      Status: "HADIR SENDIRI",
      CDT: "Tidak",
      Diwakili_Oleh: "-",
      Waktu_Daftar: "29/12/2026, 08.30"
    },
    {
      No: 2,
      NIK: "100202",
      Nama: "Siti Aminah",
      Divisi: "KEUANGAN",
      No_HP: "081298765432",
      Status: "DIWAKILKAN",
      CDT: "-",
      Diwakili_Oleh: "Budi Santoso (100201)",
      Waktu_Daftar: "29/12/2026, 08.35"
    }
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Sudah_Registrasi");
  XLSX.writeFile(wb, "Template_Manual_Registrasi.xlsx");
});

document.getElementById("btnDownloadTemplatePresensi")?.addEventListener("click", () => {
  const ws = XLSX.utils.json_to_sheet([
    { NIK: "100201", WAKTU: "08:00:00" },
    { NIK: "100202", WAKTU: "08:05:12" }
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "TemplatePresensi");
  XLSX.writeFile(wb, "Template_Backup_Presensi.xlsx");
});

document.getElementById("btnDownloadTemplatePrize")?.addEventListener("click", () => {
  const ws = XLSX.utils.json_to_sheet([
    { BATCH: "BATCH 1", HADIAH: "Rice Cooker", QTY: 5, GAMBAR: "" },
    { BATCH: "BATCH 2", HADIAH: "Kulkas 1 Pintu", QTY: 1, GAMBAR: "" }
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "TemplateHadiah");
  XLSX.writeFile(wb, "Template_Hadiah_Doorprize.xlsx");
});

document.getElementById("btnDownloadAkunExcel")?.addEventListener("click", () => {
  const rows = allAdminAccountsList.map((m, i) => ({
    No: i + 1, NIK: m.nik, Nama: m.nama || "", Divisi: m.divisi || "", No_HP: m.noHp || "", Username: m.username || m.nik, Password: m.password || m.kode || m.nik
  }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), "DataAkunAnggota");
  XLSX.writeFile(wb, "Data_Akun_Anggota_RAT.xlsx");
});

document.getElementById("btnExportPresensi")?.addEventListener("click", () => {
  const rows = allPresensiMembers.map((m, i) => ({
    No: i + 1, NIK: m.nik, Nama: m.nama || "", Divisi: m.divisi || "", No_HP: m.noHp || "",
    Tahap_1: m.status || "belum", Presensi_Hari_H: (m.checkedIn || m.hadir) ? "HADIR" : "BELUM",
    Waktu_Hadir: m.waktuHadir || "", Diwakili_Oleh: m.diwakiliOleh?.nama ? `${m.diwakiliOleh.nama} (${m.diwakiliOleh.nik})` : ""
  }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), "RekapPresensi");
  XLSX.writeFile(wb, "Rekap_Presensi_RAT_2026.xlsx");
});

document.getElementById("btnExportBingkisan")?.addEventListener("click", () => {
  const rows = bingkisanEligibleMembers.map((m, i) => ({
    No: i + 1, NIK: m.nik, Nama: m.nama || "", Divisi: m.divisi || "",
    Waktu_Hadir: m.waktuHadir || "", Status_Bingkisan: m.bingkisanTaken ? "SUDAH AMBIL" : "BELUM", Waktu_Ambil: m.waktuBingkisan || ""
  }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), "RekapBingkisan");
  XLSX.writeFile(wb, "Rekap_Bingkisan_RAT_2026.xlsx");
});

document.getElementById("btnExportWinners")?.addEventListener("click", () => {
  const rows = winnersList.map((w, i) => ({
    No: i + 1, NIK: w.nik, Nama: w.nama || "", Divisi: w.divisi || "",
    Batch: w.batch || "", Hadiah: w.hadiah || "", Status_Ambil: w.claimed ? "SUDAH DIAMBIL" : "BELUM", Waktu_Ambil: w.claimedTime || ""
  }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), "PemenangDoorprize");
  XLSX.writeFile(wb, "Rekap_Pemenang_Doorprize_RAT.xlsx");
});

// ==================== 1. UPLOAD MASTER ANGGOTA (AUTO DEFAULT USERNAME & PASSWORD = NIK) ====================
document.getElementById("btnUploadMaster")?.addEventListener("click", async () => {
  const btn = document.getElementById("btnUploadMaster");
  const fileInput = document.getElementById("fileMasterExcel");
  const file = fileInput?.files?.[0];
  if (!file) return alert("Pilih file Excel master anggota terlebih dahulu.");
  if (typeof XLSX === "undefined") return alert("Library XLSX (SheetJS) belum termuat di halaman HTML.");

  btn.disabled = true;
  btn.textContent = "⏳ Memproses Excel...";

  try {
    const existingList = await fetchAllMembersFresh();
    const existingMap = {};
    existingList.forEach((m) => { if (m?.nik) existingMap[m.nik] = m; });

    const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: "" });
    const ops = [];
    const indexMap = { ...existingMap };
    let newCount = 0;
    let updatedCount = 0;

    rows.forEach((r) => {
      const clean = {};
      Object.keys(r).forEach((k) => { clean[String(k).trim().toUpperCase().replace(/\s+/g, " ")] = r[k]; });
      const nik = normalizeNik(clean.NIK || clean["NO INDUK"] || clean["NO. INDUK"] || clean["NO_INDUK"]);
      const nama = String(clean.NAMA || clean["NAMA LENGKAP"] || clean["NAMA ANGGOTA"] || "").trim();
      const divisi = String(clean.DIVISI || clean.BAGIAN || clean.DEPT || clean.DEPARTEMEN || "UMUM").trim();
      const noHp = String(clean.NO_HP || clean["NO HP"] || clean.HP || clean["NO. HP"] || clean.WA || "").trim();
      const rawUsername = String(clean.USERNAME || clean["USER NAME"] || clean.USER || "").trim();
      const rawPassword = String(clean.PASSWORD || clean.PASS || clean.KODE || "").trim();
      if (!nik || !nama) return;

      if (existingMap[nik]) {
        const prev = existingMap[nik];
        const finalUsername = rawUsername || prev.username || nik;
        const finalPassword = rawPassword || prev.password || prev.kode || nik;
        const isDefaultPass = finalUsername === nik && finalPassword === nik;

        const updateData = {
          nik,
          nama,
          divisi,
          username: finalUsername,
          password: finalPassword,
          kode: finalPassword,
          isDefaultPass
        };
        if (noHp) updateData.noHp = noHp;
        ops.push({ type: "set", ref: doc(db, "members", nik), data: updateData, options: { merge: true } });
        updatedCount++;
      } else {
        const finalUsername = rawUsername || nik;
        const finalPassword = rawPassword || nik;
        const isDefaultPass = finalUsername === nik && finalPassword === nik;

        ops.push({
          type: "set",
          ref: doc(db, "members", nik),
          data: {
            nik,
            nama,
            divisi,
            noHp,
            username: finalUsername,
            password: finalPassword,
            kode: finalPassword,
            isDefaultPass,
            hadir: false,
            checkedIn: false,
            status: ""
          },
          options: { merge: true }
        });
        newCount++;
      }
      indexMap[nik] = { nik, nama, divisi };
    });

    if (!ops.length) return alert("Tidak ada baris valid (pastikan header: NIK, NAMA, DIVISI).");
    await commitInChunks(ops);

    const indexList = Object.values(indexMap).map((m) => ({ nik: m.nik, nama: m.nama, divisi: m.divisi || "-" }));
    await setDoc(doc(db, "stats", "summary"), { totalCount: indexList.length }, { merge: true });

    let chunkCount = 0;
    let cacheWarn = "";
    try {
      chunkCount = await saveMembersIndexChunks(indexList);
    } catch (cacheErr) {
      console.error("Gagal menyimpan cache/membersIndex_*:", cacheErr);
      cacheWarn = "\n⚠️ Peringatan: Gagal menyimpan cache indeks wakil (cek Firestore Rules untuk koleksi cache).";
    }

    invalidateAdminMembersCache();
    doorprizePoolCache = null;
    fileInput.value = "";
    await syncRegisteredCountFromMembers();
    await loadMasterStats();
    await loadMembersAccountTable(true);
    await loadRegisteredParticipantsAdmin(true);
    alert(`✓ Upload selesai!\n• Anggota baru: ${newCount}\n• Diperbarui: ${updatedCount}\n• Cache indeks wakil: ${chunkCount} chunk${cacheWarn}`);
  } catch (err) {
    alert("Gagal upload master: " + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Upload Master Anggota";
  }
});

// ==================== 2. UPLOAD MANUAL REGISTRASI (FORMAT SAMA DENGAN DOWNLOAD) ====================
document.getElementById("btnUploadManualRegistrasi")?.addEventListener("click", async () => {
  const btn = document.getElementById("btnUploadManualRegistrasi");
  const fileInput = document.getElementById("fileUploadManualRegistrasi");
  const fb = document.getElementById("uploadRegistrasiFeedback");
  const file = fileInput?.files?.[0];
  if (!file) { fb.innerHTML = `<p class="small text-danger">Pilih file Excel manual registrasi terlebih dahulu.</p>`; return; }
  if (typeof XLSX === "undefined") return alert("Library XLSX (SheetJS) belum termuat.");

  btn.disabled = true;
  btn.textContent = "⏳ Membaca Excel...";

  try {
    const existingList = await getMembersAdminCached();
    const existingMap = {};
    existingList.forEach((m) => { if (m?.nik) existingMap[m.nik] = m; });

    const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: "" });
    const ops = [];
    const defaultWaktuDaftar = formatWaktuSekarang(false);
    let appliedHadir = 0, appliedWakil = 0, skippedNotFound = 0, skippedInvalid = 0, skippedWakilInvalid = 0, deltaRegistered = 0;

    rows.forEach((r) => {
      const clean = {};
      Object.keys(r).forEach((k) => { clean[String(k).trim().toUpperCase().replace(/\s+/g, " ")] = r[k]; });
      const nik = normalizeNik(clean.NIK || clean["NO INDUK"] || clean["NO. INDUK"] || clean["NO_INDUK"]);
      if (!nik) return;
      const member = existingMap[nik];
      if (!member) { skippedNotFound++; return; }

      const wasRegistered = member.status === "hadir" || member.status === "mewakilkan";
      const rawStatus = String(clean.STATUS || "").trim().toLowerCase();
      const isHadir = rawStatus === "hadir" || rawStatus.includes("hadir sendiri");
      const isWakil = rawStatus === "mewakilkan" || rawStatus === "wakil" || rawStatus.includes("diwakil");

      const noHpRaw = String(clean.NO_HP || clean["NO HP"] || clean["NO. HP"] || clean.HP || clean.WA || "").trim();
      const noHp = noHpRaw === "-" ? "" : noHpRaw;

      const cdtRaw = String(clean.CDT || "").trim();
      const isCdt = !cdtRaw || cdtRaw === "-" ? "Tidak" : cdtRaw;

      const wakilRaw = clean.DIWAKILI_OLEH ?? clean["DIWAKILI OLEH"] ?? clean.DIWAKILI ?? clean.WAKIL_NIK ?? clean["NIK WAKIL"] ?? clean.WAKIL ?? "";
      const wakilNik = extractNikFromWakilField(wakilRaw);

      const waktuRaw = String(clean.WAKTU_DAFTAR || clean["WAKTU DAFTAR"] || clean.WAKTU || "").trim();
      const waktuDaftar = !waktuRaw || waktuRaw === "-" ? defaultWaktuDaftar : waktuRaw;

      if (isHadir) {
        const updateData = { status: "hadir", isCdt, waktuDaftar };
        if (noHp) updateData.noHp = noHp;
        ops.push({ type: "update", ref: doc(db, "members", nik), data: updateData });
        appliedHadir++;
        if (!wasRegistered) deltaRegistered++;
      } else if (isWakil) {
        const wakilMember = wakilNik ? existingMap[wakilNik] : null;
        if (!wakilMember || wakilNik === nik) { skippedWakilInvalid++; return; }
        const updateData = {
          status: "mewakilkan",
          waktuDaftar,
          diwakiliOleh: { nik: wakilMember.nik, nama: wakilMember.nama, divisi: wakilMember.divisi || "-" }
        };
        if (noHp) updateData.noHp = noHp;
        ops.push({ type: "update", ref: doc(db, "members", nik), data: updateData });
        ops.push({
          type: "set", ref: doc(db, "members", wakilMember.nik),
          data: { mewakiliList: { [nik]: { nik: member.nik, nama: member.nama, divisi: member.divisi || "-", waktu: waktuDaftar } } },
          options: { merge: true }
        });
        appliedWakil++;
        if (!wasRegistered) deltaRegistered++;
      } else {
        skippedInvalid++;
      }
    });

    if (!ops.length) {
      fb.innerHTML = `<div style="background:#fef3c7; border:1.5px solid #f59e0b; padding:10px; border-radius:8px;">
        ⚠️ Tidak ada data registrasi yang diterapkan.<br/>
        <span class="small">Total baris dibaca: <strong>${rows.length}</strong> | NIK tidak ada di Master: <strong>${skippedNotFound}</strong> | Format Status salah: <strong>${skippedInvalid}</strong> | Diwakili_Oleh tidak valid: <strong>${skippedWakilInvalid}</strong></span>
      </div>`;
      return;
    }

    await commitInChunks(ops);
    if (deltaRegistered > 0) {
      await adjustStatsSummary({ terdaftarRegCount: increment(deltaRegistered) });
    }
    invalidateAdminMembersCache();
    fileInput.value = "";
    fb.innerHTML = `<div style="background:#dcfce7; border:1.5px solid #16a34a; padding:10px; border-radius:8px;">✅ Hadir: <strong>${appliedHadir}</strong> | Mewakilkan: <strong>${appliedWakil}</strong> (Dilewati — NIK tidak ada: ${skippedNotFound}, Status salah: ${skippedInvalid}, Wakil invalid: ${skippedWakilInvalid})</div>`;
    await loadRegisteredParticipantsAdmin(true);
    await loadPresensiData(true);
    await loadMasterStats();
  } catch (err) {
    fb.innerHTML = `<p class="small text-danger">Gagal upload registrasi: ${escapeHtml(err.message)}</p>`;
  } finally {
    btn.disabled = false;
    btn.textContent = "Upload & Terapkan Registrasi";
  }
});

// ==================== 3. UPLOAD MANUAL PRESENSI ====================
document.getElementById("btnUploadManualPresensi")?.addEventListener("click", async () => {
  const btn = document.getElementById("btnUploadManualPresensi");
  const fileInput = document.getElementById("fileUploadManualPresensi");
  const fb = document.getElementById("uploadPresensiFeedback");
  const file = fileInput?.files?.[0];
  if (!file) { fb.innerHTML = `<p class="small text-danger">Pilih file Excel backup presensi terlebih dahulu.</p>`; return; }
  if (typeof XLSX === "undefined") return alert("Library XLSX (SheetJS) belum termuat.");

  btn.disabled = true;
  btn.textContent = "⏳ Membaca Excel...";

  try {
    const existingList = await getMembersAdminCached();
    const existingMap = {};
    existingList.forEach((m) => { if (m?.nik) existingMap[m.nik] = m; });

    const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: "" });
    const ops = [];
    const defaultWaktu = formatWaktuSekarang(true);
    let appliedCount = 0, skippedNotFound = 0, skippedNotRegistered = 0, deltaCheckedIn = 0;

    rows.forEach((r) => {
      const clean = {};
      Object.keys(r).forEach((k) => { clean[String(k).trim().toUpperCase().replace(/\s+/g, " ")] = r[k]; });
      const nik = normalizeNik(clean.NIK || clean["NO INDUK"] || clean["NO. INDUK"] || clean["NO_INDUK"]);
      if (!nik) return;
      const member = existingMap[nik];
      if (!member) { skippedNotFound++; return; }
      if (member.status !== "hadir") { skippedNotRegistered++; return; }

      const wasCheckedIn = Boolean(member.checkedIn || member.hadir);
      const waktuHadir = String(clean.WAKTU || clean["WAKTU HADIR"] || defaultWaktu).trim();
      ops.push({ type: "update", ref: doc(db, "members", nik), data: { checkedIn: true, hadir: true, waktuHadir } });
      appliedCount++;
      if (!wasCheckedIn) deltaCheckedIn++;
    });

    if (!ops.length) {
      fb.innerHTML = `<div style="background:#fef3c7; border:1.5px solid #f59e0b; padding:10px; border-radius:8px;">⚠️ Tidak ada presensi yang diterapkan. (Belum registrasi Hadir: ${skippedNotRegistered})</div>`;
      return;
    }

    await commitInChunks(ops);
    if (deltaCheckedIn > 0) {
      await adjustStatsSummary({ hadirFisikCount: increment(deltaCheckedIn) });
    }
    invalidateAdminMembersCache();
    doorprizePoolCache = null;
    fileInput.value = "";
    fb.innerHTML = `<div style="background:#dcfce7; border:1.5px solid #16a34a; padding:10px; border-radius:8px;">✅ Berhasil menerapkan presensi untuk <strong>${appliedCount}</strong> anggota!</div>`;
    await loadPresensiData(true);
    await loadMasterStats();
  } catch (err) {
    fb.innerHTML = `<p class="small text-danger">Gagal upload backup presensi: ${escapeHtml(err.message)}</p>`;
  } finally {
    btn.disabled = false;
    btn.textContent = "Upload & Terapkan Presensi";
  }
});

// ==================== 4. HAPUS & RESET MASTER / PRESENSI ====================
document.getElementById("btnDeleteSingleMember")?.addEventListener("click", async () => {
  const raw = (document.getElementById("delSingleNik").value || "").trim();
  if (!isStrictNik6(raw)) return alert("Masukkan NIK 6 digit angka yang akan dihapus.");
  const nik = raw;
  if (!confirm(`Hapus data anggota NIK ${nik}?`)) return;
  if (!(await verifyAdminPassword(`menghapus anggota NIK ${nik}`))) return;

  const targetSnap = await getDoc(doc(db, "members", nik));
  const targetData = targetSnap.exists() ? targetSnap.data() : null;
  const wasRegistered = targetData?.status === "hadir" || targetData?.status === "mewakilkan";
  const wasCheckedIn = Boolean(targetData?.checkedIn || targetData?.hadir);

  await deleteDoc(doc(db, "members", nik));
  await adjustStatsSummary({
    totalCount: increment(-1),
    ...(wasRegistered ? { terdaftarRegCount: increment(-1) } : {}),
    ...(wasCheckedIn ? { hadirFisikCount: increment(-1) } : {})
  });

  document.getElementById("delSingleNik").value = "";
  clearMembersIndexCache();
  invalidateAdminMembersCache();
  doorprizePoolCache = null;
  await loadMasterStats();
  await loadMembersAccountTable(true);
  await loadRegisteredParticipantsAdmin(true);
  alert(`✓ Anggota NIK ${nik} berhasil dihapus.`);
});

document.getElementById("btnDeleteAllMembers")?.addEventListener("click", async () => {
  if (!confirm("PERINGATAN: Hapus SELURUH data master anggota? Tindakan ini tidak dapat dibatalkan!")) return;
  if (!(await verifyAdminPassword("MENGHAPUS SELURUH data master anggota"))) return;
  const snap = await getDocs(collection(db, "members"));
  const ops = snap.docs.map((d) => ({ type: "delete", ref: d.ref }));
  await commitInChunks(ops);
  await Promise.all([
    setDoc(doc(db, "stats", "summary"), { totalCount: 0, terdaftarRegCount: 0, hadirFisikCount: 0, kuasaSahCount: 0, hadirCount: 0 }, { merge: true }),
    setDoc(doc(db, "cache", "membersIndex_meta"), { chunkCount: 0, totalMembers: 0, updatedAt: Date.now() })
  ]);
  clearMembersIndexCache();
  invalidateAdminMembersCache();
  doorprizePoolCache = null;
  await loadMasterStats();
  await loadMembersAccountTable(true);
  await loadRegisteredParticipantsAdmin(true);
  alert("✓ Seluruh data master anggota berhasil dihapus.");
});

async function resetAllPresensiHandler() {
  if (!confirm("Reset semua status presensi hari-H dan bingkisan?")) return;
  if (!(await verifyAdminPassword("mereset semua data presensi hari-H"))) return;
  const snap = await getDocs(collection(db, "members"));
  const ops = snap.docs.map((d) => ({
    type: "update", ref: d.ref,
    data: { checkedIn: false, hadir: false, waktuHadir: "", bingkisanTaken: false, waktuBingkisan: "" }
  }));
  await commitInChunks(ops);
  invalidateAdminMembersCache();
  doorprizePoolCache = null;
  await loadPresensiData(true);
  await loadMasterStats();
  alert("✓ Semua data presensi hari-H telah direset.");
}
document.getElementById("btnResetAllPresensi")?.addEventListener("click", resetAllPresensiHandler);
document.getElementById("btnResetAllPresensiAdmin")?.addEventListener("click", resetAllPresensiHandler);

// Materi Admin
function renderMaterialsAdminTable() {
  const tbody = document.getElementById("adminMateriTableBody");
  if (!tbody) return;
  if (!allMaterials.length) {
    tbody.innerHTML = `<tr><td colspan="4" class="text-center muted">Belum ada dokumen.</td></tr>`;
    return;
  }
  tbody.innerHTML = allMaterials.map((m) => `
    <tr>
      <td><span class="badge badge-primary">${escapeHtml(m.kategori)}</span></td>
      <td><strong>${escapeHtml(m.judul)}</strong></td>
      <td><a href="${escapeHtml(m.url)}" target="_blank" rel="noopener">Lihat Link</a></td>
      <td><button type="button" class="btn btn-danger btn-sm" onclick="deleteMateriAdmin('${m.id}')">Hapus</button></td>
    </tr>
  `).join("");
}

document.getElementById("btnAddMateri")?.addEventListener("click", async () => {
  const kategori = document.getElementById("matKategori").value;
  const judul = document.getElementById("matJudul").value.trim();
  const url = document.getElementById("matUrl").value.trim();
  const deskripsi = document.getElementById("matDesc").value.trim();
  if (!judul || !url) return alert("Judul & Tautan wajib diisi.");
  await addDoc(collection(db, "materials"), { kategori, judul, url, deskripsi, createdAt: Date.now() });
  await setDoc(doc(db, "stats", "summary"), { materiCount: increment(1) }, { merge: true });
  document.getElementById("matJudul").value = "";
  document.getElementById("matUrl").value = "";
  document.getElementById("matDesc").value = "";
  await loadMaterialsData();
  alert("✓ Dokumen berhasil ditambahkan!");
});

window.deleteMateriAdmin = async (id) => {
  if (!confirm("Hapus dokumen ini?")) return;
  await deleteDoc(doc(db, "materials", id));
  await setDoc(doc(db, "stats", "summary"), { materiCount: increment(-1) }, { merge: true });
  await loadMaterialsData();
};

// Doorprize Admin
async function loadDoorprizeAdmin(preferredBatch = null) {
  const [pSnap, wSnap] = await Promise.all([
    getDocs(collection(db, "doorprize_prizes")),
    getDocs(collection(db, "doorprize_winners"))
  ]);
  prizesList = pSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  winnersList = wSnap.docs.map((d) => ({ id: d.id, ...d.data() }));

  const batchesMap = {};
  prizesList.forEach((p) => {
    const b = (p.batch || "BATCH 1").trim();
    if (!batchesMap[b]) batchesMap[b] = { batch: b, items: [], totalQty: 0, totalSisa: 0 };
    const qty = Number(p.qty) || 0;
    const won = Number(p.won) || 0;
    batchesMap[b].items.push({ ...p, sisa: Math.max(0, qty - won) });
    batchesMap[b].totalQty += qty;
    batchesMap[b].totalSisa += Math.max(0, qty - won);
  });

  const batchNames = Object.keys(batchesMap).sort((a, b) => {
    if (a === "BATCH TAMBAHAN") return 1;
    if (b === "BATCH TAMBAHAN") return -1;
    return a.localeCompare(b, undefined, { numeric: true });
  });

  const sel = document.getElementById("selectDrawBatch");
  const resetSel = document.getElementById("selectResetBatch");
  if (sel) {
    sel.innerHTML = batchNames.length
      ? batchNames.map((b) => `<option value="${escapeHtml(b)}">${escapeHtml(b)} (Sisa: ${batchesMap[b].totalSisa}/${batchesMap[b].totalQty})</option>`).join("")
      : `<option value="">-- Belum ada hadiah --</option>`;

    if (preferredBatch && batchesMap[preferredBatch] && batchesMap[preferredBatch].totalSisa > 0) {
      sel.value = preferredBatch;
    } else {
      const nextAvailable = batchNames.find((b) => batchesMap[b].totalSisa > 0);
      if (nextAvailable) sel.value = nextAvailable;
    }
  }
  if (resetSel) {
    resetSel.innerHTML = `<option value="none" selected>-- Pilih Reset --</option>` +
      batchNames.map((b) => `<option value="${escapeHtml(b)}">Reset ${escapeHtml(b)}</option>`).join("") +
      `<option value="ALL">⚠️ RESET ALL</option>`;
  }

  const tbody = document.getElementById("adminUploadedPrizesBody");
  if (tbody) {
    tbody.innerHTML = prizesList.length
      ? prizesList.map((p) => `
          <tr>
            <td><span class="badge ${p.batch === "BATCH TAMBAHAN" ? "badge-gold" : "badge-primary"}">${escapeHtml(p.batch)}</span></td>
            <td><strong>${escapeHtml(p.hadiah)}</strong></td>
            <td>${p.qty}</td>
            <td>${p.won || 0}</td>
            <td><span class="badge badge-success">${Math.max(0, p.qty - (p.won || 0))}</span></td>
          </tr>
        `).join("")
      : `<tr><td colspan="5" class="text-center muted">Belum ada hadiah.</td></tr>`;
  }
  renderDoorprizeWinnersTable(false);
}

document.getElementById("btnUploadPrizes")?.addEventListener("click", async () => {
  const file = document.getElementById("filePrizeExcel").files[0];
  if (!file) return alert("Pilih file Excel hadiah.");
  if (!confirm("Upload baru akan menimpa daftar hadiah lama. Lanjutkan?")) return;

  const oldSnap = await getDocs(collection(db, "doorprize_prizes"));
  const ops = oldSnap.docs.map((d) => ({ type: "delete", ref: d.ref }));

  const wb = XLSX.read(await file.arrayBuffer());
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]);
  rows.forEach((r, i) => {
    const clean = {};
    Object.keys(r).forEach((k) => clean[k.trim().toUpperCase()] = r[k]);
    const hadiah = String(clean.HADIAH || "").trim();
    if (hadiah) {
      ops.push({
        type: "set",
        ref: doc(db, "doorprize_prizes", `p_${i + 1}`),
        data: { batch: String(clean.BATCH || "BATCH 1").trim(), hadiah, qty: Number(clean.QTY || 1), won: 0, gambar: String(clean.GAMBAR || "").trim() }
      });
    }
  });
  await commitInChunks(ops);
  document.getElementById("filePrizeExcel").value = "";
  await loadDoorprizeAdmin();
  alert("✓ Daftar hadiah berhasil diunggah!");
});

document.getElementById("btnStartDraw")?.addEventListener("click", async () => {
  if (isDrawing || !isAdminUser) return;
  const selectedBatch = document.getElementById("selectDrawBatch").value;
  if (!selectedBatch) return alert("Pilih batch hadiah.");

  const prizeSlots = [];
  prizesList.filter((p) => (p.batch || "BATCH 1").trim() === selectedBatch).forEach((p) => {
    const sisa = Math.max(0, (Number(p.qty) || 0) - (Number(p.won) || 0));
    for (let i = 0; i < sisa; i++) prizeSlots.push({ prizeId: p.id, batch: selectedBatch, hadiah: p.hadiah, gambar: p.gambar || "" });
  });
  if (!prizeSlots.length) return alert("Hadiah batch ini sudah habis.");

  isDrawing = true;
  const btn = document.getElementById("btnStartDraw");
  btn.disabled = true;

  try {
    if (!doorprizePoolCache) {
      const q = query(collection(db, "members"), where("checkedIn", "==", true));
      const memSnap = await getDocs(q);
      doorprizePoolCache = memSnap.docs.map((d) => ({ nik: d.data().nik, nama: d.data().nama, divisi: d.data().divisi || "-" }));
    }

    const wonNiks = new Set(winnersList.map((w) => w.nik));
    const pool = doorprizePoolCache.filter((m) => !wonNiks.has(m.nik));
    if (!pool.length) return alert("Tidak ada peserta hadir yang belum menang.");
    if (pool.length < prizeSlots.length) prizeSlots.length = pool.length;

    await setDoc(doc(db, "doorprize", "liveState"), {
      status: "rolling",
      batch: selectedBatch,
      hadiah: `Undian ${selectedBatch}`,
      totalBatchQty: prizeSlots.length,
      gambar: prizeSlots[0].gambar || ""
    });
    await new Promise((r) => setTimeout(r, 1500));

    const availableSlots = [...prizeSlots];
    const remainingPool = [...pool];
    const pairedResults = [];

    for (let i = remainingPool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [remainingPool[i], remainingPool[j]] = [remainingPool[j], remainingPool[i]];
    }

    for (let i = 0; i < availableSlots.length; i++) {
      pairedResults.push({ member: remainingPool[i], slot: availableSlots[i] });
    }

    const ops = [];
    const waktu = formatWaktuSekarang(false);
    const winnersOut = [];
    const prizeInc = {};

    for (const { member: m, slot: s } of pairedResults) {
      const rec = {
        nik: m.nik, nama: m.nama, divisi: m.divisi || "-", batch: s.batch,
        hadiah: s.hadiah, gambar: s.gambar, prizeId: s.prizeId, claimed: false, claimedTime: "", waktu
      };
      winnersOut.push(rec);
      prizeInc[s.prizeId] = (prizeInc[s.prizeId] || 0) + 1;
      ops.push({ type: "set", ref: doc(collection(db, "doorprize_winners")), data: rec });
    }

    Object.entries(prizeInc).forEach(([pid, inc]) => {
      ops.push({ type: "update", ref: doc(db, "doorprize_prizes", pid), data: { won: increment(inc) } });
    });

    ops.push({
      type: "set", ref: doc(db, "doorprize", "liveState"),
      data: { status: "batch_winners", batch: selectedBatch, hadiah: `Pemenang ${selectedBatch} (${winnersOut.length} Orang)`, gambar: prizeSlots[0].gambar || "", winners: winnersOut }
    });

    ops.push({ type: "set", ref: doc(db, "stats", "summary"), data: { winnerCount: increment(winnersOut.length) }, options: { merge: true } });

    await commitInChunks(ops);
    await loadDoorprizeAdmin();
  } finally {
    isDrawing = false;
    btn.disabled = false;
  }
});

// ==================== MODE FULL SCREEN LAYAR PANGGUNG ====================
const btnToggleStageFs = document.getElementById("btnToggleStageFullscreen");
function updateStageFullscreenBtnLabel() {
  if (!btnToggleStageFs) return;
  const isFs = document.body.classList.contains("stage-fullscreen");
  btnToggleStageFs.innerHTML = isFs ? "&#x2715; Keluar Layar Penuh" : "&#x26F6; Layar Penuh";
}

btnToggleStageFs?.addEventListener("click", async () => {
  const isActive = document.body.classList.toggle("stage-fullscreen");
  updateStageFullscreenBtnLabel();
  try {
    if (isActive && document.documentElement.requestFullscreen) await document.documentElement.requestFullscreen();
    else if (!isActive && document.fullscreenElement) await document.exitFullscreen();
  } catch (err) {
    console.warn("Browser fullscreen API tidak tersedia:", err);
  }
});

document.getElementById("btnStageStartDraw")?.addEventListener("click", () => {
  if (!isAdminUser || isDrawing) return;
  document.getElementById("btnStartDraw")?.click();
});

document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement && document.body.classList.contains("stage-fullscreen")) {
    document.body.classList.remove("stage-fullscreen");
    updateStageFullscreenBtnLabel();
  }
});

// ==================== INISIALISASI AWAL ====================
syncAuthUI();
if (!isAnyUserAuthenticated()) {
  unifiedLoginModal.classList.remove("hidden");
  setTimeout(() => document.getElementById("unifiedLoginUser")?.focus(), 150);
}
loadDashboardData();
