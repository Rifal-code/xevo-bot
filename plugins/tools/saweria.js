'use strict';

const saweria = require('../../lib/saweria.js');
const donorBadge = require('../../lib/donor-badge.js');
const { isOwnerMessage } = require('../../lib/group-access.js');
const { maskNumber, maskText } = require('../../lib/log-redact.js');

const ON_WORDS = ['on', 'enable', '1', 'aktif', 'aktifkan', 'nyala'];
const OFF_WORDS = ['off', 'disable', '0', 'nonaktif', 'mati'];

function parseToggle(word) {
  const value = String(word || '').toLowerCase();
  if (ON_WORDS.includes(value)) return true;
  if (OFF_WORDS.includes(value)) return false;
  return null;
}

function isOwner(m) {
  return !!m?.fromMe || isOwnerMessage(m);
}

function targetLabel(target, index) {
  const kind = target.type === 'channel' ? '📢 Channel' : '👥 Grup';
  const session = target.session ? ` · sesi ${maskNumber(target.session)}` : '';
  return `${index + 1}. ${kind} \`${target.jid}\`${session}`;
}

function statusText() {
  const info = saweria.getSummary();
  const targets = Array.isArray(info.targets) ? info.targets : [];
  const channels = targets.filter(t => t.type === 'channel');
  const groups = targets.filter(t => t.type === 'group');
  const lines = [
    '💸 *SAWERIA DONATUR — STATUS*',
    donorBadge.SECTION_RULE,
    `🔗 Link: ${info.link || '-'}`,
    `📢 Pengumuman: ${info.announce ? '✅ Aktif' : '🔕 Nonaktif'}`,
    `🎙️ Sesi announcer: ${info.announcerNumber ? maskNumber(info.announcerNumber) : '- (auto)'}`,
    `🔐 Webhook key: ${info.webhookKeyConfigured ? '✅ Terpasang' : '⚠️ Belum diset (SAWERIA_STREAM_KEY)'}`,
    '',
    `📊 Donatur: ${info.donors}`,
    `💰 Total all-time: ${donorBadge.formatRupiah(info.totalAll)}`,
    `📅 Total ${saweria.monthLabel(info.month)}: ${donorBadge.formatRupiah(info.totalMonth)}`,
    `⏳ Pending: ${info.pendingCount}`,
    '',
    `📢 Target channel (${channels.length}):`,
    ...(channels.length ? channels.map(targetLabel) : ['_Belum ada_']),
    `👥 Target grup (${groups.length}):`,
    ...(groups.length ? groups.map(targetLabel) : ['_Belum ada_']),
    '',
    '📌 Ketik `.saweria pending` untuk donasi belum terhubung.'
  ];
  return lines.join('\n');
}

