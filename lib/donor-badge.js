'use strict';

/*
  Presentasi badge donatur Saweria.

  Modul ini murni formatting (tanpa I/O): semua data (tier, badge, leaderboard)
  dikirim oleh pemanggil. Tujuannya supaya header, kartu, pengumuman, dan
  leaderboard selalu konsisten di semua balasan bot.
*/

const HEADER_RULE = '────────────────────';
const SECTION_RULE = '━━━━━━━━━━━━━━━━━━━';

function formatRupiah(amount) {
  const n = Math.round(Number(amount) || 0);
  const sign = n < 0 ? '-' : '';
  const digits = String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${sign}Rp${digits}`;
}

/**
 * Bersihkan teks dari karakter kontrol / zero-width / bidi & markdown markdown
 * WhatsApp, lalu rapatkan spasi dan potong sesuai batas tampilan.
 */
function sanitizeText(value, maxLen = 160) {
  const cleaned = String(value == null ? '' : value)
    .replace(/[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069]/g, ' ')
    .replace(/[*_~`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const chars = Array.from(cleaned);
  return chars.length > maxLen ? chars.slice(0, maxLen).join('').trim() : cleaned;
}

function tierText(tier, markdown = true) {
  if (!tier) return markdown ? '🤝 *DONATUR*' : '🤝 DONATUR';
  return markdown ? `${tier.emoji} *${tier.label}*` : `${tier.emoji} ${tier.label}`;
}

/**
 * Teks badge gabungan. Contoh: "🥈 *PATRON*" atau "🥈 *PATRON* · ✨ *SULTAN*".
 * `badge` = { tier: {emoji,label}|null, sultan: boolean }.
 */
function badgeText(badge, options = {}) {
  const markdown = options.markdown !== false;
  const parts = [];
  if (badge && badge.tier) parts.push(tierText(badge.tier, markdown));
  if (badge && badge.sultan) parts.push(markdown ? '✨ *SULTAN*' : '✨ SULTAN');
  if (!parts.length) return tierText(null, markdown);
  return parts.join(' · ');
}

function hasVisibleBadge(badge) {
  return !!(badge && (badge.tier || badge.sultan));
}

/** Header balasan bot untuk donatur, atau '' bila belum punya badge. */
function replyHeader(badge) {
  if (!hasVisibleBadge(badge)) return '';
  const lines = [];
  if (badge.tier) lines.push(`✦ ${badge.tier.emoji} *${badge.tier.label}* ✦`);
  if (badge.sultan) lines.push('✨ *SULTAN*');
  lines.push(HEADER_RULE);
  return lines.join('\n');
}

/** Tempel header badge di atas teks balasan. Tidak dobel bila sudah berawalan header. */
function decorateReply(text, badge) {
  const body = String(text == null ? '' : text);
  const header = replyHeader(badge);
  if (!header) return body;
  if (body.startsWith('✦ ') || body.startsWith(`✨ *SULTAN*\n${HEADER_RULE}`)) return body;
  return `${header}\n${body}`;
}

function nearTierLine(nextTier) {
  if (!nextTier) return '🏆 Kamu sudah di tier tertinggi!';
  return `📈 Menuju ${nextTier.tier.emoji} ${nextTier.tier.label}: ${formatRupiah(nextTier.remaining)} lagi`;
}

function donationCard({ badge, total, donations, nextTier, code, emailMask, link }) {
  const hasBadge = hasVisibleBadge(badge);
  let badgeLine;
  if (hasBadge) badgeLine = badgeText(badge, { markdown: true });
  else if ((Number(total) || 0) > 0) badgeLine = '🤝 Donatur _(belum cukup untuk badge)_';
  else badgeLine = '— _(belum ada donasi)_';

  const lines = [
    '🎫 *DONASI & BADGE*',
    SECTION_RULE,
    `🏅 Badge: ${badgeLine}`,
    `💰 Total donasi: ${formatRupiah(total)}`,
    `💝 Jumlah donasi: ${Number(donations) || 0}×`,
    nearTierLine(nextTier),
    ''
  ];

  if (emailMask) {
    lines.push(
      `📧 Email Saweria: ${emailMask} ✅`,
      '✨ *Siap!* Donasi berikutnya otomatis tercatat — mau berapa kali pun.',
      '',
      '💌 *Cara sawer:*',
      `1. Buka ${link}`,
      '2. Isi nominal bebas (min. Rp10.000 untuk badge)',
      `3. Pakai email yang sama: ${emailMask}`,
      '4. Kolom pesan boleh dikosongkan (tanpa kode)',
      '',
      `_Ganti email: \`.donasi email <email-baru>\` · Kode gifting opsional: ${code || '-'}_`,
      '_Badge & header otomatis aktif setelah donasi tercatat._'
    );
  } else {
    lines.push(
      '📧 Email Saweria: *belum tertaut*',
      '👉 *Tautkan sekali saja* biar donasi berikutnya otomatis kecatat:',
      '   `.donasi email nama@email.com`',
      '',
      '💌 *Cara sawer:*',
      `🔗 ${link}`,
      '*A. Setelah email tertaut (disarankan)*',
      '   1. Isi nominal bebas · pakai email yang sama',
      '   2. Kolom pesan boleh dikosongkan',
      '*B. Tanpa tautkan email*',
      '   1. Isi nominal bebas',
      `   2. Tulis kode *${code || 'DON-XXXX'}* di kolom pesan`,
      '',
      '_Badge & header otomatis aktif setelah donasi tercatat._'
    );
  }
  return lines.join('\n');
}

