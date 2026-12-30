# Konsep Fitur: Saweria Donatur & Badge

> Status: **Draft konsep — belum diimplementasikan**
> Scope: engine bot (`lib/`, `plugins/`, `server.js`, `index.js`, `Xevo.js`). Web dashboard tidak diubah (fase 2 bila perlu).
> Prinsip: engine-only, hemat volume `/app/auth`, aman (HMAC + dedupe), dan tampilan badge yang konsisten di semua balasan bot.

---

## 1. Ringkasan

Integrasi Saweria memungkinkan tiga hal:

1. **Donasi terdeteksi otomatis** lewat webhook resmi Saweria (`POST /api/saweria/webhook`) dan ditautkan ke akun pengguna bot.
2. **Donatur mendapat badge & header khusus** di setiap balasan bot sesuai tier donasinya.
3. **Setiap donasi otomatis diumumkan** ke saluran WhatsApp (channel) / grup yang dikonfigurasi, lengkap dengan **leaderboard** terkini.

Saweria **tidak mengirim nomor WhatsApp** donatur, jadi penautan donasi ke user bot memakai kode unik / email / klaim manual oleh owner.

---

## 2. Alur End-to-End

```
Donatur ──▶ Saweria (sawer + tulis kode DON-XXXX di pesan)
                │
                ▼ webhook HTTPS (HMAC-SHA256, header Saweria-Callback-Signature)
        POST /api/saweria/webhook  (server.js)
                │
                ├─ verifikasi signature + dedupe by `id`
                ├─ simpan transaksi (unmatched bila belum terhubung)
                ├─ balas 200 OK segera ──▶ proses async (antrean serial)
                │
                ▼
        lib/saweria.js  ── cocokkan identitas:
                │            1) kode DON-XXXX di pesan
                │            2) hash email donatur
                │            3) belum cocok ──▶ pending + notif owner DM
                ▼
        update total & tier user ──▶ susun kartu pengumuman + leaderboard
                │
                ├─▶ posting ke channel/grup target (sesi announcer)
                └─▶ DM owner (detail transaksi + status penautan)
```

---

## 3. Identitas & Penautan Donatur

Prioritas pencocokan:

| Prioritas | Metode | Cara pakai | Catatan |
|---|---|---|---|
| 1 | **Kode unik** | `.donasi` → dapat kode `DON-7K3Q` → tulis kode di kolom pesan Saweria | Bisa *gifting*: donasi pakai kode teman → badge masuk ke pemilik kode |
| 2 | **Email** | `.donasi email <email>` | Disimpan sebagai hash SHA-256 (bukan plaintext); dicocokkan dengan `donator_email` |
| 3 | **Klaim manual** | Owner `.saweria claim <id> <nomor>` | Untuk donasi tanpa kode/email. Tetap masuk ledger, diumumkan setelah diklaim |

Aturan:

- Kode format `DON-XXXX` (4 karakter, alfabet tanpa karakter ambigu `0/O/1/I`, 1 juta kombinasi, cek bentrok di `codeIndex`). Parser toleran: case-insensitive, boleh tanpa strip (`DON7K3Q`).
- Kode stabil per user (tersimpan). Boleh dipakai berulang kali.
- Identitas user disimpan dengan semua alias JID (PN + LID) memakai `lib/lid-map.js`; lookup berhasil walau pengirim memakai `@lid`.
- Nama yang tampil di pengumuman & leaderboard = `donator_name` dari Saweria (bukan nomor WA). Nomor WA tidak pernah dipublikasikan; di info owner ditampilkan ter-mask.
- Transaksi yang belum cocok tidak diumumkan ke publik; hanya masuk daftar pending owner.

---

## 4. Tier, Badge & Syarat

Dihitung dari **total donasi kumulatif yang sudah cocok (matched)**, seumur hidup. Tidak pernah turun.

