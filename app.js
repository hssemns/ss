"use strict";

// ==================== KONFIGURASI ====================
const DEFAULT_WEBHOOK_URL = "https://script.google.com/macros/s/AKfycbzwytc-6AzWLm4GwkgJgVj5h7lydLYPwmlhAJHSyFRzbh5zc3Rjny9oHHC8Td9pFENLMg/exec";
const STORAGE_KEYS = {
  WEBHOOK: "bkp_security_webhook_url_v2",
  SETTINGS: "bkp_security_settings_v2",
  ONDUTY: "bkp_security_onduty_v2",
  LOGS: "bkp_security_logs_v2",
  OUTBOX: "bkp_security_outbox_v2",
  ADMIN_SESSION: "bkp_security_admin_session_v2"
};
const ADMIN_TOKEN_KEY = "bkp_security_admin_token_v2";
const ADMIN_EXPIRES_KEY = "bkp_security_admin_expires_v2";
const MAX_PHOTOS = 20;
const MAX_VOLUME_LITER = 50000;
const AUDIT_PAGE_SIZE = 100;

const STANDARD_AREAS = [
  { key: "kantor", title: "1. Kantor 1 & Kantor 2", items: ["Pintu & jendela terkunci", "Tidak ada kebocoran / bau mencurigakan", "Lampu & peralatan kantor aman"] },
  { key: "mess", title: "2. Mess Karyawan (Lantai 2)", items: ["Akses tangga aman & terkunci", "Tidak ada aktivitas mencurigakan", "Lampu & lingkungan bersih"] },
  { key: "gudangMaterial", title: "3. Gudang Material", items: ["Pintu & gembok terkunci utuh", "Segel tidak rusak", "Tidak ada tanda pembobolan"] },
  { key: "gudangBan", title: "4. Gudang Ban", items: ["Pintu & gembok terkunci utuh", "Segel utuh & tidak ada ban di luar tempat", "Area sekitar bersih & terang"] },
  { key: "kendaraan", title: "5. Kendaraan / Unit Bermalam", items: ["Jumlah unit sesuai catatan pos", "Semua pintu & kabin terkunci", "Tidak ada kebocoran / bagian hilang"] },
  { key: "pagar", title: "6. Pagar Keliling & Gate Utama", items: ["Pagar keliling utuh (tidak rusak/berlubang)", "Gate utama terkunci / terawasi", "Tidak ada orang asing di sekitar yard"] }
];

let appState = {
  settings: {
    BADGE_LOKASI: "BKP YARD • POS SECURITY",
    NAMA_VENDOR: "PT. DUTA PENGAMANAN RIAU (PT. DPR)",
    SINGKATAN_VENDOR: "PT. DPR",
    JUDUL_UTAMA: "FORMULIR SERAH TERIMA JAGAAN SHIFT",
    SUBJUDUL: "BKP YARD SP. PERAWANG — OMSS PROJECT"
  },
  daftarPetugas: [],
  officerPhotos: {},
  onDuty: { duty1: "-", duty2: "-", shift: "-", updatedAt: "-" },
  logs: [],
  lastError: ""
};

const photoBuffers = { handover: [], patrol: [], goods: [] };
let autoRefreshTimer = null;
let dashFilterPeriod = "all";
let dashChartMode = "auto";
let lightboxState = { urls: [], index: 0, title: "", subtitle: "" };
let pendingAdminTab = null;
let lastReceiptText = "";
let isProcessingOutbox = false;
let dashRenderTimer = null;
let auditLimit = AUDIT_PAGE_SIZE;

