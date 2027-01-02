'use strict';

// Idempotent patch for @whiskeysockets/baileys@6.7.24 so that 8-character
// pairing-code linking works against current WhatsApp servers.
// See: plan_solusi_permanen_pairing_whatsapp.md (Phase 4 artifact plan)
//
// Usage:
//   node scripts/patch-baileys.js          (apply, idempotent)
//   node scripts/patch-baileys.js --check  (verify only, exit 1 if missing)

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BAILEYS_PKG = path.join(ROOT, 'node_modules', '@whiskeysockets', 'baileys', 'package.json');
const LIB = path.join(ROOT, 'node_modules', '@whiskeysockets', 'baileys', 'lib');

function fail(msg) {
  console.error('❌ patch-baileys: ' + msg);
  process.exit(1);
}
function ok(msg) {
  console.log('✅ patch-baileys: ' + msg);
}

if (!fs.existsSync(BAILEYS_PKG)) {
  fail('Baileys is not installed. Run `npm install` first.');
}

const pkg = JSON.parse(fs.readFileSync(BAILEYS_PKG, 'utf8'));
if (pkg.version !== '6.7.24') {
  fail('Expected @whiskeysockets/baileys@6.7.24, found ' + pkg.version + '. ' +
       'Review and update this script before changing the Baileys version.');
}

const checkMode = process.argv.includes('--check');