function emailLinkHelpText() {
  return [
    '📧 *TAUTAN EMAIL SAWERIA*',
    '',
    'Tautkan *sekali saja*, lalu donasi berikutnya otomatis tercatat — tanpa perlu nulis kode.',
    '',
    '• `.donasi email <email>` — tautkan email',
    '• `.donasi email hapus` — lepas email',
    '',
    '_Email disimpan sebagai hash SHA-256 dan hanya dipakai untuk mencocokkan donasi Saweria._'
  ].join('\n');
}

function emailLinkedText({ emailMask, link }) {
  return [
    '✅ *Email Saweria berhasil ditautkan!*',
    `📧 ${emailMask || '-'}`,
    '',
    '✨ *Sekali set, beres!* Donasi berikutnya otomatis tercatat ke akun ini — mau berapa kali pun, tanpa nulis kode.',
    '',
    '💌 *Cara sawer:*',
    `1. Buka ${link || '-'}`,
    '2. Isi nominal bebas (min. Rp10.000 untuk badge)',
    `3. Pakai email yang sama saat isi form: ${emailMask || '-'}`,
    '4. Kolom pesan boleh dikosongkan',
    '',
    '_Ganti email: `.donasi email <email-baru>` · Lepas: `.donasi email hapus`_'
  ].join('\n');
}

function emailUnlinkedText() {
  return [
    '✅ Email berhasil dilepas dari akun ini.',
    '_Donasi berikutnya perlu pakai kode `DON-XXXX` di kolom pesan atau diklaim manual owner._'
  ].join('\n');
}

function profileCard({ name, maskedNumber, badge, hasUser, total, donations, rankAll, rankMonth, nextTier, code, emailMask, link }) {
  const hasBadge = hasVisibleBadge(badge);
  const lines = [
    '👤 *PROFIL PENGGUNA*',
    SECTION_RULE,
    `🪪 Nama: ${name || 'Pengguna'}`,
    `📱 Nomor: ${maskedNumber || '-'}`
  ];
  if (hasBadge) {
    lines.push(`🏅 Badge: ${badgeText(badge, { markdown: true })}`);
  } else {
    lines.push('🏅 Badge: — (ketik *.donasi* untuk mulai)');
  }
  lines.push(`💰 Total donasi: ${formatRupiah(total)}`);
  if ((Number(donations) || 0) > 0) lines.push(`💝 Jumlah donasi: ${Number(donations) || 0}×`);
  if (hasBadge || hasUser) {
    const rankParts = [];
    if (rankAll) rankParts.push(`#${rankAll} all-time`);
    if (rankMonth) rankParts.push(`#${rankMonth} bulan ini`);
    if (rankParts.length) lines.push(`🏆 Peringkat: ${rankParts.join(' · ')}`);
  }
  if (hasUser) lines.push(nearTierLine(nextTier));
  if (hasUser && code) lines.push(`🔑 Kode donasi: ${code}`);
  if (hasUser) {
    lines.push(emailMask
      ? `📧 Email Saweria: ${emailMask} ✅`
      : '📧 Email Saweria: - (`.donasi email <email>` untuk donasi otomatis)');
  }
  if (!hasUser) lines.push('', `💌 Mulai dukung bot di ${link || '-'}`);
  return lines.join('\n');
}

function leaderboardEntryLine(entry, index) {
  const emoji = entry.tier ? entry.tier.emoji : '🤝';
  const sultan = entry.sultan ? ' ✨' : '';
  const name = sanitizeText(entry.name, 32) || 'Donatur Anonim';
  return `${index + 1}. ${emoji} ${name}${sultan} — ${formatRupiah(entry.total)}`;
}