// ==================== SECURITY: XSS SANITIZER ====================
function escapeHtml(unsafe) {
  return String(unsafe ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function sanitizeSafeUrl(url) {
  const s = String(url || "").trim();
  return /^https?:\/\//i.test(s) ? s : "#";
}

// ==================== INDEXEDDB ====================
let _idbPromise = null;
function getPhotoDB() {
  if (_idbPromise) return _idbPromise;
  _idbPromise = new Promise((resolve, reject) => {
    if (!window.indexedDB) return reject(new Error("IndexedDB tidak tersedia"));
    const req = indexedDB.open("bkp_security_db", 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("photos")) db.createObjectStore("photos", { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return _idbPromise;
}
async function idbPutPhoto(key, data) {
  const db = await getPhotoDB();
  return new Promise((res, rej) => {
    const tx = db.transaction("photos", "readwrite");
    tx.objectStore("photos").put({ id: key, data, savedAt: Date.now() });
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
}
async function idbGetPhoto(key) {
  const db = await getPhotoDB();
  return new Promise((res, rej) => {
    const tx = db.transaction("photos", "readonly");
    const req = tx.objectStore("photos").get(key);
    req.onsuccess = () => res(req.result ? req.result.data : null);
    req.onerror = () => rej(req.error);
  });
}
async function idbDeletePhoto(key) {
  try {
    const db = await getPhotoDB();
    return new Promise((res, rej) => {
      const tx = db.transaction("photos", "readwrite");
      tx.objectStore("photos").delete(key);
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  } catch (e) {}
}

// ==================== AUDIO NOTIFICATION & CRITICAL ALERT ENGINE ====================
let soundEnabled = localStorage.getItem("bkp_security_sound_enabled") !== "false";
let sharedAudioCtx = null;
let hasBaselineSync = false;
const seenReportSignatures = new Set();

function getAudioContext() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioCtx) sharedAudioCtx = new AudioCtx();
  if (sharedAudioCtx.state === "suspended") {
    sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

["click", "touchstart", "keydown"].forEach(evt => {
  document.addEventListener(evt, () => {
    if (soundEnabled) getAudioContext();
  }, { once: true, passive: true });
});

function updateSoundButtonUI() {
  const btn = document.getElementById("btnSoundToggle");
  const icon = document.getElementById("soundIcon");
  const label = document.getElementById("soundLabel");
  if (!btn || !icon || !label) return;

  if (soundEnabled) {
    btn.className = "px-2.5 py-1 rounded-lg text-[11px] font-bold bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200 border border-emerald-400/40 flex items-center gap-1 transition";
    icon.textContent = "🔔";
    label.textContent = "Suara ON";
  } else {
    btn.className = "px-2.5 py-1 rounded-lg text-[11px] font-bold bg-slate-700/60 hover:bg-slate-700 text-slate-300 border border-slate-500/40 flex items-center gap-1 transition";
    icon.textContent = "🔕";
    label.textContent = "Suara OFF";
  }
}

function toggleSoundAlert() {
  soundEnabled = !soundEnabled;
  localStorage.setItem("bkp_security_sound_enabled", String(soundEnabled));
  updateSoundButtonUI();
  if (soundEnabled) {
    getAudioContext();
    playSecuritySound("patrol");
    showToast("🔔 Notifikasi suara diaktifkan.");
  } else {
    showToast("🔕 Notifikasi suara dimatikan.");
  }
}

function playSecuritySound(mode) {
  if (!soundEnabled) return;
  const ctx = getAudioContext();
  if (!ctx) return;

  const now = ctx.currentTime;

  if (mode === "alert") {
    for (let i = 0; i < 3; i++) {
      const start = now + i * 0.42;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(880, start);
      osc.frequency.linearRampToValueAtTime(1180, start + 0.16);
      osc.frequency.linearRampToValueAtTime(740, start + 0.34);

      gain.gain.setValueAtTime(0.001, start);
      gain.gain.exponentialRampToValueAtTime(0.28, start + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.36);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.37);
    }
  } else {
    const notes = [659.25, 880];
    notes.forEach((freq, idx) => {
      const start = now + idx * 0.16;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, start);

      gain.gain.setValueAtTime(0.001, start);
      gain.gain.exponentialRampToValueAtTime(0.22, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.28);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.3);
    });
  }
}

function testAlertSounds() {
  soundEnabled = true;
  localStorage.setItem("bkp_security_sound_enabled", "true");
  updateSoundButtonUI();
  getAudioContext();
  playSecuritySound("patrol");
  showToast("🔔 Tes 1/2: Bunyi notifikasi patroli masuk...");
  setTimeout(() => {
    playSecuritySound("alert");
    showToast("🚨 Tes 2/2: Bunyi SIRINE ALERT situasi tidak aman!");
  }, 1100);
}

function buildLogSignature(item) {
  return [
    item.id || "",
    item.tanggal || "",
    item.jam || "",
    item.masuk1 || item.petugas1 || "",
    item.catatan || ""
  ].join("|");
}

function isUnsafeReport(item) {
  const status = String(item.status || "").toUpperCase();
  const cctv = String(item.cctv || "").toLowerCase();
  const catatan = String(item.catatan || "").toLowerCase();
  return status.includes("⚠️")
    || status.includes("PERHATIAN")
    || status.includes("DITAHAN")
    || status.includes("DITOLAK")
    || (cctv && cctv !== "-" && cctv !== "semua aktif")
    || catatan.includes("ada masalah");
}

function evaluateIncomingReportsSound(logs) {
  if (!Array.isArray(logs) || logs.length === 0) return;

  if (!hasBaselineSync) {
    logs.forEach(item => seenReportSignatures.add(buildLogSignature(item)));
    hasBaselineSync = true;
    return;
  }

  const freshItems = [];
  logs.forEach(item => {
    const sig = buildLogSignature(item);
    if (!seenReportSignatures.has(sig)) {
      seenReportSignatures.add(sig);
      freshItems.push(item);
    }
  });

  if (freshItems.length === 0) return;

  const unsafeItem = freshItems.find(isUnsafeReport);
  if (unsafeItem) {
    playSecuritySound("alert");
    const petugas = unsafeItem.masuk1 || unsafeItem.petugas1 || "-";
    showToast(`🚨 ALERT SITUASI TIDAK AMAN! (${petugas} • ${unsafeItem.status || "Perlu Perhatian"})`);
    return;
  }

  const patrolItem = freshItems.find(item => classifyLogType(item) === "patrol");
  const targetItem = patrolItem || freshItems[0];
  const petugas = targetItem.masuk1 || targetItem.petugas1 || "-";
  const jenisLabel = patrolItem ? "Laporan Patroli Rutin" : "Laporan Operasional";
  playSecuritySound("patrol");
  showToast(`🔔 ${jenisLabel} baru masuk dari ${petugas} (${targetItem.jam || "Baru saja"}).`);
}

// ==================== INIT ====================
document.addEventListener("DOMContentLoaded", () => {
  startLiveClock();
  updateSoundButtonUI();
  updateAdminLockUI();
  applyRoleModeIfRequested();
  initPatrolHourlyReminder();
  renderStandardAreas();
  prefillAllDateTimes();
  loadCachedState();
  applySettingsToUI();
  applyOnDutyToUI();
  setupFormListeners();
  setupAdminTools();
  setupNumericGuards();
  setupDebouncedSearch();
  setupAuditFilterReset();
  updateOutboxBanner();
  renderDashboard();
  syncFromGoogleSheet(false).then(() => {
    if (getOutboxQueue().length > 0) processOutboxQueue(false);
  });
  window.addEventListener("online", () => {
    if (getOutboxQueue().length > 0) {
      showToast("🌐 Koneksi internet kembali aktif. Mengirim ulang laporan tertunda...");
      processOutboxQueue(false);
    }
  });
});

function setupNumericGuards() {
  ["volume", "pVolume", "gSolarLiter"].forEach(n => {
    document.querySelectorAll(`input[name="${n}"]`).forEach(el => {
      el.min = "0";
      el.max = String(MAX_VOLUME_LITER);
    });
  });
}

function setupDebouncedSearch() {
  const inp = document.getElementById("dashSearchInput");
  if (!inp) return;
  inp.oninput = null;
  inp.addEventListener("input", () => {
    clearTimeout(dashRenderTimer);
    dashRenderTimer = setTimeout(renderDashboard, 300);
  });
}

function setupAuditFilterReset() {
  const sel = document.getElementById("auditFilterType");
  if (sel) sel.addEventListener("change", () => { auditLimit = AUDIT_PAGE_SIZE; });
}

function startLiveClock() {
  const el = document.getElementById("hdrLiveClock");
  if (!el) return;
  const tick = () => {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    el.textContent = `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()} • ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} WIB`;
  };
  tick();
  setInterval(tick, 1000);
}

function toggleWallboardMode() {
  document.body.classList.toggle("wallboard-active");
  const active = document.body.classList.contains("wallboard-active");
  if (active && document.documentElement.requestFullscreen && !document.fullscreenElement) {
    document.documentElement.requestFullscreen().catch(() => {});
  } else if (!active && document.fullscreenElement && document.exitFullscreen) {
    document.exitFullscreen().catch(() => {});
  }
  showToast(active ? "🖥️ Mode Layar Penuh diaktifkan." : "Tampilan kembali ke mode standar.");
}

// ==================== ADMIN AUTH ====================
function isAdminSessionValid() {
  try {
    if (sessionStorage.getItem(STORAGE_KEYS.ADMIN_SESSION) !== "true") return false;
    const exp = parseInt(sessionStorage.getItem(ADMIN_EXPIRES_KEY) || "0", 10);
    if (exp && Date.now() > exp) {
      sessionStorage.removeItem(STORAGE_KEYS.ADMIN_SESSION);
      sessionStorage.removeItem(ADMIN_TOKEN_KEY);
      sessionStorage.removeItem(ADMIN_EXPIRES_KEY);
      return false;
    }
    return true;
  } catch (e) { return false; }
}
function isAdminUnlocked() { return isAdminSessionValid(); }

function updateAdminLockUI() {
  const unlocked = isAdminUnlocked();
  const lockAudit = document.getElementById("lockIconAudit");
  const lockSetup = document.getElementById("lockIconSetup");
  const btnLock = document.getElementById("btnAdminLockStatus");
  const adminControls = document.getElementById("adminHeaderControls");

  if (lockAudit) lockAudit.textContent = unlocked ? "🔓" : "🔒";
  if (lockSetup) lockSetup.textContent = unlocked ? "🔓" : "🔒";
  if (btnLock) btnLock.classList.toggle("hidden", !unlocked);

  if (adminControls) {
    const mode = getUrlMode();
    const showControls = unlocked && mode !== "petugas" && mode !== "dashboard";
    adminControls.classList.toggle("hidden", !showControls);
    adminControls.classList.toggle("flex", showControls);
  }
}

function requireAdminAccess(targetTabId) {
  if (isAdminUnlocked()) return true;
  pendingAdminTab = targetTabId;
  const modal = document.getElementById("adminAuthModal");
  const inp = document.getElementById("inputAdminPin");
  const err = document.getElementById("adminAuthError");
  if (err) { err.textContent = ""; err.classList.add("hidden"); }
  if (inp) inp.value = "";
  if (modal) modal.classList.remove("hidden");
  setTimeout(() => inp?.focus(), 80);
  return false;
}

function closeAdminAuthModal() {
  document.getElementById("adminAuthModal")?.classList.add("hidden");
  pendingAdminTab = null;
}

async function submitAdminPin(e) {
  e.preventDefault();
  const inp = document.getElementById("inputAdminPin");
  const errEl = document.getElementById("adminAuthError");
  const btn = document.getElementById("btnVerifyAdmin");
  const pin = String(inp?.value || "").trim();
  if (!pin) return;
  if (btn) { btn.disabled = true; btn.textContent = "Memeriksa..."; }
  if (errEl) errEl.classList.add("hidden");

  try {
    const res = await fetch(getActiveWebhookUrl(), {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action: "verify_admin", pin })
    });
    const json = await res.json();
    if (json.status === "success") {
      sessionStorage.setItem(STORAGE_KEYS.ADMIN_SESSION, "true");
      if (json.token) sessionStorage.setItem(ADMIN_TOKEN_KEY, json.token);
      if (json.expiresAt) sessionStorage.setItem(ADMIN_EXPIRES_KEY, String(json.expiresAt));
      updateAdminLockUI();
      const target = pendingAdminTab || "tab-audit";
      closeAdminAuthModal();
      showToast("🔓 Akses Admin/IT dibuka.");
      switchTab(target, true);
    } else {
      throw new Error(json.message || "PIN Admin/IT salah.");
    }
  } catch (err) {
    const msg = String(err.message || "");
    const isNetwork = msg.includes("Failed to fetch") || msg.includes("NetworkError") || msg.includes("Load failed");
    if (errEl) {
      errEl.textContent = isNetwork
        ? "❌ Server tidak dapat dihubungi. Akses Admin/IT memerlukan koneksi internet."
        : "❌ " + msg;
      errEl.classList.remove("hidden");
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "Verifikasi & Buka"; }
  }
}

function lockAdminSession() {
  try {
    sessionStorage.removeItem(STORAGE_KEYS.ADMIN_SESSION);
    sessionStorage.removeItem(ADMIN_TOKEN_KEY);
    sessionStorage.removeItem(ADMIN_EXPIRES_KEY);
  } catch (e) {}
  updateAdminLockUI();
  showToast("🔒 Sesi Admin/IT dikunci.");
  const auditVisible = !document.getElementById("tab-audit")?.classList.contains("hidden");
  const setupVisible = !document.getElementById("tab-setup")?.classList.contains("hidden");
  if (auditVisible || setupVisible) switchTab("tab-handover", true);
}

function getUrlMode() {
  return (new URLSearchParams(window.location.search).get("mode") || "").toLowerCase();
}

function applyRoleModeIfRequested() {
  const mode = getUrlMode();
  if (mode === "petugas") {
    document.querySelectorAll("#mainNavBar button").forEach(btn => {
      if (btn.getAttribute("data-role") !== "petugas") btn.classList.add("hidden");
    });
    switchTab("tab-handover", true);
  } else if (mode === "dashboard") {
    document.getElementById("mainNavBar").classList.add("hidden");
    switchTab("tab-dashboard", true);
    if (!autoRefreshTimer) autoRefreshTimer = setInterval(() => syncFromGoogleSheet(false), 60000);
  }
}

function switchTab(tabId, bypassAdminCheck) {
  if (!bypassAdminCheck && (tabId === "tab-audit" || tabId === "tab-setup")) {
    if (!requireAdminAccess(tabId)) return;
  }
  const allTabs = ["tab-dashboard", "tab-handover", "tab-patrol", "tab-goods", "tab-audit", "tab-setup"];
  allTabs.forEach(id => {
    const sec = document.getElementById(id);
    const btn = document.getElementById("btn-" + id);
    if (sec) sec.classList.toggle("hidden", id !== tabId);
    if (btn) {
      btn.classList.toggle("tab-active", id === tabId);
      btn.classList.toggle("tab-inactive", id !== tabId);
    }
  });
  const judulEl = document.getElementById("hdrJudul");
  if (judulEl) {
    if (tabId === "tab-dashboard") judulEl.textContent = "MONITORING SECURITY & ASSET COMMAND CENTER";
    else if (tabId === "tab-patrol") judulEl.textContent = "FORMULIR PATROLI KELILING RUTIN (PER JAM)";
    else if (tabId === "tab-goods") judulEl.textContent = "LOG KELUAR-MASUK BARANG (GATE CONTROL)";
    else judulEl.textContent = appState.settings.JUDUL_UTAMA || "FORMULIR SERAH TERIMA JAGAAN SHIFT";
  }
  if (tabId === "tab-dashboard") renderDashboard();
  if (tabId === "tab-audit") renderAuditLogs();
}

// ==================== HELPERS ====================
function prefillAllDateTimes() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const todayIso = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const timeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  document.querySelectorAll('input[type="date"]').forEach(el => { if (!el.value) el.value = todayIso; });
  document.querySelectorAll('input[type="time"]').forEach(el => { if (!el.value) el.value = timeStr; });
  const jenisSel = document.querySelector('#formHandover select[name="jenis"]');
  if (jenisSel && !jenisSel.value) {
    const h = now.getHours();
    jenisSel.value = (h >= 15 || h < 3) ? "Pagi → Malam (19.00)" : "Malam → Pagi (07.00)";
  }
  const pShiftSel = document.querySelector('#formPatrol select[name="pShift"]');
  if (pShiftSel) {
    const h = now.getHours();
    pShiftSel.value = (h >= 18 || h < 6) ? "Shift Malam (19.00 - 07.00)" : "Shift Pagi (07.00 - 19.00)";
  }
}

function setNowTime(selector) {
  const el = document.querySelector(selector);
  if (!el) return;
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  el.value = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  updateHandoverProgress();
}

function buildReceiptId(prefix) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${prefix}-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

function formatNowDisplay() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

function isValidRealYear(y) {
  const yr = parseInt(y, 10);
  return !isNaN(yr) && yr >= 2020 && yr <= 2100;
}

function normalizeIsoDate(tanggal, timestamp) {
  const candidates = [String(tanggal || "").trim(), String(timestamp || "").trim()];
  for (const raw of candidates) {
    if (!raw || raw === "-" || raw.includes("@")) continue;
    const mIso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (mIso && isValidRealYear(mIso[1])) return `${mIso[1]}-${mIso[2].padStart(2, "0")}-${mIso[3].padStart(2, "0")}`;
    const mDmy = raw.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
    if (mDmy && isValidRealYear(mDmy[3])) {
      let d = parseInt(mDmy[1], 10), m = parseInt(mDmy[2], 10);
      if (m > 12 && d <= 12) { const tmp = d; d = m; m = tmp; }
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) return `${mDmy[3]}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
    const parsed = new Date(raw);
    if (!isNaN(parsed.getTime()) && isValidRealYear(parsed.getFullYear())) {
      const pad = (n) => String(n).padStart(2, "0");
      return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`;
    }
  }
  return "";
}

function extractCleanTime(jam, timestamp, tanggalFallback) {
  const candidates = [String(jam || "").trim(), String(tanggalFallback || "").trim(), String(timestamp || "").trim()];
  for (const raw of candidates) {
    if (!raw || raw === "-" || raw.includes("@")) continue;
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw) || /^\d{1,2}[\/\-]\d{1,2}[\/\-]\d{4}$/.test(raw)) continue;
    const m1899 = raw.match(/1899\s+(\d{1,2}):(\d{2})/);
    if (m1899) return `${m1899[1].padStart(2, "0")}:${m1899[2]}`;
    const mTime = raw.match(/(?:^|\s|T)(\d{1,2}):(\d{2})(?::\d{2})?/);
    if (mTime) {
      const hh = parseInt(mTime[1], 10), mm = parseInt(mTime[2], 10);
      if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
    }
  }
  return "";
}

function formatCleanDateTime(tanggal, jam, timestamp) {
  const iso = normalizeIsoDate(tanggal, timestamp);
  const tm = extractCleanTime(jam, timestamp, tanggal);
  if (iso) {
    const [y, m, d] = iso.split("-");
    return tm ? `${d}/${m}/${y} ${tm}` : `${d}/${m}/${y}`;
  }
  if (tm) return tm;
  const fallback = String(tanggal || timestamp || "").trim();
  if (!fallback || fallback.includes("1899") || fallback.includes("GMT")) return "-";
  return fallback;
}

function cleanShiftLabel(rawShift, jamStr) {
  const s = String(rawShift || "").trim();
  if (!s || s === "-" || s.includes("1899") || s.includes("GMT")) {
    const tm = extractCleanTime(jamStr, rawShift);
    const hr = tm ? parseInt(tm.split(":")[0], 10) : new Date().getHours();
    return (hr >= 18 || hr < 6) ? "Shift Malam (19.00 - 07.00)" : "Shift Pagi (07.00 - 19.00)";
  }
  if (s.includes("Pagi → Malam")) return "Shift Malam (19.00 - 07.00)";
  if (s.includes("Malam → Pagi")) return "Shift Pagi (07.00 - 19.00)";
  return s;
}

function isLikelyPersonName(val) {
  const s = String(val || "").trim();
  if (!s || s === "-" || s.includes("@") || s.includes("1899") || s.includes("GMT")) return false;
  if (/^\d{1,4}[\/\-:]\d{1,2}/.test(s)) return false;
  const badWords = ["cerah","hujan","mendung","mendung / petir","normal","normal (pln)","padam","genset aktif","semua aktif","sebagian cctv mati","semua cctv mati","aman","aman / normal","perlu perhatian","pagi","malam","pagi → malam (18.00)","malam → pagi (06.00)"];
  return !badWords.includes(s.toLowerCase());
}

function splitCombinedNames(n1, n2) {
  let a = isLikelyPersonName(n1) ? String(n1).trim() : "";
  let b = isLikelyPersonName(n2) ? String(n2).trim() : "";
  if (a && !b && (a.includes("&") || a.includes("/") || a.includes(",") || /\bdan\b/i.test(a))) {
    const parts = a.split(/\s*(?:&|\/|,|\bdan\b)\s*/i).map(x => x.trim()).filter(isLikelyPersonName);
    if (parts.length >= 2) { a = parts[0]; b = parts[1]; }
  }
  return [a || "-", b || "-"];
}

function resolveLatestOnDuty(serverOnDuty, logs, fallbackOnDuty) {
  // 1. PRIORITAS UTAMA: Ambil dari laporan lapangan terbaru (Serah Terima Shift / Patroli)
  if (Array.isArray(logs) && logs.length > 0) {
    for (let i = 0; i < logs.length; i++) {
      const item = logs[i];
      // Lewati log keluar-masuk barang gate agar tidak menimpa petugas jaga pos
      if (typeof classifyLogType === "function" && classifyLogType(item) === "goods") continue;

      const [ld1, ld2] = splitCombinedNames(
        item.masuk1 || item.petugas1 || item.keluar1,
        item.masuk2 || item.petugas2 || item.keluar2
      );
      if (ld1 !== "-") {
        return {
          duty1: ld1,
          duty2: ld2,
          shift: cleanShiftLabel(item.jenis, item.jam),
          updatedAt: `${item.tanggal || ""} ${item.jam || ""}`.trim() || "-"
        };
      }
    }
  }

  // 2. Cadangan: Gunakan data dari serverOnDuty atau SETTINGS jika log kosong
  const st = appState.settings || {};
  const [st1, st2] = splitCombinedNames(st.ON_DUTY_1, st.ON_DUTY_2);
  const [sd1, sd2] = serverOnDuty
    ? splitCombinedNames(serverOnDuty.duty1, serverOnDuty.duty2)
    : ["-", "-"];

  if (sd1 !== "-") {
    return {
      duty1: sd1,
      duty2: sd2,
      shift: cleanShiftLabel(serverOnDuty.shift, serverOnDuty.updatedAt),
      updatedAt: serverOnDuty.updatedAt || "-"
    };
  }

  if (st1 !== "-") {
    return {
      duty1: st1,
      duty2: st2 !== "-" ? st2 : sd2,
      shift: cleanShiftLabel(st.ON_DUTY_SHIFT, st.ON_DUTY_UPDATED),
      updatedAt: st.ON_DUTY_UPDATED || "-"
    };
  }

  if (fallbackOnDuty) {
    const [fd1, fd2] = splitCombinedNames(fallbackOnDuty.duty1, fallbackOnDuty.duty2);
    if (fd1 !== "-") {
      return {
        duty1: fd1,
        duty2: fd2,
        shift: cleanShiftLabel(fallbackOnDuty.shift, fallbackOnDuty.updatedAt),
        updatedAt: fallbackOnDuty.updatedAt || "-"
      };
    }
  }

  return { duty1: "-", duty2: "-", shift: cleanShiftLabel("", ""), updatedAt: "-" };
}
function normalizeIncomingRecord(rec) {
  const copy = { ...rec };
  copy.timestamp = copy.timestamp || copy.waktuInput || copy.createdAt || "";
  copy.tanggal = copy.tanggal || copy.tgl || "";
  copy.jam = copy.jam || copy.waktu || "";
  copy.foto = copy.foto || copy.linkFoto || copy.fotoUrl || "";
  copy.volume = (copy.volume !== undefined && copy.volume !== null && copy.volume !== "") ? copy.volume : (copy.volumeSolar || "");
  const rawMasuk1 = copy.masuk1 || copy.petugasMasuk1 || copy.petugas1 || "";
  const rawMasuk2 = copy.masuk2 || copy.petugasMasuk2 || copy.petugas2 || "";
  const rawKeluar1 = copy.keluar1 || copy.petugasKeluar1 || "";
  const rawKeluar2 = copy.keluar2 || copy.petugasKeluar2 || "";
  let [m1, m2] = splitCombinedNames(rawMasuk1, rawMasuk2);
  const [k1, k2] = splitCombinedNames(rawKeluar1, rawKeluar2);
  if (m1 === "-" && k1 !== "-") { m1 = k1; m2 = k2; }
  copy.masuk1 = m1; copy.masuk2 = m2;
  if (copy.petugas1 !== undefined || rawMasuk1) copy.petugas1 = m1;
  if (copy.petugas2 !== undefined || rawMasuk2) copy.petugas2 = m2;
  copy.keluar1 = k1; copy.keluar2 = k2;
  const cctvRaw = String(copy.cctv || "").trim();
  if (/^(normal|padam|genset)/i.test(cctvRaw)) {
    if (!copy.listrik) copy.listrik = cctvRaw;
    copy.cctv = "Semua Aktif";
  }
  const rawStatus = String(copy.status || copy.statusValidasi || "").trim();
  const cuacaWords = ["cerah", "hujan", "mendung", "mendung / petir"];
  if (!rawStatus || cuacaWords.includes(rawStatus.toLowerCase())) {
    if (!copy.cuaca && cuacaWords.includes(rawStatus.toLowerCase())) copy.cuaca = rawStatus;
    const hasIssue = String(copy.catatan || "").toLowerCase().includes("masalah")
      || String(copy.babyTank || "").includes("⚠️")
      || (copy.cctv && copy.cctv !== "Semua Aktif");
    copy.status = hasIssue ? "⚠️ PERLU PERHATIAN" : "✅ AMAN / NORMAL";
  } else copy.status = rawStatus;
  const cleanIso = normalizeIsoDate(copy.tanggal, copy.timestamp);
  const cleanTm = extractCleanTime(copy.jam, copy.timestamp, copy.tanggal);
  if (cleanIso) copy.tanggal = cleanIso;
  else if (String(copy.tanggal).includes("1899") || String(copy.tanggal).includes("@")) copy.tanggal = "";
  copy.jam = cleanTm || "";
  copy.jenis = cleanShiftLabel(copy.jenis, copy.jam);
  return copy;
}

// ==================== CACHE ====================
function loadCachedState() {
  try {
    const s = localStorage.getItem(STORAGE_KEYS.SETTINGS);
    if (s) appState.settings = { ...appState.settings, ...JSON.parse(s) };
    const d = localStorage.getItem(STORAGE_KEYS.ONDUTY);
    if (d) appState.onDuty = { ...appState.onDuty, ...JSON.parse(d) };
    const l = localStorage.getItem(STORAGE_KEYS.LOGS);
    if (l) appState.logs = JSON.parse(l).map(normalizeIncomingRecord);
    appState.onDuty = resolveLatestOnDuty(appState.onDuty, appState.logs, null);
  } catch (e) {}
}
function saveCachedState() {
  try {
    localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(appState.settings));
    localStorage.setItem(STORAGE_KEYS.ONDUTY, JSON.stringify(appState.onDuty));
    localStorage.setItem(STORAGE_KEYS.LOGS, JSON.stringify(appState.logs.slice(0, 250)));
  } catch (e) {}
}
function applySettingsToUI() {
  const st = appState.settings;
  const badgeEl = document.getElementById("hdrBadgeLokasi");
  const vendorEl = document.getElementById("hdrNamaVendor");
  const subEl = document.getElementById("hdrSubjudul");
  if (badgeEl) badgeEl.textContent = st.BADGE_LOKASI || "BKP YARD • POS SECURITY";
  if (vendorEl) vendorEl.textContent = st.NAMA_VENDOR || "PT. DUTA PENGAMANAN RIAU (PT. DPR)";
  if (subEl) subEl.textContent = st.SUBJUDUL || "BKP YARD SP. PERAWANG — OMSS PROJECT";
  document.querySelectorAll(".vendor-short").forEach(el => {
    el.textContent = st.SINGKATAN_VENDOR || "PT. DPR";
  });
  const intervalSec = Math.max(15, parseInt(st.AUTO_REFRESH_DETIK, 10) || 30);
  if (!window.__livePollIntervalSec || window.__livePollIntervalSec !== intervalSec) {
    window.__livePollIntervalSec = intervalSec;
    if (autoRefreshTimer) clearInterval(autoRefreshTimer);
    autoRefreshTimer = setInterval(() => syncFromGoogleSheet(false), intervalSec * 1000);
  }
}