const patches = [
  {
    name: 'nonce: Buffer.alloc(1) (socket.js)',
    file: path.join(LIB, 'Socket', 'socket.js'),
    from: "                            content: '0'\n",
    to: "                            content: Buffer.alloc(1)\n",
    already: "                            content: Buffer.alloc(1)\n",
  },
  {
    name: 'validateConnection: registration path when pairingCode && !registered (socket.js)',
    file: path.join(LIB, 'Socket', 'socket.js'),
    from: "        if (!creds.me) {\n",
    to: "        if (!creds.me || (!!creds.pairingCode && !creds.registered)) {\n",
    already: "        if (!creds.me || (!!creds.pairingCode && !creds.registered)) {\n",
  },
  {
    name: 'keepAlive: toleransi idle 5 menit untuk socket registrasi (socket.js)',
    file: path.join(LIB, 'Socket', 'socket.js'),
    from: "        if (diff > keepAliveIntervalMs + 5000) {\n",
    to: "        if (diff > keepAliveIntervalMs + 300000) {\n",
    already: "        if (diff > keepAliveIntervalMs + 300000) {\n",
  },
  {
    name: 'stage check on link_code_companion_reg (messages-recv.js)',
    file: path.join(LIB, 'Socket', 'messages-recv.js'),
    from: "                const linkCodeCompanionReg = getBinaryNodeChild(node, 'link_code_companion_reg');\n                const ref = toRequiredBuffer(getBinaryNodeChildBuffer(linkCodeCompanionReg, 'link_code_pairing_ref'));\n",
    to: "                const linkCodeCompanionReg = getBinaryNodeChild(node, 'link_code_companion_reg');\n                if (linkCodeCompanionReg?.attrs?.stage !== 'primary_hello')\n                    break;\n                const ref = toRequiredBuffer(getBinaryNodeChildBuffer(linkCodeCompanionReg, 'link_code_pairing_ref'));\n",
    already: "                if (linkCodeCompanionReg?.attrs?.stage !== 'primary_hello')\n",
  },
  {
    name: 'configureSuccessfulPairing: registered=true (validate-connection.js)',
    file: path.join(LIB, 'Utils', 'validate-connection.js'),
    from: "        platform: platformNode?.attrs.name\n",
    to: "        platform: platformNode?.attrs.name,\n        registered: true\n",
    already: "        platform: platformNode?.attrs.name,\n        registered: true\n",
  },
  {
    name: 'defaultQueryTimeoutMs: 5 menit (Defaults/index.js)',
    file: path.join(LIB, 'Defaults', 'index.js'),
    from: "defaultQueryTimeoutMs: 60000,\n",
    to: "defaultQueryTimeoutMs: 300000,\n",
    already: "defaultQueryTimeoutMs: 300000,\n",
  },
  {
    name: 'companion_finish: sendNode (fire-and-forget) instead of query (messages-recv.js)',
    file: path.join(LIB, 'Socket', 'messages-recv.js'),
    from: "  await query({\n",
    to: "  await sendNode({\n",
    already: "  await sendNode({\n",
  },
  // libsignal: a Bad MAC is thrown once per candidate session per decrypt
  // attempt. V8 captures a stack on every `new Error` (async stacks included),
  // and on 2026-12-02 that path produced ~30k errors per 5 minutes and blocked
  // the event loop for ~4.5 minutes per cycle. The message alone is enough to
  // diagnose, so build these errors with zero stack frames.
  {
    name: 'status stanza: send ack so server does not drop stream (messages-recv.js)',
    file: path.join(LIB, 'Socket', 'messages-recv.js'),
    from: "    // recv a message\n    ws.on('CB:message', (node) => {\n        processNode('message', node, 'processing message', handleMessage);\n    });\n",
    to: "    // PECADO PATCH (status-ack): some accounts receive contact statuses as a\n" +
        "    // top-level <status> stanza. Without an ack the server ends the stream\n" +
        "    // (stream:error ack -> 500) about 50 minutes later, on every reconnect.\n" +
        "    ws.on('CB:status', (node) => {\n" +
        "        sendMessageAck(node).catch(error => onUnexpectedError(error, 'acking status'));\n" +
        "    });\n" +
        "    // recv a message\n    ws.on('CB:message', (node) => {\n        processNode('message', node, 'processing message', handleMessage);\n    });\n",
    already: 'PECADO PATCH (status-ack)',
  },
  {
    name: 'retry request: catch unawaited retryMutex rejection (messages-recv.js)',
    file: path.join(LIB, 'Socket', 'messages-recv.js'),
    from: "                        retryMutex.mutex(async () => {\n" +
        "                            if (ws.isOpen) {\n" +
        "                                if (getBinaryNodeChild(node, 'unavailable')) {\n" +
        "                                    return;\n" +
        "                                }\n" +
        "                                const encNode = getBinaryNodeChild(node, 'enc');\n" +
        "                                await sendRetryRequest(node, !encNode);\n" +
        "                                if (retryRequestDelayMs) {\n" +
        "                                    await delay(retryRequestDelayMs);\n" +
        "                                }\n" +
        "                            }\n" +
        "                            else {\n" +
        "                                logger.debug({ node }, 'connection closed, ignoring retry req');\n" +
        "                            }\n" +
        "                        });\n",
    to: "                        retryMutex.mutex(async () => {\n" +
        "                            if (ws.isOpen) {\n" +
        "                                if (getBinaryNodeChild(node, 'unavailable')) {\n" +
        "                                    return;\n" +
        "                                }\n" +
        "                                const encNode = getBinaryNodeChild(node, 'enc');\n" +
        "                                await sendRetryRequest(node, !encNode);\n" +
        "                                if (retryRequestDelayMs) {\n" +
        "                                    await delay(retryRequestDelayMs);\n" +
        "                                }\n" +
        "                            }\n" +
        "                            else {\n" +
        "                                logger.debug({ node }, 'connection closed, ignoring retry req');\n" +
        "                            }\n" +
        "                        }).catch(error => onUnexpectedError(error, 'handling retry request'));\n",
    already: "onUnexpectedError(error, 'handling retry request')",
  },
  {
    name: 'sendRetryRequest: PDO failure must not abort retry receipt (messages-recv.js)',
    file: path.join(LIB, 'Socket', 'messages-recv.js'),
    from: "        if (retryCount === 1) {\n" +
        "            //request a resend via phone\n" +
        "            const msgId = await requestPlaceholderResend(msgKey);\n" +
        "            logger.debug(`sendRetryRequest: requested placeholder resend for message ${msgId}`);\n" +
        "        }\n",
    to: "        if (retryCount === 1) {\n" +
        "            //request a resend via phone\n" +
        "            try {\n" +
        "                const msgId = await requestPlaceholderResend(msgKey);\n" +
        "                logger.debug(`sendRetryRequest: requested placeholder resend for message ${msgId}`);\n" +
        "            }\n" +
        "            catch (error) {\n" +
        "                // PECADO PATCH (pdo-guard): failed self-JID PDO (bad-request)\n" +
        "                // must not abort the retry receipt below.\n" +
        "                logger.warn({ error: error?.message || String(error), msgId }, 'sendRetryRequest: placeholder resend request failed');\n" +
        "            }\n" +
        "        }\n",
    already: 'PECADO PATCH (pdo-guard)',
  },
  {
    name: 'RVO: log & guard unavailable view_once placeholder (messages-recv.js)',
    file: path.join(LIB, 'Socket', 'messages-recv.js'),
    from: "        if (getBinaryNodeChild(node, 'unavailable') && !encNode) {\n" +
        "            await sendMessageAck(node);\n" +
        "            const { key } = decodeMessageNode(node, authState.creds.me.id, authState.creds.me.lid || '').fullMessage;\n" +
        "            response = await requestPlaceholderResend(key);\n" +
        "            if (response === 'RESOLVED') {\n" +
        "                return;\n" +
        "            }\n" +
        "            logger.debug('received unavailable message, acked and requested resend from phone');\n" +
        "        }\n",
    to: "        if (getBinaryNodeChild(node, 'unavailable') && !encNode) {\n" +
        "            // PECADO PATCH (rvo-unavailable): surface placeholders (incl. view_once)\n" +
        "            // and keep a failed PDO request from silently dropping the stanza.\n" +
        "            const unavailableNode = getBinaryNodeChild(node, 'unavailable');\n" +
        "            console.warn(`👁️ [RVO] stanza unavailable type=${unavailableNode?.attrs?.type || '-'} id=${node.attrs.id || '-'}`);\n" +
        "            await sendMessageAck(node);\n" +
        "            const { key } = decodeMessageNode(node, authState.creds.me.id, authState.creds.me.lid || '').fullMessage;\n" +
        "            try {\n" +
        "                response = await requestPlaceholderResend(key);\n" +
        "            } catch (error) {\n" +
        "                console.warn(`⚠️ [RVO] request placeholder resend gagal: ${String(error?.message || error).replace(/\\d{8,15}/g, '****')}`);\n" +
        "            }\n" +
        "            if (response === 'RESOLVED') {\n" +
        "                return;\n" +
        "            }\n" +
        "            logger.debug('received unavailable message, acked and requested resend from phone');\n" +
        "        }\n",
    already: 'PECADO PATCH (rvo-unavailable)',
  },
  // WhatsApp only fans out view-once payloads to companions registered as an
  // Android phone. QadeerXTech Baileys (v7) reports that using the browser
  // tuple ['Chrome', 'Android', '15'] with an Android registration payload and
  // UserAgent makes view-once messages arrive directly instead of as
  // `unavailable type=view_once` placeholders. Keep upstream's generic OS
  // versions ('0.1') to avoid the 516 stream error seen with real versions.
  {
    name: 'android companion: Browsers.androidPhone preset (generics.js)',
    file: path.join(LIB, 'Utils', 'generics.js'),
    from: "    windows: browser => ['Windows', browser, '10.0.22631'],\n",
    to: "    windows: browser => ['Windows', browser, '10.0.22631'],\n" +
        "    // PECADO PATCH (android-companion-browsers): browser-first tuple for Android.\n" +
        "    androidPhone: browser => [browser, 'Android', '15'],\n",
    already: 'PECADO PATCH (android-companion-browsers)',
  },
  {
    name: 'android companion: UserAgent platform/device (validate-connection.js)',
    file: path.join(LIB, 'Utils', 'validate-connection.js'),
    from: "const getUserAgent = (config) => {\n" +
        "    return {\n" +
        "        appVersion: {\n" +
        "            primary: config.version[0],\n" +
        "            secondary: config.version[1],\n" +
        "            tertiary: config.version[2]\n" +
        "        },\n" +
        "        platform: proto.ClientPayload.UserAgent.Platform.WEB,\n" +
        "        releaseChannel: proto.ClientPayload.UserAgent.ReleaseChannel.RELEASE,\n" +
        "        osVersion: '0.1',\n" +
        "        device: 'Desktop',\n" +
        "        osBuildNumber: '0.1',\n",
    to: "const getUserAgent = (config) => {\n" +
        "    // PECADO PATCH (android-companion-ua): identify as Android phone for view-once fanout.\n" +
        "    const isAndroid = String(config.browser[1] || '').toLocaleLowerCase().includes('android');\n" +
        "    return {\n" +
        "        appVersion: {\n" +
        "            primary: config.version[0],\n" +
        "            secondary: config.version[1],\n" +
        "            tertiary: config.version[2]\n" +
        "        },\n" +
        "        platform: isAndroid\n" +
        "            ? proto.ClientPayload.UserAgent.Platform.ANDROID\n" +
        "            : proto.ClientPayload.UserAgent.Platform.WEB,\n" +
        "        releaseChannel: proto.ClientPayload.UserAgent.ReleaseChannel.RELEASE,\n" +
        "        osVersion: '0.1',\n" +
        "        device: isAndroid ? 'Android' : 'Desktop',\n" +
        "        osBuildNumber: '0.1',\n",
    already: 'PECADO PATCH (android-companion-ua)',
  },
  {
    name: 'android companion: omit webInfo payload (validate-connection.js)',
    file: path.join(LIB, 'Utils', 'validate-connection.js'),
    from: "    payload.webInfo = getWebInfo(config);\n    return payload;\n",
    to: "    // PECADO PATCH (android-companion-webinfo): Android companions do not send webInfo.\n" +
        "    if (!String(config.browser[1] || '').toLocaleLowerCase().includes('android')) {\n" +
        "        payload.webInfo = getWebInfo(config);\n" +
        "    }\n" +
        "    return payload;\n",
    already: 'PECADO PATCH (android-companion-webinfo)',
  },
  {
    name: 'android companion: DeviceProps platformType ANDROID_PHONE (validate-connection.js)',
    file: path.join(LIB, 'Utils', 'validate-connection.js'),
    from: "const getPlatformType = (platform) => {\n" +
        "    const platformType = platform.toUpperCase();\n" +
        "    return (proto.DeviceProps.PlatformType[platformType] ||\n" +
        "        proto.DeviceProps.PlatformType.DESKTOP);\n" +
        "};\n",
    to: "const getPlatformType = (platform) => {\n" +
        "    const platformType = platform.toUpperCase();\n" +
        "    // PECADO PATCH (android-companion-platform): enum has ANDROID_PHONE, not ANDROID.\n" +
        "    if (platformType === 'ANDROID') {\n" +
        "        return proto.DeviceProps.PlatformType.ANDROID_PHONE;\n" +
        "    }\n" +
        "    return (proto.DeviceProps.PlatformType[platformType] ||\n" +
        "        proto.DeviceProps.PlatformType.DESKTOP);\n" +
        "};\n",
    already: 'PECADO PATCH (android-companion-platform)',
  },
  {
    name: 'android companion: DeviceProps app version (validate-connection.js)',
    file: path.join(LIB, 'Utils', 'validate-connection.js'),
    from: "        platformType: getPlatformType(config.browser[1]),\n" +
        "        requireFullSync: config.syncFullHistory,\n",
    to: "        platformType: getPlatformType(config.browser[1]),\n" +
        "        requireFullSync: config.syncFullHistory,\n" +
        "        // PECADO PATCH (android-companion-reg): Android companion app version.\n" +
        "        version: { primary: 10, secondary: 15, tertiary: 7 },\n",
    already: 'PECADO PATCH (android-companion-reg)',
  },
  {
    name: 'android companion: pairing platform id/display (socket.js)',
    file: path.join(LIB, 'Socket', 'socket.js'),
    from: "                            content: getPlatformId(browser[1])\n" +
        "                        },\n" +
        "                        {\n" +
        "                            tag: 'companion_platform_display',\n" +
        "                            attrs: {},\n" +
        "                            content: `${browser[1]} (${browser[0]})`\n",
    to: "                            // PECADO PATCH (android-companion-pairing): Android tuple is\n" +
        "                            // ['Chrome', 'Android', '15']; resolve web client from browser[0]\n" +
        "                            // and keep display as \"Browser (OS)\" or server rejects the code.\n" +
        "                            content: getPlatformId(String(browser[1] || '').toLocaleLowerCase().includes('android') ? browser[0] : browser[1])\n" +
        "                        },\n" +
        "                        {\n" +
        "                            tag: 'companion_platform_display',\n" +
        "                            attrs: {},\n" +
        "                            content: String(browser[1] || '').toLocaleLowerCase().includes('android')\n" +
        "                                ? `${browser[0]} (${browser[1]})`\n" +
        "                                : `${browser[1]} (${browser[0]})`\n",
    already: 'PECADO PATCH (android-companion-pairing)',
  },
  {
    name: 'ws close: preserve raw close code/reason for 428 diagnostics (socket.js)',
    file: path.join(LIB, 'Socket', 'socket.js'),
    from: "    ws.on('close', () => end(new Boom('Connection Terminated', { statusCode: DisconnectReason.connectionClosed })));\n",
    to: "    // PECADO PATCH (ws-close-info): preserve the raw WebSocket close code/reason\n" +
        "    // so 428 reconnect loops are diagnosable instead of a bare message.\n" +
        "    ws.on('close', (code, reason) => end(new Boom('Connection Terminated', { statusCode: DisconnectReason.connectionClosed, data: { closeCode: code, closeReason: reason?.toString?.() || String(reason || '') } })));\n",
    already: 'PECADO PATCH (ws-close-info)',
  },
  {
    name: 'libsignal: cheap Bad MAC errors without stack capture (crypto.js)',
    file: path.join(ROOT, 'node_modules', 'libsignal', 'src', 'crypto.js'),
    from: "function verifyMAC(data, key, mac, length) {\n" +
        "    const calculatedMac = calculateMAC(key, data).slice(0, length);\n" +
        "    if (mac.length !== length || calculatedMac.length !== length) {\n" +
        "        throw new Error(\"Bad MAC length\");\n" +
        "    }\n" +
        "    if (!mac.equals(calculatedMac)) {\n" +
        "        throw new Error(\"Bad MAC\");\n" +
        "    }\n" +
        "}\n",
    to: "// PECADO PATCH (cheap-bad-mac): decrypt storms throw thousands of these\n" +
        "// per minute. Capturing an async stack for each one is the dominant CPU\n" +
        "// cost; the message is all we need, so capture zero frames.\n" +
        "function _badMacError(message) {\n" +
        "    const previousLimit = Error.stackTraceLimit;\n" +
        "    Error.stackTraceLimit = 0;\n" +
        "    try {\n" +
        "        return new Error(message);\n" +
        "    } finally {\n" +
        "        Error.stackTraceLimit = previousLimit;\n" +
        "    }\n" +
        "}\n" +
        "\n" +
        "function verifyMAC(data, key, mac, length) {\n" +
        "    const calculatedMac = calculateMAC(key, data).slice(0, length);\n" +
        "    if (mac.length !== length || calculatedMac.length !== length) {\n" +
        "        throw _badMacError(\"Bad MAC length\");\n" +
        "    }\n" +
        "    if (!mac.equals(calculatedMac)) {\n" +
        "        throw _badMacError(\"Bad MAC\");\n" +
        "    }\n" +
        "}\n",
    already: 'function _badMacError(message) {',
  },
  // A SessionRecord keeps up to 40 archived sessions. Trying every one of them
  // for a message that no longer matches is pure waste: order the open session
  // first, then the most recently used ones, and stop after 8 candidates.
  {
    name: 'libsignal: cap session candidates per decrypt (session_cipher.js)',
    file: path.join(ROOT, 'node_modules', 'libsignal', 'src', 'session_cipher.js'),
    from: "        const errs = [];\n        for (const session of sessions) {\n",
    to: "        const errs = [];\n" +
        "        // PECADO PATCH (session-cap): bound per-message work.\n" +
        "        const MAX_SESSION_CANDIDATES = 8;\n" +
        "        const ordered = sessions.slice().sort((a, b) => {\n" +
        "            const aOpen = a.indexInfo.closed === -1 ? 0 : 1;\n" +
        "            const bOpen = b.indexInfo.closed === -1 ? 0 : 1;\n" +
        "            if (aOpen !== bOpen)\n" +
        "                return aOpen - bOpen;\n" +
        "            return (b.indexInfo.used || 0) - (a.indexInfo.used || 0);\n" +
        "        });\n" +
        "        const candidates = ordered.length > MAX_SESSION_CANDIDATES\n" +
        "            ? ordered.slice(0, MAX_SESSION_CANDIDATES)\n" +
        "            : ordered;\n" +
        "        for (const session of candidates) {\n",
    already: 'const MAX_SESSION_CANDIDATES = 8;',
  },
  {
    name: 'libsignal: cap decrypt error logging and skip stacks (session_cipher.js)',
    file: path.join(ROOT, 'node_modules', 'libsignal', 'src', 'session_cipher.js'),
    from: "        console.error(\"Failed to decrypt message with any known session...\");\n" +
        "        for (const e of errs) {\n" +
        "            console.error(\"Session error:\" + e, e.stack);\n" +
        "        }\n",
    to: "        console.error(\"Failed to decrypt message with any known session...\");\n" +
        "        // PECADO PATCH (session-cap): log at most 3 attempts, never a stack.\n" +
        "        for (const e of errs.slice(0, 3)) {\n" +
        "            console.error(\"Session error:\" + e.message);\n" +
        "        }\n",
    already: 'for (const e of errs.slice(0, 3)) {',
  },
  // A cached SessionRecord can accumulate far more than the 40 sessions this
  // constant is meant to allow, because pruning only happens when a record is
  // stored. 10 is plenty for a command bot and keeps decrypt cost bounded.
  {
    name: 'libsignal: keep fewer archived sessions (session_record.js)',
    file: path.join(ROOT, 'node_modules', 'libsignal', 'src', 'session_record.js'),
    from: "const CLOSED_SESSIONS_MAX = 40;\n",
    to: "const CLOSED_SESSIONS_MAX = 10;\n",
    already: 'const CLOSED_SESSIONS_MAX = 10;',
  },
  {
    name: 'libsignal: do not dump session key material when pruning (session_record.js)',
    file: path.join(ROOT, 'node_modules', 'libsignal', 'src', 'session_record.js'),
    from: "                console.info(\"Removing old closed session:\", oldestSession);\n",
    to: "                // PECADO PATCH (quiet-prune): never print session keys.\n",
    already: '// PECADO PATCH (quiet-prune): never print session keys.',
  },
  {
    name: 'libsignal: do not dump session key material when closing (session_record.js)',
    file: path.join(ROOT, 'node_modules', 'libsignal', 'src', 'session_record.js'),
    from: "        console.info(\"Closing session:\", session);\n",
    to: "        // PECADO PATCH (quiet-close): never print session keys.\n",
    already: '// PECADO PATCH (quiet-close): never print session keys.',
  },
  {
    name: 'libsignal: do not dump session key material when opening (session_record.js)',
    file: path.join(ROOT, 'node_modules', 'libsignal', 'src', 'session_record.js'),
    from: "        console.info(\"Opening session:\", session);\n",
    to: "        // PECADO PATCH (quiet-open): never print session keys.\n",
    already: '// PECADO PATCH (quiet-open): never print session keys.',
  },
];

let applied = 0;
let skipped = 0;

for (const p of patches) {
  if (!fs.existsSync(p.file)) {
    fail('File not found: ' + p.file);
  }
  const src = fs.readFileSync(p.file, 'utf8');

  if (src.includes(p.already)) {
    skipped++;
    console.log('  ↳ ' + p.name + ' — already applied');
    continue;
  }

  if (!src.includes(p.from)) {
    fail('Pattern not found for "' + p.name + '" in ' + p.file +
         '. The installed Baileys may differ from 6.7.24; aborting.');
  }

  if (checkMode) {
    fail('Patch NOT applied: "' + p.name + '". Run without --check to apply.');
  }

  const next = src.replace(p.from, p.to);
  fs.writeFileSync(p.file, next, 'utf8');
  applied++;
  console.log('  ↳ ' + p.name + ' — applied');
}

if (checkMode) {
  ok('all ' + patches.length + ' patches verified as applied.');
} else {
  ok(applied + ' applied, ' + skipped + ' already applied (' + patches.length + ' total).');
}
