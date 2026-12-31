'use strict';

const saweria = require('../../lib/saweria.js');
const donorBadge = require('../../lib/donor-badge.js');

const donasiPlugin = {
  name: 'donasi',
  aliases: ['nyawer'],
  category: 'tools',
  description: 'Kartu donasi Saweria, tautkan email sekali untuk donasi otomatis, badge.',
  usage: '.donasi | .donasi email <email> | .donasi email hapus',

  async run({ m, args, reply }) {
    const action = String(args[0] || '').toLowerCase();

    if (action === 'email') {
      const value = args[1];
      if (!value) {
        return reply(donorBadge.emailLinkHelpText());
      }
      if (['hapus', 'remove', 'reset', 'delete', 'off'].includes(value.toLowerCase())) {
        const res = saweria.clearDonationEmail(m);
        return reply(res.ok
          ? donorBadge.emailUnlinkedText()
          : 'ℹ️ Belum ada email yang tertaut.');
      }
      const res = saweria.linkDonationEmail(m, value);
      if (!res.ok) return reply(`❌ ${res.message}`);
      const settings = saweria.getSettings();
      return reply(donorBadge.emailLinkedText({
        emailMask: res.emailMask,
        link: settings.link || saweria.defaultLink()
      }));
    }

    const card = saweria.donationCardFor(m);
    if (!card) {
      return reply('❌ Identitas WhatsApp kamu belum bisa dikenali. Coba lagi dari chat pribadi.');
    }
    return reply(card);
  }
};

const profilPlugin = {
  name: 'profil',
  aliases: ['profile', 'me'],
  category: 'tools',
  description: 'Profil pengguna + badge donatur & ringkasan donasi.',
  usage: '.profil',

  async run({ m, reply }) {
    const card = saweria.profileCardFor(m);
    if (!card) return reply('❌ Identitas WhatsApp kamu belum bisa dikenali. Coba lagi dari chat pribadi.');
    return reply(card);
  }
};

const topDonaturPlugin = {
  name: 'topdonatur',
  aliases: ['leaderboard', 'lb', 'topdonasi'],
  category: 'tools',
  description: 'Leaderboard donatur Saweria (bulan ini & all-time).',
  usage: '.topdonatur [bulan|all]',

  async run({ args, reply }) {
    const query = args.join(' ').toLowerCase();
    let view = 'both';
    if (/\b(bulan|month|monthly)\b/.test(query)) view = 'month';
    else if (/\b(all|semua|alltime)\b/.test(query)) view = 'all';
    const lb = saweria.getLeaderboard({ limit: 10 });
    const text = donorBadge.leaderboardText({
      view,
      monthLabel: saweria.monthLabel(lb.month),
      allTime: lb.allTime,
      monthly: lb.monthly,
      totalAll: lb.totals.allTime,
      totalMonth: lb.totals.month
    });
    return reply(text);
  }
};

module.exports = [donasiPlugin, profilPlugin, topDonaturPlugin];