| Tier | Badge | Syarat total | Perks | Fase |
|---|---|---|---|---|
| — | 🤝 Donatur | < Rp10.000 | Tercatat di ledger & leaderboard, belum dapat header | 1 |
| 1 | 🥉 Supporter | ≥ Rp10.000 | Badge di header balasan, `.menu`, `.profil`, leaderboard | 1 |
| 2 | 🥈 Patron | ≥ Rp50.000 | + pengumuman otomatis ke channel/grup (pengakuan) | 1 |
| 3 | 🥇 Donatur Emas | ≥ Rp100.000 | + prioritas antrean command + akses fitur eksklusif/beta (`minTier`/`betaTier`) | 1–2 |
| ✨ | **Sultan** | Satu donasi ≥ Rp100.000 | Badge permanen di samping tier (sekali dapat, tidak hilang) | 1 |

Tier di-cap di **Donatur Emas (Rp100.000)** — kandidat VIP (Rp250.000) & Legenda (Rp500.000) dihapus karena donasi setinggi itu dianggap tidak realistis.

Catatan implementasi perks:

- **Fase 1**: prioritas antrean = opsi `vip` di `lib/task-queue.js` (Donatur Emas ditempatkan di front antrean; hanya mempercepat antrean tunggu, tidak memotong proses yang sedang berjalan).
- **Fase 2** (keputusan: **jangan membatasi user biasa**): gate plugin `minTier` / `betaTier` di `lib/plugin-loader.js` tersedia untuk fitur tambahan/eksklusif/beta. Tidak ada kuota atau cooldown baru untuk user biasa; semua plugin yang ada tetap bebas dipakai siapa saja.

Threshold dan nama tier dikunci di satu konstanta (`TIERS`, `SULTAN_MIN`) di `lib/saweria.js`.

---

## 5. Tampilan Badge (Konsisten di Semua Balasan)

### 5.1 Header balasan bot

Semua balasan perintah (command) kepada donatur diberi header di atas isi:

```
✦ 🥇 *DONATUR EMAS* ✦
────────────────────
<isi balasan>
```

- Format tetap: `✦ {emoji} *{LABEL}* ✦` + garis `────────────────────` (20 karakter).
- Hanya emoji & label yang berubah sesuai tier.
- Jika punya Sultan, tambah satu baris di bawah header tier:

```
✦ 🥇 *DONATUR EMAS* ✦
✨ *SULTAN*
────────────────────
<isi balasan>
```

- Diterapkan di `Xevo.js` pada pembungkus `reply` (dipakai core & plugin) + caption `.menu`. Tidak dobel bila teks sudah berawalan header.
- **Tidak** ditempel pada pesan sistem/moderasi (antilink, strike, warning) — badge tidak boleh muncul di pesan penalti.
- Respons media murni (stiker/audio/gambar tanpa caption) tidak diubah.
- `.menu` / `.profil` mendapat baris tambahan `🏅 *Badge:* 🥇 DONATUR EMAS ✨ SULTAN` di kartu user.

### 5.2 Kartu donasi (`.donasi`)

```
🎫 *DONASI & BADGE*
━━━━━━━━━━━━━━━━━━━
🏅 Badge: 🥈 *PATRON*
💰 Total donasi: Rp75.000
💝 Jumlah donasi: 2×
📈 Menuju 🥇 DONATUR EMAS: Rp25.000 lagi

🔑 *Kode donasi:* DON-7K3Q
📧 Email tertaut: b***@mail.com

💌 Cara sawer:
1. Buka https://saweria.co/username
2. Tulis nominal bebas (min. Rp10.000 untuk badge)
3. Tulis kode *DON-7K3Q* di kolom pesan
```

Jika punya Sultan, badge ditampilkan `🥈 PATRON · ✨ SULTAN`. Jika email belum ada, baris email diganti `📧 Email tertaut: - (opsional, .donasi email <email>)`.

### 5.3 Kartu profil (`.profil`)

Menampilkan identitas bot + ringkasan donatur: badge, total, peringkat all-time & bulan ini, kode, dan progres tier. Jika non-donatur: `🏅 Badge: — (ketik .donasi untuk mulai)`.

---