function applyOnDutyToUI() {
  const [d1, d2] = splitCombinedNames(appState.onDuty.duty1, appState.onDuty.duty2);
  const shiftClean = cleanShiftLabel(appState.onDuty.shift, "");
  
  const hdrDuty1 = document.getElementById("hdrDuty1");
  const hdrDuty2 = document.getElementById("hdrDuty2");
  const hdrShift = document.getElementById("hdrShiftAktif");
  if (hdrDuty1) hdrDuty1.textContent = d1;
  if (hdrDuty2) hdrDuty2.textContent = d2;
  if (hdrShift) hdrShift.textContent = shiftClean;
  renderHeaderAvatar("hdrAvatar1", d1, "1");
  renderHeaderAvatar("hdrAvatar2", d2, "2");

  const uniqueNames = new Set();
  
  // 1. Ambil dari Master Sheet DAFTAR_PETUGAS (json.officers dari backend)
  if (appState.daftarPetugas && Array.isArray(appState.daftarPetugas)) {
    appState.daftarPetugas.forEach(nama => {
      if (isLikelyPersonName(nama)) uniqueNames.add(nama.trim());
    });
  }

  // 2. Tambahkan dari yang sedang On Duty
  if (isLikelyPersonName(d1)) uniqueNames.add(d1);
  if (isLikelyPersonName(d2)) uniqueNames.add(d2);
  
  // 3. Tambahkan dari Riwayat Laporan
  (appState.logs || []).forEach(item => {
    [item.masuk1, item.masuk2, item.keluar1, item.keluar2, item.petugas1, item.petugas2].forEach(n => {
      if (isLikelyPersonName(n)) uniqueNames.add(n.trim());
    });
  });
  
  const sortedNames = Array.from(uniqueNames).sort();

  // Update Preview Master Petugas di Tab Setup Admin
  const countEl = document.getElementById("setupOfficerCount");
  const previewEl = document.getElementById("setupOfficerPreview");
  if (countEl) countEl.textContent = String(sortedNames.length);
  if (previewEl) {
    previewEl.textContent = sortedNames.length > 0
      ? sortedNames.join(" • ")
      : "Belum ada data petugas di tab DAFTAR_PETUGAS.";
  }

  // Kunci dropdown hanya dari daftar resmi (tanpa opsi input bebas untuk kepatuhan audit)
  const setField = (el, defaultName) => {
    if (!el || el.tagName !== "SELECT") return;
    const currentVal = el.value;
    const firstOpt = Array.from(el.options).find(o => o.value === "")?.outerHTML || `<option value="">-- Pilih Petugas --</option>`;
    
    el.innerHTML = firstOpt;
    sortedNames.forEach(name => {
      const opt = document.createElement("option");
      opt.value = name;
      opt.textContent = name;
      el.appendChild(opt);
    });
    
    if (defaultName && defaultName !== "-") {
      if (!sortedNames.includes(defaultName)) {
        const opt = document.createElement("option");
        opt.value = defaultName;
        opt.textContent = defaultName;
        el.appendChild(opt);
      }
      el.value = defaultName;
    } else if (currentVal && sortedNames.includes(currentVal)) {
      el.value = currentVal;
    }
  };

  setField(document.getElementById("pPetugas1"), d1);
  setField(document.getElementById("pPetugas2"), d2);
  setField(document.getElementById("gPetugas1"), d1);
  setField(document.getElementById("gPetugas2"), d2);
  
  const hoForm = document.getElementById("formHandover");
  if (hoForm) {
    setField(hoForm.querySelector('[name="masuk1"]'), d1);
    setField(hoForm.querySelector('[name="masuk2"]'), d2);
    setField(hoForm.querySelector('[name="keluar1"]'), null);
    setField(hoForm.querySelector('[name="keluar2"]'), null);
  }
}

// ==================== OUTBOX ====================
function getOutboxQueue() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.OUTBOX);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}

async function getOutboxQueueAsync() {
  const list = getOutboxQueue();
  for (const item of list) {
    if (item.photosInIdb && (!item.photos || item.photos.length === 0) && Array.isArray(item.photoIdbKeys)) {
      const photos = [];
      for (const key of item.photoIdbKeys) {
        try {
          const p = await idbGetPhoto(key);
          if (p) photos.push(p);
        } catch (e) {}
      }
      item.photos = photos;
    }
  }
  return list;
}

async function saveOutboxQueue(list) {
  try {
    localStorage.setItem(STORAGE_KEYS.OUTBOX, JSON.stringify(list));
    updateOutboxBanner();
    return;
  } catch (e) {}
  const slim = [];
  for (const item of list) {
    const photos = item.photos || [];
    const photoIdbKeys = [];
    for (let i = 0; i < photos.length; i++) {
      const p = photos[i];
      let key = p.idbKey;
      if (!key) {
        key = `outbox_${item.receiptId}_${i}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        try { await idbPutPhoto(key, p); }
        catch (idbErr) { continue; }
        p.idbKey = key;
      }
      photoIdbKeys.push(key);
    }
    const { photos: _drop, ...rest } = item;
    slim.push({ ...rest, photosInIdb: true, photoIdbKeys, photosCount: photoIdbKeys.length });
  }
  try {
    localStorage.setItem(STORAGE_KEYS.OUTBOX, JSON.stringify(slim));
    showToast(`⚠️ Memori lokal penuh. ${slim.length} laporan + foto aman tersimpan di IndexedDB.`);
  } catch (e2) {
    showToast("❌ GAGAL MENYIMPAN ANTREAN. Hubungi Admin/IT segera.");
  }
  updateOutboxBanner();
}

async function enqueueOutboxItem(item) {
  try {
    const q = getOutboxQueue();
    const idx = q.findIndex(x => x.receiptId === item.receiptId);
    if (idx >= 0) q[idx] = item;
    else q.push(item);
    await saveOutboxQueue(q);
  } catch (e) { console.warn("enqueue failed:", e); }
}

async function removeOutboxItem(receiptId) {
  const q = getOutboxQueue().filter(x => x.receiptId !== receiptId);
  await saveOutboxQueue(q);
}

function updateOutboxBanner() {
  const q = getOutboxQueue();
  const banner = document.getElementById("outboxBanner");
  const title = document.getElementById("outboxTitle");
  const sub = document.getElementById("outboxSubtitle");
  if (!banner) return;
  if (q.length === 0) { banner.classList.add("hidden"); return; }
  banner.classList.remove("hidden");
  if (title) title.textContent = `Ada ${q.length} laporan tersimpan di HP yang belum masuk ke Google Sheet!`;
  const latest = q[q.length - 1];
  if (sub && latest) {
    sub.textContent = `Tiket: ${latest.receiptId} (${latest.label}) • Waktu input: ${latest.deviceTime}. ${latest.lastError ? "Kendala: " + latest.lastError : "Siap dikirim ulang."}`;
  }
}

async function processOutboxQueue(manual) {
  if (isProcessingOutbox) return;
  const q = await getOutboxQueueAsync();
  if (!q.length) return;
  isProcessingOutbox = true;
  const retryBtn = document.getElementById("btnRetryOutbox");
  if (retryBtn) { retryBtn.disabled = true; retryBtn.textContent = "⏳ Mengirim Antrean..."; }
  let sentCount = 0;
  for (const item of q) {
    try {
      const uploadedUrls = item.uploadedUrls || [];
      const remainingPhotos = (item.photos || []).slice(uploadedUrls.length);
      if (remainingPhotos.length > 0) {
        const newUrls = await uploadPhotosProgressively(remainingPhotos, null, "", uploadedUrls.length);
        item.uploadedUrls = uploadedUrls.concat(newUrls);
        await enqueueOutboxItem(item);
      }
      if (item.uploadedUrls && item.uploadedUrls.length > 0) item.payload.foto = item.uploadedUrls.join(" | ");
      const res = await fetch(getActiveWebhookUrl(), {
        method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(item.payload)
      });
      const json = await res.json();
      if (json.status === "success" || json.status === "ignored") {
        await removeOutboxItem(item.receiptId);
        for (const p of (item.photos || [])) if (p.idbKey) await idbDeletePhoto(p.idbKey);
        for (const key of (item.photoIdbKeys || [])) await idbDeletePhoto(key);
        sentCount++;
      } else {
        item.lastError = json.message || "Gagal simpan server";
        await enqueueOutboxItem(item);
      }
    } catch (err) {
      item.lastError = err.message;
      await enqueueOutboxItem(item);
    }
  }
  isProcessingOutbox = false;
  if (retryBtn) { retryBtn.disabled = false; retryBtn.textContent = "🔄 Kirim Ulang Sekarang"; }
  updateOutboxBanner();
  if (sentCount > 0) {
    showToast(`✅ ${sentCount} laporan tertunda berhasil terkirim ke Google Sheet!`);
    syncFromGoogleSheet(false);
  } else if (manual) {
    showToast("⚠️ Pengiriman ulang masih terkendala jaringan. Data tetap aman di antrean.");
  }
}

function openReceiptModal(info) {
  document.getElementById("rcpTicketId").textContent = info.receiptId;
  document.getElementById("rcpType").textContent = info.typeLabel;
  document.getElementById("rcpDeviceTime").textContent = info.deviceTime;
  document.getElementById("rcpServerTime").textContent = info.serverTime || info.deviceTime;
  document.getElementById("rcpOfficers").textContent = info.officers;
  lastReceiptText = [
    `✅ *BUKTI LAPORAN SECURITY BKP YARD*`,
    `• No. Tiket: *${info.receiptId}*`,
    `• Jenis: ${info.typeLabel}`,
    `• Waktu Input: ${info.deviceTime}`,
    `• Tercatat Server: ${info.serverTime || info.deviceTime}`,
    `• Petugas: ${info.officers}`,
    `• Detail: ${info.summary}`
  ].join("\n");
  document.getElementById("receiptModal")?.classList.remove("hidden");
}
function closeReceiptModal() { document.getElementById("receiptModal")?.classList.add("hidden"); }
function copyReceiptSummary() {
  if (!lastReceiptText) return;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(lastReceiptText).then(() => showToast("✅ Bukti laporan disalin. Tempel di grup WA.")).catch(() => {});
  }
}

// ==================== CHECKLIST ====================
function renderStandardAreas() {
  const container = document.getElementById("areaChecklistContainer");
  if (!container) return;
  container.innerHTML = STANDARD_AREAS.map(area => `
    <div class="p-4 rounded-xl border border-slate-200 bg-slate-50/50 space-y-2.5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h4 class="font-bold text-xs sm:text-sm text-slate-800">${escapeHtml(area.title)} <span class="text-red-500">*</span></h4>
        <button type="button" onclick="checkAllNormal('${area.key}')" class="text-xs font-bold text-blue-600 hover:underline">Centang Semua Aman</button>
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
        ${area.items.map(item => `
          <label class="check-pill cursor-pointer">
            <input type="checkbox" name="${area.key}" value="${escapeHtml(item)}" class="sr-only ho-check" />
            <span class="block px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs text-slate-700 transition">${escapeHtml(item)}</span>
          </label>
        `).join("")}
        <label class="check-pill-danger cursor-pointer sm:col-span-2">
          <input type="checkbox" name="${area.key}" value="⚠️ Ada Masalah" class="sr-only ho-check" />
          <span class="block px-3 py-2 rounded-xl border border-red-200 bg-white text-xs text-red-700 font-semibold transition">⚠️ Ada Masalah pada area ini</span>
        </label>
      </div>
    </div>
  `).join("");
}

function checkAllNormal(groupName) {
  const boxes = document.querySelectorAll(`input[name="${groupName}"]`);
  boxes.forEach(cb => {
    if (cb.value.includes("Ada Masalah")) cb.checked = false;
    else cb.checked = true;
  });
  updateHandoverProgress();
}

function updateHandoverProgress() {
  const form = document.getElementById("formHandover");
  if (!form) return;
  const reqNames = ["tanggal", "jam", "jenis", "keluar1", "keluar2", "masuk1", "masuk2", "volume", "kunci"];
  let filled = 0;
  let total = reqNames.length + STANDARD_AREAS.length + 3;
  reqNames.forEach(n => {
    const el = form.querySelector(`[name="${n}"]`);
    if (el && String(el.value || "").trim() !== "") filled++;
  });
  STANDARD_AREAS.forEach(a => {
    if (form.querySelectorAll(`input[name="${a.key}"]:checked`).length > 0) filled++;
  });
  if (form.querySelectorAll(`input[name="babyTank"]:checked`).length > 0) filled++;
  if (photoBuffers.handover.length > 0) filled++;
  if (form.querySelector(`input[name="pernyataan"]`)?.checked) filled++;
  const pct = Math.min(100, Math.round((filled / total) * 100));
  const bar = document.getElementById("hoProgressBar");
  const txt = document.getElementById("hoProgressText");
  if (bar) bar.style.width = `${pct}%`;
  if (txt) txt.textContent = `${pct}% Lengkap`;
  const hasDanger = Array.from(form.querySelectorAll('input[type="checkbox"]:checked')).some(c => c.value.includes("Ada Masalah"))
    || (document.getElementById("hoCctvSelect")?.value !== "Semua Aktif")
    || (form.querySelector('select[name="inventaris"]')?.value.includes("⚠️"))
    || (form.querySelector('select[name="jurnal"]')?.value.includes("⚠️"));
  const pill = document.getElementById("hoStatusPill");
  if (pill) {
    if (hasDanger) {
      pill.textContent = "⚠️ PERLU PERHATIAN / TEMUAN";
      pill.className = "px-2.5 py-0.5 rounded-full text-xs font-bold bg-red-50 text-red-700 border border-red-200";
    } else {
      pill.textContent = "✅ AMAN / NORMAL";
      pill.className = "px-2.5 py-0.5 rounded-full text-xs font-bold bg-emerald-50 text-emerald-700 border border-emerald-200";
    }
  }
}

function toggleSolarGoodsFields() {
  const sel = document.getElementById("gJenisAktivitas");
  const box = document.getElementById("solarGoodsBox");
  if (!sel || !box) return;
  box.classList.toggle("hidden", !sel.value.includes("Solar"));
}

// ==================== PHOTOS ====================
async function handlePhotoFiles(event, category) {
  const files = Array.from(event.target.files || []);
  event.target.value = "";
  if (!files.length) return;
  const current = photoBuffers[category];
  const remaining = MAX_PHOTOS - current.length;
  if (remaining <= 0) {
    showToast(`⚠️ Maksimal ${MAX_PHOTOS} foto per laporan telah tercapai.`);
    return;
  }
  const toProcess = files.slice(0, remaining);
  showToast(`Memproses ${toProcess.length} foto & memberi stempel waktu...`);
  for (let i = 0; i < toProcess.length; i++) {
    try {
      const item = await compressAndWatermarkImage(toProcess[i], category, current.length + 1);
      item.idbKey = `photo_${category}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      try { await idbPutPhoto(item.idbKey, item); }
      catch (idbErr) { console.warn("IDB save failed:", idbErr); }
      current.push(item);
    } catch (err) { console.error("Gagal memproses foto:", err); }
  }
  renderPhotoGrid(category);
  if (category === "handover") updateHandoverProgress();
}

function compressAndWatermarkImage(file, category, indexNum) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        const maxDim = 1120;
        let w = img.width, h = img.height;
        if (w > maxDim || h > maxDim) {
          if (w > h) { h = Math.round((h * maxDim) / w); w = maxDim; }
          else { w = Math.round((w * maxDim) / h); h = maxDim; }
        }
        const canvas = document.createElement("canvas");
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, w, h);
        const now = new Date();
        const pad = (n) => String(n).padStart(2, "0");
        const stampText = `BKP YARD • ${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} WIB`;
        const fileStamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
        const barH = Math.max(28, Math.round(h * 0.045));
        ctx.fillStyle = "rgba(15, 23, 42, 0.72)";
        ctx.fillRect(0, h - barH, w, barH);
        ctx.fillStyle = "#fde047";
        ctx.font = `bold ${Math.max(13, Math.round(barH * 0.55))}px sans-serif`;
        ctx.fillText(stampText, 12, h - Math.round(barH * 0.28));
        const dataUrl = canvas.toDataURL("image/jpeg", 0.72);
        const base64 = dataUrl.split(",")[1];
        const prefix = category === "patrol" ? "Patroli" : category === "goods" ? "GateBarang" : "SerahTerima";
        resolve({ name: `${prefix}_Foto${indexNum}_${fileStamp}.jpg`, dataUrl, base64, mimeType: "image/jpeg" });
      };
      img.onerror = reject;
      img.src = e.target.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function renderPhotoGrid(category) {
  const map = {
    handover: { grid: "hoPhotoGrid", badge: "hoPhotoCountBadge", clear: "hoClearPhotosBtn" },
    patrol: { grid: "paPhotoGrid", badge: "paPhotoCountBadge", clear: "paClearPhotosBtn" },
    goods: { grid: "goPhotoGrid", badge: "goPhotoCountBadge", clear: "goClearPhotosBtn" }
  };
  const cfg = map[category];
  const list = photoBuffers[category];
  const gridEl = document.getElementById(cfg.grid);
  const badgeEl = document.getElementById(cfg.badge);
  const clearEl = document.getElementById(cfg.clear);
  if (badgeEl) badgeEl.textContent = `${list.length} / ${MAX_PHOTOS} Foto`;
  if (clearEl) clearEl.classList.toggle("hidden", list.length === 0);
  if (!gridEl) return;
  gridEl.innerHTML = list.map((p, idx) => `
    <div class="relative group rounded-xl overflow-hidden border border-slate-300 bg-slate-100 aspect-square">
      <img src="${p.dataUrl}" alt="${escapeHtml(p.name)}" class="w-full h-full object-cover" />
      <button type="button" onclick="removePhoto('${category}', ${idx})"
        class="absolute top-1.5 right-1.5 w-6 h-6 rounded-full bg-red-600 text-white text-xs font-bold flex items-center justify-center shadow">✕</button>
      <div class="absolute bottom-0 inset-x-0 bg-slate-900/75 text-white text-[9px] px-1.5 py-0.5 truncate">#${idx + 1} ${escapeHtml(p.name)}</div>
    </div>
  `).join("");
}

async function removePhoto(category, idx) {
  const photo = photoBuffers[category][idx];
  if (photo && photo.idbKey) await idbDeletePhoto(photo.idbKey);
  photoBuffers[category].splice(idx, 1);
  renderPhotoGrid(category);
  if (category === "handover") updateHandoverProgress();
}

