'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { randomUUID } = require('crypto');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const ffmpeg = require('fluent-ffmpeg');
const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
const webpmux = require('node-webpmux');
const QRCode = require('qrcode');

/**
 * RC-4: run ffmpeg asynchronously so long sticker conversions no longer block
 * the event loop for every other WhatsApp session.
 */
async function runFfmpeg(bin, args, timeoutMs = 120000) {
  await execFileAsync(bin, args, {
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024
  });
}

if (ffmpegInstaller && ffmpegInstaller.path) {
  ffmpeg.setFfmpegPath(ffmpegInstaller.path);
}

/**
 * Download media stream dari pesan Baileys menjadi Buffer
 */
async function downloadMedia(message, type) {
  if (!message) return null;
  const stream = await downloadContentFromMessage(message, type);
  let buffer = Buffer.from([]);
  for await (const chunk of stream) {
    buffer = Buffer.concat([buffer, chunk]);
  }
  return buffer;
}

/**
 * Konversi Buffer Gambar/Video ke WebP Sticker
 */
async function imageToWebp(inputBuffer, isVideo = false) {
  const tmpIn = path.join(os.tmpdir(), `xevo_in_${randomUUID()}.${isVideo ? 'mp4' : 'jpg'}`);
  const tmpOut = path.join(os.tmpdir(), `xevo_out_${randomUUID()}.webp`);

  await fs.promises.writeFile(tmpIn, inputBuffer);

  return new Promise((resolve, reject) => {
    let cmd = ffmpeg(tmpIn)
      .outputOptions([
        '-vcodec', 'libwebp',
        '-vf', "scale='min(512,iw)':'min(512,ih)':force_original_aspect_ratio=decrease,fps=15,pad=512:512:-1:-1:color=white@0.0,split[a][b];[a]palettegen=reserve_transparent=on:transparency_color=ffffff[p];[b][p]paletteuse",
        '-lossless', '0',
        '-compression_level', '4',
        '-q:v', '70',
        '-loop', '0',
        '-preset', 'default',
        '-an',
        '-vsync', '0',
        '-s', '512x512'
      ]);

    if (!isVideo) {
      cmd = ffmpeg(tmpIn)
        .outputOptions([
          '-vcodec', 'libwebp',
          '-vf', "scale='min(512,iw)':'min(512,ih)':force_original_aspect_ratio=decrease,pad=512:512:-1:-1:color=white@0.0",
          '-lossless', '0',
          '-compression_level', '4',
          '-q:v', '75',
          '-preset', 'picture'
        ]);
    }

    cmd
      .toFormat('webp')
      .on('error', async (err) => {
        try { await fs.promises.unlink(tmpIn); } catch {}
        try { await fs.promises.unlink(tmpOut); } catch {}
        reject(err);
      })
      .on('end', async () => {
        try {
          const outBuffer = await fs.promises.readFile(tmpOut);
          await fs.promises.unlink(tmpIn);
          await fs.promises.unlink(tmpOut);
          resolve(outBuffer);
        } catch (err) {
          reject(err);
        }
      })
      .save(tmpOut);
  });
}

/**
 * Menyuntikkan Metadata EXIF (Packname & Author) ke Sticker WebP
 */
async function addExif(webpBuffer, packname = 'PECADO BOT', author = 'Xevo Engine') {
  const img = new webpmux.Image();
  await img.load(webpBuffer);

  const json = {
    'sticker-pack-id': randomUUID(),
    'sticker-pack-name': packname,
    'sticker-pack-publisher': author,
    'emojis': ['⚡', '🤖']
  };

  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57,
    0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00
  ]);

  const jsonBuff = Buffer.from(JSON.stringify(json), 'utf-8');
  const exif = Buffer.concat([exifAttr, jsonBuff]);
  exif.writeUIntLE(jsonBuff.length, 14, 4);

  img.exif = exif;
  return await img.save(null);
}