function leaderboardSection(title, entries, totalLine, emptyText) {
  const lines = [title];
  if (!entries || !entries.length) {
    lines.push(`_${emptyText}_`);
  } else {
    entries.forEach((entry, i) => lines.push(leaderboardEntryLine(entry, i)));
  }
  lines.push(totalLine);
  return lines;
}

function leaderboardText({ view = 'both', monthLabel, allTime = [], monthly = [], totalAll = 0, totalMonth = 0 }) {
  const lines = ['🏆 *TOP DONATUR PECADO BOT*', SECTION_RULE];
  if (view === 'month' || view === 'both') {
    lines.push(...leaderboardSection(
      `📅 *BULAN INI* (${monthLabel || '-'})`,
      monthly,
      `💝 Total bulan ini: ${formatRupiah(totalMonth)}`,
      'Belum ada donasi bulan ini.'
    ));
  }
  if (view === 'both') lines.push('');
  if (view === 'all' || view === 'both') {
    lines.push(...leaderboardSection(
      '🌟 *SEPANJANG MASA*',
      allTime,
      `💝 Total donasi: ${formatRupiah(totalAll)}`,
      'Belum ada donatur.'
    ));
  }
  return lines.join('\n');
}

function tierBadgeLine(badge) {
  return badgeText(badge, { markdown: true });
}

function announcementText({ tx, badge, badgeChange, sultanNew, total, rank, top = [], totalAll = 0, sultanMin = 100000 }) {
  const name = sanitizeText(tx.donatorName, 32) || 'Donatur Anonim';
  const lines = [
    '💸 *DONASI MASUK!*',
    '',
    `👤 *${name}*`,
    `💰 ${formatRupiah(tx.amount)}`
  ];
  const message = sanitizeText(tx.message, 160);
  if (message) lines.push(`💬 _"${message}"_`);

  if (badgeChange && badgeChange.type === 'new' && badgeChange.to) {
    lines.push(`🎉 Badge baru: ${tierText(badgeChange.to, true)}`);
  } else if (badgeChange && badgeChange.type === 'upgrade' && badgeChange.from && badgeChange.to) {
    lines.push(`⬆️ Upgrade: ${tierText(badgeChange.from, false)} → ${tierText(badgeChange.to, true)}`);
  } else {
    lines.push(`🏅 Badge: ${tierBadgeLine(badge)}`);
  }
  if (sultanNew) lines.push(`✨ *SULTAN* — donasi tunggal ${formatRupiah(sultanMin)}+!`);
  lines.push(`📊 Total: ${formatRupiah(total)} · Peringkat #${rank || '-'}`, '');

  lines.push(SECTION_RULE, '🏆 *TOP 5 DONATUR*');
  if (!top.length) {
    lines.push('_Belum ada donatur._');
  } else {
    top.forEach((entry, i) => lines.push(leaderboardEntryLine(entry, i)));
  }
  lines.push(SECTION_RULE, `💝 Total terkumpul: ${formatRupiah(totalAll)}`);
  return lines.join('\n');
}

function pendingOwnerNotice(tx) {
  const name = sanitizeText(tx.donatorName, 32) || 'Donatur Anonim';
  const message = sanitizeText(tx.message, 160);
  const lines = [
    '⚠️ *DONASI BELUM TERHUBUNG*',
    `👤 ${name} — ${formatRupiah(tx.amount)}`
  ];
  if (message) lines.push(`💬 "${message}"`);
  lines.push(`🆔 Klaim: \`.saweria claim ${tx.shortId} <nomor>\``);
  return lines.join('\n');
}

function matchedOwnerNotice({ tx, badge, matchedByLabel, maskedNumber }) {
  const name = sanitizeText(tx.donatorName, 32) || 'Donatur Anonim';
  const message = sanitizeText(tx.message, 160);
  const lines = [
    '✅ *DONASI COCOK*',
    `👤 ${name} — ${formatRupiah(tx.amount)}`
  ];
  if (message) lines.push(`💬 "${message}"`);
  lines.push(`🔗 Tautan: ${matchedByLabel || '-'} → +${maskedNumber || '••••'}`);
  lines.push(`🏅 Badge: ${tierBadgeLine(badge)}`);
  return lines.join('\n');
}

module.exports = {
  HEADER_RULE,
  SECTION_RULE,
  formatRupiah,
  sanitizeText,
  tierText,
  badgeText,
  hasVisibleBadge,
  replyHeader,
  decorateReply,
  donationCard,
  emailLinkHelpText,
  emailLinkedText,
  emailUnlinkedText,
  profileCard,
  leaderboardEntryLine,
  leaderboardText,
  announcementText,
  pendingOwnerNotice,
  matchedOwnerNotice
};