## 6. Pengumuman Otomatis ke Channel & Leaderboard

Setiap donasi yang **berhasil dicocokkan/diklaim** memicu satu pesan pengumuman berisi kartu donasi + **Top 5 leaderboard all-time** sekaligus.

### 6.1 Template pengumuman

```
💸 *DONASI MASUK!*

👤 *Budi*
💰 Rp50.000
💬 _"Semangat terus, Pecado!"_
🏅 Badge: 🥈 *PATRON*
📊 Total: Rp75.000 · Peringkat #3

━━━━━━━━━━━━━━━━━━━
🏆 *TOP 5 DONATUR*
1. 🥇 Andi — Rp450.000
2. 🥇 Siti — Rp250.000
3. 🥈 Rudi — Rp75.000
4. 🥉 Budi — Rp75.000
5. 🤝 Tono — Rp5.000
━━━━━━━━━━━━━━━━━━━
💝 Total terkumpul: Rp1.250.000
```

Variasi baris badge:
- Tier pertama kali: `🎉 Badge baru: 🥈 *PATRON*`
- Naik tier: `⬆️ Upgrade: 🥈 PATRON → 🥇 *DONATUR EMAS*`
- Sultan baru: tambah baris `✨ *SULTAN* — donasi tunggal Rp100.000+!`
- Tier tetap: `🏅 Badge: 🥈 *PATRON*`
- Tidak ada nama donatur (`donator_name` kosong): `Donatur Anonim`.

Aturan keamanan teks: `donator_name` & `message` dibersihkan dari karakter kontrol/newline, markdown `* _ ~ \`` di-escape/di-strip, dipotong (nama ≤ 32, pesan ≤ 160 karakter). Mention (@) tidak diaktifkan.

### 6.2 Target & pengiriman

- Target disimpan di `settings.announceTargets`:
  - `{ type: 'channel', jid: '120363...@newsletter', session: '628xxxx' }` — Baileys 6.7.24 mendukung `sendMessage` ke JID `@newsletter`; **nomor bot harus admin channel tersebut**.
  - `{ type: 'group', jid: '120363...@g.us' }` — dikirim oleh sesi bot yang ada di grup itu (prefer sesi `announcerNumber`).
- `announcerNumber` = sesi bot yang dipakai untuk posting channel; default sesi connected pertama.
- Urutan: channel → grup → owner DM. Gagal kirim di-retry (3× backoff 5s/30s/2m), tetap gagal → notif ke owner DM berisi pesan pengumuman.
- Tidak ada target channel aktif → pengumuman dikirim ke owner DM (dan grup target jika ada).
- Pengumuman tidak dobel: transaksi ditandai `announced: true` setelah terkirim.
- Semua transaksi diproses lewat antrean serial (mutex) agar update saldo/tier & leaderboard konsisten walau webhook datang bersamaan.

### 6.3 Notifikasi owner (DM)

- Donasi belum cocok:
  ```
  ⚠️ *DONASI BELUM TERHUBUNG*
  👤 Budi — Rp20.000
  💬 "buat jajan bot"
  🆔 Klaim: .saweria claim 7f3a9c2b 62812xxxx
  ```
- Info donasi cocok (termasuk nomor WA ter-mask & metode pencocokan: kode/email).

### 6.4 Leaderboard (`.topdonatur`)

- **All-time** (top 10) dan **Bulan ini** (top 10, zona waktu `Asia/Jakarta`, kunci `YYYY-MM`), plus total donasi all-time & bulan ini.
- Urutan: total donasi desc; seri → donasi terbaru lebih dulu.
- Nama = `donator_name` Saweria; nomor WA tidak ditampilkan. Entri memakai badge tier masing-masing (`🥇 🥈 🥉 🤝`), Sultan ditandai `✨` setelah nama.
- Perintah: `.topdonatur [bulan|all]` — default keduanya (ringkas).

---

## 7. Daftar Perintah

### User