/**
 * Konversi WebP Sticker ke format JPEG gambar biasa (dengan pembersihan EXIF corrupt)
 */
async function webpToImage(webpBuffer) {
  // 1. Bersihkan metadata EXIF yang berpotensi corrupt dari aplikasi stiker pihak ketiga
  let cleanBuffer = webpBuffer;
  try {
    const img = new webpmux.Image();
    await img.load(webpBuffer);
    img.exif = null;
    cleanBuffer = await img.save(null);
  } catch {}

  const tmpIn = path.join(os.tmpdir(), `xevo_webp_${randomUUID()}.webp`);
  const tmpOut = path.join(os.tmpdir(), `xevo_img_${randomUUID()}.jpg`);

  await fs.promises.writeFile(tmpIn, cleanBuffer);

  return new Promise((resolve, reject) => {
    ffmpeg(tmpIn)
      .outputOptions([
        '-vframes', '1',
        '-vcodec', 'mjpeg',
        '-pix_fmt', 'yuvj420p',
        '-q:v', '2'
      ])
      .toFormat('image2')
      .on('error', async (err) => {
        try { await fs.promises.unlink(tmpIn); } catch {}
        try { await fs.promises.unlink(tmpOut); } catch {}
        reject(err);
      })
      .on('end', async () => {
        try {
          const outBuffer = await fs.promises.readFile(tmpOut);
          await fs.promises.unlink(tmpIn);
          await fs.promises.unlink(tmpOut);
          resolve(outBuffer);
        } catch (err) {
          reject(err);
        }
      })
      .save(tmpOut);
  });
}

/**
 * Konversi WebP Sticker Animasi ke Video MP4
 * Menggunakan node-webpmux untuk demux frame karena ffmpeg tidak mendukung dekode WebP animasi (ANIM/ANMF) secara langsung.
 */
async function webpToVideo(webpBuffer) {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xevo_anim_'));
  const tmpOut = path.join(tmpDir, 'out.mp4');
  const ffmpegBin = (ffmpegInstaller && ffmpegInstaller.path) || 'ffmpeg';

  try {
    const img = new webpmux.Image();
    await img.load(webpBuffer);

    if (!img.hasAnim || !img.frames || img.frames.length === 0) {
      throw new Error('Stiker tidak memiliki frame animasi.');
    }

    await img.demux({ path: tmpDir, prefix: 'f_' });

    const frameFiles = (await fs.promises.readdir(tmpDir))
      .filter(f => /^f__?\d+\.webp$/i.test(f))
      .sort((a, b) => {
        const na = parseInt(a.match(/\d+/)?.[0] || '0', 10);
        const nb = parseInt(b.match(/\d+/)?.[0] || '0', 10);
        return na - nb;
      });

    if (frameFiles.length === 0) {
      throw new Error('Gagal mengekstrak frame dari stiker animasi.');
    }

    // Deteksi pola nama file yang dihasilkan node-webpmux (f__0.webp atau f_0.webp)
    const sampleName = frameFiles[0];
    const pattern = sampleName.startsWith('f__') ? 'f__%d.webp' : 'f_%d.webp';

    const avgDelay = img.frames.reduce((sum, f) => sum + (Number(f.delay) || 100), 0) / Math.max(1, img.frames.length);
    const fps = Math.max(2, Math.min(30, Math.round(1000 / avgDelay)));

    const canvasW = (img.width && img.width % 2 === 0) ? img.width : ((img.width || 512) + 1);
    const canvasH = (img.height && img.height % 2 === 0) ? img.height : ((img.height || 512) + 1);

    try {
      await runFfmpeg(ffmpegBin, [
        '-y',
        '-loglevel', 'error',
        '-framerate', String(fps),
        '-i', path.join(tmpDir, pattern),
        '-vf', `scale=trunc(iw/2)*2:trunc(ih/2)*2`,
        '-c:v', 'libx264',
        '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart',
        tmpOut
      ], 120000);
    } catch {
      // Fallback jika dimensi antar-frame berbeda (cropped delta frames): samakan ukuran tiap frame lalu gabungkan
      const normDir = path.join(tmpDir, 'norm');
      await fs.promises.mkdir(normDir, { recursive: true });
      for (let i = 0; i < frameFiles.length; i++) {
        const src = path.join(tmpDir, frameFiles[i]);
        const dst = path.join(normDir, `n_${i}.png`);
        await runFfmpeg(ffmpegBin, [
          '-y',
          '-loglevel', 'error',
          '-i', src,
          '-vf', `scale=${canvasW}:${canvasH}:force_original_aspect_ratio=decrease,pad=${canvasW}:${canvasH}:(ow-iw)/2:(oh-ih)/2:color=black`,
          dst
        ], 30000);
      }
      await runFfmpeg(ffmpegBin, [
        '-y',
        '-loglevel', 'error',
        '-framerate', String(fps),
        '-i', path.join(normDir, 'n_%d.png'),
        '-c:v', 'libx264',
        '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart',
        tmpOut
      ], 120000);
    }

    return await fs.promises.readFile(tmpOut);
  } finally {
    try { await fs.promises.rm(tmpDir, { recursive: true, force: true }); } catch { }
  }
}