async function clearAllPhotos(category) {
  const list = photoBuffers[category] || [];
  for (const p of list) if (p.idbKey) await idbDeletePhoto(p.idbKey);
  photoBuffers[category] = [];
  renderPhotoGrid(category);
  if (category === "handover") updateHandoverProgress();
}

async function uploadSinglePhotoWithRetry(photoObj, maxRetries) {
  const webhookUrl = getActiveWebhookUrl();
  let lastErr = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(webhookUrl, {
        method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({
          action: "upload_photo",
          photo: { name: photoObj.name, base64: photoObj.base64, mimeType: photoObj.mimeType }
        })
      });
      const json = await res.json();
      if (json.status === "success" && json.url) return json.url;
      lastErr = new Error(json.message || "Gagal upload foto ke Drive.");
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries) await new Promise(r => setTimeout(r, 1200 * attempt));
    }
  }
  throw lastErr || new Error("Gagal upload foto setelah beberapa percobaan.");
}

async function uploadPhotosProgressively(photos, btnEl, defaultBtnText, startOffset, onEachUploaded) {
  const offset = startOffset || 0;
  const total = offset + photos.length;
  const uploadedUrls = [];
  for (let i = 0; i < photos.length; i++) {
    if (btnEl) btnEl.textContent = `Mengunggah Foto ${offset + i + 1}/${total} ke Drive...`;
    const url = await uploadSinglePhotoWithRetry(photos[i], 3);
    uploadedUrls.push(url);
    if (typeof onEachUploaded === "function") onEachUploaded(url, i);
  }
  if (btnEl && defaultBtnText) btnEl.textContent = defaultBtnText;
  return uploadedUrls;
}

// ==================== FORM LISTENERS ====================
function setupFormListeners() {
  const hoForm = document.getElementById("formHandover");
  if (hoForm) {
    hoForm.addEventListener("input", updateHandoverProgress);
    hoForm.addEventListener("change", updateHandoverProgress);
    hoForm.addEventListener("submit", handleHandoverSubmit);
  }
  const cctvSel = document.getElementById("hoCctvSelect");
  if (cctvSel) {
    cctvSel.addEventListener("change", () => {
      const box = document.getElementById("cctvContingencyBox");
      const show = cctvSel.value !== "Semua Aktif";
      if (box) box.classList.toggle("hidden", !show);
      const alasan = hoForm?.querySelector('textarea[name="cctvAlasan"]');
      if (alasan) alasan.required = show;
      hoForm?.querySelectorAll('input[name="cctvSop"]').forEach(cb => { cb.required = show; });
      updateHandoverProgress();
    });
  }
  const paForm = document.getElementById("formPatrol");
  if (paForm) paForm.addEventListener("submit", handlePatrolSubmit);
  const goForm = document.getElementById("formGoods");
  if (goForm) goForm.addEventListener("submit", handleGoodsSubmit);
}

function getCheckedValues(form, name) {
  return Array.from(form.querySelectorAll(`input[name="${name}"]:checked`)).map(el => el.value).join(", ");
}

function validateVolume(raw) {
  const v = parseFloat(raw);
  return !isNaN(v) && v >= 0 && v <= MAX_VOLUME_LITER;
}

// ==================== SUBMIT HANDLERS ====================
async function handleHandoverSubmit(e) {
  e.preventDefault();
  const form = e.target;
  const fd = new FormData(form);
  const req = ["tanggal", "jam", "jenis", "keluar1", "keluar2", "masuk1", "masuk2", "volume", "kunci"];
  for (const k of req) {
    if (!String(fd.get(k) || "").trim()) {
      showToast("⚠️ Mohon lengkapi semua kolom wajib bertanda bintang (*).");
      form.querySelector(`[name="${k}"]`)?.focus();
      return;
    }
  }
  const masuk1Lc = fd.get("masuk1").trim().toLowerCase();
  const masuk2Lc = fd.get("masuk2").trim().toLowerCase();
  const keluar1Lc = fd.get("keluar1").trim().toLowerCase();
  const keluar2Lc = fd.get("keluar2").trim().toLowerCase();
  if (masuk1Lc === masuk2Lc) { showToast("⚠️ Petugas Masuk 1 & 2 tidak boleh sama."); return; }
  if (keluar1Lc === keluar2Lc) { showToast("⚠️ Petugas Keluar 1 & 2 tidak boleh sama."); return; }
  if ([keluar1Lc, keluar2Lc].includes(masuk1Lc) || [keluar1Lc, keluar2Lc].includes(masuk2Lc)) {
    showToast("⚠️ Petugas shift masuk tidak boleh sama dengan shift keluar."); return;
  }
  if (!validateVolume(fd.get("volume"))) {
    showToast(`⚠️ Volume Baby Tank harus angka 0–${MAX_VOLUME_LITER} L.`); return;
  }
  const cctvVal = fd.get("cctv");
  if (cctvVal && cctvVal !== "Semua Aktif") {
    if (!String(fd.get("cctvAlasan") || "").trim()) {
      showToast("⚠️ Wajib isi alasan/area CCTV mati."); return;
    }
    if (form.querySelectorAll('input[name="cctvSop"]:checked').length < 3) {
      showToast("⚠️ Wajib centang SEMUA 3 konfirmasi SOP Contingency."); return;
    }
  }
  if (!form.querySelector('input[name="pernyataan"]')?.checked) {
    showToast("⚠️ Centang kotak Pernyataan Tanggung Jawab."); return;
  }
  if (photoBuffers.handover.length === 0) {
    showToast("⚠️ Wajib minimal 1 foto bukti area Baby Tank!"); return;
  }

  const btn = document.getElementById("btnSubmitHandover");
  const defaultTxt = "Kirim Laporan Serah Terima Shift";
  btn.disabled = true;
  const receiptId = buildReceiptId("HO");
  const deviceTime = formatNowDisplay();
  const areaSummary = {};
  STANDARD_AREAS.forEach(a => { areaSummary[a.key] = getCheckedValues(form, a.key) || "Belum dicek"; });
  const babyTankVal = getCheckedValues(form, "babyTank") || "Aman";
  const hasIssue = Object.values(areaSummary).some(v => v.includes("Ada Masalah"))
    || babyTankVal.includes("Ada Masalah")
    || fd.get("cctv") !== "Semua Aktif"
    || String(fd.get("inventaris")).includes("⚠️")
    || String(fd.get("jurnal")).includes("⚠️");

  const payload = {
    action: "submit_handover", tipe: "serah_terima", receiptId, deviceTime,
    tanggal: fd.get("tanggal"), jam: fd.get("jam"), jenis: fd.get("jenis"),
    keluar1: fd.get("keluar1").trim(), keluar2: fd.get("keluar2").trim(),
    masuk1: fd.get("masuk1").trim(), masuk2: fd.get("masuk2").trim(),
    cuaca: fd.get("cuaca"), listrik: fd.get("listrik"), cctv: fd.get("cctv"),
    cctvAlasan: fd.get("cctvAlasan") || "", cctvSop: getCheckedValues(form, "cctvSop"),
    kantor: areaSummary.kantor, mess: areaSummary.mess,
    gudangMaterial: areaSummary.gudangMaterial, gudangBan: areaSummary.gudangBan,
    kendaraan: areaSummary.kendaraan, pagar: areaSummary.pagar,
    babyTank: babyTankVal, volume: fd.get("volume"), foto: "",
    kunci: fd.get("kunci"), inventaris: fd.get("inventaris"), jurnal: fd.get("jurnal"),
    catatan: fd.get("catatan") || "Nihil / Aman",
    status: hasIssue ? "⚠️ PERLU PERHATIAN" : "✅ AMAN / NORMAL"
  };
  const outboxEntry = {
    receiptId, label: "Serah Terima Shift", deviceTime, payload,
    photos: [...photoBuffers.handover], uploadedUrls: [], lastError: ""
  };
  await enqueueOutboxItem(outboxEntry);
  try {
    const driveUrls = await uploadPhotosProgressively(outboxEntry.photos, btn, "Menyimpan Laporan...", 0, (url) => {
      outboxEntry.uploadedUrls.push(url);
      enqueueOutboxItem(outboxEntry);
    });
    payload.foto = driveUrls.join(" | ");
    const res = await fetch(getActiveWebhookUrl(), {
      method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload)
    });
    const json = await res.json();
    if (json.status !== "success") throw new Error(json.message || "Gagal menyimpan ke Google Sheet.");
    await removeOutboxItem(receiptId);
    appState.onDuty = {
      duty1: payload.masuk1, duty2: payload.masuk2,
      shift: cleanShiftLabel(payload.jenis, payload.jam),
      updatedAt: `${payload.tanggal} ${payload.jam}`
    };
    appState.logs.unshift(normalizeIncomingRecord({
      ...payload, catatan: `[${receiptId}] ${payload.catatan}`, timestamp: new Date().toISOString()
    }));
    saveCachedState(); applyOnDutyToUI(); renderDashboard();
    await clearAllPhotos("handover");
    form.reset(); prefillAllDateTimes(); updateHandoverProgress();
    openReceiptModal({
      receiptId, typeLabel: `Serah Terima Shift (${payload.jenis})`, deviceTime,
      serverTime: json.serverTime || deviceTime,
      officers: `${payload.masuk1} & ${payload.masuk2}`,
      summary: `Baby Tank: ${payload.volume} L | CCTV: ${payload.cctv} | ${driveUrls.length} Foto`
    });
  } catch (err) {
    outboxEntry.lastError = err.message;
    await enqueueOutboxItem(outboxEntry);
    showToast("⚠️ Sinyal terganggu! Laporan disimpan di Antrean Pending Sync.");
  } finally {
    btn.disabled = false;
    btn.textContent = defaultTxt;
  }
}

async function handlePatrolSubmit(e) {
  e.preventDefault();
  const form = e.target;
  const fd = new FormData(form);
  if (!fd.get("pPetugas1") || !fd.get("pPetugas2") || !fd.get("pVolume")) {
    showToast("⚠️ Lengkapi nama 2 petugas patroli dan volume Baby Tank."); return;
  }
  const p1Lc = fd.get("pPetugas1").trim().toLowerCase();
  const p2Lc = fd.get("pPetugas2").trim().toLowerCase();
  if (p1Lc === p2Lc) { showToast("⚠️ Petugas Patroli 1 & 2 tidak boleh sama."); return; }
  if (!validateVolume(fd.get("pVolume"))) {
    showToast(`⚠️ Volume Baby Tank harus angka 0–${MAX_VOLUME_LITER} L.`); return;
  }
  if (!form.querySelector('input[name="pJurnal"]')?.checked) {
    showToast("⚠️ Centang konfirmasi Buku Jurnal Patroli."); return;
  }
  if (photoBuffers.patrol.length === 0) {
    showToast("⚠️ Wajib minimal 1 foto bukti patroli baru!"); return;
  }
  const btn = document.getElementById("btnSubmitPatrol");
  const defaultTxt = "Kirim Laporan Patroli Rutin";
  btn.disabled = true;
  const receiptId = buildReceiptId("PTR");
  const deviceTime = formatNowDisplay();
  const hasIssue = String(fd.get("pBabyTankStatus")).includes("⚠️")
    || String(fd.get("pGudangUnit")).includes("⚠️")
    || String(fd.get("pKantorPagar")).includes("⚠️")
    || fd.get("pCctv") !== "Semua Aktif";
  const payload = {
    action: "submit_patrol", tipe: "patroli", receiptId, deviceTime,
    tanggal: fd.get("pTanggal"), jam: fd.get("pJam"),
    jenis: `Patroli Rutin (${fd.get("pShift")})`,
    masuk1: fd.get("pPetugas1").trim(), masuk2: fd.get("pPetugas2").trim(),
    petugas1: fd.get("pPetugas1").trim(), petugas2: fd.get("pPetugas2").trim(),
    cuaca: fd.get("pCuaca"), listrik: fd.get("pListrik"), cctv: fd.get("pCctv"),
    babyTank: fd.get("pBabyTankStatus"), gudangMaterial: fd.get("pGudangUnit"),
    gudangBan: fd.get("pGudangUnit"), kendaraan: fd.get("pGudangUnit"),
    kantor: fd.get("pKantorPagar"), mess: fd.get("pKantorPagar"), pagar: fd.get("pKantorPagar"),
    volume: fd.get("pVolume"), foto: "",
    catatan: fd.get("pCatatan") || "Situasi aman terkendali",
    status: hasIssue ? "⚠️ PERLU PERHATIAN" : "✅ AMAN / NORMAL"
  };
  const outboxEntry = {
    receiptId, label: `Patroli Rutin (${payload.jam})`, deviceTime, payload,
    photos: [...photoBuffers.patrol], uploadedUrls: [], lastError: ""
  };
  await enqueueOutboxItem(outboxEntry);
  try {
    const driveUrls = await uploadPhotosProgressively(outboxEntry.photos, btn, "Menyimpan Patroli...", 0, (url) => {
      outboxEntry.uploadedUrls.push(url);
      enqueueOutboxItem(outboxEntry);
    });
    payload.foto = driveUrls.join(" | ");
    const res = await fetch(getActiveWebhookUrl(), {
      method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload)
    });
    const json = await res.json();
    if (json.status !== "success") throw new Error(json.message || "Gagal menyimpan patroli.");
    await removeOutboxItem(receiptId);
    if (isLikelyPersonName(payload.masuk1)) {
      appState.onDuty = {
        duty1: payload.masuk1,
        duty2: isLikelyPersonName(payload.masuk2) ? payload.masuk2 : appState.onDuty.duty2,
        shift: cleanShiftLabel(payload.jenis, payload.jam),
        updatedAt: `${payload.tanggal} ${payload.jam}`
      };
      applyOnDutyToUI();
    }
    appState.logs.unshift(normalizeIncomingRecord({
      ...payload, catatan: `[${receiptId}] ${payload.catatan}`, timestamp: new Date().toISOString()
    }));
    saveCachedState(); renderDashboard();
    await clearAllPhotos("patrol");
    form.reset(); prefillAllDateTimes(); applyOnDutyToUI();
    openReceiptModal({
      receiptId, typeLabel: `Patroli Keliling (${payload.tanggal} ${payload.jam})`, deviceTime,
      serverTime: json.serverTime || deviceTime,
      officers: `${payload.masuk1} & ${payload.masuk2}`,
      summary: `Baby Tank: ${payload.volume} L | CCTV: ${payload.cctv} | ${driveUrls.length} Foto`
    });
  } catch (err) {
    outboxEntry.lastError = err.message;
    await enqueueOutboxItem(outboxEntry);
    showToast("⚠️ Sinyal terganggu! Patroli disimpan di Antrean.");
  } finally {
    btn.disabled = false;
    btn.textContent = defaultTxt;
  }
}