| Perintah | Alias | Fungsi |
|---|---|---|
| `.donasi` | `.saweria`, `.nyawer` | Kartu donasi: link, kode unik, badge, total, progres tier |
| `.donasi email <email>` | — | Tautkan email; `.donasi email hapus` untuk melepas |
| `.profil` | `.profile`, `.me` | Profil user + badge + ringkasan donasi & peringkat |
| `.topdonatur [bulan\|all]` | `.leaderboard`, `.lb`, `.topdonasi` | Leaderboard donatur |

### Owner (`.saweria ...`)

| Perintah | Fungsi |
|---|---|
| `.saweria` / `.saweria status` | Status fitur, link, target, statistik, pending, announcer |
| `.saweria setlink <url/username>` | Set link Saweria (default: `config.supportUrl`) |
| `.saweria channel add <jid> [nomor]` / `remove <jid>` / `list` | Kelola target channel |
| `.saweria group add` (di grup) / `remove [jid]` / `list` | Kelola target grup |
| `.saweria announce on\|off` | Matikan/nyalakan pengumuman publik |
| `.saweria announcer [nomor]` | Set sesi bot yang posting ke channel |
| `.saweria pending` | Daftar donasi belum terhubung |
| `.saweria claim <id> <nomor>` | Tautkan donasi pending ke user (lalu trigger pengumuman) |
| `.saweria test [nominal]` | Simulasi pipeline; default hanya DM owner, tambah `channel` untuk uji posting target |
| `.saweria badge set <nomor> <tier\|sultan\|none>` | Override manual (mis. hadiah event) |

Semua perintah owner hanya dilayani untuk owner (`isOwnerMessage`, sama seperti `.pclock`).

---

## 8. Penyimpanan

Satu file di volume persisten: **`/app/auth/saweria.json`** (env override `SAWERIA_DB_PATH`), mengikuti pola `lib/group-db.js`: cache in-memory, tulis atomik (tmp + rename), debounce ±1 detik.

```jsonc
{
  "version": 1,
  "settings": {
    "enabled": true,
    "link": "https://saweria.co/username",
    "announce": true,
    "announcerNumber": "628xxxx",
    "announceTargets": [{ "type": "channel", "jid": "120363...@newsletter", "session": "628xxxx" }]
  },
  "users": {
    "<canonicalJid>": {
      "jids": ["628xxx@s.whatsapp.net", "12345@lid"],
      "code": "DON-7K3Q",
      "emailHash": "sha256...",          // opsional
      "emailMask": "b***@mail.com",
      "donatorName": "Budi",
      "total": 75000,
      "monthly": { "2026-12": 75000 },
      "donations": 2,
      "sultan": false,
      "firstAt": "ISO", "lastAt": "ISO",
      "override": null                    // hasil `.saweria badge set` (opsional)
    }
  },
  "codeIndex": { "DON-7K3Q": "<canonicalJid>" },
  "emailIndex": { "<sha256>": "<canonicalJid>" },
  "transactions": [
    {
      "id": "<saweria-uuid>", "shortId": "7f3a9c2b",
      "amount": 50000, "donatorName": "Budi", "message": "Semangat!",
      "createdAt": "ISO", "receivedAt": "ISO",
      "status": "matched", "matchedBy": "code", "user": "<canonicalJid>",
      "announced": true, "announcedAt": "ISO",
      "tierBefore": "supporter", "tierAfter": "patron", "sultanNew": false,
      "isTest": false
    }
  ],
  "totals": { "allTime": 1250000, "monthly": { "2026-12": 275000 } }
}
```

Aturan ukuran (volume Railway 500 MB / terbatas inode):

- `transactions` dipangkas ke **500 terakhir** (ID lama di luar itu tidak lagi bisa di-dedupe; retry Saweria terjadi dalam hitungan menit/jam).
- `totals.monthly` & `users.*.monthly` menyimpan maksimal **24 bulan** terakhir.
- Ledger transaksi tidak tumbuh tanpa batas.

---

## 9. Keamanan Webhook

