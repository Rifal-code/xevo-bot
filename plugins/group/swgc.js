'use strict';

const groupDb = require('../../lib/group-db.js');
const { isSenderAdmin } = require('../../lib/group-admin.js');
const { isOwnerMessage } = require('../../lib/group-access.js');
const { downloadMedia } = require('../../lib/media.js');
const { maskNumber, maskText } = require('../../lib/log-redact.js');
const {
  statusRecipientJids,
  canManageSwgc,
  canCreateGroupStory
} = require('../../lib/status-story.js');

const ENABLE_WORDS = ['on', 'enable', '1', 'aktif', 'aktifkan', 'nyala', 'nyalakan'];
const DISABLE_WORDS = ['off', 'disable', '0', 'nonaktif', 'nonaktifkan', 'mati', 'matikan'];
const MAX_STORY_CHARS = 700;
const BACKGROUNDS = ['#0A7E8C', '#1F2C34', '#2D3540', '#5B4B8A', '#7A3E65', '#1E5631', '#8B4513'];

function lockStatusText(locked) {
  return locked
    ? '🔒 *ON* — member biasa tidak bisa membuat story WhatsApp grup.'
    : '🔓 *OFF* — member biasa bisa membuat story WhatsApp grup.';
}

module.exports = [
  {
    name: 'swgc',
    aliases: ['sw', 'storygc', 'storygrup', 'statusgc'],
    category: 'group',
    description: 'Membuat story WhatsApp grup (hanya terlihat oleh anggota grup ini).',
    usage: '.swgc <teks> atau reply foto/video dengan .swgc [caption]',

    async run({ conn, m, args, reply }) {
      if (!m.isGroup) {
        return reply('❌ Fitur SW GC hanya dapat digunakan di dalam grup WhatsApp.');
      }

      try {
        const groupMetadata = await conn.groupMetadata(m.chat);
        const participants = groupMetadata?.participants || [];
        const locked = groupDb.isSwgcLockEnabled(m.chat);

        if (!canCreateGroupStory({ participants, m, locked })) {
          return reply(
            '🔒 *SW GC DIKUNCI*\n\n' +
            'Member biasa tidak diizinkan membuat story WhatsApp grup di grup ini.\n' +
            'Hanya *Admin Grup*, *Owner Bot*, dan bot sendiri yang bisa membuatnya.\n\n' +
            '_Admin bisa membuka akses dengan `.swlock off`._'
          );
        }

        const q = m.quoted ? m.quoted : m;
        const raw = q.msg || q;
        const mime = raw?.mimetype || '';
        const isImage = /image/i.test(mime);
        const isVideo = /video/i.test(mime);
        const caption = String(args.join(' ') || m.quoted?.text || '').trim();

        if (!isImage && !isVideo && !caption) {
          return reply(
            '📌 *CARA BUAT STORY WHATSAPP GRUP (SW GC)*\n\n' +
            '• `.swgc <teks>` — story teks\n' +
            '• Reply foto/video lalu ketik `.swgc [caption]` — story foto/video\n\n' +
            '_Status diunggah oleh akun bot dan hanya ditujukan ke anggota grup ini._'
          );
        }

        if (caption.length > MAX_STORY_CHARS) {
          return reply(`⚠️ Teks story maksimal ${MAX_STORY_CHARS} karakter.`);
        }

        const recipients = statusRecipientJids(participants, conn);
        if (!recipients.length) {
          return reply('⚠️ Tidak ada anggota grup dengan nomor WhatsApp yang bisa dituju untuk story ini.');
        }

        let content;
        let options;
        if (isImage || isVideo) {
          const type = isVideo ? 'video' : 'image';
          const mediaBuffer = await downloadMedia(raw, type);
          if (!mediaBuffer || !mediaBuffer.length) {
            return reply('❌ Gagal mengunduh media untuk story.');
          }
          content = type === 'video'
            ? { video: mediaBuffer, caption }
            : { image: mediaBuffer, caption };
          options = { statusJidList: recipients };
        } else {
          const backgroundColor = BACKGROUNDS[Math.floor(Math.random() * BACKGROUNDS.length)];
          content = { text: caption, backgroundColor, font: 1 };
          options = { statusJidList: recipients, backgroundColor, font: 1 };
        }

        await conn.sendMessage('status@broadcast', content, options);
        console.log(
          `📤 [SWGC] story grup dibuat oleh ${maskNumber(m.sender)} untuk ${recipients.length} anggota`
        );

        return reply(
          `✅ *Story WhatsApp grup berhasil dibuat!*\n\n` +
          `Story dari akun bot ini dikirim ke *${recipients.length}* anggota grup.`
        );
      } catch (err) {
        console.error('❌ [SWGC] gagal membuat story grup:', maskText(err?.message || err));
        return reply(`❌ Gagal membuat story grup: ${maskText(err?.message || 'Unknown error')}`);
      }
    }
  },

  {
    name: 'swlock',
    aliases: ['swgclock', 'lockstory', 'kuncistory'],
    category: 'group',
    description: 'Mengunci SW GC agar member biasa tidak bisa membuat story WhatsApp grup.',
    usage: '.swlock <on/off>',

    async run({ conn, m, args, reply }) {
      if (!m.isGroup) {
        return reply('❌ Fitur ini hanya dapat digunakan di dalam grup WhatsApp.');
      }

      try {
        const groupMetadata = await conn.groupMetadata(m.chat);
        const participants = groupMetadata?.participants || [];

        if (!canManageSwgc({ participants, m })) {
          return reply('❌ Hanya *Admin Grup* atau *Owner Bot* yang berhak mengatur kunci SW GC.');
        }

        const action = String(args[0] || '').toLowerCase();
        const enable = ENABLE_WORDS.includes(action);
        const disable = DISABLE_WORDS.includes(action);

        if (!enable && !disable) {
          const current = groupDb.isSwgcLockEnabled(m.chat);
          return reply([
            '📖 *PENGATURAN SW GC (STORY WHATSAPP GRUP)*',
            '',
            `Status: ${lockStatusText(current)}`,
            '',
            '• `.swlock on` — member biasa tidak bisa membuat story grup',
            '• `.swlock off` — member biasa bisa membuat story grup',
            '• `.swgc <teks>` / reply foto/video — buat story grup',
            '',
            '_Admin grup, owner bot, dan bot sendiri selalu bisa membuat story grup._'
          ].join('\n'));
        }

        groupDb.setGroupConfig(m.chat, { swgcLock: enable });

        return reply(
          enable
            ? [
                '🔒 *SW GC DIKUNCI*',
                '',
                'Mulai sekarang member biasa *tidak bisa* membuat story WhatsApp grup lewat bot di grup ini.',
                'Hanya *Admin Grup*, *Owner Bot*, dan bot sendiri yang bisa membuatnya.',
                '',
                'Ketik `.swlock off` untuk membuka akses member.'
              ].join('\n')
            : [
                '🔓 *SW GC DIBUKA*',
                '',
                'Member biasa kembali *bisa* membuat story WhatsApp grup lewat bot di grup ini.',
                '',
                'Ketik `.swlock on` untuk mengunci lagi.'
              ].join('\n')
        );
      } catch (err) {
        console.error('❌ [SWGC] gagal mengubah kunci:', maskText(err?.message || err));
        return reply('❌ Gagal memeriksa admin grup. Coba lagi sebentar lagi.');
      }
    }
  }
];