async function handleGoodsSubmit(e) {
  e.preventDefault();
  const form = e.target;
  const fd = new FormData(form);
  if (!fd.get("gDriver") || !fd.get("gNopol") || !fd.get("gNoSj") || !fd.get("gPic") || !fd.get("gRincian")) {
    showToast("⚠️ Lengkapi identitas driver, nopol, Surat Jalan, PIC, dan rincian barang."); return;
  }
  const g1Lc = String(fd.get("gPetugas1") || "").trim().toLowerCase();
  const g2Lc = String(fd.get("gPetugas2") || "").trim().toLowerCase();
  if (!g1Lc || !g2Lc) { showToast("⚠️ Nama petugas pemeriksa 1 & 2 wajib diisi."); return; }
  if (g1Lc === g2Lc) { showToast("⚠️ Petugas Pemeriksa 1 & 2 tidak boleh sama."); return; }
  const isSolar = String(fd.get("gJenisAktivitas")).includes("Solar");
  if (isSolar) {
    const lit = fd.get("gSolarLiter");
    if (!lit || !validateVolume(lit)) {
      showToast(`⚠️ Volume Solar harus angka 0–${MAX_VOLUME_LITER} L.`); return;
    }
  }
  if (!form.querySelector('input[name="gEkspedisi"]')?.checked) {
    showToast("⚠️ Centang konfirmasi pencatatan Buku Ekspedisi."); return;
  }
  if (photoBuffers.goods.length === 0) {
    showToast("⚠️ Wajib foto SJ, fisik barang & plat nomor!"); return;
  }
  const btn = document.getElementById("btnSubmitGoods");
  const defaultTxt = "Kirim Log Keluar-Masuk Barang";
  btn.disabled = true;
  const receiptId = buildReceiptId("GATE");
  const deviceTime = formatNowDisplay();
  const solarInfo = isSolar ? ` [${fd.get("gSolarArah")}: ${fd.get("gSolarLiter") || 0} L]` : "";
  const payload = {
    action: "submit_goods", tipe: "log_barang", receiptId, deviceTime,
    tanggal: fd.get("gTanggal"), jam: fd.get("gJam"),
    jenisAktivitas: fd.get("gJenisAktivitas"),
    solarArah: isSolar ? fd.get("gSolarArah") : "-",
    solarLiter: isSolar ? (fd.get("gSolarLiter") || "0") : "-",
    petugas1: fd.get("gPetugas1").trim(), petugas2: fd.get("gPetugas2").trim(),
    driver: fd.get("gDriver").trim(), asalTujuan: fd.get("gAsalTujuan").trim(),
    nopol: fd.get("gNopol").trim(), noSj: fd.get("gNoSj").trim(),
    pic: fd.get("gPic").trim(),
    rincian: fd.get("gRincian").trim() + solarInfo,
    status: fd.get("gStatus"), catatan: fd.get("gCatatan") || "-", foto: ""
  };
  const outboxEntry = {
    receiptId, label: `Gate Barang (${payload.nopol})`, deviceTime, payload,
    photos: [...photoBuffers.goods], uploadedUrls: [], lastError: ""
  };
  await enqueueOutboxItem(outboxEntry);
  try {
    const driveUrls = await uploadPhotosProgressively(outboxEntry.photos, btn, "Menyimpan Log Barang...", 0, (url) => {
      outboxEntry.uploadedUrls.push(url);
      enqueueOutboxItem(outboxEntry);
    });
    payload.foto = driveUrls.join(" | ");
    const res = await fetch(getActiveWebhookUrl(), {
      method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload)
    });
    const json = await res.json();
    if (json.status !== "success") throw new Error(json.message || "Gagal menyimpan log barang.");
    await removeOutboxItem(receiptId);
    if (isLikelyPersonName(payload.petugas1)) {
      appState.onDuty = {
        duty1: payload.petugas1,
        duty2: isLikelyPersonName(payload.petugas2) ? payload.petugas2 : appState.onDuty.duty2,
        shift: cleanShiftLabel("", payload.jam),
        updatedAt: `${payload.tanggal} ${payload.jam}`
      };
      applyOnDutyToUI();
    }
    appState.logs.unshift(normalizeIncomingRecord({
      ...payload, catatan: `[${receiptId}] ${payload.catatan}`, timestamp: new Date().toISOString()
    }));
    saveCachedState(); renderDashboard();
    await clearAllPhotos("goods");
    form.reset(); toggleSolarGoodsFields(); prefillAllDateTimes(); applyOnDutyToUI();
    openReceiptModal({
      receiptId, typeLabel: `${payload.jenisAktivitas}`, deviceTime,
      serverTime: json.serverTime || deviceTime,
      officers: `${payload.petugas1} & ${payload.petugas2}`,
      summary: `Nopol: ${payload.nopol} | SJ: ${payload.noSj} | ${driveUrls.length} Foto`
    });
  } catch (err) {
    outboxEntry.lastError = err.message;
    await enqueueOutboxItem(outboxEntry);
    showToast("⚠️ Sinyal terganggu! Log barang disimpan di Antrean.");
  } finally {
    btn.disabled = false;
    btn.textContent = defaultTxt;
  }
}

// ==================== DASHBOARD ====================
function setDashPeriod(period) {
  dashFilterPeriod = period;
  document.querySelectorAll(".dash-period-btn").forEach(btn => {
    const active = btn.getAttribute("data-period") === period;
    btn.className = active
      ? "dash-period-btn px-3 py-1 rounded-lg text-xs font-bold bg-white text-slate-900 shadow-sm transition"
      : "dash-period-btn px-3 py-1 rounded-lg text-xs font-semibold text-slate-600 hover:text-slate-900 transition";
  });
  renderDashboard();
}

function setDashChartMode(mode) {
  dashChartMode = mode;
  const map = { auto: "btnChartAuto", solar: "btnChartSolar", activity: "btnChartActivity" };
  Object.entries(map).forEach(([k, id]) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.className = k === mode
      ? "px-2.5 py-1 rounded-lg text-[11px] font-bold bg-white text-slate-900 shadow-sm"
      : "px-2.5 py-1 rounded-lg text-[11px] font-semibold text-slate-600";
  });
  renderDashboard();
}

