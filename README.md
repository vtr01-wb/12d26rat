# Portal RAT Koperasi Konsumen Usaha Bersama SAI 2026

Aplikasi web berbasis **PWA (Progressive Web App)** untuk mendukung pelaksanaan Rapat Anggota Tahunan (RAT) Koperasi Konsumen Usaha Bersama SAI. Dibangun menggunakan HTML, CSS, JavaScript statis, **Cloud Firestore** (arsitektur hemat kuota), dan **Cloudinary** untuk penyimpanan galeri foto.

## Fitur Utama

### Untuk Anggota
- **Login Terpadu**: Menggunakan NIK 6 digit / Username dan Password (default: NIK).
- **Home & Galeri**: Informasi acara, rundown, statistik ringkas, dan slideshow dokumentasi RAT.
- **Pendaftaran RAT (Tahap 1)**: Konfirmasi hadir sendiri atau memberikan kuasa perwakilan.
- **Materi & Tata Tertib**: Akses dokumen RAT berdasarkan kategori (Tata Tertib, LPJ, Laporan Pengawas, RK & RAPB).
- **Tanya & Jawab**: Forum penyampaian pertanyaan/aspirasi dengan proteksi privasi identitas.
- **Live Doorprize**: Pemantauan hasil pengundian doorprize secara *real-time*.

### Untuk Panitia (Mode Admin)
- **Presensi Hari-H (Tahap 2)**: Scan ID Card / input NIK untuk mencatat kehadiran fisik dan memantau kuorum secara otomatis.
- **Kontrol Bingkisan**: Verifikasi pengambilan bingkisan khusus peserta yang sudah presensi.
- **Undian Doorprize**: Pengundian per batch, verifikasi klaim hadiah, dan rekap pemenang.
- **Manajemen Data**: Upload master anggota & daftar hadiah via Excel, kelola dokumen materi, upload foto galeri langsung ke **Cloudinary**, dan kelola akun anggota.

## Struktur Folder

```text
rat-kopkarsai-2026/
├── README.md           # Dokumentasi proyek
├── index.html          # Struktur halaman & navigasi
├── style.css           # Desain & tampilan responsif
├── app.js              # Logika aplikasi (Cloud Firestore & Cloudinary)
├── firebase-config.js  # Konfigurasi Firebase & Cloudinary
├── firestore.rules     # Aturan keamanan Cloud Firestore
├── logo.png            # Logo koperasi
├── manifest.json       # Konfigurasi PWA
└── sw.js               # Service Worker (offline cache aset statis)