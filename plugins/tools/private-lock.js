'use strict';

const privateLock = require('../../lib/private-lock.js');
const { isOwnerMessage } = require('../../lib/group-access.js');
const { jidNumber, connectionJids } = require('../../lib/group-admin.js');

const ENABLE_WORDS = ['on', 'enable', '1', 'aktif', 'aktifkan', 'nyala', 'nyalakan'];
const DISABLE_WORDS = ['off', 'disable', '0', 'nonaktif', 'nonaktifkan', 'mati', 'matikan'];
const GLOBAL_WORDS = ['all', 'semua', 'global'];

function parseToggle(word) {
  const action = String(word || '').toLowerCase();
  if (ENABLE_WORDS.includes(action)) return true;
  if (DISABLE_WORDS.includes(action)) return false;
  return null;
}

function cleanNumber(raw) {
  let number = String(raw || '').replace(/\D/g, '');
  if (number.startsWith('0')) number = '62' + number.slice(1);
  return number;
}

function targetJidsFrom(m, args) {
  const mentioned = m.mentionedJid || m.msg?.contextInfo?.mentionedJid || [];
  if (m.quoted?.sender) return [m.quoted.sender];
  if (mentioned[0]) return [mentioned[0]];
  if (args[0]) {
    const number = cleanNumber(args[0]);
    if (number.length >= 8) return [`${number}@s.whatsapp.net`];
  }
  return [];
}

function contactLabel(ids) {
  if (ids.pn) return `+${ids.pn}`;
  if (ids.lid) return `${ids.lid}@lid`;
  return '-';
}

function helpText(m) {
  const lines = ['🔐 *KUNCI CHAT PRIBADI*', ''];
  if (privateLock.isPrivateChat(m)) {
    lines.push(`Chat ini: ${privateLock.isContactLocked(m) ? '🔒 Terkunci' : '🔓 Bebas'}`);
  }
  lines.push(
    `Mode global: ${privateLock.isGlobal() ? '🔒 Aktif' : '🔓 Nonaktif'}`,
    '',
    '📌 *Cara pakai:*',
    '• `.pclock on` — kunci chat pribadi ini (dari dalam chat)',
    '• `.pclock off` — buka kunci chat ini',
    '• `.pclock on 628xxx` — kunci kontak dari grup/chat lain',
    '• `.pclock off 628xxx` — buka kunci kontak',
    '• `.pclock all on` / `.pclock all off` — kunci semua chat pribadi',
    '• `.pclock list` — lihat daftar kontak terkunci',
    '',
    '_Hanya Owner Bot yang bisa mengatur. Owner dan akun bot sendiri selalu dilayani._'
  );
  return lines.join('\n');
}

