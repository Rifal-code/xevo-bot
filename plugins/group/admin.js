'use strict';

const {
  isSenderAdmin,
  findParticipant,
  connectionJids
} = require('../../lib/group-admin.js');
const { isOwnerMessage } = require('../../lib/group-access.js');
const groupStrikes = require('../../lib/group-strikes.js');

function cleanNumber(raw) {
  let number = String(raw || '').replace(/\D/g, '');
  if (number.startsWith('0')) number = '62' + number.slice(1);
  return number;
}

function targetJidFrom(m, args, allowNumber = true) {
  const mentioned = m.mentionedJid || m.msg?.contextInfo?.mentionedJid || [];
  if (m.quoted?.sender) return m.quoted.sender;
  if (mentioned[0]) return mentioned[0];
  if (allowNumber && args[0]) {
    const number = cleanNumber(args[0]);
    if (number.length >= 8) return `${number}@s.whatsapp.net`;
  }
  return null;
}

function mentionJid(target, fallback) {
  return target?.id || target?.jid || fallback;
}

module.exports = {
  name: 'kick',
  aliases: ['add'],
  category: 'group',
  description: 'Mengeluarkan (kick) atau menambahkan (add) anggota grup WhatsApp.',
  usage: '.kick <@mention / reply pesan> atau .add <nomor 628xxx>',

  async run({ conn, m, command, args, reply }) {
    if (!m.isGroup) {
      return reply('❌ Fitur ini hanya dapat digunakan di dalam grup WhatsApp.');
    }

    try {
      const groupMetadata = await conn.groupMetadata(m.chat);
      const participants = groupMetadata?.participants || [];
      const botParticipant = findParticipant(participants, connectionJids(conn));

      if (!botParticipant?.admin) {
        return reply('❌ Bot harus menjadi *Admin Grup* terlebih dahulu agar dapat mengelola anggota.');
      }

      const senderAllowed = m.fromMe || isOwnerMessage(m) || isSenderAdmin(participants, m);
      if (!senderAllowed) {
        return reply('❌ Perintah ini hanya dapat dijalankan oleh *Admin Grup*.');
      }

      const isKick = command.toLowerCase() === 'kick';

      if (isKick) {
        const targetJidInput = targetJidFrom(m, args);
        if (!targetJidInput) {
          return reply('⚠️ *Cara Kick Member:*\nReply pesan member yang ingin di-kick atau ketik: `.kick @mention`');
        }

        const targetParticipant = findParticipant(participants, [targetJidInput]);
        if (!targetParticipant) {
          return reply(`❌ Nomor @${groupStrikes.displayNumber({ id: targetJidInput })} tidak ditemukan di dalam grup ini.`, null, {
            mentions: [targetJidInput]
          });
        }

        const targetId = mentionJid(targetParticipant, targetJidInput);
        const targetNumber = groupStrikes.displayNumber(targetParticipant);

        // Jangan sampai bot mengeluarkan dirinya sendiri.
        if (groupStrikes.isBotMember(participants, conn, targetParticipant)) {
          return reply('⚠️ Bot tidak bisa mengeluarkan dirinya sendiri.');
        }

        // Admin dan owner grup tidak boleh di-kick lewat perintah ini.
        if (targetParticipant.admin) {
          return reply('⚠️ Tidak dapat mengeluarkan sesama *Admin Grup*.');
        }

        const res = await conn.groupParticipantsUpdate(m.chat, [targetId], 'remove');
        const status = res?.[0]?.status;
        if (status && status !== '200') {
          return reply(`❌ Gagal mengeluarkan @${targetNumber} dari grup (status: ${status}).`, null, {
            mentions: [targetId]
          });
        }

        groupStrikes.resetViolation(m.chat, targetParticipant);
        return reply(`✅ Berhasil mengeluarkan @${targetNumber} dari grup.`, null, {
          mentions: [targetId]
        });
      }

      // Perintah .add
      const number = cleanNumber(args[0]);
      if (!number || number.length < 9) {
        return reply('⚠️ *Cara Tambah Member:*\nKetik: `.add 628xxxxxxxxxx` (Gunakan kode negara, misal 628xxx)');
      }

      const targetJid = `${number}@s.whatsapp.net`;
      const existing = findParticipant(participants, [targetJid]);
      if (existing) {
        return reply(`ℹ️ Nomor @${number} sudah berada di dalam grup ini.`, null, {
          mentions: [mentionJid(existing, targetJid)]
        });
      }

      const res = await conn.groupParticipantsUpdate(m.chat, [targetJid], 'add');
      const status = res?.[0]?.status;

      if (status === '403') {
        return reply(`❌ Gagal menambahkan @${number} secara langsung karena privasi akun target. Silakan kirimkan link undangan grup kepadanya.`, null, {
          mentions: [targetJid]
        });
      } else if (status === '408' || status === '409') {
        return reply(`ℹ️ Nomor @${number} baru saja keluar dari grup ini atau sudah ada di dalam grup.`);
      }

      return reply(`✅ Berhasil menambahkan @${number} ke dalam grup!`, null, {
        mentions: [targetJid]
      });
    } catch (err) {
      console.error('❌ Error group admin command:', err);
      return reply('❌ Terjadi kesalahan: ' + (err?.message || err));
    }
  }
};
