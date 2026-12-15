'use strict';

const groupDb = require('../../lib/group-db.js');
const { isSenderAdmin } = require('../../lib/group-admin.js');
const { isOwnerMessage, getParticipants } = require('../../lib/group-access.js');

const ENABLE_WORDS = ['on', 'enable', '1', 'aktif', 'aktifkan', 'nyala', 'nyalakan'];
const DISABLE_WORDS = ['off', 'disable', '0', 'nonaktif', 'nonaktifkan', 'mati', 'matikan'];

function statusText(enabled) {
  return enabled
    ? '🔒 *AKTIF* — member biasa tidak bisa memakai bot di grup ini.'
    : '🔓 *NONAKTIF* — semua member bisa memakai bot di grup ini.';
}

module.exports = {
  name: 'botlock',
  aliases: ['lockbot', 'kuncibot', 'memberlock', 'botmember'],
  category: 'group',
  description: 'Mengunci akses bot untuk member grup (hanya admin yang bisa memakai bot).',
  usage: '.botlock <on/off>',

  async run({ conn, m, args, reply }) {
    if (!m.isGroup) {
      return reply('❌ Fitur ini hanya dapat digunakan di dalam grup WhatsApp.');
    }

    try {
      const participants = await getParticipants(conn, m.chat);

      // Owner bot dan pesan dari akun bot sendiri selalu boleh mengatur ini,
      // meskipun belum/tidak lagi menjadi admin grup.
      const allowed = m.fromMe || isOwnerMessage(m) || isSenderAdmin(participants, m);
      if (!allowed) {
        return reply('❌ Hanya *Admin Grup* atau *Owner Bot* yang berhak mengubah akses bot member.');
      }

      const action = String(args[0] || '').toLowerCase();
      const enabled = ENABLE_WORDS.includes(action)
        ? true
        : DISABLE_WORDS.includes(action)
          ? false
          : null;

      if (enabled === null) {
        const current = groupDb.isMemberLockEnabled(m.chat);
        return reply([
          '🔐 *AKSES BOT UNTUK MEMBER*',
          '',
          `Status: ${statusText(current)}`,
          '',
          '📌 *Cara pakai:*',
          '• `.botlock on` — member tidak bisa memakai bot',
          '• `.botlock off` — member bisa memakai bot lagi',
          '',
          '_Admin grup, owner bot, dan bot sendiri selalu bisa memakai bot._'
        ].join('\n'));
      }

      groupDb.setGroupConfig(m.chat, { memberLock: enabled });

      return reply(
        enabled
          ? [
              '🔒 *AKSES BOT DIKUNCI*',
              '',
              'Mulai sekarang hanya *Admin Grup*, *Owner Bot*, dan bot sendiri yang dapat memakai perintah bot di grup ini.',
              'Member biasa yang mengirim perintah akan diabaikan.',
              '',
              'Ketik `.botlock off` untuk membuka akses member kembali.'
            ].join('\n')
          : [
              '🔓 *AKSES BOT DIBUKA*',
              '',
              'Semua member grup ini kembali dapat memakai perintah bot.',
              '',
              'Ketik `.botlock on` untuk mengunci lagi.'
            ].join('\n')
      );
    } catch (err) {
      console.error('❌ [BotLock] gagal mengubah akses:', err?.message || err);
      return reply('❌ Gagal memeriksa admin grup. Coba lagi sebentar lagi.');
    }
  }
};
