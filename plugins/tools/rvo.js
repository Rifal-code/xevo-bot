'use strict';

const rvo = require('../../lib/rvo.js');
const { maskText } = require('../../lib/log-redact.js');

function resolveEntry(m) {
  const aliases = rvo.messageAliases(m);
  const quotedId = m.quoted?.id || m.msg?.contextInfo?.stanzaId || '';
  if (quotedId) {
    const entry = rvo.get(quotedId, { chat: m.chat, chats: aliases });
    if (!entry) {
      console.warn(`⚠️ [RVO] lookup gagal (quote=ya, cache=${rvo.size()})`);
      return { error: 'Pesan yang di-reply bukan pesan sekali lihat yang tersimpan, sudah kedaluwarsa, atau view-once dikirim dari akun sendiri lewat perangkat lain (isinya tidak diteruskan WhatsApp ke bot).' };
    }
    return { entry };
  }
  const latest = rvo.latest(m.chat, { chats: aliases });
  if (!latest) {
    console.warn(`⚠️ [RVO] lookup gagal (quote=tidak, cache=${rvo.size()})`);
    return { error: 'Belum ada pesan sekali lihat dari akun lain yang tersimpan di chat ini.' };
  }
  return { entry: latest };
}

module.exports = {
  name: 'rvo',
  aliases: ['readonce', 'viewonce'],
  category: 'tools',
  description: 'Ambil dan tampilkan ulang foto, video, voice note, atau pesan yang dikirim mode Sekali Lihat (View Once).',
  usage: '.rvo (reply pesan sekali lihat, atau kirim .rvo untuk mengambil yang terakhir di chat ini)',

  async run({ conn, m, reply }) {
    rvo.enableDebug(conn?.user?.id || conn?.user?.lid || conn?.user?.jid);
    const found = resolveEntry(m);
    if (found.error) {
      return reply(`👁️ *RVO — SEKALI LIHAT*\n\n⚠️ ${found.error}\n_Kirim/reply pesan sekali lihat lalu ketik \`.rvo\`._`);
    }

    const entry = found.entry;
    try {
      if (entry.kind === 'text') {
        await conn.sendMessage(m.chat, { text: entry.text }, { quoted: m });
        return;
      }

      const buffer = await rvo.download(entry);
      if (!buffer || buffer.length === 0) throw new Error('Media kosong.');

      if (entry.kind === 'image') {
        await conn.sendMessage(m.chat, {
          image: buffer,
          caption: entry.caption || '',
          mimetype: entry.mimetype || 'image/jpeg'
        }, { quoted: m });
        return;
      }

      if (entry.kind === 'video') {
        await conn.sendMessage(m.chat, {
          video: buffer,
          caption: entry.caption || '',
          mimetype: entry.mimetype || 'video/mp4'
        }, { quoted: m });
        return;
      }

      if (entry.kind === 'audio') {
        const audioPayload = {
          audio: buffer,
          mimetype: entry.mimetype || (entry.ptt ? 'audio/ogg; codecs=opus' : 'audio/mpeg'),
          ptt: !!entry.ptt
        };
        if (entry.caption) {
          await conn.sendMessage(m.chat, { text: entry.caption }, { quoted: m });
        }
        await conn.sendMessage(m.chat, audioPayload, { quoted: m });
        return;
      }

      if (entry.kind === 'document') {
        await conn.sendMessage(m.chat, {
          document: buffer,
          caption: entry.caption || '',
          mimetype: entry.mimetype || 'application/octet-stream',
          fileName: entry.fileName || 'rvo-file'
        }, { quoted: m });
        return;
      }

      if (entry.kind === 'sticker') {
        await conn.sendMessage(m.chat, { sticker: buffer }, { quoted: m });
        return;
      }

      throw new Error('Jenis pesan sekali lihat belum didukung.');
    } catch (err) {
      console.error(`❌ [RVO] gagal mengambil ${entry.kind}:`, maskText(err?.message || err));
      return reply(`❌ Gagal menampilkan ulang pesan sekali lihat: _${maskText(err?.message || 'media tidak tersedia')}_`);
    }
  }
};
