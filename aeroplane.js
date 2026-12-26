// Aeroplane Pairing Codec: Compact SDP Trimming, LZ77 Compression, CRC32 & Base64url
// Pure JS, zero dependencies, zero external network usage.
// Turns a DataChannel RTCSessionDescription into a short, QR-friendly pairing code
// (~190-260 chars) with integrity & game-match validation.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CribbageAeroplaneCodec = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const OFFER_PREFIX = 'CRIB2O-';
  const ANSWER_PREFIX = 'CRIB2A-';
  const MAGIC_BYTE = 0xC2;
  const SETUP_LIST = ['actpass', 'active', 'passive'];

  // =========================================================================
  // CRC32 (standard IEEE 802.3 polynomial)
  // =========================================================================

  const CRC_TABLE = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    CRC_TABLE[i] = c >>> 0;
  }

  function crc32(bytes) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  // =========================================================================
  // COMPACT LZ77 BYTE COMPRESSOR / DECOMPRESSOR
  // Token format:
  //   0x00..0x7F -> literal run of (token + 1) bytes (1..128 bytes)
  //   0x80..0xFF -> back-reference match:
  //     length = ((token >> 3) & 0x0F) + 3  (3..18 bytes)
  //     distHi = (token & 0x07)
  //     distLo = next byte -> dist = (distHi << 8) | distLo + 1 (1..2048 bytes)
  // =========================================================================

  function lzCompress(input) {
    const src = input instanceof Uint8Array ? input : new Uint8Array(input);
    const n = src.length;
    if (n === 0) return new Uint8Array(0);

    const out = [];
    let litStart = 0;
    let i = 0;

    function flushLiterals(endIdx) {
      let pos = litStart;
      while (pos < endIdx) {
        const chunk = Math.min(128, endIdx - pos);
        out.push(chunk - 1);
        for (let k = 0; k < chunk; k++) out.push(src[pos + k]);
        pos += chunk;
      }
      litStart = endIdx;
    }

    while (i < n) {
      let bestLen = 0;
      let bestDist = 0;
      const maxDist = Math.min(2048, i);
      const maxLen = Math.min(18, n - i);

      if (maxLen >= 3) {
        for (let dist = 1; dist <= maxDist; dist++) {
          const ref = i - dist;
          if (src[ref] !== src[i] || src[ref + 1] !== src[i + 1] || src[ref + 2] !== src[i + 2]) {
            continue;
          }
          let len = 3;
          while (len < maxLen && src[ref + len] === src[i + len]) {
            len++;
          }
          if (len > bestLen) {
            bestLen = len;
            bestDist = dist;
            if (bestLen === maxLen) break;
          }
        }
      }

      if (bestLen >= 3) {
        if (i > litStart) flushLiterals(i);
        const d = bestDist - 1;
        const token = 0x80 | (((bestLen - 3) & 0x0F) << 3) | ((d >>> 8) & 0x07);
        out.push(token, d & 0xFF);
        i += bestLen;
        litStart = i;
      } else {
        i++;
      }
    }

    if (litStart < n) flushLiterals(n);
    return new Uint8Array(out);
  }

  function lzDecompress(input, maxOutputBytes = 16384) {
    const src = input instanceof Uint8Array ? input : new Uint8Array(input);
    const out = [];
    let i = 0;
    while (i < src.length) {
      const token = src[i++];
      if ((token & 0x80) === 0) {
        const len = (token & 0x7F) + 1;
        if (i + len > src.length) throw new Error('Truncated compressed stream.');
        if (out.length + len > maxOutputBytes) throw new Error('Compressed stream exceeds limit.');
        for (let k = 0; k < len; k++) out.push(src[i++]);
      } else {
        if (i >= src.length) throw new Error('Truncated match token.');
        const len = ((token >>> 3) & 0x0F) + 3;
        const dist = (((token & 0x07) << 8) | src[i++]) + 1;
        if (dist > out.length) throw new Error('Corrupt back-reference.');
        if (out.length + len > maxOutputBytes) throw new Error('Compressed stream exceeds limit.');
        for (let k = 0; k < len; k++) {
          out.push(out[out.length - dist]);
        }
      }
    }
    return new Uint8Array(out);
  }

  // =========================================================================
  // BASE64URL ENCODING / DECODING (Browser + Node)
  // =========================================================================

  function toBase64Url(bytes) {
    let b64;
    if (typeof Buffer !== 'undefined' && typeof window === 'undefined') {
      b64 = Buffer.from(bytes).toString('base64');
    } else {
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      b64 = btoa(bin);
    }
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function fromBase64Url(str) {
    if (!/^[A-Za-z0-9_-]+$/.test(str)) {
      throw new Error('Pairing code contains invalid characters.');
    }
    let b64 = str.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4 !== 0) b64 += '=';
    if (typeof Buffer !== 'undefined' && typeof window === 'undefined') {
      return new Uint8Array(Buffer.from(b64, 'base64'));
    }
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // =========================================================================
  // UTF-8 HELPERS
  // =========================================================================

  function utf8Encode(str) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str);
    return new Uint8Array(Buffer.from(str, 'utf8'));
  }

  function utf8Decode(bytes) {
    if (typeof TextDecoder !== 'undefined') return new TextDecoder().decode(bytes);
    return Buffer.from(bytes).toString('utf8');
  }

  // =========================================================================
  // SDP TRIMMING, EXTRACTION & RECONSTRUCTION
  // =========================================================================

  function parseFingerprintHex(hexStr) {
    const clean = hexStr.replace(/:/g, '').trim();
    if (clean.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(clean)) return null;
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }

  function formatFingerprintHex(bytes) {
    const parts = [];
    for (let i = 0; i < bytes.length; i++) {
      parts.push(bytes[i].toString(16).toUpperCase().padStart(2, '0'));
    }
    return parts.join(':');
  }

  function extractHostCandidates(sdpLines) {
    const seen = new Set();
    const parsed = [];

    for (const raw of sdpLines) {
      if (!raw.startsWith('a=candidate:')) continue;
      const body = raw.slice('a=candidate:'.length).trim();
      const parts = body.split(/\s+/);
      // foundation component protocol priority ip port typ type [tcptype X] ...
      if (parts.length < 8) continue;
      const foundation = parts[0];
      const component = parts[1];
      const proto = parts[2].toLowerCase();
      const priority = parts[3];
      const ip = parts[4];
      const port = parts[5];
      const typKeyword = parts[6];
      const candType = parts[7].toLowerCase();

      if (component !== '1' || typKeyword !== 'typ') continue;
      // Only keep local host candidates (never relay/srflx)
      if (candType !== 'host') continue;
      if (proto !== 'udp' && proto !== 'tcp') continue;

      let tcptype = '';
      if (proto === 'tcp') {
        const idx = parts.indexOf('tcptype');
        if (idx !== -1 && parts[idx + 1]) tcptype = parts[idx + 1].toLowerCase();
      }

      const dedupKey = `${proto}|${ip}|${port}|${tcptype}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      const isIPv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(ip);
      const isMdns = ip.endsWith('.local');
      const isLoopback = ip === '127.0.0.1' || ip === '::1';
      // Rank: non-loopback IPv4 UDP first, then mDNS UDP, then IPv6 UDP, then TCP/loopback
      let rank = 50;
      if (proto === 'udp' && isIPv4 && !isLoopback) rank = 1;
      else if (proto === 'udp' && isMdns) rank = 2;
      else if (proto === 'udp' && !isLoopback) rank = 3;
      else if (proto === 'udp' && isLoopback) rank = 4;
      else if (proto === 'tcp' && isIPv4 && !isLoopback) rank = 5;
      else if (proto === 'tcp' && isMdns) rank = 6;

      parsed.push({ foundation, proto, priority, ip, port, tcptype, rank });
    }

    parsed.sort((a, b) => a.rank - b.rank);
    // Keep up to 8 best local candidates so multi-NIC machines don't bloat QR density
    return parsed.slice(0, 8);
  }

  function extractStructuredSdp(sdp) {
    const lines = String(sdp || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    let ufrag = '';
    let pwd = '';
    let fpBytes = null;
    let setup = '';
    let mid = '0';
    let sctpPort = '5000';
    let mms = '';
    let hasStandardMedia = false;

    for (const line of lines) {
      if (line.startsWith('m=application ') && line.includes('UDP/DTLS/SCTP')) {
        hasStandardMedia = true;
      } else if (line.startsWith('a=ice-ufrag:')) {
        ufrag = line.slice('a=ice-ufrag:'.length).trim();
      } else if (line.startsWith('a=ice-pwd:')) {
        pwd = line.slice('a=ice-pwd:'.length).trim();
      } else if (line.startsWith('a=fingerprint:sha-256 ')) {
        fpBytes = parseFingerprintHex(line.slice('a=fingerprint:sha-256 '.length));
      } else if (line.startsWith('a=setup:')) {
        setup = line.slice('a=setup:'.length).trim();
      } else if (line.startsWith('a=mid:')) {
        mid = line.slice('a=mid:'.length).trim();
      } else if (line.startsWith('a=sctp-port:')) {
        sctpPort = line.slice('a=sctp-port:'.length).trim();
      } else if (line.startsWith('a=max-message-size:')) {
        mms = line.slice('a=max-message-size:'.length).trim();
      }
    }

    const setupIdx = SETUP_LIST.indexOf(setup);
    if (!hasStandardMedia || !ufrag || !pwd || !fpBytes || setupIdx === -1) {
      return null;
    }

    const candidates = extractHostCandidates(lines);
    return { ufrag, pwd, fpBytes, setupIdx, mid, sctpPort, mms, candidates };
  }

  function reconstructStructuredSdp({ ufrag, pwd, fpBytes, setupIdx, mid, sctpPort, mms, candidates }) {
    const setup = SETUP_LIST[setupIdx] || 'actpass';
    const lines = [
      'v=0',
      'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
      's=-',
      't=0 0',
      `a=group:BUNDLE ${mid}`,
      'a=extmap-allow-mixed',
      'a=msid-semantic: WMS',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'c=IN IP4 0.0.0.0',
      `a=ice-ufrag:${ufrag}`,
      `a=ice-pwd:${pwd}`,
      'a=ice-options:trickle',
      `a=fingerprint:sha-256 ${formatFingerprintHex(fpBytes)}`,
      `a=setup:${setup}`,
      `a=mid:${mid}`,
      `a=sctp-port:${sctpPort}`
    ];
    if (mms) lines.push(`a=max-message-size:${mms}`);
    for (const c of candidates) {
      let line = `a=candidate:${c.foundation} 1 ${c.proto} ${c.priority} ${c.ip} ${c.port} typ host`;
      if (c.proto === 'tcp' && c.tcptype) line += ` tcptype ${c.tcptype}`;
      line += ' generation 0';
      lines.push(line);
    }
    lines.push('a=end-of-candidates');
    return lines.join('\r\n') + '\r\n';
  }

  function trimRawSdp(sdp) {
    const keep = [];
    const lines = String(sdp || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    for (const l of lines) {
      if (l.startsWith('a=candidate:') && !/\btyp host\b/.test(l)) continue;
      keep.push(l);
    }
    return keep.join('\r\n') + '\r\n';
  }

  function normalizeTag(str, len, fill = '0') {
    const clean = String(str || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    return (clean + fill.repeat(len)).slice(0, len);
  }

  /**
   * Encode an RTCSessionDescription ({ type: 'offer' | 'answer', sdp }) + game metadata
   * into a compact, checksummed pairing code string.
   */
  function encodePairingCode(desc, meta = {}) {
    if (!desc || (desc.type !== 'offer' && desc.type !== 'answer') || !desc.sdp) {
      throw new Error('Cannot encode empty session description.');
    }
    const isAnswer = desc.type === 'answer';
    const roomId = normalizeTag(meta.roomId || 'AERO', 4, 'X');
    const pairId = normalizeTag(meta.pairId || '01', 2, '0');
    const structured = extractStructuredSdp(desc.sdp);

    let bodyBytes;
    let flags = isAnswer ? 0x01 : 0x00;

    if (structured) {
      flags |= (structured.setupIdx & 0x03) << 2;
      const candLines = structured.candidates.map((c) => {
        const pCode = c.proto === 'tcp' ? (c.tcptype ? `t:${c.tcptype}` : 't') : 'u';
        return `${pCode}|${c.ip}|${c.port}|${c.priority}|${c.foundation}`;
      });
      const textBlock = [
        structured.ufrag,
        structured.pwd,
        structured.mid === '0' ? '' : structured.mid,
        structured.sctpPort === '5000' ? '' : structured.sctpPort,
        structured.mms || '',
        ...candLines
      ].join('\n');

      const rawTextBytes = utf8Encode(textBlock);
      const compText = lzCompress(rawTextBytes);
      const useComp = compText.length < rawTextBytes.length;
      if (useComp) flags |= 0x10;
      const payloadText = useComp ? compText : rawTextBytes;

      // Layout: [magic(1), flags(1), roomId(4), pairId(2), fp(32), payloadText(...)]
      bodyBytes = new Uint8Array(8 + 32 + payloadText.length);
      bodyBytes[0] = MAGIC_BYTE;
      bodyBytes[1] = flags;
      for (let i = 0; i < 4; i++) bodyBytes[2 + i] = roomId.charCodeAt(i);
      for (let i = 0; i < 2; i++) bodyBytes[6 + i] = pairId.charCodeAt(i);
      bodyBytes.set(structured.fpBytes, 8);
      bodyBytes.set(payloadText, 40);
    } else {
      // Fallback: raw trimmed SDP compressed with LZ77
      flags |= 0x02; // raw mode
      const rawBytes = utf8Encode(trimRawSdp(desc.sdp));
      const compBytes = lzCompress(rawBytes);
      const useComp = compBytes.length < rawBytes.length;
      if (useComp) flags |= 0x10;
      const payload = useComp ? compBytes : rawBytes;

      bodyBytes = new Uint8Array(8 + payload.length);
      bodyBytes[0] = MAGIC_BYTE;
      bodyBytes[1] = flags;
      for (let i = 0; i < 4; i++) bodyBytes[2 + i] = roomId.charCodeAt(i);
      for (let i = 0; i < 2; i++) bodyBytes[6 + i] = pairId.charCodeAt(i);
      bodyBytes.set(payload, 8);
    }

    // Append 4-byte CRC32
    const sum = crc32(bodyBytes);
    const full = new Uint8Array(bodyBytes.length + 4);
    full.set(bodyBytes, 0);
    full[bodyBytes.length] = (sum >>> 24) & 0xFF;
    full[bodyBytes.length + 1] = (sum >>> 16) & 0xFF;
    full[bodyBytes.length + 2] = (sum >>> 8) & 0xFF;
    full[bodyBytes.length + 3] = sum & 0xFF;

    const prefix = isAnswer ? ANSWER_PREFIX : OFFER_PREFIX;
    return prefix + toBase64Url(full);
  }

  /**
   * Extract a bare CRIB2O-/CRIB2A- pairing code from either a bare code
   * or a full URL containing `#aero=<payload>`.
   */
  function extractPairingCode(rawInput) {
    let text = String(rawInput || '').replace(/\s+/g, '');
    if (!text) return '';

    const lower = text.toLowerCase();
    const marker = '#aero=';
    const idx = lower.indexOf(marker);
    if (idx !== -1) {
      text = text.slice(idx + marker.length);
      const cutIdx = text.search(/[&#]/);
      if (cutIdx !== -1) text = text.slice(0, cutIdx);
      try { text = decodeURIComponent(text); } catch (e) {}
    }

    return text.replace(/\s+/g, '');
  }

  /**
   * Decode and validate a pairing code string (bare CRIB2 code or #aero= URL form).
   * expectedOpts: { expectedType?: 'offer' | 'answer', expectedRoomId?: string, expectedPairId?: string }
   * Returns { type, sdp, roomId, pairId, candidateCount }.
   * Throws an Error with a plain, user-friendly message on any problem.
   */
  function decodePairingCode(rawInput, expectedOpts = {}) {
    const cleaned = extractPairingCode(rawInput);
    if (!cleaned) {
      throw new Error('Please paste or scan a pairing code first.');
    }

    let prefixType = null;
    let encodedPart = '';
    if (cleaned.startsWith(OFFER_PREFIX)) {
      prefixType = 'offer';
      encodedPart = cleaned.slice(OFFER_PREFIX.length);
    } else if (cleaned.startsWith(ANSWER_PREFIX)) {
      prefixType = 'answer';
      encodedPart = cleaned.slice(ANSWER_PREFIX.length);
    } else {
      throw new Error('That is not a valid Cribbage Aeroplane pairing code.');
    }

    if (expectedOpts.expectedType && prefixType !== expectedOpts.expectedType) {
      if (expectedOpts.expectedType === 'offer') {
        throw new Error('That looks like a guest answer code. Ask the host for their offer code.');
      }
      throw new Error('That looks like a host offer code. Scan or paste the guest\'s answer code instead.');
    }

    if (encodedPart.length < 16) {
      throw new Error('Pairing code looks truncated or incomplete. Please copy or scan the full code.');
    }

    let full;
    try {
      full = fromBase64Url(encodedPart);
    } catch (e) {
      throw new Error('Pairing code is damaged or incomplete. Please check and try again.');
    }

    if (full.length < 14) {
      throw new Error('Pairing code is too short or truncated. Please try again.');
    }

    // Verify CRC32
    const body = full.subarray(0, full.length - 4);
    const expectedCrc =
      ((full[full.length - 4] << 24) |
        (full[full.length - 3] << 16) |
        (full[full.length - 2] << 8) |
        full[full.length - 1]) >>> 0;
    const actualCrc = crc32(body);
    if (actualCrc !== expectedCrc) {
      throw new Error('Pairing code failed integrity check (truncated or mistyped). Please try again.');
    }

    if (body[0] !== MAGIC_BYTE) {
      throw new Error('Unrecognised pairing code format.');
    }

    const flags = body[1];
    const isAnswer = (flags & 0x01) !== 0;
    const isRaw = (flags & 0x02) !== 0;
    const setupIdx = (flags >>> 2) & 0x03;
    const isComp = (flags & 0x10) !== 0;
    const type = isAnswer ? 'answer' : 'offer';

    if (type !== prefixType) {
      throw new Error('Pairing code header mismatch.');
    }

    const roomId = String.fromCharCode(body[2], body[3], body[4], body[5]);
    const pairId = String.fromCharCode(body[6], body[7]);

    if (expectedOpts.expectedRoomId && roomId !== normalizeTag(expectedOpts.expectedRoomId, 4, 'X')) {
      throw new Error('That pairing code is from a different Cribbage game.');
    }
    if (expectedOpts.expectedPairId && pairId !== normalizeTag(expectedOpts.expectedPairId, 2, '0')) {
      throw new Error('That answer code belongs to a different pairing slot. Check you scanned the latest code.');
    }

    if (isRaw) {
      const payload = body.subarray(8);
      let sdpBytes;
      try {
        sdpBytes = isComp ? lzDecompress(payload) : payload;
      } catch (e) {
        throw new Error('Pairing code could not be decompressed (damaged or truncated).');
      }
      const sdp = utf8Decode(sdpBytes);
      if (!sdp.includes('v=0') || !sdp.includes('a=fingerprint:')) {
        throw new Error('Pairing code is missing connection details.');
      }
      const candCount = (sdp.match(/a=candidate:/g) || []).length;
      return { type, sdp, roomId, pairId, candidateCount: candCount };
    }

    if (body.length < 44) {
      throw new Error('Pairing code is incomplete.');
    }
    const fpBytes = body.subarray(8, 40);
    const payloadText = body.subarray(40);
    let textBytes;
    try {
      textBytes = isComp ? lzDecompress(payloadText) : payloadText;
    } catch (e) {
      throw new Error('Pairing code could not be decompressed (damaged or truncated).');
    }

    const lines = utf8Decode(textBytes).split('\n');
    if (lines.length < 5) {
      throw new Error('Pairing code is missing connection details.');
    }
    const ufrag = lines[0];
    const pwd = lines[1];
    const mid = lines[2] || '0';
    const sctpPort = lines[3] || '5000';
    const mms = lines[4] || '';

    if (!ufrag || !pwd) {
      throw new Error('Pairing code is missing ICE credentials.');
    }

    const candidates = [];
    for (let i = 5; i < lines.length; i++) {
      const entry = lines[i];
      if (!entry) continue;
      const parts = entry.split('|');
      if (parts.length < 5) continue;
      const pField = parts[0];
      let proto = 'udp';
      let tcptype = '';
      if (pField === 't' || pField.startsWith('t:')) {
        proto = 'tcp';
        tcptype = pField.includes(':') ? pField.split(':')[1] : '';
      }
      candidates.push({
        proto,
        tcptype,
        ip: parts[1],
        port: parts[2],
        priority: parts[3],
        foundation: parts[4]
      });
    }

    const sdp = reconstructStructuredSdp({
      ufrag,
      pwd,
      fpBytes,
      setupIdx,
      mid,
      sctpPort,
      mms,
      candidates
    });

    return { type, sdp, roomId, pairId, candidateCount: candidates.length };
  }

  return {
    OFFER_PREFIX,
    ANSWER_PREFIX,
    lzCompress,
    lzDecompress,
    toBase64Url,
    fromBase64Url,
    crc32,
    encodePairingCode,
    decodePairingCode,
    extractPairingCode
  };
});
