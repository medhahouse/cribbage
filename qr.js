// Local QR Code Rendering & Camera Scanning Helper
// Uses vendored qrcode-generator (MIT) and jsQR (Apache-2.0) — zero external requests.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./vendor/qrcode.js'),
      require('./vendor/jsQR.js')
    );
  } else {
    root.CribbageQR = factory(root.qrcode, root.jsQR);
  }
})(typeof self !== 'undefined' ? self : this, function (qrcodeLib, jsQRLib) {
  'use strict';

  function getQrcodeFn() {
    if (qrcodeLib) return qrcodeLib;
    if (typeof window !== 'undefined' && window.qrcode) return window.qrcode;
    throw new Error('QR encoder not loaded.');
  }

  function getJsQrFn() {
    if (jsQRLib) return jsQRLib;
    if (typeof window !== 'undefined' && window.jsQR) return window.jsQR;
    throw new Error('QR scanner not loaded.');
  }

  /**
   * Build a QR matrix for text, automatically picking error correction level
   * so codes stay crisp and comfortably scannable on phone screens.
   */
  function createQRMatrix(text) {
    const qrcode = getQrcodeFn();
    const payload = String(text || '');
    if (!payload) throw new Error('Empty QR payload.');

    // Use Medium error correction for compact codes (<= 290 chars), Low for longer codes
    const tryLevels = payload.length <= 290 ? ['M', 'L'] : ['L'];
    let lastErr = null;
    for (const ec of tryLevels) {
      try {
        const qr = qrcode(0, ec);
        qr.addData(payload, 'Byte');
        qr.make();
        const count = qr.getModuleCount();
        return { qr, moduleCount: count, ecLevel: ec, version: Math.round((count - 17) / 4) };
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('Payload too large for a single QR code.');
  }

  /**
   * Render a QR code crisply onto a <canvas> element with a 4-module white quiet zone.
   */
  function renderToCanvas(canvas, text, opts = {}) {
    if (!canvas) throw new Error('Target canvas missing.');
    const { qr, moduleCount, ecLevel, version } = createQRMatrix(text);
    const quiet = opts.quietModules !== undefined ? opts.quietModules : 4;
    const totalModules = moduleCount + quiet * 2;
    const targetPx = opts.sizePx || 280;
    const scale = Math.max(2, Math.floor(targetPx / totalModules));
    const pixelSize = totalModules * scale;

    canvas.width = pixelSize;
    canvas.height = pixelSize;

    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, pixelSize, pixelSize);

    ctx.fillStyle = '#000000';
    for (let r = 0; r < moduleCount; r++) {
      for (let c = 0; c < moduleCount; c++) {
        if (qr.isDark(r, c)) {
          ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
        }
      }
    }

    canvas.dataset.qrVersion = String(version);
    canvas.dataset.qrEc = ecLevel;
    canvas.dataset.qrModules = String(moduleCount);
    canvas.dataset.qrChars = String(text.length);

    return { moduleCount, ecLevel, version, pixelSize };
  }

  /**
   * Decode a QR code from an ImageData buffer using vendored jsQR.
   */
  function decodeImageData(imageData) {
    const jsQR = getJsQrFn();
    if (!imageData || !imageData.data || !imageData.width || !imageData.height) {
      return null;
    }
    let result = jsQR(imageData.data, imageData.width, imageData.height, {
      inversionAttempts: 'dontInvert'
    });
    if (!result) {
      result = jsQR(imageData.data, imageData.width, imageData.height, {
        inversionAttempts: 'attemptBoth'
      });
    }
    return result && typeof result.data === 'string' ? result.data : null;
  }

  /**
   * Extract the pairing or room payload from a scanned/pasted string.
   * Accepts bare CRIB2 codes, `#aero=<payload>` URLs, and `?room=<CODE>` URLs.
   */
  function extractPayload(rawText) {
    const compact = String(rawText || '').replace(/\s+/g, '');
    if (!compact) return '';
    const lower = compact.toLowerCase();

    const aeroIdx = lower.indexOf('#aero=');
    if (aeroIdx !== -1) {
      let payload = compact.slice(aeroIdx + '#aero='.length);
      const cut = payload.search(/[&#]/);
      if (cut !== -1) payload = payload.slice(0, cut);
      try { payload = decodeURIComponent(payload); } catch (e) {}
      return payload.replace(/\s+/g, '');
    }

    const qRoomIdx = lower.indexOf('?room=');
    const aRoomIdx = qRoomIdx === -1 ? lower.indexOf('&room=') : -1;
    const roomIdx = qRoomIdx !== -1 ? qRoomIdx : aRoomIdx;
    if (roomIdx !== -1) {
      let code = compact.slice(roomIdx + 6);
      const cut = code.search(/[&#]/);
      if (cut !== -1) code = code.slice(0, cut);
      try { code = decodeURIComponent(code); } catch (e) {}
      return code.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    }

    return compact;
  }

  /**
   * Decode a QR code directly from a <canvas> element (used by camera scanner & round-trip tests).
   * Returns the raw string encoded in the QR code.
   */
  function decodeCanvas(canvas) {
    if (!canvas || !canvas.width || !canvas.height) return null;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return decodeImageData(imgData);
  }

  /**
   * Decode a QR code from a <canvas> element and extract its normalized payload
   * (accepting both bare CRIB2 codes and URL-wrapped `#aero=` / `?room=` forms).
   */
  function decodeCanvasPayload(canvas) {
    const raw = decodeCanvas(canvas);
    return raw ? extractPayload(raw) : null;
  }

  /**
   * Start live camera QR scanning into a <video> element using getUserMedia + jsQR.
   * Returns a controller { stop() }.
   */
  function startCameraScanner({ videoEl, onScan, onError }) {
    let stopped = false;
    let stream = null;
    let rafId = null;
    let lastScanTs = 0;
    const offscreen = document.createElement('canvas');

    function stop() {
      stopped = true;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (stream) {
        try {
          stream.getTracks().forEach((t) => t.stop());
        } catch (e) {}
        stream = null;
      }
      if (videoEl) {
        try { videoEl.pause(); } catch (e) {}
        videoEl.srcObject = null;
      }
    }

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      const msg =
        typeof window !== 'undefined' && !window.isSecureContext
          ? 'Camera scanning needs HTTPS. Paste the pairing code below instead.'
          : 'Camera not available on this device. Paste the pairing code below instead.';
      if (onError) onError(msg);
      return { stop };
    }

    navigator.mediaDevices
      .getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 960 },
          height: { ideal: 960 }
        },
        audio: false
      })
      .then((mediaStream) => {
        if (stopped) {
          mediaStream.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = mediaStream;
        videoEl.setAttribute('playsinline', 'true');
        videoEl.playsInline = true;
        videoEl.muted = true;
        videoEl.srcObject = stream;
        return videoEl.play();
      })
      .then(() => {
        if (stopped) return;
        const tick = (ts) => {
          if (stopped) return;
          if (videoEl.readyState >= 2 && ts - lastScanTs >= 90) {
            lastScanTs = ts;
            const vw = videoEl.videoWidth;
            const vh = videoEl.videoHeight;
            if (vw > 0 && vh > 0) {
              const maxDim = 720;
              const scale = Math.min(1, maxDim / Math.max(vw, vh));
              const cw = Math.max(1, Math.round(vw * scale));
              const ch = Math.max(1, Math.round(vh * scale));
              if (offscreen.width !== cw || offscreen.height !== ch) {
                offscreen.width = cw;
                offscreen.height = ch;
              }
              const ctx = offscreen.getContext('2d', { willReadFrequently: true });
              ctx.drawImage(videoEl, 0, 0, cw, ch);
              const decoded = decodeCanvas(offscreen);
              if (decoded) {
                stop();
                if (onScan) onScan(extractPayload(decoded), decoded);
                return;
              }
            }
          }
          rafId = requestAnimationFrame(tick);
        };
        rafId = requestAnimationFrame(tick);
      })
      .catch((err) => {
        stop();
        let msg = 'Could not open camera. You can paste the pairing code below instead.';
        if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
          msg = 'Camera permission denied. Allow camera access or paste the pairing code below.';
        } else if (err && err.name === 'NotFoundError') {
          msg = 'No camera found on this device. Paste the pairing code below instead.';
        }
        if (onError) onError(msg);
      });

    return { stop };
  }

  return {
    createQRMatrix,
    renderToCanvas,
    decodeImageData,
    decodeCanvas,
    decodeCanvasPayload,
    extractPayload,
    startCameraScanner
  };
});