module.exports = {
  name: 'pclock',
  aliases: ['privatelock', 'lockchat', 'kuncichat', 'lockpc', 'kuncipc'],
  category: 'tools',
  description: 'Membuat bot diam di chat pribadi kontak tertentu (khusus owner bot).',
  usage: '.pclock <on/off> [nomor] | .pclock all <on/off> | .pclock list',

  async run({ conn, m, args, reply }) {
    if (!m.fromMe && !isOwnerMessage(m)) {
      return reply('❌ Hanya *Owner Bot* yang dapat mengatur kunci chat pribadi.');
    }

    const action = String(args[0] || '').toLowerCase();
    const rest = args.slice(1);

    if (action === 'list' || action === 'daftar') {
      const contacts = privateLock.listContacts();
      const lines = [
        '🔐 *KUNCI CHAT PRIBADI*',
        '',
        `Mode global: ${privateLock.isGlobal() ? '🔒 *AKTIF* — semua chat pribadi diabaikan' : '🔓 Nonaktif'}`,
        ''
      ];
      if (!contacts.length) {
        lines.push('Belum ada kontak yang dikunci.');
      } else {
        lines.push(`Kontak terkunci (${contacts.length}):`);
        contacts.forEach((entry, i) => {
          lines.push(`${i + 1}. ${contactLabel(entry)}`);
        });
      }
      lines.push('', '_Ketik `.pclock` untuk bantuan._');
      return reply(lines.join('\n'));
    }

    const firstIsGlobal = GLOBAL_WORDS.includes(action);
    const restIsGlobal = GLOBAL_WORDS.includes(String(rest[0] || '').toLowerCase());
    if (firstIsGlobal || restIsGlobal) {
      const toggleWord = firstIsGlobal ? rest[0] : action;
      const enabled = parseToggle(toggleWord);
      if (enabled === null) {
        return reply([
          '🌐 *KUNCI GLOBAL CHAT PRIBADI*',
          '',
          `Status: ${privateLock.isGlobal() ? '🔒 Aktif' : '🔓 Nonaktif'}`,
          '',
          '• `.pclock all on` — bot diam di semua chat pribadi',
          '• `.pclock all off` — bot kembali melayani chat pribadi',
          '',
          '_Owner bot dan akun bot sendiri tetap dilayani._'
        ].join('\n'));
      }
      privateLock.setGlobal(enabled);
      return reply(
        enabled
          ? [
              '🔒 *KUNCI GLOBAL AKTIF*',
              '',
              'Bot tidak akan merespons chat pribadi dari siapa pun, kecuali *Owner Bot* dan akun bot sendiri.',
              '',
              'Ketik `.pclock all off` untuk membuka kembali.'
            ].join('\n')
          : [
              '🔓 *KUNCI GLOBAL NONAKTIF*',
              '',
              'Bot kembali melayani chat pribadi (kecuali kontak yang masih dikunci satu per satu).'
            ].join('\n')
      );
    }

    const enabled = parseToggle(action);
    if (enabled === null) {
      return reply(helpText(m));
    }

    const selfNumbers = new Set(connectionJids(conn).map(jidNumber).filter(Boolean));
    const resolvesToSelf = (jids) => {
      const ids = privateLock.identitiesForJids(jids);
      return (!!ids.pn && selfNumbers.has(ids.pn)) || (!!ids.lid && selfNumbers.has(ids.lid));
    };

    let jids = targetJidsFrom(m, rest);
    // Reply ke pesan bot sendiri di chat pribadi = maksudnya chat ini.
    if (jids.length && resolvesToSelf(jids)) {
      if (m.isGroup) return reply('❌ Tidak bisa mengunci akun bot sendiri.');
      jids = [];
    }

    if (!jids.length) {
      if (m.isGroup) {
        return reply('❌ Di grup, sebutkan kontak yang mau dikunci: `.pclock on 628xxx` atau reply/tag pesannya.');
      }
      if (!privateLock.isPrivateChat(m)) {
        return reply('❌ Kunci ini hanya untuk chat pribadi.');
      }
      jids = [m.chat];
    }

    if (resolvesToSelf(jids)) {
      return reply('❌ Tidak bisa mengunci akun bot sendiri.');
    }

    const ids = privateLock.identitiesForJids(jids);
    if (!ids.pn && !ids.lid) {
      return reply('❌ Nomor kontak tidak valid.');
    }
    const label = contactLabel(ids);

    if (enabled) {
      privateLock.lockIdentities(ids);
      return reply([
        '🔒 *CHAT PRIBADI DIKUNCI*',
        '',
        `Kontak: *${label}*`,
        'Bot tidak akan merespons pesan apa pun dari kontak ini.',
        '',
        'Ketik `.pclock off` di chat tersebut untuk membuka kunci.'
      ].join('\n'));
    }

    const removed = privateLock.unlockIdentities(ids);
    return reply(
      removed
        ? [
            '🔓 *CHAT PRIBADI DIBUKA*',
            '',
            `Kontak: *${label}*`,
            'Bot kembali melayani kontak ini.'
          ].join('\n')
        : `ℹ️ Kontak *${label}* tidak sedang dikunci.`
    );
  }
};
