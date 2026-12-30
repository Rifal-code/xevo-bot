#!/usr/bin/env node
'use strict';

/*
  Kirim payload webhook Saweria palsu bertanda tangan HMAC ke engine lokal.

  Contoh:
    SAWERIA_STREAM_KEY=xxx node scripts/saweria-simulate.js \
      --amount 50000 --name "Budi" --email budi@mail.com \
      --message "DON-7K3Q Semangat!" --id demo-1
*/

const http = require('http');
const https = require('https');
const crypto = require('crypto');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      out[key] = next;
      i++;
    } else {
      out[key] = true;
    }
  }
  return out;
}

function signingInput(payload) {
  const val = (v) => (v === undefined || v === null ? '' : String(v));
  return `${val(payload.version)}${val(payload.id)}${val(payload.amount_raw)}${val(payload.donator_name)}${val(payload.donator_email)}`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const url = new URL(args.url || process.env.SAWERIA_WEBHOOK_URL || 'http://localhost:5004/api/saweria/webhook');
  const key = String(args.key || process.env.SAWERIA_STREAM_KEY || '').trim();
  if (!key) {
    console.error('SAWERIA_STREAM_KEY wajib diisi (arg --key atau env).');
    process.exit(1);
  }

  const payload = {
    version: String(args.version || 'v1.0'),
    id: String(args.id || `sim-${Date.now()}`),
    type: String(args.type || 'donation'),
    amount_raw: Math.round(Number(args.amount || 10000)),
    donator_name: String(args.name || 'Donatur Simulasi'),
    donator_email: String(args.email || ''),
    message: String(args.message || ''),
    created_at: args.created || new Date().toISOString()
  };

  const body = JSON.stringify(payload);
  const signature = crypto
    .createHmac('sha256', key)
    .update(signingInput(payload))
    .digest('hex');

  const client = url.protocol === 'https:' ? https : http;
  const request = client.request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'Saweria-Callback-Signature': signature
    }
  }, (res) => {
    let raw = '';
    res.setEncoding('utf8');
    res.on('data', chunk => { raw += chunk; });
    res.on('end', () => {
      console.log(`HTTP ${res.statusCode}`);
      console.log(raw);
      if (res.statusCode < 200 || res.statusCode >= 300) process.exitCode = 1;
    });
  });

  request.on('error', (err) => {
    console.error('Gagal mengirim webhook:', err?.message || err);
    process.exitCode = 1;
  });
  request.write(body);
  request.end();
}

main().catch(err => {
  console.error(err?.message || err);
  process.exit(1);
});