- Endpoint: `POST /api/saweria/webhook` di `server.js`, **sebelum** auth guard (Saweria tidak mengirim token internal kita).
- **Verifikasi HMAC-SHA256**: header `Saweria-Callback-Signature` = `HMAC(stream key, version + id + amount_raw + donator_name + donator_email)`, dibandingkan constant-time (`crypto.timingSafeEqual`). Stream key dari env `SAWERIA_STREAM_KEY` (di-set user via Railway Dashboard).
- Signature salah → `401`, tidak diproses, tidak dicatat detail.
- Body divalidasi: JSON valid, ukuran maks 32 KB, `type === 'donation'`, `id` string, `amount_raw` bilangan bulat positif wajar. Selain itu → `400`/`200` (diabaikan).
- **Idempotensi**: `id` duplikat → `200 { ok: true, duplicate: true }` tanpa proses ulang.
- Rate-limit sederhana per IP (in-memory bucket) untuk menahan spam walau signature valid.
- Email tidak pernah disimpan/di-log plaintext; log memakai `maskNumber`/`maskText`. Nama/pesan didesinfeksi sebelum masuk pesan WA.
- Tidak ada perubahan pada sesi/auth WhatsApp yang sudah ada.

---

## 10. File & Titik Integrasi

| File | Perubahan |
|---|---|
| `lib/saweria.js` *(baru)* | Inti: store JSON, identitas, kode/email, tier, ledger, leaderboard, HMAC, `handleWebhook`, antrean & susun pengumuman |
| `lib/donor-badge.js` *(baru)* | Format header/kartu/badge string terpusat (dipakai plugin & `Xevo.js`) |
| `server.js` | Route `POST /api/saweria/webhook` (raw body, sebelum auth guard) |
| `index.js` | Ekspor helper pemilihan sesi/pengiriman untuk announcer & notif owner + cek tier untuk prioritas antrean |
| `lib/task-queue.js` | Opsi `vip: true` pada `dispatch()` → didahulukan di `pump()` |
| `lib/plugin-loader.js` | Gate `minTier` / `betaTier` untuk plugin (Fase 2; plugin tanpa metadata tidak terpengaruh) |
| `plugins/tools/donasi.js` *(baru)* | `.donasi`, `.donasi email`, `.profil`, `.topdonatur` |
| `plugins/tools/saweria.js` *(baru)* | `.saweria` admin owner |
| `Xevo.js` | Bungkus `reply` + caption `.menu` dengan header donor; entri `.allmenu` perintah baru |
| `scripts/test-rc-fixes.js` | Blok tes baru (HMAC, dedupe, tier, leaderboard, header, sanitasi, prioritas antrean) |
| `scripts/saweria-simulate.js` *(baru, dev)* | Kirim payload webhook palsu bertanda tangan ke endpoint lokal untuk uji manual |

Tidak ada perubahan pada `web/`, `config.json` (kecuali memakai `supportUrl` yang sudah ada sebagai default link), atau skema database.

---

## 11. Fase Implementasi

**Fase 1 — MVP (semua inti, siap dipakai):**
webhook + HMAC + dedupe, kode/email/klaim manual, ledger, tier + Sultan, header badge di balasan & `.menu`, `.donasi`/`.profil`/`.topdonatur`, pengumuman otomatis ke channel/grup + leaderboard, notif owner, `.saweria` admin, prioritas antrean Emas+, tes otomatis.

**Fase 2 — Perks donatur tanpa membatasi user biasa (SELESAI di kode):**
- Gate plugin `minTier` (fitur khusus donatur) dan `betaTier` (early access fitur beta) di `lib/plugin-loader.js`; plugin tanpa metadata tetap bebas untuk semua user.
- Prioritas antrean `vip` untuk Donatur Emas sudah aktif sejak Fase 1.
- Kuota/cooldown untuk user biasa **tidak** ditambahkan sesuai keputusan.
- Tier di-cap di Donatur Emas (Rp100.000); VIP/Legenda dihapus.

---

## 12. Tes (Fase 1)

Ditambahkan ke `scripts/test-rc-fixes.js` dengan `SAWERIA_DB_PATH` sementara:

- HMAC valid / signature salah / payload diubah.
- Duplikat `id` → satu transaksi, satu pengumuman.
- Pencocokan: kode (case-insensitive & tanpa strip), gifting via kode, email (hash), unmatched → pending → claim.
- Batas tier: 9.999 / 10.000 / 49.999 / 50.000 / 100.000 (tier tertinggi, total di atasnya tetap Emas); kumulatif lintas transaksi; Sultan hanya sekali dapat & tetap tersimpan.
- Leaderboard: urutan, seri, reset bulanan (jam tetap).
- Header: tier benar, Sultan, tidak dobel.
- Sanitasi nama/pesan (newline, markdown, panjang).
- Prioritas antrean: tugas `vip` mulai sebelum tugas biasa dalam antrean.
- Gate plugin Fase 2: `minTier`/`betaTier` menolak tier kurang, meloloskan tier cukup, dan plugin tanpa metadata tetap jalan untuk non-donatur.
- Uji manual end-to-end: `scripts/saweria-simulate.js` (payload bertanda tangan) → cek DM owner & posting target.

---

## 13. Keputusan yang Masih Diperlukan

1. **Link Saweria & target channel**: username/link Saweria final, dan JID channel tujuan (`120363...@newsletter`). Pastikan nomor bot sudah jadi **admin** di channel itu (kalau belum bisa posting, pengumuman jatuh ke owner DM/grup dulu).
2. **Perks Fase 2 (SUDAH DIPUTUSKAN)**: tidak membatasi user biasa; hanya menambah gate fitur tambahan/beta untuk donatur (`minTier`/`betaTier`). Tier di-cap di Donatur Emas Rp100.000 (VIP/Legenda dihapus). Kuota/cooldown user biasa tidak dipakai.
3. **Cakupan pengumuman**: semua donasi yang cocok diumumkan (termasuk di bawah Rp10.000 dengan badge 🤝), atau hanya mulai tier tertentu? Default konsep ini: semua diumumkan, bisa diatur lewat `.saweria announce`.
4. **Nama tier & threshold**: sudah sesuai tabel §4 atau ada yang mau diubah sebelum dikunci?

---

## 14. Status Implementasi

**Fase 1 & Fase 2: SELESAI di kode (belum deploy).**

- File baru: `lib/saweria.js`, `lib/donor-badge.js`, `plugins/tools/donasi.js`, `plugins/tools/saweria.js`, `scripts/saweria-simulate.js`.
- File diubah: `index.js`, `Xevo.js`, `server.js`, `lib/task-queue.js`, `lib/plugin-loader.js`, `scripts/test-rc-fixes.js`, `config.json`.
- Fase 2: gate `minTier`/`betaTier` di `lib/plugin-loader.js`; tier di-cap di Donatur Emas (Rp100.000), VIP/Legenda dihapus; user biasa tidak dibatasi.
- Validasi: `node --check` semua file terkait + `node scripts/test-rc-fixes.js` → **70 passed, 0 failed**.
- Konfigurasi awal sudah di-set di `config.json` (dibaca sebagai default settings, bisa dioverride lewat `.saweria ...`):
  - `ownerNumber` / `ownerJid`: `6285600803744`
  - `supportUrl`: `https://saweria.co/pecadobot`
  - `saweriaChannelJid`: `120363431536200221@newsletter`
  - `saweriaAnnouncerNumber`: `6285600803744`
- Sisa saat deploy:
  1. Env `SAWERIA_STREAM_KEY` di Railway (samakan dengan stream key Saweria), lalu arahkan webhook Saweria ke `https://<domain-engine>/api/saweria/webhook`.
  2. Pastikan nomor bot yang dipakai mengirim ke channel (`saweriaAnnouncerNumber`, fallback sesi terhubung lain) sudah menjadi **admin** di channel `120363431536200221@newsletter`.
  3. Opsional: `.saweria group add` dari dalam grup untuk target grup tambahan, dan cek `.saweria status` setelah deploy.