function pendingText() {
  const pending = saweria.getPendingTransactions(20);
  if (!pending.length) return '✅ Tidak ada donasi pending.';
  const lines = ['⏳ *DONASI BELUM TERHUBUNG*', donorBadge.SECTION_RULE];
  for (const tx of pending) {
    const name = donorBadge.sanitizeText(tx.donatorName, 32) || 'Donatur Anonim';
    const message = donorBadge.sanitizeText(tx.message, 60);
    lines.push(`• \`${tx.shortId}\` — ${name} — ${donorBadge.formatRupiah(tx.amount)}${message ? `\n  _\"${message}\"_` : ''}`);
  }
  lines.push('', 'Klaim: `.saweria claim <id> <nomor>`');
  return lines.join('\n');
}

function listTargetsText(type) {
  const list = saweria.listAnnounceTargets(type);
  if (!list.length) return `ℹ️ Belum ada target ${type === 'channel' ? 'channel' : 'grup'}.`;
  return [
    `📋 *TARGET ${type === 'channel' ? 'CHANNEL' : 'GRUP'} (${list.length})*`,
    ...list.map(targetLabel)
  ].join('\n');
}

module.exports = {
  name: 'saweria',
  aliases: [],
  category: 'tools',
  description: 'Kelola Saweria donatur & badge (admin owner) dan kartu donasi.',
  usage: '.saweria status | setlink <url> | channel add/remove/list | group add/remove/list | announce on/off | announcer [nomor] | pending | claim <id> <nomor> | test [nominal] [channel] | badge set <nomor> <tier|sultan|none>',

  async run({ m, args, reply }) {
    if (!isOwner(m)) {
      const first = String(args[0] || '').toLowerCase();
      if (!args.length) {
        const card = saweria.donationCardFor(m);
        if (card) return reply(card);
      }
      if (first === 'email') {
        const value = args[1];
        if (!value) {
          return reply(donorBadge.emailLinkHelpText());
        }
        if (['hapus', 'remove', 'reset', 'delete', 'off'].includes(value.toLowerCase())) {
          const res = saweria.clearDonationEmail(m);
          return reply(res.ok ? donorBadge.emailUnlinkedText() : 'ℹ️ Belum ada email yang tertaut.');
        }
        const res = saweria.linkDonationEmail(m, value);
        if (!res.ok) return reply(`❌ ${res.message}`);
        const settings = saweria.getSettings();
        return reply(donorBadge.emailLinkedText({
          emailMask: res.emailMask,
          link: settings.link || saweria.defaultLink()
        }));
      }
      return reply('❌ Hanya *Owner Bot* yang dapat memakai perintah admin `.saweria`.');
    }

    const action = String(args[0] || '').toLowerCase();
    const rest = args.slice(1);

    if (!action || action === 'status') {
      return reply(statusText());
    }

    if (action === 'setlink') {
      if (!rest[0]) {
        return reply(`🔗 Link Saweria saat ini: ${saweria.getSettings().link}\n\nGunakan: \`.saweria setlink <url/username>\``);
      }
      const link = saweria.normalizeLink(rest.join(' '));
      if (!link) return reply('❌ Link tidak valid.');
      const settings = saweria.updateSettings({ link });
      return reply(`✅ Link Saweria diset ke:\n${settings.link}`);
    }

    if (action === 'channel') {
      const sub = String(rest[0] || '').toLowerCase();
      if (sub === 'add') {
        const jid = rest[1];
        const session = rest[2];
        if (!jid) return reply('Format: `.saweria channel add <jid@newsletter> [nomor]`');
        const res = saweria.addAnnounceTarget({ type: 'channel', jid, session });
        if (!res.ok) return reply(`❌ ${res.message}`);
        return reply(`✅ Target channel ${res.added ? 'ditambahkan' : 'diperbarui'}: \`${res.target.jid}\`${res.target.session ? ` (sesi ${maskNumber(res.target.session)})` : ''}`);
      }
      if (sub === 'remove') {
        const jid = rest[1];
        if (!jid) return reply('Format: `.saweria channel remove <jid@newsletter>`');
        const removed = saweria.removeAnnounceTarget('channel', jid);
        return reply(removed ? `✅ Target channel dihapus: \`${jid}\`` : 'ℹ️ Target channel tidak ditemukan.');
      }
      if (sub === 'list' || !sub) return reply(listTargetsText('channel'));
      return reply('Format: `.saweria channel add <jid> [nomor] | remove <jid> | list`');
    }

    if (action === 'group') {
      const sub = String(rest[0] || '').toLowerCase();
      if (sub === 'add') {
        const jid = rest[1] || (m.isGroup ? m.chat : '');
        if (!jid) return reply('Format: `.saweria group add [jid@g.us]` (atau jalankan di dalam grup).');
        const res = saweria.addAnnounceTarget({ type: 'group', jid });
        if (!res.ok) return reply(`❌ ${res.message}`);
        return reply(`✅ Target grup ${res.added ? 'ditambahkan' : 'diperbarui'}: \`${res.target.jid}\``);
      }
      if (sub === 'remove') {
        const jid = rest[1] || (m.isGroup ? m.chat : '');
        if (!jid) return reply('Format: `.saweria group remove <jid@g.us>` (atau jalankan di dalam grup).');
        const removed = saweria.removeAnnounceTarget('group', jid);
        return reply(removed ? `✅ Target grup dihapus: \`${jid}\`` : 'ℹ️ Target grup tidak ditemukan.');
      }
      if (sub === 'list' || !sub) return reply(listTargetsText('group'));
      return reply('Format: `.saweria group add [jid] | remove [jid] | list`');
    }

    if (action === 'announce') {
      const value = parseToggle(rest[0]);
      if (value === null) return reply('Format: `.saweria announce on|off`');
      saweria.updateSettings({ announce: value });
      return reply(value
        ? '✅ Pengumuman publik donasi diaktifkan.'
        : '🔕 Pengumuman publik donasi dimatikan (owner tetap menerima notifikasi DM).');
    }

    if (action === 'announcer') {
      if (!rest[0]) {
        const current = saweria.getSettings().announcerNumber;
        return reply(`🎙️ Sesi announcer saat ini: ${current ? maskNumber(current) : '- (otomatis: sesi connected pertama)'}\n\nSet: \`.saweria announcer <nomor>\` atau \`.saweria announcer off\`.`);
      }
      const raw = String(rest[0]).toLowerCase();
      if (['off', 'none', 'hapus', 'clear', 'auto'].includes(raw)) {
        saweria.updateSettings({ announcerNumber: '' });
        return reply('✅ Sesi announcer direset ke otomatis.');
      }
      const number = saweria.normalizeNumber(rest[0]);
      if (!number) return reply('❌ Nomor sesi tidak valid.');
      saweria.updateSettings({ announcerNumber: number });
      return reply(`✅ Sesi announcer diset ke ${maskNumber(number)}.`);
    }

    if (action === 'pending') {
      return reply(pendingText());
    }

    if (action === 'claim') {
      const id = rest[0];
      const number = rest[1];
      if (!id || !number) return reply('Format: `.saweria claim <id> <nomor>`');
      const res = saweria.claimTransaction(id, number);
      if (!res.ok) return reply(`❌ ${res.message}`);
      return reply([
        `✅ Donasi \`${res.tx.shortId}\` (${donorBadge.formatRupiah(res.tx.amount)}) berhasil diklaim.`,
        `👤 Penerima: +${res.maskedNumber}`,
        `🏅 Badge: ${donorBadge.badgeText(res.badge)}`,
        '',
        '_Pengumuman donasi sedang diproses._'
      ].join('\n'));
    }

    if (action === 'test') {
      let amount = 10000;
      let toTargets = false;
      for (const token of rest) {
        const lower = String(token).toLowerCase();
        if (lower === 'channel' || lower === 'target' || lower === 'all') {
          toTargets = true;
          continue;
        }
        const digits = lower.replace(/[^\d]/g, '');
        if (digits) amount = Number(digits);
      }
      if (!Number.isFinite(amount) || amount <= 0) amount = 10000;
      const res = await saweria.sendTestAnnouncement({ amount, toTargets });
      const msg = res.ok ? `✅ ${res.message}` : `❌ ${maskText(res.message || 'Gagal mengirim pengumuman uji.')}`;
      return reply(msg);
    }

    if (action === 'boost') {
      const amountDigits = String(rest[0] || '').replace(/[^\d]/g, '');
      const amount = Number(amountDigits);
      if (!amountDigits || !Number.isFinite(amount) || amount <= 0) {
        return reply('Format: `.saweria boost <nominal> [nama | pesan] [--dm] [--channel|--group]`');
      }
      let toDm = false;
      let targetType = '';
      const contentTokens = [];
      for (const token of rest.slice(1)) {
        const lower = String(token || '').toLowerCase();
        if (lower === '--dm' || lower === '--preview') {
          toDm = true;
          continue;
        }
        if (lower === '--channel') {
          targetType = 'channel';
          continue;
        }
        if (lower === '--group' || lower === '--grup') {
          targetType = 'group';
          continue;
        }
        contentTokens.push(token);
      }
      const spec = contentTokens.join(' ');
      const sep = spec.indexOf('|');
      const name = sep >= 0 ? spec.slice(0, sep).trim() : spec.trim();
      const message = sep >= 0 ? spec.slice(sep + 1).trim() : '';
      const res = await saweria.sendBoostAnnouncement({ amount, name, message, toDm, targetType });
      const msg = res.ok ? `✅ ${res.message}` : `❌ ${maskText(res.message || 'Gagal mengirim pengumuman donasi.')}`;
      return reply(msg);
    }

    if (action === 'badge') {
      const parts = rest[0] && rest[0].toLowerCase() === 'set' ? rest.slice(1) : rest;
      const number = parts[0];
      const value = parts[1];
      if (!number || !value) return reply('Format: `.saweria badge set <nomor> <tier|sultan|none>`');
      const res = saweria.setBadgeOverride(number, value);
      if (!res.ok) return reply(`❌ ${res.message}`);
      return reply([
        `✅ Override badge untuk +${maskNumber(saweria.normalizeNumber(number))} disimpan.`,
        `🏅 Badge aktif: ${donorBadge.badgeText(res.badge)}`
      ].join('\n'));
    }

    return reply([
      '💸 *SAWERIA ADMIN*',
      donorBadge.SECTION_RULE,
      '• `.saweria` / `.saweria status`',
      '• `.saweria setlink <url/username>`',
      '• `.saweria channel add <jid> [nomor]` / `remove <jid>` / `list`',
      '• `.saweria group add` / `remove [jid]` / `list`',
      '• `.saweria announce on|off`',
      '• `.saweria announcer [nomor]`',
      '• `.saweria pending`',
      '• `.saweria claim <id> <nomor>`',
      '• `.saweria test [nominal] [channel]`',
      '• `.saweria badge set <nomor> <tier|sultan|none>`'
    ].join('\n'));
  }
};