function extractDriveFileId(url) {
  const s = String(url || "").trim();
  const m1 = s.match(/\/d\/([a-zA-Z0-9_-]{15,})/);
  if (m1) return m1[1];
  const m2 = s.match(/[?&]id=([a-zA-Z0-9_-]{15,})/);
  if (m2) return m2[1];
  return "";
}
function getDriveThumbUrl(url) {
  const id = extractDriveFileId(url);
  return id ? `https://drive.google.com/thumbnail?id=${id}&sz=w400` : sanitizeSafeUrl(url);
}
function extractPhotoUrls(fotoStr) {
  const raw = String(fotoStr || "").trim();
  if (!raw || raw === "-") return [];
  return raw.split(/\s*\|\s*|\s*,\s*(?=https?:)/).map(s => s.trim()).filter(p => /^https?:\/\//i.test(p));
}

function openPhotoLightbox(encodedUrls, startIdx, encodedTitle, encodedSubtitle) {
  try {
    const urls = JSON.parse(decodeURIComponent(encodedUrls)).filter(u => /^https?:\/\//i.test(u));
    if (!urls.length) return;
    lightboxState = {
      urls, index: Math.max(0, Math.min(startIdx || 0, urls.length - 1)),
      title: decodeURIComponent(encodedTitle || "Bukti Dokumentasi"),
      subtitle: decodeURIComponent(encodedSubtitle || "")
    };
    updateLightboxUI();
    document.getElementById("photoLightboxModal").classList.remove("hidden");
  } catch (e) {}
}
function closePhotoLightbox() { document.getElementById("photoLightboxModal").classList.add("hidden"); }
function navLightbox(step) {
  if (!lightboxState.urls.length) return;
  const len = lightboxState.urls.length;
  lightboxState.index = (lightboxState.index + step + len) % len;
  updateLightboxUI();
}
function updateLightboxUI() {
  const url = lightboxState.urls[lightboxState.index];
  const id = extractDriveFileId(url);
  const displayUrl = id ? `https://drive.google.com/thumbnail?id=${id}&sz=w1200` : sanitizeSafeUrl(url);
  document.getElementById("lbTitle").textContent = lightboxState.title;
  document.getElementById("lbSubtitle").textContent = lightboxState.subtitle;
  document.getElementById("lbDriveLink").href = sanitizeSafeUrl(url);
  document.getElementById("lbImage").src = displayUrl;
  document.getElementById("lbCounter").textContent = `Foto ${lightboxState.index + 1} dari ${lightboxState.urls.length}`;
  const multi = lightboxState.urls.length > 1;
  document.getElementById("lbPrevBtn").classList.toggle("hidden", !multi);
  document.getElementById("lbNextBtn").classList.toggle("hidden", !multi);
}
document.addEventListener("keydown", (e) => {
  const modal = document.getElementById("photoLightboxModal");
  if (!modal || modal.classList.contains("hidden")) return;
  if (e.key === "Escape") closePhotoLightbox();
  if (e.key === "ArrowLeft") navLightbox(-1);
  if (e.key === "ArrowRight") navLightbox(1);
});

function classifyLogType(item) {
  if (item.tipe === "log_barang" || item.type === "gate" || item.nopol || item.jenisAktivitas) return "goods";
  const j = String(item.jenis || "").toLowerCase();
  const f = String(item.foto || "").toLowerCase();
  if (item.tipe === "patroli" || item.type === "patrol" || j.includes("patroli") || f.includes("patroli_foto")) return "patrol";
  return "handover";
}

function renderPhotoLinksHtml(fotoStr) {
  const raw = String(fotoStr || "").trim();
  if (!raw || raw === "-") return "<span class='text-slate-400'>Tidak ada foto</span>";
  const links = extractPhotoUrls(raw);
  if (links.length > 0) return links.map((u, i) => `<a href="${escapeHtml(sanitizeSafeUrl(u))}" target="_blank" rel="noopener" class="text-blue-600 hover:underline font-semibold">Foto #${i + 1} ↗</a>`).join(" • ");
  return `<span>${escapeHtml(raw)}</span>`;
}

function renderInlineEvidenceGallery(item) {
  const links = extractPhotoUrls(item.foto);
  if (!links.length) return "";
  const encodedUrls = encodeURIComponent(JSON.stringify(links));
  const kind = classifyLogType(item);
  const title = encodeURIComponent(`${kind === "goods" ? "Gate Barang" : kind === "patrol" ? "Patroli Rutin" : "Serah Terima Shift"} • ${formatCleanDateTime(item.tanggal, item.jam, item.timestamp)}`);
  const subtitle = encodeURIComponent(`Petugas: ${item.masuk1 || item.petugas1 || "-"} & ${item.masuk2 || item.petugas2 || "-"}`);
  const visible = links.slice(0, 5);
  const extra = links.length - visible.length;
  return `
    <div class="flex flex-wrap items-center gap-2 pt-2">
      ${visible.map((u, idx) => `
        <button type="button" onclick="openPhotoLightbox('${encodedUrls}', ${idx}, '${title}', '${subtitle}')"
          class="group relative w-14 h-14 rounded-xl overflow-hidden border border-slate-300 bg-slate-100 hover:border-blue-500 transition shrink-0"
          title="Klik untuk memperbesar Foto #${idx + 1}">
          <img src="${escapeHtml(getDriveThumbUrl(u))}" alt="Bukti #${idx + 1}" loading="lazy"
            onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';"
            class="w-full h-full object-cover group-hover:scale-105 transition" />
          <div style="display:none" class="w-full h-full items-center justify-center bg-slate-800 text-white text-[10px] font-bold">#${idx + 1}</div>
          <span class="absolute bottom-0.5 right-0.5 px-1 rounded bg-slate-950/75 text-white text-[9px] font-bold">#${idx + 1}</span>
        </button>
      `).join("")}
      ${extra > 0 ? `
        <button type="button" onclick="openPhotoLightbox('${encodedUrls}', 5, '${title}', '${subtitle}')"
          class="h-14 px-3 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-xs font-extrabold transition">+${extra} Foto</button>
      ` : ""}
    </div>`;
}

function renderZoneHealthMatrix(logs) {
  const matrixEl = document.getElementById("dashZoneMatrix");
  const lastCheckEl = document.getElementById("dashZoneLastCheck");
  if (!matrixEl) return;
  const latestCheck = logs.find(l => classifyLogType(l) !== "goods") || logs[0];
  if (lastCheckEl) {
    lastCheckEl.textContent = latestCheck
      ? `Pengecekan fisik terakhir: ${formatCleanDateTime(latestCheck.tanggal, latestCheck.jam, latestCheck.timestamp)}`
      : "Pengecekan fisik terakhir: Belum ada data";
  }

function shiftPatrolTimelineDate(deltaDays) {
  const inp = document.getElementById("dashPatrolDateInput");
  if (!inp) return;
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const todayIso = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const baseStr = inp.value || todayIso;

  const dt = new Date(`${baseStr}T00:00:00`);
  if (isNaN(dt.getTime())) return;
  dt.setDate(dt.getDate() + deltaDays);

  const nextIso = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
  if (nextIso > todayIso) {
    showToast("ℹ️ Tidak dapat memilih tanggal setelah hari ini.");
    return;
  }
  inp.value = nextIso;
  renderHourlyPatrolTimeline(appState.logs);
}

function resetPatrolTimelineToday() {
  const inp = document.getElementById("dashPatrolDateInput");
  if (!inp) return;
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  inp.value = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  renderHourlyPatrolTimeline(appState.logs);
}

function renderHourlyPatrolTimeline(logs) {
  const stripEl = document.getElementById("dashHourlyPatrolStrip");
  const scoreEl = document.getElementById("dashPatrolComplianceScore");
  const titleEl = document.getElementById("dashPatrolTimelineTitle");
  const dateInp = document.getElementById("dashPatrolDateInput");
  if (!stripEl) return;

  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const todayIso = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const currentHour = now.getHours();

  if (dateInp) {
    dateInp.max = todayIso;
    if (!dateInp.value) dateInp.value = todayIso;
  }

  const selectedIso = (dateInp && dateInp.value) ? dateInp.value : todayIso;
  const isToday = selectedIso === todayIso;
  const isPastDay = selectedIso < todayIso;

  if (titleEl) {
    const [yy, mm, dd] = selectedIso.split("-");
    titleEl.textContent = isToday
      ? `Timeline Kepatuhan Patroli 24 Jam (Hari Ini • ${dd}/${mm}/${yy})`
      : `Timeline Kepatuhan Patroli 24 Jam (Tanggal ${dd}/${mm}/${yy})`;
  }

  // Kumpulkan jam-jam yang sudah memiliki laporan patroli atau serah terima pada tanggal terpilih
  const loggedHours = new Map();
  (logs || []).forEach(item => {
    const kind = classifyLogType(item);
    if (kind !== "patrol" && kind !== "handover") return;
    const iso = normalizeIsoDate(item.tanggal, item.timestamp);
    if (iso !== selectedIso) return;
    const tm = extractCleanTime(item.jam, item.timestamp, item.tanggal);
    if (!tm) return;
    const hr = parseInt(tm.split(":")[0], 10);
    if (!isNaN(hr) && hr >= 0 && hr <= 23) {
      loggedHours.set(hr, {
        jam: tm,
        petugas: `${item.masuk1 || "-"} & ${item.masuk2 || "-"}`,
        jenis: kind === "patrol" ? "Patroli" : "Serah Terima"
      });
    }
  });

  let completedCount = 0;
  const elapsedHoursCount = isPastDay ? 24 : (isToday ? currentHour + 1 : 0);
  const cells = [];

  for (let h = 0; h < 24; h++) {
    const hStr = pad(h);
    const record = loggedHours.get(h);
    let boxCls = "bg-slate-100 border-slate-200 text-slate-400";
    let statusTitle = `Jam ${hStr}:00 — Belum tiba`;
    let symbol = "-";

    if (record) {
      completedCount++;
      boxCls = "bg-emerald-500/15 border-emerald-500 text-emerald-700 font-extrabold";
      statusTitle = `Jam ${hStr}:00 — ✅ ${record.jenis} pukul ${record.jam} (${record.petugas})`;
      symbol = "✓";
    } else if (isToday && h === currentHour) {
      boxCls = "bg-amber-400/20 border-amber-500 text-amber-800 font-extrabold animate-pulse";
      statusTitle = `Jam ${hStr}:00 — ⏱️ Jam berjalan (Menunggu laporan patroli)`;
      symbol = "•";
    } else if (isPastDay || (isToday && h < currentHour)) {
      boxCls = "bg-red-500/15 border-red-400 text-red-700 font-bold";
      statusTitle = `Jam ${hStr}:00 — ⚠️ Tidak ada laporan patroli tercatat`;
      symbol = "!";
    }

    cells.push(`
      <div title="${escapeHtml(statusTitle)}"
        class="rounded-lg border ${boxCls} py-1.5 px-1 text-center select-none cursor-help transition hover:scale-105">
        <div class="text-[11px] font-mono leading-none">${hStr}</div>
        <div class="text-[9px] mt-0.5 leading-none">${symbol}</div>
      </div>
    `);
  }

  stripEl.innerHTML = cells.join("");

  if (scoreEl) {
    const pct = elapsedHoursCount > 0 ? Math.round((completedCount / elapsedHoursCount) * 100) : 0;
    const labelPrefix = isToday ? "Kepatuhan Hari Ini" : "Kepatuhan Tanggal Ini";
    scoreEl.textContent = `${labelPrefix}: ${completedCount}/${elapsedHoursCount} Jam (${pct}%)`;
    scoreEl.className = pct >= 85
      ? "px-2.5 py-1 rounded-lg bg-emerald-100 text-emerald-800 text-xs font-extrabold tabular-nums"
      : pct >= 60
        ? "px-2.5 py-1 rounded-lg bg-amber-100 text-amber-900 text-xs font-extrabold tabular-nums"
        : "px-2.5 py-1 rounded-lg bg-red-100 text-red-800 text-xs font-extrabold tabular-nums";
  }
}
  
  const zones = [
    { key: "babyTank", label: "Baby Tank Solar" },
    { key: "gudangMaterial", label: "Gudang Material" },
    { key: "gudangBan", label: "Gudang Ban" },
    { key: "kendaraan", label: "Unit Bermalam" },
    { key: "kantor", label: "Kantor 1 & 2" },
    { key: "mess", label: "Mess Lt. 2" },
    { key: "pagar", label: "Pagar & Gate" }
  ];
  matrixEl.innerHTML = zones.map(z => {
    const rawVal = latestCheck ? String(latestCheck[z.key] || "") : "";
    const globalWarn = latestCheck && (String(latestCheck.status || "").includes("⚠️") || String(latestCheck.status || "").includes("PERHATIAN"));
    const isIssue = rawVal.includes("Ada Masalah") || (z.key === "babyTank" && globalWarn && !rawVal);
    const isChecked = latestCheck !== undefined;
    const cardCls = isIssue ? "border-red-300 bg-red-50/70" : isChecked ? "border-emerald-200 bg-emerald-50/40" : "border-slate-200 bg-slate-50";
    const dotCls = isIssue ? "bg-red-500 animate-ping" : isChecked ? "bg-emerald-500" : "bg-slate-400";
    const statusTxt = isIssue ? "PERHATIAN" : isChecked ? "AMAN / UTUH" : "MENUNGGU";
    const txtCls = isIssue ? "text-red-700" : isChecked ? "text-emerald-700" : "text-slate-500";
    return `
      <div class="p-2.5 rounded-xl border ${cardCls} flex flex-col justify-between gap-1">
        <div class="flex items-center justify-between gap-1">
          <span class="text-[11px] font-bold text-slate-800 truncate">${escapeHtml(z.label)}</span>
          <span class="w-2 h-2 rounded-full ${dotCls} shrink-0"></span>
        </div>
        <div class="text-[10px] font-extrabold tracking-wide ${txtCls}">${statusTxt}</div>
      </div>`;
  }).join("");
}

function renderAnalyticsChart(solarPoints, allLogs) {
  const chartBox = document.getElementById("solarChartContainer");
  const titleEl = document.getElementById("dashChartTitle");
  const subEl = document.getElementById("dashChartSubtitle");
  if (!chartBox) return;
  const effectiveMode = dashChartMode === "auto" ? (solarPoints.length > 0 ? "solar" : "activity") : dashChartMode;

  if (effectiveMode === "solar") {
    if (titleEl) titleEl.textContent = "Tren Volume Baby Tank Solar (Liter)";
    if (subEl) subEl.textContent = "Grafik pemantauan stok liter solar pada setiap serah terima & patroli keliling.";
    const recentSolar = solarPoints.slice(0, 12).reverse();
    if (recentSolar.length === 0) {
      chartBox.innerHTML = `<div class="text-center max-w-sm space-y-1.5 py-4"><div class="text-xs font-extrabold text-slate-700">Belum Ada Pencatatan Angka Volume Baby Tank</div><p class="text-[11px] text-slate-500">Angka liter akan otomatis tampil di grafik ini setelah petugas mengisi kolom Volume Baby Tank.</p></div>`;
      return;
    }
    const w = 640, h = 175, padL = 42, padR = 20, padT = 24, padB = 30;
    const plotW = w - padL - padR, plotH = h - padT - padB;
    const vals = recentSolar.map(s => s.vol);
    const maxV = Math.max(...vals, 100) * 1.1, minV = 0;
    const pts = recentSolar.map((pt, idx) => {
      const x = recentSolar.length === 1 ? padL + plotW / 2 : padL + (idx / (recentSolar.length - 1)) * plotW;
      const y = padT + plotH - ((pt.vol - minV) / (maxV - minV)) * plotH;
      return { x, y, ...pt };
    });
    const linePath = pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
    const areaPath = pts.length > 1 ? `${linePath} L ${pts[pts.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${pts[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z` : "";
    chartBox.innerHTML = `
      <svg viewBox="0 0 ${w} ${h}" class="w-full h-44 overflow-visible">
        <defs><linearGradient id="solarAreaGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#f59e0b" stop-opacity="0.32"/><stop offset="100%" stop-color="#f59e0b" stop-opacity="0.02"/></linearGradient></defs>
        <line x1="${padL}" y1="${padT}" x2="${w - padR}" y2="${padT}" stroke="#e2e8f0" stroke-dasharray="3 3" />
        <line x1="${padL}" y1="${padT + plotH / 2}" x2="${w - padR}" y2="${padT + plotH / 2}" stroke="#e2e8f0" stroke-dasharray="3 3" />
        <line x1="${padL}" y1="${padT + plotH}" x2="${w - padR}" y2="${padT + plotH}" stroke="#cbd5e1" />
        <text x="${padL - 6}" y="${padT + 4}" text-anchor="end" class="fill-slate-400 text-[10px] font-mono">${Math.round(maxV)}L</text>
        <text x="${padL - 6}" y="${padT + plotH / 2 + 4}" text-anchor="end" class="fill-slate-400 text-[10px] font-mono">${Math.round(maxV / 2)}L</text>
        <text x="${padL - 6}" y="${padT + plotH + 4}" text-anchor="end" class="fill-slate-400 text-[10px] font-mono">0L</text>
        ${areaPath ? `<path d="${areaPath}" fill="url(#solarAreaGrad)" />` : ""}
        ${pts.length > 1 ? `<path d="${linePath}" fill="none" stroke="#d97706" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />` : ""}
        ${pts.map(p => `
          <g>
            <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4.5" fill="#ffffff" stroke="#d97706" stroke-width="2.5" />
            <text x="${p.x.toFixed(1)}" y="${(p.y - 9).toFixed(1)}" text-anchor="middle" class="fill-slate-800 text-[10px] font-extrabold">${p.vol}L</text>
            <text x="${p.x.toFixed(1)}" y="${(padT + plotH + 16).toFixed(1)}" text-anchor="middle" class="fill-slate-500 text-[9px] font-mono">${escapeHtml((p.label.split(" ")[1] || p.label).slice(0, 5))}</text>
          </g>
        `).join("")}
      </svg>`;
  } else {
    if (titleEl) titleEl.textContent = "Distribusi Aktivitas Pengamanan (7 Hari Terakhir)";
    if (subEl) subEl.textContent = "Frekuensi laporan Serah Terima Shift, Patroli Keliling, dan Gate Barang per hari.";
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(); d.setDate(d.getDate() - i);
      const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const lbl = `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}`;
      days.push({ iso, lbl, shift: 0, patrol: 0, goods: 0 });
    }
    allLogs.forEach(item => {
      const iso = normalizeIsoDate(item.tanggal, item.timestamp);
      const slot = days.find(d => d.iso === iso);
      if (!slot) return;
      const k = classifyLogType(item);
      if (k === "handover") slot.shift++;
      else if (k === "patrol") slot.patrol++;
      else if (k === "goods") slot.goods++;
    });
    const maxDay = Math.max(...days.map(d => d.shift + d.patrol + d.goods), 4);
    chartBox.innerHTML = `
      <div class="w-full h-44 flex flex-col justify-between">
        <div class="flex items-center justify-end gap-3 text-[11px] font-semibold text-slate-600">
          <span class="flex items-center gap-1"><span class="w-2.5 h-2.5 rounded-sm bg-slate-800"></span>Shift</span>
          <span class="flex items-center gap-1"><span class="w-2.5 h-2.5 rounded-sm bg-sky-500"></span>Patroli</span>
          <span class="flex items-center gap-1"><span class="w-2.5 h-2.5 rounded-sm bg-indigo-500"></span>Gate Barang</span>
        </div>
        <div class="flex-1 flex items-end gap-3 pt-4 pb-1 px-2">
          ${days.map(d => {
            const total = d.shift + d.patrol + d.goods;
            const hShift = Math.round((d.shift / maxDay) * 100);
            const hPatrol = Math.round((d.patrol / maxDay) * 100);
            const hGoods = Math.round((d.goods / maxDay) * 100);
            return `<div class="flex-1 flex flex-col items-center justify-end h-full gap-1">
              <span class="text-[10px] font-extrabold text-slate-700 tabular-nums">${total}</span>
              <div class="w-full max-w-[34px] flex flex-col-reverse rounded-t-lg overflow-hidden bg-slate-200/60" style="height: 82%">
                <div style="height: ${hShift}%" class="bg-slate-800 transition-all" title="Shift: ${d.shift}"></div>
                <div style="height: ${hPatrol}%" class="bg-sky-500 transition-all" title="Patroli: ${d.patrol}"></div>
                <div style="height: ${hGoods}%" class="bg-indigo-500 transition-all" title="Gate: ${d.goods}"></div>
              </div>
              <span class="text-[10px] font-mono text-slate-500">${d.lbl}</span>
            </div>`;
          }).join("")}
        </div>
      </div>`;
  }
}

function renderDashboard() {
  const logs = appState.logs || [];
  const todayIso = normalizeIsoDate(new Date().toISOString());
  const sevenDaysAgo = new Date(); sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
  const sevenDaysIso = normalizeIsoDate(sevenDaysAgo.toISOString());
  const catFilter = (document.getElementById("dashCategoryFilter")?.value || "all");
  const searchQ = (document.getElementById("dashSearchInput")?.value || "").trim().toLowerCase();
   
  let todayHandover = 0, todayPatrol = 0, todayGoods = 0, totalPhotos = 0;
  let alertLogs = [], solarPoints = [];

  logs.forEach(item => {
    const kind = classifyLogType(item);
    const itemDate = normalizeIsoDate(item.tanggal, item.timestamp);
    if (itemDate === todayIso) {
      if (kind === "handover") todayHandover++;
      else if (kind === "patrol") todayPatrol++;
      else if (kind === "goods") todayGoods++;
    }
    totalPhotos += extractPhotoUrls(item.foto).length;
    const st = String(item.status || "");
    if (st.includes("⚠️") || st.includes("PERHATIAN") || st.includes("Ditahan") || (item.cctv && item.cctv !== "Semua Aktif")) alertLogs.push(item);
    const volNum = parseFloat(item.volume);
    if (!isNaN(volNum) && volNum > 0) solarPoints.push({ vol: volNum, label: formatCleanDateTime(item.tanggal, item.jam, item.timestamp) });
  });

  const latest = logs[0];
  if (latest) {
    const isWarn = String(latest.status || "").includes("⚠️") || (latest.cctv && latest.cctv !== "Semua Aktif");
    const statusEl = document.getElementById("dashStatusYard");
    statusEl.textContent = isWarn ? "PERLU PERHATIAN" : "AMAN / NORMAL";
    statusEl.className = isWarn ? "text-lg font-extrabold text-red-700 mt-1" : "text-lg font-extrabold text-emerald-700 mt-1";
    document.getElementById("dashCctvInfo").textContent = `CCTV: ${latest.cctv || "Semua Aktif"} • Listrik: ${latest.listrik || "Normal"}`;
  }

  const solarVolEl = document.getElementById("dashSolarVol");
  const deltaEl = document.getElementById("dashSolarDelta");
  if (solarPoints.length > 0) {
    const newest = solarPoints[0], prev = solarPoints[1];
    solarVolEl.textContent = `${newest.vol} L`;
    solarVolEl.className = "text-2xl font-extrabold text-slate-900";
    document.getElementById("dashSolarTime").textContent = `Update terakhir: ${newest.label}`;
    if (prev) {
      const diff = newest.vol - prev.vol;
      deltaEl.textContent = `${diff >= 0 ? "+" : ""}${diff} L`;
      deltaEl.className = diff < -50
        ? "text-[11px] font-bold px-2 py-0.5 rounded-md bg-red-100 text-red-700"
        : "text-[11px] font-bold px-2 py-0.5 rounded-md bg-emerald-100 text-emerald-700";
    } else {
      deltaEl.textContent = "Tercatat";
      deltaEl.className = "text-[11px] font-bold px-2 py-0.5 rounded-md bg-emerald-100 text-emerald-700";
    }
  } else {
    solarVolEl.textContent = "Belum Tercatat";
    solarVolEl.className = "text-lg font-extrabold text-slate-500";
    deltaEl.textContent = "Menunggu Input";
    deltaEl.className = "text-[11px] font-bold px-2 py-0.5 rounded-md bg-slate-100 text-slate-600";
  }
  const todayTotal = todayHandover + todayPatrol + todayGoods;
  document.getElementById("dashTodayCount").textContent = `${todayTotal} Laporan`;
  const goodsHeldToday = logs.filter(l => classifyLogType(l) === "goods" && normalizeIsoDate(l.tanggal, l.timestamp) === todayIso && String(l.status || "").includes("Ditahan")).length;
  document.getElementById("dashTodayBreakdown").textContent = goodsHeldToday > 0
  ? `Shift: ${todayHandover} • Patroli: ${todayPatrol} • Gate: ${todayGoods} (${goodsHeldToday} Ditahan)`
  : `Shift: ${todayHandover} • Patroli: ${todayPatrol} • Gate: ${todayGoods}`;
  const nextHour = (new Date().getHours() + 1) % 24;
  const nextPatrolEl = document.getElementById("dashPatrolNext");
  if (nextPatrolEl) nextPatrolEl.textContent = `Target: ${String(nextHour).padStart(2, "0")}:00`;

  const alertEl = document.getElementById("dashAlertCount");
  alertEl.textContent = `${alertLogs.length} Temuan`;
  alertEl.className = alertLogs.length > 0 ? "text-2xl font-extrabold text-red-600" : "text-2xl font-extrabold text-emerald-700";
  const photoBadgeEl = document.getElementById("dashPhotoTotalBadge");
  if (photoBadgeEl) photoBadgeEl.textContent = `${totalPhotos} Foto Drive`;

  renderZoneHealthMatrix(logs);
  renderHourlyPatrolTimeline(logs);
  renderAnalyticsChart(solarPoints, logs);

  const alertsBox = document.getElementById("dashAlertsList");
  const alertsBadge = document.getElementById("dashAlertsBadge");
  if (alertLogs.length === 0) {
    if (alertsBadge) {
      alertsBadge.textContent = "CLEAR";
      alertsBadge.className = "px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-emerald-100 text-emerald-800";
    }
    alertsBox.innerHTML = `<div class="text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 p-3.5 rounded-xl font-medium">Tidak ada peringatan aktif. Seluruh 7 zona yard terpantau aman dan kondusif.</div>`;
  } else {
    if (alertsBadge) {
      alertsBadge.textContent = `${alertLogs.length} AKTIF`;
      alertsBadge.className = "px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-red-100 text-red-800";
    }
    alertsBox.innerHTML = alertLogs.slice(0, 6).map(a => `
      <div class="p-3 rounded-xl bg-red-50 border border-red-200 text-xs space-y-1">
        <div class="font-extrabold text-red-800">${escapeHtml(a.status || "PERLU PERHATIAN")}</div>
        <div class="text-slate-700 font-semibold">${escapeHtml(formatCleanDateTime(a.tanggal, a.jam, a.timestamp))} • ${escapeHtml(a.masuk1 || a.petugas1 || "-")}</div>
        <div class="text-slate-600 italic">${escapeHtml(a.catatan || a.cctvAlasan || "-")}</div>
      </div>
    `).join("");
  }

  const filteredFeed = logs.filter(item => {
    const kind = classifyLogType(item);
    if (catFilter !== "all" && kind !== catFilter) return false;
    const iso = normalizeIsoDate(item.tanggal, item.timestamp);
    if (dashFilterPeriod === "today" && iso && iso !== todayIso) return false;
    if (dashFilterPeriod === "7d" && iso && iso < sevenDaysIso) return false;
    if (searchQ) {
      const hay = [item.masuk1, item.masuk2, item.keluar1, item.keluar2, item.petugas1, item.petugas2, item.driver, item.nopol, item.noSj, item.catatan, item.rincian, item.jenisAktivitas].join(" ").toLowerCase();
      if (!hay.includes(searchQ)) return false;
    }
    return true;
  });

  const countLbl = document.getElementById("dashFeedCountLabel");
  if (countLbl) countLbl.textContent = `${filteredFeed.length} entri ditampilkan`;

  const feedBox = document.getElementById("dashFeedList");
  if (filteredFeed.length === 0) {
    feedBox.innerHTML = `<div class="text-xs text-slate-500 py-6 text-center bg-slate-50 rounded-xl border border-dashed border-slate-200">Tidak ada aktivitas yang cocok dengan filter pencarian saat ini.</div>`;
  } else {
    feedBox.innerHTML = filteredFeed.slice(0, 12).map(item => {
      const kind = classifyLogType(item);
      const isWarn = String(item.status || "").includes("⚠️") || String(item.status || "").includes("PERHATIAN") || String(item.status || "").includes("Ditahan");
      const badge = kind === "goods"
        ? `<span class="px-2.5 py-0.5 rounded-md bg-indigo-100 text-indigo-800 text-[11px] font-extrabold">GATE BARANG</span>`
        : kind === "patrol"
          ? `<span class="px-2.5 py-0.5 rounded-md bg-sky-100 text-sky-800 text-[11px] font-extrabold">PATROLI RUTIN</span>`
          : `<span class="px-2.5 py-0.5 rounded-md bg-slate-900 text-white text-[11px] font-extrabold">SERAH TERIMA SHIFT</span>`;
      const petugas = kind === "goods" ? `${item.petugas1 || "-"} & ${item.petugas2 || "-"}` : `${item.masuk1 || "-"} & ${item.masuk2 || "-"}`;
      const detailLine = kind === "goods"
        ? `${item.jenisAktivitas || ""} • ${item.nopol || "-"} • SJ: ${item.noSj || "-"}`
        : `CCTV: ${item.cctv || "Semua Aktif"} • Baby Tank: ${item.volume ? item.volume + " L" : "Belum diisi"}`;
      const thumbGallery = renderInlineEvidenceGallery(item);
      return `
        <div class="p-4 rounded-xl border ${isWarn ? "border-red-200 bg-red-50/40" : "border-slate-200 bg-slate-50/60"} flex flex-col lg:flex-row lg:items-center justify-between gap-3 text-xs">
          <div class="space-y-1 flex-1 min-w-0">
            <div class="flex flex-wrap items-center gap-2">
              ${badge}
              <span class="font-bold text-slate-700 tabular-nums">${escapeHtml(formatCleanDateTime(item.tanggal, item.jam, item.timestamp))}</span>
              <span class="font-extrabold ${isWarn ? "text-red-700" : "text-emerald-700"}">${escapeHtml(item.status || "✅ AMAN / NORMAL")}</span>
            </div>
            <div class="font-semibold text-slate-800">Petugas: ${escapeHtml(petugas)}</div>
            <div class="text-slate-600">${escapeHtml(detailLine)}</div>
            ${item.catatan ? `<div class="text-slate-500 italic">Catatan: ${escapeHtml(item.catatan)}</div>` : ""}
            <div class="text-slate-600 pt-0.5">Tautan: ${renderPhotoLinksHtml(item.foto)}</div>
          </div>
          ${thumbGallery ? `<div class="shrink-0">${thumbGallery}</div>` : ""}
        </div>`;
    }).join("");
  }
}

// ==================== AUDIT LOG ====================
function renderAuditLogs() {
  const container = document.getElementById("auditLogList");
  if (!container) return;
  const filterVal = document.getElementById("auditFilterType")?.value || "all";
  const filtered = (appState.logs || []).filter(item => filterVal === "all" || classifyLogType(item) === filterVal);
  if (filtered.length === 0) {
    container.innerHTML = `<div class="text-center py-8 text-xs text-slate-500 bg-slate-50 rounded-xl border border-dashed border-slate-200">Belum ada riwayat laporan untuk kategori ini.</div>`;
    return;
  }
  const shown = filtered.slice(0, auditLimit);
  const remaining = filtered.length - shown.length;
  container.innerHTML = shown.map(item => {
    const kind = classifyLogType(item);
    const isWarn = String(item.status || "").includes("⚠️") || String(item.status || "").includes("PERHATIAN") || String(item.status || "").includes("Ditahan");
    const badge = kind === "goods"
      ? `<span class="px-2.5 py-0.5 rounded-md bg-indigo-100 text-indigo-800 text-[11px] font-extrabold">📦 LOG BARANG</span>`
      : kind === "patrol"
        ? `<span class="px-2.5 py-0.5 rounded-md bg-sky-100 text-sky-800 text-[11px] font-extrabold">⏱ PATROLI RUTIN</span>`
        : `<span class="px-2.5 py-0.5 rounded-md bg-slate-900 text-white text-[11px] font-extrabold">🔄 SERAH TERIMA SHIFT</span>`;
    const petugasStr = kind === "goods"
      ? `Pemeriksa: ${item.petugas1 || "-"} & ${item.petugas2 || "-"}`
      : `Petugas On Duty / Patroli: ${item.masuk1 || "-"} & ${item.masuk2 || "-"} ${kind === "handover" && item.keluar1 && item.keluar1 !== "-" ? `(Keluar: ${item.keluar1} & ${item.keluar2 || "-"})` : ""}`;
    const extraStr = kind === "goods"
      ? `Aktivitas: ${item.jenisAktivitas || "-"} • Kendaraan: ${item.nopol || "-"} • SJ: ${item.noSj || "-"} • PIC: ${item.pic || "-"}`
      : `CCTV: ${item.cctv || "Semua Aktif"} • Baby Tank: ${item.volume ? item.volume + " L" : "- L"}`;
    return `
      <div class="p-4 rounded-xl border ${isWarn ? "border-red-300 bg-red-50/40" : "border-slate-200 bg-white"} space-y-1.5 text-xs">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            ${badge}
            <span class="font-bold text-slate-800">${escapeHtml(formatCleanDateTime(item.tanggal, item.jam, item.timestamp))}</span>
            ${item.timestamp ? `<span class="text-[11px] font-mono text-slate-400">(Server: ${escapeHtml(formatCleanDateTime("", "", item.timestamp))})</span>` : ""}
          </div>
          <span class="font-extrabold ${isWarn ? "text-red-700" : "text-emerald-700"}">${escapeHtml(item.status || "✅ AMAN / NORMAL")}</span>
        </div>
        <div class="font-bold text-slate-800">${escapeHtml(petugasStr)}</div>
        <div class="text-slate-600">${escapeHtml(extraStr)}</div>
        <div class="text-slate-600">Bukti: ${renderPhotoLinksHtml(item.foto)}</div>
        ${item.catatan ? `<div class="text-slate-500 italic">Catatan: ${escapeHtml(item.catatan)}</div>` : ""}
      </div>`;
  }).join("") + (remaining > 0 ? `
    <div class="text-center pt-2">
      <button type="button" onclick="loadMoreAuditLogs()" class="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold">
        Muat ${Math.min(AUDIT_PAGE_SIZE, remaining)} lagi (${remaining} tersisa)
      </button>
    </div>` : "");
}

function loadMoreAuditLogs() {
  auditLimit += AUDIT_PAGE_SIZE;
  renderAuditLogs();
}

function exportAuditCsv() {
  const logs = appState.logs || [];
  if (!logs.length) { showToast("⚠️ Belum ada data untuk diekspor."); return; }
  const headers = ["Tipe", "Waktu", "Timestamp Server", "Petugas 1", "Petugas 2", "CCTV", "Volume Solar (L)", "Status", "Catatan", "Link Foto"];
  const rows = logs.map(item => {
    const kind = classifyLogType(item);
    return [
      kind, formatCleanDateTime(item.tanggal, item.jam, item.timestamp), item.timestamp || "-",
      item.masuk1 || item.petugas1 || "-", item.masuk2 || item.petugas2 || "-",
      item.cctv || "-", item.volume || "-", item.status || "-",
      (item.catatan || item.rincian || "-").replace(/[\r\n]+/g, " "),
      (item.foto || "-").replace(/[\r\n]+/g, " ")
    ].map(v => `"${String(v).replace(/"/g, '""')}"`).join(",");
  });
  const csv = "\uFEFF" + [headers.join(","), ...rows].join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `Audit_Security_BKP_Yard_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  showToast("✅ File CSV berhasil diunduh.");
}

// ==================== SYNC ====================
function getActiveWebhookUrl() {
  return localStorage.getItem(STORAGE_KEYS.WEBHOOK) || DEFAULT_WEBHOOK_URL;
}

function updateSyncBadge(status, msg) {
  const badge = document.getElementById("syncBadge");
  const dot = document.getElementById("syncDot");
  const text = document.getElementById("syncText");
  if (!badge || !dot || !text) return;
  if (status === "online") {
    badge.className = "px-2.5 py-1 rounded-lg text-[11px] font-bold flex items-center gap-1.5 bg-emerald-500/20 border border-emerald-400/50 text-emerald-200 hover:bg-emerald-500/30 transition cursor-pointer";
    dot.className = "w-2 h-2 rounded-full bg-emerald-400";
    text.textContent = msg || "Online";
  } else if (status === "loading") {
    badge.className = "px-2.5 py-1 rounded-lg text-[11px] font-bold flex items-center gap-1.5 bg-amber-500/20 border border-amber-400/40 text-amber-200 cursor-pointer";
    dot.className = "w-2 h-2 rounded-full bg-amber-400 animate-ping";
    text.textContent = msg || "Sinkronisasi...";
  } else {
    badge.className = "px-2.5 py-1 rounded-lg text-[11px] font-bold flex items-center gap-1.5 bg-amber-500/20 border border-amber-400/40 text-amber-200 cursor-pointer";
    dot.className = "w-2 h-2 rounded-full bg-amber-400";
    text.textContent = msg || "Mode Lokal";
  }
}

async function syncFromGoogleSheet(manual) {
  const url = getActiveWebhookUrl();
  const diagBox = document.getElementById("diagnosticBox");
  updateSyncBadge("loading", "Menghubungkan...");
  try {
    const res = await fetch(`${url}?t=${Date.now()}`, { method: "GET" });
    const rawText = await res.text();
    let json;
    try { json = JSON.parse(rawText); }
    catch (parseErr) { throw new Error("Respons bukan JSON valid. Pastikan Deployment 'Anyone' dan tidak ada error sintaks di Code.gs."); }
    if (json.status === "error") throw new Error(json.message || "Apps Script error.");
    if (json.settings) { appState.settings = { ...appState.settings, ...json.settings }; applySettingsToUI(); }
    if (json.officers) { appState.daftarPetugas = json.officers; }
    if (json.officerPhotos && typeof json.officerPhotos === "object") {
    appState.officerPhotos = json.officerPhotos;
    }
    const rawList = Array.isArray(json.logs) ? json.logs : (Array.isArray(json.data) ? json.data : []);
    appState.logs = rawList.map(normalizeIncomingRecord);
    evaluateIncomingReportsSound(appState.logs);
    appState.onDuty = resolveLatestOnDuty(json.onDuty, appState.logs, appState.onDuty);
    applyOnDutyToUI();
    appState.lastError = "";
    saveCachedState();
    renderDashboard();
    renderAuditLogs();
    updateSyncBadge("online", "Online");
    if (diagBox) diagBox.textContent = `Status: TERHUBUNG\nTotal Riwayat: ${appState.logs.length} laporan\nPetugas Aktif: ${appState.daftarPetugas.length} orang\nOn Duty: ${appState.onDuty.duty1} & ${appState.onDuty.duty2}`;
    if (manual) showToast("✅ Data berhasil disinkronkan!");
  } catch (err) {
    appState.lastError = err.message;
    updateSyncBadge("offline", "Mode Lokal");
    if (diagBox) diagBox.textContent = `Status: MODE LOKAL\nPenyebab: ${err.message}\nSolusi: Deploy > Manage deployments > Edit > Version: New > Deploy (Anyone).`;
    if (manual) showToast("⚠️ Gagal terhubung: " + err.message);
  }
}

function showSyncDiagnostic() {
  const mode = getUrlMode();
  if (mode === "petugas" || mode === "dashboard") {
    showToast(appState.lastError ? `⚠️ ${appState.lastError}` : "✅ Koneksi aktif.");
    return;
  }
  switchTab("tab-setup");
}

function setupAdminTools() {
  const inputUrl = document.getElementById("inputWebhookUrl");
  if (inputUrl) inputUrl.value = getActiveWebhookUrl();
  const baseUrl = window.location.href.split("?")[0].split("#")[0];
  const pLink = document.getElementById("petugasShareLink");
  const dLink = document.getElementById("dashboardShareLink");
  if (pLink) pLink.value = `${baseUrl}?mode=petugas`;
  if (dLink) dLink.value = `${baseUrl}?mode=dashboard`;
}
function saveWebhookUrl() {
  const val = (document.getElementById("inputWebhookUrl")?.value || "").trim();
  if (!val) return;
  localStorage.setItem(STORAGE_KEYS.WEBHOOK, val);
  syncFromGoogleSheet(true);
}
function resetWebhookUrl() {
  localStorage.removeItem(STORAGE_KEYS.WEBHOOK);
  const inputUrl = document.getElementById("inputWebhookUrl");
  if (inputUrl) inputUrl.value = DEFAULT_WEBHOOK_URL;
  syncFromGoogleSheet(true);
}
function openExecUrlInNewTab() { window.open(getActiveWebhookUrl(), "_blank", "noopener"); }

async function testDrivePhotoUpload() {
  const btn = document.getElementById("btnTestDriveUpload");
  const diagBox = document.getElementById("diagnosticBox");
  if (btn) btn.disabled = true;
  showToast("Menguji upload foto ke Drive...");
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 400; canvas.height = 200;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#0f172a"; ctx.fillRect(0, 0, 400, 200);
    ctx.fillStyle = "#34d399"; ctx.font = "bold 18px sans-serif";
    ctx.fillText("TES KONEKSI DRIVE BKP YARD", 45, 95);
    ctx.fillStyle = "#fde047"; ctx.font = "13px monospace";
    ctx.fillText(new Date().toLocaleString("id-ID"), 45, 125);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.8);
    const res = await fetch(getActiveWebhookUrl(), {
      method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        action: "upload_photo",
        photo: { name: `Tes_Koneksi_Drive_${Date.now()}.jpg`, base64: dataUrl.split(",")[1], mimeType: "image/jpeg" }
      })
    });
    const json = await res.json();
    if (json.status === "success" && json.url) {
      if (diagBox) diagBox.textContent = `✅ TES UPLOAD DRIVE BERHASIL!\nFile:\n${json.url}`;
      showToast("✅ Tes upload Drive berhasil!");
    } else throw new Error(json.message || "Gagal upload Drive.");
  } catch (err) {
    if (diagBox) diagBox.textContent = `❌ TES UPLOAD DRIVE GAGAL:\n${err.message}`;
    showToast("❌ Gagal: " + err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function copyShareInput(inputId, label) {
  const el = document.getElementById(inputId);
  if (!el || !el.value) return;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(el.value).then(() => showToast(`✅ ${label} berhasil disalin!`)).catch(() => {});
  }
}

function showToast(msg) {
  const box = document.getElementById("toastBox");
  if (!box) return;
  box.textContent = msg;
  box.classList.remove("hidden");
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => box.classList.add("hidden"), 5000);
}
// ==================== PENGINGAT PATROLI OTOMATIS (INTERVAL 1 JAM DARI LAPORAN TERAKHIR) ====================
let patrolReminderTimer = null;
let lastNotifiedPatrolHourKey = "";

function initPatrolHourlyReminder() {
  const mode = getUrlMode();
  const banner = document.getElementById("patrolReminderBanner");
  if (!banner) return;

  // Aktifkan hanya pada mode petugas (?mode=petugas) atau tampilan default pos
  if (mode === "dashboard") {
    banner.classList.add("hidden");
    return;
  }

  banner.classList.remove("hidden");
  updateNotifPermissionButton();
  tickPatrolReminder();

  if (patrolReminderTimer) clearInterval(patrolReminderTimer);
  patrolReminderTimer = setInterval(tickPatrolReminder, 1000);
}

function updateNotifPermissionButton() {
  const btn = document.getElementById("btnEnablePushNotif");
  if (!btn) return;
  if (!("Notification" in window)) {
    btn.classList.add("hidden");
    return;
  }
  if (Notification.permission === "granted") {
    btn.textContent = "✅ Notifikasi Aktif";
    btn.className = "px-3 py-2 rounded-xl bg-emerald-50 text-emerald-800 border border-emerald-200 text-xs font-bold";
  } else if (Notification.permission === "denied") {
    btn.textContent = "🔕 Notifikasi Diblokir Browser";
    btn.className = "px-3 py-2 rounded-xl bg-red-50 text-red-700 border border-red-200 text-xs font-bold";
  }
}

async function requestPatrolNotificationPermission() {
  if (!("Notification" in window)) {
    showToast("⚠️ Browser HP ini tidak mendukung Web Notification.");
    return;
  }
  try {
    const perm = await Notification.requestPermission();
    updateNotifPermissionButton();
    if (perm === "granted") {
      getAudioContext();
      playSecuritySound("patrol");
      new Notification("Alarm Patroli BKP Yard Aktif", {
        body: "HP akan berbunyi & bergetar setiap interval 1 jam sebagai pengingat patroli keliling."
      });
      showToast("✅ Notifikasi & alarm patroli di HP berhasil diaktifkan.");
    } else {
      showToast("⚠️ Izin notifikasi belum diberikan. Aktifkan lewat pengaturan situs di browser.");
    }
  } catch (e) {
    showToast("⚠️ Gagal meminta izin notifikasi: " + e.message);
  }
}

function getLatestPatrolOrHandoverRecord() {
  const logs = appState.logs || [];
  for (let i = 0; i < logs.length; i++) {
    const item = logs[i];
    const kind = classifyLogType(item);
    if (kind !== "patrol" && kind !== "handover") continue;

    const iso = normalizeIsoDate(item.tanggal, item.timestamp);
    const tm = extractCleanTime(item.jam, item.timestamp, item.tanggal);
    if (iso && tm) {
      const dt = new Date(`${iso}T${tm}:00`);
      if (!isNaN(dt.getTime())) {
        return {
          dateObj: dt,
          timeStr: tm,
          petugas: `${item.masuk1 || item.petugas1 || "-"} & ${item.masuk2 || item.petugas2 || "-"}`
        };
      }
    }
  }
  return null;
}

function triggerPatrolHourAlarm(hourLabel) {
  getAudioContext();
  playSecuritySound("patrol");
  if (navigator.vibrate) {
    navigator.vibrate([300, 150, 300, 150, 500]);
  }
  showToast(`⏱️ WAKTUNYA PATROLI KELILING (${hourLabel})! Segera cek area & kirim laporan.`);

  if ("Notification" in window && Notification.permission === "granted") {
    try {
      const notif = new Notification(`⏱️ Jadwal Patroli Keliling (${hourLabel})`, {
        body: "Segera lakukan pengecekan Baby Tank, Gudang, dan Pagar Keliling lalu kirim foto bukti.",
        tag: "bkp-patrol-hourly",
        renotify: true
      });
      notif.onclick = () => {
        window.focus();
        switchTab("tab-patrol");
        notif.close();
      };
    } catch (e) {}
  }
}

function tickPatrolReminder() {
  const banner = document.getElementById("patrolReminderBanner");
  const iconEl = document.getElementById("patrolReminderIcon");
  const badgeEl = document.getElementById("patrolReminderBadge");
  const countEl = document.getElementById("patrolCountdownText");
  const descEl = document.getElementById("patrolReminderDesc");
  if (!banner || banner.classList.contains("hidden")) return;

  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const lastRec = getLatestPatrolOrHandoverRecord();

  if (!lastRec) {
    if (badgeEl) badgeEl.textContent = "MENUNGGU PATROLI PERTAMA";
    if (countEl) countEl.textContent = "--:--:--";
    if (descEl) descEl.textContent = "Belum ada riwayat patroli tercatat. Silakan lakukan patroli keliling.";
    return;
  }

  const INTERVAL_MS = 60 * 60 * 1000; // 1 Jam (60 menit) sejak laporan terakhir
  const GRACE_MS = 10 * 60 * 1000;    // Masa tenggang 10 menit sebelum status merah
  const dueTime = new Date(lastRec.dateObj.getTime() + INTERVAL_MS);
  const overdueTime = new Date(dueTime.getTime() + GRACE_MS);
  const targetStr = `${pad(dueTime.getHours())}:${pad(dueTime.getMinutes())}`;

  const dashNextEl = document.getElementById("dashPatrolNext");
  if (dashNextEl) dashNextEl.textContent = `Target: ${targetStr}`;

  const diffToDue = dueTime.getTime() - now.getTime();

  // KONDISI 1: Belum 1 jam dari patroli terakhir (HIJAU - HITUNG MUNDUR)
  if (diffToDue > 0) {
    const totalSec = Math.floor(diffToDue / 1000);
    const hh = pad(Math.floor(totalSec / 3600));
    const mm = pad(Math.floor((totalSec % 3600) / 60));
    const ss = pad(totalSec % 60);
    if (countEl) countEl.textContent = `${hh}:${mm}:${ss}`;

    banner.className = "mb-4 rounded-2xl p-4 shadow-sm border transition-all bg-emerald-50 border-emerald-300";
    if (iconEl) {
      iconEl.className = "w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center font-extrabold text-lg shrink-0";
      iconEl.textContent = "✅";
    }
    if (badgeEl) {
      badgeEl.className = "px-2 py-0.5 rounded-md text-[10px] font-extrabold uppercase bg-emerald-600 text-white";
      badgeEl.textContent = `PATROLI TERAKHIR ${lastRec.timeStr} WIB`;
    }
    if (descEl) {
      descEl.textContent = `Patroli tercatat pukul ${lastRec.timeStr} WIB (${lastRec.petugas}). Jadwal berikutnya pukul ${targetStr} WIB.`;
    }
    return;
  }

  // KONDISI 2: Masuk waktu patroli (60 - 70 menit setelah patroli terakhir -> KUNING)
  if (now.getTime() <= overdueTime.getTime()) {
    const remGraceSec = Math.max(0, Math.floor((overdueTime.getTime() - now.getTime()) / 1000));
    const mm = pad(Math.floor(remGraceSec / 60));
    const ss = pad(remGraceSec % 60);
    if (countEl) countEl.textContent = `00:${mm}:${ss}`;

    const dueKey = `due_${lastRec.timeStr}`;
    if (lastNotifiedPatrolHourKey !== dueKey) {
      lastNotifiedPatrolHourKey = dueKey;
      triggerPatrolHourAlarm(`${targetStr} WIB`);
    }

    banner.className = "mb-4 rounded-2xl p-4 shadow-sm border-2 transition-all bg-amber-50 border-amber-400";
    if (iconEl) {
      iconEl.className = "w-10 h-10 rounded-xl bg-amber-500 text-slate-950 flex items-center justify-center font-extrabold text-lg shrink-0";
      iconEl.textContent = "⏱️";
    }
    if (badgeEl) {
      badgeEl.className = "px-2 py-0.5 rounded-md text-[10px] font-extrabold uppercase bg-amber-500 text-slate-950";
      badgeEl.textContent = `WAKTU PATROLI ${targetStr} WIB`;
    }
    if (descEl) {
      descEl.textContent = `Sudah 1 jam sejak patroli pukul ${lastRec.timeStr} WIB. Segera laksanakan patroli keliling!`;
    }
    return;
  }

  // KONDISI 3: Terlewat lebih dari 1 jam + 10 menit toleransi (MERAH)
  const overdueMs = now.getTime() - dueTime.getTime();
  const ovSec = Math.floor(overdueMs / 1000);
  const hh = pad(Math.floor(ovSec / 3600));
  const mm = pad(Math.floor((ovSec % 3600) / 60));
  const ss = pad(ovSec % 60);
  const totalLateMin = Math.floor(overdueMs / 60000);
  if (countEl) countEl.textContent = `${hh}:${mm}:${ss}`;

  banner.className = "mb-4 rounded-2xl p-4 shadow-sm border-2 transition-all bg-red-50 border-red-400";
  if (iconEl) {
    iconEl.className = "w-10 h-10 rounded-xl bg-red-600 text-white flex items-center justify-center font-extrabold text-lg shrink-0 animate-pulse";
    iconEl.textContent = "🚨";
  }
  if (badgeEl) {
    badgeEl.className = "px-2 py-0.5 rounded-md text-[10px] font-extrabold uppercase bg-red-600 text-white";
    badgeEl.textContent = `TERLEWAT JADWAL JAM ${targetStr}`;
  }
  if (descEl) {
    descEl.textContent = `Belum ada laporan patroli sejak pukul ${lastRec.timeStr} WIB (lewat ${totalLateMin} menit). Segera patroli & kirim laporan!`;
  }
}

  // Hitung mundur ke pergantian jam berikutnya
  const remSecTotal = (59 - curMin) * 60 + (60 - curSec);
  const mm = Math.floor(remSecTotal / 60);
  const ss = remSecTotal % 60;
  if (countEl) countEl.textContent = `00:${pad(mm)}:${pad(ss)}`;

  // Bunyikan alarm tepat pada pergantian jam (menit 00) jika belum tercatat di jam berjalan
  if (curMin === 0 && curSec <= 2 && !doneThisHour && lastNotifiedPatrolHourKey !== hourKey) {
    lastNotifiedPatrolHourKey = hourKey;
    triggerPatrolHourAlarm(`${pad(curHour)}:00 WIB`);
  }

  if (doneThisHour) {
    banner.className = "mb-4 rounded-2xl p-4 shadow-sm border transition-all bg-emerald-50 border-emerald-300";
    if (iconEl) {
      iconEl.className = "w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center font-extrabold text-lg shrink-0";
      iconEl.textContent = "✅";
    }
    if (badgeEl) {
      badgeEl.className = "px-2 py-0.5 rounded-md text-[10px] font-extrabold uppercase bg-emerald-600 text-white";
      badgeEl.textContent = `PATROLI JAM ${pad(curHour)}:00 SELESAI`;
    }
    if (descEl) {
      descEl.textContent = `Patroli jam ini sudah tercatat. Jadwal patroli berikutnya pukul ${pad(nextHour)}:00 WIB.`;
    }
  } else if (curMin >= 15) {
    // Jika lewat 15 menit dari awal jam dan belum ada laporan patroli, ubah banner menjadi peringatan merah
    banner.className = "mb-4 rounded-2xl p-4 shadow-sm border-2 transition-all bg-red-50 border-red-400";
    if (iconEl) {
      iconEl.className = "w-10 h-10 rounded-xl bg-red-600 text-white flex items-center justify-center font-extrabold text-lg shrink-0 animate-pulse";
      iconEl.textContent = "🚨";
    }
    if (badgeEl) {
      badgeEl.className = "px-2 py-0.5 rounded-md text-[10px] font-extrabold uppercase bg-red-600 text-white";
      badgeEl.textContent = `TERLEWAT JADWAL JAM ${pad(curHour)}:00`;
    }
    if (descEl) {
      descEl.textContent = `Belum ada laporan patroli untuk jam ${pad(curHour)}:00 WIB (lewat ${curMin} menit). Segera patroli & kirim laporan!`;
    }
  } else {
    // Rentang menit 00 - 14: Waktu pelaksanaan patroli jam berjalan
    banner.className = "mb-4 rounded-2xl p-4 shadow-sm border-2 transition-all bg-amber-50 border-amber-400";
    if (iconEl) {
      iconEl.className = "w-10 h-10 rounded-xl bg-amber-500 text-slate-950 flex items-center justify-center font-extrabold text-lg shrink-0";
      iconEl.textContent = "⏱️";
    }
    if (badgeEl) {
      badgeEl.className = "px-2 py-0.5 rounded-md text-[10px] font-extrabold uppercase bg-amber-500 text-slate-950";
      badgeEl.textContent = `WAKTU PATROLI JAM ${pad(curHour)}:00`;
    }
    if (descEl) {
      descEl.textContent = `Silakan laksanakan patroli keliling jam ${pad(curHour)}:00 WIB. Sisa waktu menuju jadwal jam ${pad(nextHour)}:00 WIB.`;
    }
  }

function renderHourlyPatrolTimeline(logs) {
  const stripEl = document.getElementById("dashHourlyPatrolStrip");
  const scoreEl = document.getElementById("dashPatrolComplianceScore");
  if (!stripEl) return;

  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const todayIso = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const currentHour = now.getHours();

  // Kumpulkan jam-jam yang sudah memiliki laporan patroli atau serah terima hari ini
  const loggedHours = new Map();
  (logs || []).forEach(item => {
    const kind = classifyLogType(item);
    if (kind !== "patrol" && kind !== "handover") return;
    const iso = normalizeIsoDate(item.tanggal, item.timestamp);
    if (iso !== todayIso) return;
    const tm = extractCleanTime(item.jam, item.timestamp, item.tanggal);
    if (!tm) return;
    const hr = parseInt(tm.split(":")[0], 10);
    if (!isNaN(hr) && hr >= 0 && hr <= 23) {
      loggedHours.set(hr, {
        jam: tm,
        petugas: `${item.masuk1 || "-"} & ${item.masuk2 || "-"}`,
        jenis: kind === "patrol" ? "Patroli" : "Serah Terima"
      });
    }
  });

  let completedCount = 0;
  const elapsedHoursCount = currentHour + 1;
  const cells = [];

  for (let h = 0; h < 24; h++) {
    const hStr = pad(h);
    const record = loggedHours.get(h);
    let boxCls = "bg-slate-100 border-slate-200 text-slate-400";
    let statusTitle = `Jam ${hStr}:00 — Belum tiba`;

    if (record) {
      completedCount++;
      boxCls = "bg-emerald-500/15 border-emerald-500 text-emerald-700 font-extrabold";
      statusTitle = `Jam ${hStr}:00 — ✅ ${record.jenis} pukul ${record.jam} (${record.petugas})`;
    } else if (h === currentHour) {
      boxCls = "bg-amber-400/20 border-amber-500 text-amber-800 font-extrabold animate-pulse";
      statusTitle = `Jam ${hStr}:00 — ⏱️ Jam berjalan (Menunggu laporan patroli)`;
    } else if (h < currentHour) {
      boxCls = "bg-red-500/15 border-red-400 text-red-700 font-bold";
      statusTitle = `Jam ${hStr}:00 — ⚠️ Tidak ada laporan patroli tercatat`;
    }

    cells.push(`
      <div title="${escapeHtml(statusTitle)}"
        class="rounded-lg border ${boxCls} py-1.5 px-1 text-center select-none cursor-help transition hover:scale-105">
        <div class="text-[11px] font-mono leading-none">${hStr}</div>
        <div class="text-[9px] mt-0.5 leading-none">${record ? "✓" : h < currentHour ? "!" : h === currentHour ? "•" : "-"}</div>
      </div>
    `);
  }

  stripEl.innerHTML = cells.join("");

  if (scoreEl) {
    const pct = elapsedHoursCount > 0 ? Math.round((completedCount / elapsedHoursCount) * 100) : 100;
    scoreEl.textContent = `Kepatuhan Hari Ini: ${completedCount}/${elapsedHoursCount} Jam (${pct}%)`;
    scoreEl.className = pct >= 85
      ? "px-2.5 py-0.5 rounded-md bg-emerald-100 text-emerald-800 font-extrabold tabular-nums"
      : pct >= 60
        ? "px-2.5 py-0.5 rounded-md bg-amber-100 text-amber-900 font-extrabold tabular-nums"
        : "px-2.5 py-0.5 rounded-md bg-red-100 text-red-800 font-extrabold tabular-nums";
  }
}
// ==================== INTERAKSI KLIK KARTU METRIK KPI (DRILL-DOWN) ====================
function handleKpiCardClick(metricType) {
  const searchInput = document.getElementById("dashSearchInput");
  const catFilter = document.getElementById("dashCategoryFilter");
  const feedEl = document.getElementById("dashFeedList");
  const alertsEl = document.getElementById("dashAlertsList");
  const chartCanvas = document.getElementById("dashAnalyticsChart");

  if (metricType === "status") {
    if (searchInput) searchInput.value = "";
    if (catFilter) catFilter.value = "all";
    if (typeof setDashDateRange === "function") {
      setDashDateRange("all");
    } else {
      renderDashboard();
    }
    if (feedEl) {
      feedEl.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    showToast("📋 Menampilkan seluruh riwayat status keamanan terbaru.");
    return;
  }

  if (metricType === "solar") {
    if (typeof setAnalyticsChartMode === "function") {
      setAnalyticsChartMode("solar");
    }
    if (searchInput) searchInput.value = "";
    if (catFilter) catFilter.value = "all";
    if (chartCanvas) {
      chartCanvas.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    showToast("⛽ Menampilkan grafik tren indikator Baby Tank Solar.");
    return;
  }

  if (metricType === "today") {
    if (searchInput) searchInput.value = "";
    if (catFilter) catFilter.value = "all";
    if (typeof setDashDateRange === "function") {
      setDashDateRange("today");
    } else {
      renderDashboard();
    }
    if (feedEl) {
      feedEl.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    showToast("📅 Filter aktif: Laporan aktivitas khusus Hari Ini.");
    return;
  }

  if (metricType === "alerts") {
    if (alertsEl) {
      const box = alertsEl.closest(".bg-white") || alertsEl;
      box.scrollIntoView({ behavior: "smooth", block: "center" });
      box.classList.add("ring-2", "ring-red-500");
      setTimeout(() => box.classList.remove("ring-2", "ring-red-500"), 1800);
    }
    showToast("🚨 Menampilkan panel Peringatan Dini & Temuan Lapangan.");
  }
}
// ==================== AVATAR PAS FOTO PETUGAS ON DUTY ====================
function toDriveAvatarThumb(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  const m = s.match(/\/d\/([a-zA-Z0-9_-]{15,})/) || s.match(/[?&]id=([a-zA-Z0-9_-]{15,})/);
  if (m && m[1]) return `https://drive.google.com/thumbnail?id=${m[1]}&sz=w160`;
  return /^https?:\/\//i.test(s) ? s : "";
}

function getOfficerInitials(name, fallbackNum) {
  const clean = String(name || "").trim();
  if (!clean || clean === "-") return fallbackNum;
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

function renderHeaderAvatar(elId, personName, fallbackNum) {
  const el = document.getElementById(elId);
  if (!el) return;
  const key = String(personName || "").trim().toUpperCase();
  const rawUrl = (appState.officerPhotos && appState.officerPhotos[key]) || "";
  const thumbUrl = toDriveAvatarThumb(rawUrl);
  const initials = getOfficerInitials(personName, fallbackNum);

  if (thumbUrl) {
    el.innerHTML = `<img src="${escapeHtml(thumbUrl)}" alt="${escapeHtml(personName)}" class="w-full h-full object-cover" onerror="this.parentElement.textContent='${escapeHtml(initials)}'">`;
  } else {
    el.textContent = initials;
  }
}

function previewDutyPhoto(slot) {
  const name = slot === 1 ? appState.onDuty.duty1 : appState.onDuty.duty2;
  const key = String(name || "").trim().toUpperCase();
  const rawUrl = (appState.officerPhotos && appState.officerPhotos[key]) || "";
  if (!rawUrl) {
    showToast(`ℹ️ Pas foto untuk ${name || "personil ini"} belum diunggah di tab DAFTAR_PETUGAS.`);
    return;
  }
  const m = rawUrl.match(/\/d\/([a-zA-Z0-9_-]{15,})/) || rawUrl.match(/[?&]id=([a-zA-Z0-9_-]{15,})/);
  const fullUrl = (m && m[1]) ? `https://drive.google.com/thumbnail?id=${m[1]}&sz=w800` : rawUrl;
  if (typeof openLightbox === "function") {
    openLightbox([fullUrl], 0, `Personil On Duty #${slot}: ${name}`, appState.onDuty.shift || "");
  } else {
    window.open(sanitizeSafeUrl(rawUrl), "_blank", "noopener");
  }
}
