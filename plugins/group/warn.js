'use strict';

const {
  isSenderAdmin,
  findParticipant
} = require('../../lib/group-admin.js');
const { isOwnerMessage } = require('../../lib/group-access.js');
const groupStrikes = require('../../lib/group-strikes.js');

function cleanNumber(raw) {
  let number = String(raw || '').replace(/\D/g, '');
  if (number.startsWith('0')) number = '62' + number.slice(1);
  return number;
}

function resolveTarget(m, args) {
  const mentioned = m.mentionedJid || m.msg?.contextInfo?.mentionedJid || [];
  if (m.quoted?.sender) {
    return { jid: m.quoted.sender, reasonStart: 0 };
  }
  if (mentioned[0]) {
    return { jid: mentioned[0], reasonStart: 0 };
  }
  if (args[0]) {
    const number = cleanNumber(args[0]);
    if (number.length >= 8) {
      return { jid: `${number}@s.whatsapp.net`, reasonStart: 1 };
    }
  }
  return { jid: null, reasonStart: 0 };
}

function targetUsage(command) {
  return `⚠️ *Cara Penggunaan:*\nReply pesan member atau ketik: \`.${command} @mention\``;
}

module.exports = {
  name: 'warn',
  aliases: ['resetwarn', 'cekwarn', 'warns'],
  category: 'group',
  description: 'Memberi peringatan member; 3 pelanggaran otomatis dikeluarkan dari grup.',
  usage: '.warn @member [alasan] / .cekwarn @member / .resetwarn @member',

  async run({ conn, m, command, args, reply }) {
    if (!m.isGroup) {
      return reply('❌ Fitur ini hanya dapat digunakan di dalam grup WhatsApp.');
    }

    try {
      const groupMetadata = await conn.groupMetadata(m.chat);
      const participants = groupMetadata?.participants || [];

      const senderAllowed = m.fromMe || isOwnerMessage(m) || isSenderAdmin(participants, m);
      if (!senderAllowed) {
        return reply('❌ Perintah ini hanya dapat dijalankan oleh *Admin Grup*.');
      }

      const cmd = String(command || '').toLowerCase();
      const target = resolveTarget(m, args);
      if (!target.jid) {
        return reply(targetUsage(cmd));
      }

      const participant = findParticipant(participants, [target.jid]);
      if (!participant) {
        return reply(`❌ Nomor @${groupStrikes.displayNumber({ id: target.jid })} tidak ditemukan di dalam grup ini.`, null, {
          mentions: [target.jid]
        });
      }

      const targetId = participant.id || participant.jid || target.jid;
      const targetNumber = groupStrikes.displayNumber(participant);

      if (participant.admin) {
        return reply(`ℹ️ @${targetNumber} adalah *Admin Grup*, jadi tidak terkena sistem peringatan.`, null, {
          mentions: [targetId]
        });
      }

      if (['resetwarn', 'cekwarn', 'warns'].includes(cmd)) {
        if (cmd === 'resetwarn') {
          const wasReset = groupStrikes.resetViolation(m.chat, participant);
          return reply(
            wasReset
              ? `✅ Peringatan untuk @${targetNumber} berhasil direset ke *0/3*.`
              : `ℹ️ @${targetNumber} memang belum memiliki peringatan.`,
            null,
            { mentions: [targetId] }
          );
        }

        const violation = groupStrikes.getViolation(m.chat, participant);
        const count = violation?.count || 0;
        const reasons = (violation?.reasons || []).slice(-3).map(r => `• ${r.text}`).join('\n');
        return reply([
          `📋 *PERINGATAN @${targetNumber}*`,
          `Jumlah: *${count}/${groupStrikes.MAX_STRIKES}*`,
          '',
          reasons ? `Riwayat terakhir:\n${reasons}` : 'Belum ada pelanggaran tercatat.'
        ].join('\n'), null, { mentions: [targetId] });
      }

      if (groupStrikes.isBotMember(participants, conn, participant)) {
        return reply('⚠️ Bot tidak bisa memberi peringatan kepada dirinya sendiri.');
      }

      const reason = args.slice(target.reasonStart).join(' ').trim() || 'Melanggar aturan grup';
      const result = groupStrikes.recordViolation({
        groupId: m.chat,
        participants,
        participant,
        reason,
        conn
      });

      if (!result.ok) {
        return reply('⚠️ Peringatan tidak dapat dicatat untuk member ini.');
      }

      let text = [
        `⚠️ *PERINGATAN ${result.count}/${result.max}*`,
        `@${targetNumber} mendapat 1 strike.`,
        `Alasan: ${reason}`
      ].join('\n');

      if (result.count >= result.max) {
        const kick = await groupStrikes.tryAutoKick({
          conn,
          chat: m.chat,
          participants,
          participant
        });

        if (kick.kicked) {
          text += `\n\n🚪 @${targetNumber} mencapai *${result.max} pelanggaran* dan telah dikeluarkan otomatis dari grup.`;
        } else if (kick.reason === 'bot_not_admin') {
          text += `\n\n⚠️ Member sudah mencapai *${result.max} pelanggaran*, tetapi bot belum menjadi *Admin Grup* sehingga belum bisa mengeluarkan member.`;
        } else if (kick.reason === 'in_flight') {
          text += '\n\n⏳ Bot sedang memproses pengeluaran member ini.';
        } else if (kick.reason === 'status') {
          text += `\n\n❌ Gagal mengeluarkan member secara otomatis (status: ${kick.status}).`;
        } else if (kick.reason === 'error') {
          console.error('❌ [Warn] gagal auto-kick:', kick.error?.message || kick.error);
          text += '\n\n❌ Gagal mengeluarkan member secara otomatis. Coba lagi nanti.';
        }
      } else {
        text += `\n\nSisa toleransi: *${result.max - result.count} pelanggaran*.`;
      }

      console.log(`⚠️ [Warn] ${targetNumber} strike ${result.count}/${result.max} (${m.chat})`);
      return reply(text, null, { mentions: [targetId] });
    } catch (err) {
      console.error('❌ Error warn command:', err);
      return reply('❌ Terjadi kesalahan saat memproses peringatan: ' + (err?.message || err));
    }
  }
};