/**
 * Konversi audio (MP3/WAV/dll) ke format OGG OPUS (Standar resmi Voice Note WhatsApp / PTT)
 * Format ini kompatibel 100% dengan audio player WhatsApp di ponsel Android, iPhone, dan Web.
 */
async function toAudioPtt(audioBuffer) {
  const tmpIn = path.join(os.tmpdir(), `xevo_audio_in_${randomUUID()}.mp3`);
  const tmpOut = path.join(os.tmpdir(), `xevo_audio_out_${randomUUID()}.ogg`);

  await fs.promises.writeFile(tmpIn, audioBuffer);

  return new Promise((resolve, reject) => {
    ffmpeg(tmpIn)
      .audioCodec('libopus')
      .toFormat('ogg')
      .audioChannels(1)
      .audioFrequency(48000)
      .outputOptions(['-avoid_negative_ts', 'make_zero'])
      .on('error', async (err) => {
        try { await fs.promises.unlink(tmpIn); } catch {}
        try { await fs.promises.unlink(tmpOut); } catch {}
        reject(err);
      })
      .on('end', async () => {
        try {
          const outBuffer = await fs.promises.readFile(tmpOut);
          await fs.promises.unlink(tmpIn);
          await fs.promises.unlink(tmpOut);
          resolve(outBuffer);
        } catch (err) {
          reject(err);
        }
      })
      .save(tmpOut);
  });
}

/**
 * Text-to-Speech via Google Translate TTS (dikonversi otomatis ke OGG Opus Voice Note)
 */
async function textToSpeech(text, lang = 'id') {
  const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(text)}&tl=${encodeURIComponent(lang)}&client=tw-ob`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
    }
  });

  if (!res.ok) {
    throw new Error(`Google TTS gagal dengan status ${res.status}`);
  }

  const arrayBuffer = await res.arrayBuffer();
  const rawMp3 = Buffer.from(arrayBuffer);

  // Ubah ke format OGG OPUS agar bisa diputar di HP Android & iPhone tanpa error
  try {
    return await toAudioPtt(rawMp3);
  } catch (convErr) {
    console.warn('⚠️ Gagal konversi ke Opus, fallback raw audio:', convErr?.message);
    return rawMp3;
  }
}

/**
 * Generate QR Code Buffer (PNG)
 */
async function generateQr(text) {
  return await QRCode.toBuffer(String(text), {
    width: 512,
    margin: 2,
    color: {
      dark: '#000000',
      light: '#ffffff'
    }
  });
}

module.exports = {
  downloadMedia,
  imageToWebp,
  addExif,
  webpToImage,
  webpToVideo,
  toAudioPtt,
  textToSpeech,
  generateQr
};
