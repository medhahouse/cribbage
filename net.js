// Host-Authoritative Multiplayer Transport Layer
// Shared game session protocol over a pluggable transport interface:
//   1. PeerJS Transport (Online by 4-letter Room Code — unchanged v1 behaviour)
//   2. Manual WebRTC Transport (Aeroplane mode — native RTCPeerConnection with
//      iceServers: [], zero PeerJS, zero STUN/TURN, zero external requests)

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./engine.js'),
      require('./aeroplane.js')
    );
  } else {
    root.CribbageNet = factory(
      root.CribbageEngine,
      root.CribbageAeroplaneCodec
    );
  }
})(typeof self !== 'undefined' ? self : this, function (E, Codec) {
  'use strict';

  const PEERJS_URLS = [
    'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js',
    'https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js'
  ];
  const PEER_PREFIX = 'crib2026-room-';
  const CLIENT_TOKEN_KEY = 'cribbage_online_token_v1';

  const HOST_STATUS_TEXT = {
    live: 'Room live',
    reconnecting: 'Reconnecting the room...',
    offline: 'Room offline — check connection'
  };

  const DEFAULT_RESILIENCE_CONFIG = {
    // Guest join & mid-game reconnect retry loop: 6 attempts over ~60 seconds
    joinMaxAttempts: 6,
    joinAttemptTimeoutMs: 8000,
    joinRetryDelaysMs: [4000, 8000, 10000, 15000, 20000],
    // Host broker auto-reconnect & re-registration loop
    hostReconnectTimeoutMs: 6000,
    hostMaxRecoveryAttempts: 5,
    hostRetryDelaysMs: [1500, 3000, 5000, 8000]
  };

  function extractRoomCode(rawInput) {
    let text = String(rawInput || '').trim();
    if (!text) return '';
    const compact = text.replace(/\s+/g, '');
    const lower = compact.toLowerCase();
    const qIdx = lower.indexOf('?room=');
    const aIdx = qIdx === -1 ? lower.indexOf('&room=') : -1;
    const idx = qIdx !== -1 ? qIdx : aIdx;
    if (idx !== -1) {
      let part = compact.slice(idx + 6);
      const cut = part.search(/[&#]/);
      if (cut !== -1) part = part.slice(0, cut);
      try { part = decodeURIComponent(part); } catch (e) {}
      return part.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    }
    return compact.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  }

  let peerLoadPromise = null;

  function getClientToken() {
    try {
      let tok = sessionStorage.getItem(CLIENT_TOKEN_KEY) || localStorage.getItem(CLIENT_TOKEN_KEY);
      if (!tok) {
        tok = `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        sessionStorage.setItem(CLIENT_TOKEN_KEY, tok);
      }
      return tok;
    } catch (e) {
      return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    }
  }

  function loadScript(url, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      if (typeof document === 'undefined') {
        reject(new Error('No document'));
        return;
      }
      const script = document.createElement('script');
      script.src = url;
      script.async = true;
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          script.remove();
          reject(new Error('Timeout loading PeerJS'));
        }
      }, timeoutMs);
      script.onload = () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          if (typeof window.Peer !== 'undefined') resolve(window.Peer);
          else reject(new Error('Peer global missing'));
        }
      };
      script.onerror = () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          script.remove();
          reject(new Error('Script load failed'));
        }
      };
      document.head.appendChild(script);
    });
  }

  async function ensurePeerJS() {
    if (typeof window !== 'undefined' && typeof window.Peer !== 'undefined') {
      return window.Peer;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new Error('Online play needs an internet connection.');
    }
    if (!peerLoadPromise) {
      peerLoadPromise = (async () => {
        for (const url of PEERJS_URLS) {
          try {
            return await loadScript(url, 8000);
          } catch (e) {
            // Try fallback CDN
          }
        }
        peerLoadPromise = null;
        throw new Error('Online play needs an internet connection.');
      })();
    }
    return peerLoadPromise;
  }

  function getPeerOptions() {
    return {
      debug: 0,
      config: {
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' }
        ]
      }
    };
  }

  // =========================================================================
  // TRANSPORT CHANNEL ADAPTERS (Normalized PeerChannel interface)
  //   { id, isOpen(), send(obj), close(), onMessage(fn), onClose(fn), onError(fn) }
  // =========================================================================

  function wrapPeerJSConnection(conn) {
    const msgListeners = [];
    const closeListeners = [];
    const errListeners = [];
    const earlyMessages = [];

    conn.on('data', (msg) => {
      if (msgListeners.length === 0) {
        earlyMessages.push(msg);
      } else {
        for (const fn of msgListeners) fn(msg);
      }
    });
    conn.on('close', () => {
      for (const fn of closeListeners) fn();
    });
    conn.on('error', (err) => {
      for (const fn of errListeners) fn(err);
    });

    return {
      id: conn.peer || `peerjs-${Date.now()}`,
      transport: 'peerjs',
      isOpen: () => Boolean(conn && conn.open),
      send: (obj) => {
        if (conn && conn.open) conn.send(obj);
      },
      close: () => {
        try { conn.close(); } catch (e) {}
      },
      onMessage: (fn) => {
        msgListeners.push(fn);
        while (earlyMessages.length > 0) {
          fn(earlyMessages.shift());
        }
      },
      onClose: (fn) => closeListeners.push(fn),
      onError: (fn) => errListeners.push(fn)
    };
  }

  function wrapManualDataChannel(pc, dc, channelId) {
    const msgListeners = [];
    const closeListeners = [];
    const errListeners = [];
    const earlyMessages = [];
    let closedEmitted = false;

    let disconnectGraceTimer = null;
    function fireClose() {
      if (closedEmitted) return;
      closedEmitted = true;
      if (disconnectGraceTimer) {
        clearTimeout(disconnectGraceTimer);
        disconnectGraceTimer = null;
      }
      for (const fn of closeListeners) fn();
    }

    dc.onmessage = (ev) => {
      try {
        const msg = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data;
        if (msgListeners.length === 0) {
          earlyMessages.push(msg);
        } else {
          for (const fn of msgListeners) fn(msg);
        }
      } catch (e) {
        // Ignore malformed packets
      }
    };
    dc.onclose = () => fireClose();
    dc.onerror = (err) => {
      for (const fn of errListeners) fn(err);
      fireClose();
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        fireClose();
      } else if (pc.connectionState === 'disconnected') {
        if (!disconnectGraceTimer) {
          disconnectGraceTimer = setTimeout(() => {
            if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed' || pc.connectionState === 'closed') {
              fireClose();
            }
          }, 1800);
        }
      } else if (pc.connectionState === 'connected' && disconnectGraceTimer) {
        clearTimeout(disconnectGraceTimer);
        disconnectGraceTimer = null;
      }
    };
    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') {
        fireClose();
      } else if (pc.iceConnectionState === 'disconnected') {
        if (!disconnectGraceTimer) {
          disconnectGraceTimer = setTimeout(() => {
            if (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') {
              fireClose();
            }
          }, 1800);
        }
      } else if ((pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') && disconnectGraceTimer) {
        clearTimeout(disconnectGraceTimer);
        disconnectGraceTimer = null;
      }
    };

    return {
      id: channelId,
      transport: 'manual',
      pc,
      dc,
      isOpen: () => Boolean(dc && dc.readyState === 'open'),
      send: (obj) => {
        if (dc && dc.readyState === 'open') {
          dc.send(JSON.stringify(obj));
        }
      },
      close: () => {
        try { dc.close(); } catch (e) {}
        try { pc.close(); } catch (e) {}
        fireClose();
      },
      onMessage: (fn) => {
        msgListeners.push(fn);
        while (earlyMessages.length > 0) {
          fn(earlyMessages.shift());
        }
      },
      onClose: (fn) => closeListeners.push(fn),
      onError: (fn) => errListeners.push(fn)
    };
  }

  function waitForIceGathering(pc, timeoutMs = 4000) {
    return new Promise((resolve) => {
      if (pc.iceGatheringState === 'complete') {
        resolve();
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onState);
        pc.removeEventListener('icecandidate', onCand);
        resolve();
      };
      const onState = () => {
        if (pc.iceGatheringState === 'complete') done();
      };
      const onCand = (ev) => {
        if (ev.candidate === null) done();
      };
      const timer = setTimeout(done, timeoutMs);
      pc.addEventListener('icegatheringstatechange', onState);
      pc.addEventListener('icecandidate', onCand);
    });
  }

  // =========================================================================
  // TRANSPORT 1: PEERJS TRANSPORT (Online by Room Code — resilient v2.1)
  // =========================================================================

  function createPeerJSTransport() {
    let peer = null;
    let retiredPeers = []; // Previous host peers with broker closed while P2P DataConnections stay open
    let config = cloneConfig(DEFAULT_RESILIENCE_CONFIG);

    // Host resilience state
    let hostActive = false;
    let hostCode = '';
    let hostPeerId = '';
    let hostOnIncoming = null;
    let hostOnRuntimeError = null;
    let hostOnStatus = null;
    let hostStatus = { state: null, text: '' };
    let hostRecovering = false;
    let hostRecoveryGen = 0;
    let hostRecoveryTimer = null;
    let hostListenersBound = false;

    function cloneConfig(src) {
      return {
        joinMaxAttempts: src.joinMaxAttempts,
        joinAttemptTimeoutMs: src.joinAttemptTimeoutMs,
        joinRetryDelaysMs: Array.isArray(src.joinRetryDelaysMs) ? src.joinRetryDelaysMs.slice() : DEFAULT_RESILIENCE_CONFIG.joinRetryDelaysMs.slice(),
        hostReconnectTimeoutMs: src.hostReconnectTimeoutMs,
        hostMaxRecoveryAttempts: src.hostMaxRecoveryAttempts,
        hostRetryDelaysMs: Array.isArray(src.hostRetryDelaysMs) ? src.hostRetryDelaysMs.slice() : DEFAULT_RESILIENCE_CONFIG.hostRetryDelaysMs.slice()
      };
    }

    function getConfig() {
      return cloneConfig(config);
    }

    function setConfig(overrides) {
      if (!overrides) {
        config = cloneConfig(DEFAULT_RESILIENCE_CONFIG);
      } else {
        config = cloneConfig(Object.assign({}, config, overrides));
      }
      return getConfig();
    }

    function setHostStatus(state) {
      const text = state ? (HOST_STATUS_TEXT[state] || '') : '';
      hostStatus = { state, text };
      if (hostOnStatus && state) {
        hostOnStatus({ state, text, roomCode: hostCode });
      }
    }

    function removePeerListener(p, evt, fn) {
      if (!p) return;
      try {
        if (typeof p.off === 'function') p.off(evt, fn);
        else if (typeof p.removeListener === 'function') p.removeListener(evt, fn);
      } catch (e) {}
    }

    function retirePeer(p) {
      if (!p) return;
      try {
        // Disconnect signaling socket ONLY; leave active P2P DataConnections intact
        if (!p.destroyed && !p.disconnected) p.disconnect();
      } catch (e) {}
      if (!retiredPeers.includes(p)) {
        retiredPeers.push(p);
      }
    }

    function isPeerSocketUnhealthy(p) {
      if (!p || p.disconnected || p.destroyed) return true;
      try {
        const ws = p.socket && p.socket._socket;
        if (ws && typeof ws.readyState === 'number' && ws.readyState !== 1) return true;
      } catch (e) {}
      return false;
    }

    function onWindowOnline() {
      if (!hostActive) return;
      if (isPeerSocketUnhealthy(peer) || hostStatus.state === 'offline') {
        startHostRecovery('network-online');
      }
    }

    function onVisibilityChange() {
      if (!hostActive) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        if (isPeerSocketUnhealthy(peer) || hostStatus.state === 'offline') {
          startHostRecovery('visibility-resume');
        }
      }
    }

    function bindHostWindowListeners() {
      if (hostListenersBound || typeof window === 'undefined') return;
      hostListenersBound = true;
      window.addEventListener('online', onWindowOnline);
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibilityChange);
      }
    }

    function unbindHostWindowListeners() {
      if (!hostListenersBound || typeof window === 'undefined') return;
      hostListenersBound = false;
      window.removeEventListener('online', onWindowOnline);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    }

    function sleepHostRecovery(ms, isCancelled) {
      return new Promise((resolve) => {
        if (isCancelled() || ms <= 0) {
          resolve(!isCancelled());
          return;
        }
        hostRecoveryTimer = setTimeout(() => {
          hostRecoveryTimer = null;
          resolve(!isCancelled());
        }, ms);
      });
    }

    function cancelGuestConnect() {
      if (!hostActive && peer) {
        try { peer.destroy(); } catch (e) {}
        peer = null;
      }
    }

    function destroy() {
      hostActive = false;
      hostRecovering = false;
      hostRecoveryGen++;
      if (hostRecoveryTimer) {
        clearTimeout(hostRecoveryTimer);
        hostRecoveryTimer = null;
      }
      unbindHostWindowListeners();
      hostCode = '';
      hostPeerId = '';
      hostOnIncoming = null;
      hostOnRuntimeError = null;
      hostOnStatus = null;
      hostStatus = { state: null, text: '' };

      if (peer) {
        try { peer.destroy(); } catch (e) {}
        peer = null;
      }
      for (const rp of retiredPeers) {
        try { rp.destroy(); } catch (e) {}
      }
      retiredPeers = [];
    }

    function attachHostLifecycleEvents(p) {
      p.on('disconnected', () => {
        if (!hostActive || p !== peer) return;
        startHostRecovery('peer-disconnected');
      });

      p.on('close', () => {
        if (!hostActive || p !== peer) return;
        startHostRecovery('peer-closed');
      });

      p.on('error', (err) => {
        if (!hostActive || p !== peer) return;
        if (hostRecovering) return;
        const errType = err && err.type;
        if (
          errType === 'disconnected' ||
          errType === 'network' ||
          errType === 'server-error' ||
          errType === 'socket-error' ||
          errType === 'socket-closed' ||
          errType === 'unavailable-id' ||
          p.disconnected ||
          p.destroyed
        ) {
          startHostRecovery(`peer-error:${errType || 'unknown'}`);
        } else if (hostOnRuntimeError) {
          hostOnRuntimeError(`Network notice: ${errType || err.message}`);
        }
      });
    }

    function attemptPeerReconnect(p, timeoutMs, isCancelled) {
      return new Promise((resolve) => {
        if (!p || p.destroyed || isCancelled()) {
          resolve({ ok: false });
          return;
        }
        if (!p.disconnected) {
          resolve({ ok: true });
          return;
        }
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          resolve({ ok: false });
          return;
        }

        let settled = false;
        const finish = (ok) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          removePeerListener(p, 'open', onOpen);
          removePeerListener(p, 'error', onErr);
          removePeerListener(p, 'close', onClose);
          resolve({ ok: Boolean(ok) && !isCancelled() });
        };

        const onOpen = () => finish(true);
        const onErr = () => finish(false);
        const onClose = () => finish(false);

        p.on('open', onOpen);
        p.on('error', onErr);
        p.on('close', onClose);

        const timer = setTimeout(() => finish(false), timeoutMs);

        try {
          p.reconnect();
        } catch (e) {
          finish(false);
        }
      });
    }

    async function openFreshHostPeer(timeoutMs, isCancelled) {
      if (isCancelled()) return { ok: false };
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return { ok: false };
      }

      let PeerCtor;
      try {
        PeerCtor = await ensurePeerJS();
      } catch (e) {
        return { ok: false };
      }
      if (isCancelled()) return { ok: false };

      // Retire previous host peer WITHOUT destroying its live P2P DataConnections
      const oldPeer = peer;
      peer = null;
      retirePeer(oldPeer);

      return new Promise((resolve) => {
        let settled = false;
        let np;
        try {
          np = new PeerCtor(hostPeerId, getPeerOptions());
        } catch (e) {
          resolve({ ok: false });
          return;
        }

        const finish = (ok) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (ok && !isCancelled()) {
            peer = np;
            attachHostLifecycleEvents(np);
            resolve({ ok: true });
          } else {
            try { np.destroy(); } catch (e) {}
            resolve({ ok: false });
          }
        };

        const timer = setTimeout(() => finish(false), timeoutMs);

        np.on('connection', (conn) => {
          if (!hostActive || !hostOnIncoming) return;
          hostOnIncoming(wrapPeerJSConnection(conn));
        });

        np.on('open', () => {
          if (!settled) finish(true);
        });

        np.on('error', () => {
          if (!settled) finish(false);
        });

        np.on('close', () => {
          if (!settled) finish(false);
        });
      });
    }

    function startHostRecovery() {
      if (!hostActive || hostRecovering) return;
      hostRecovering = true;
      const gen = ++hostRecoveryGen;
      const isCancelled = () => !hostActive || gen !== hostRecoveryGen;

      setHostStatus('reconnecting');

      (async () => {
        // Brief settle pause so PeerJS socket teardown finishes cleanly and UI paints status
        const settleOk = await sleepHostRecovery(Math.min(150, config.hostReconnectTimeoutMs), isCancelled);
        if (!settleOk) return;

        const maxAttempts = Math.max(1, config.hostMaxRecoveryAttempts || 5);
        const timeoutMs = Math.max(300, config.hostReconnectTimeoutMs || 6000);
        const delays = config.hostRetryDelaysMs || DEFAULT_RESILIENCE_CONFIG.hostRetryDelaysMs;
        let attemptsUsed = 0;

        // Step 1: If peer is disconnected (not destroyed), try peer.reconnect() first
        if (peer && !peer.destroyed) {
          if (!peer.disconnected) {
            hostRecovering = false;
            setHostStatus('live');
            return;
          }
          attemptsUsed++;
          const recRes = await attemptPeerReconnect(peer, timeoutMs, isCancelled);
          if (isCancelled()) return;
          if (recRes.ok) {
            hostRecovering = false;
            setHostStatus('live');
            return;
          }
        }

        // Step 2: Reconnect failed or peer was destroyed -> re-register fresh peer with SAME room code
        while (attemptsUsed < maxAttempts) {
          if (attemptsUsed > 0) {
            const delayMs = delays[Math.min(attemptsUsed - 1, delays.length - 1)] || 1500;
            const woke = await sleepHostRecovery(delayMs, isCancelled);
            if (!woke) return;
          }
          attemptsUsed++;
          const freshRes = await openFreshHostPeer(timeoutMs, isCancelled);
          if (isCancelled()) return;
          if (freshRes.ok) {
            hostRecovering = false;
            setHostStatus('live');
            return;
          }
        }

        if (!isCancelled()) {
          hostRecovering = false;
          setHostStatus('offline');
        }
      })();
    }

    async function openHost(code, onIncomingChannel, onRuntimeError, onHostStatus) {
      destroy();
      let PeerCtor;
      try {
        PeerCtor = await ensurePeerJS();
      } catch (e) {
        return { ok: false, error: 'Online play needs an internet connection.' };
      }

      const targetHostPeerId = `${PEER_PREFIX}${code}`;
      hostCode = code;
      hostPeerId = targetHostPeerId;
      hostOnIncoming = onIncomingChannel;
      hostOnRuntimeError = onRuntimeError;
      hostOnStatus = onHostStatus;

      return new Promise((resolve) => {
        let settled = false;
        const p = new PeerCtor(targetHostPeerId, getPeerOptions());
        peer = p;

        const openTimeout = setTimeout(() => {
          if (!settled) {
            settled = true;
            destroy();
            resolve({ ok: false, error: 'Online play needs an internet connection.' });
          }
        }, 12000);

        p.on('open', () => {
          if (settled) return;
          settled = true;
          clearTimeout(openTimeout);
          hostActive = true;
          bindHostWindowListeners();
          attachHostLifecycleEvents(p);
          setHostStatus('live');
          resolve({ ok: true, hostPeerId: targetHostPeerId });
        });

        p.on('connection', (conn) => {
          if (!hostActive || !hostOnIncoming) return;
          hostOnIncoming(wrapPeerJSConnection(conn));
        });

        p.on('error', (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(openTimeout);
            const msg =
              err && err.type === 'unavailable-id'
                ? 'Room code already in use. Please try creating a new room.'
                : 'Online play needs an internet connection.';
            destroy();
            resolve({ ok: false, error: msg });
          }
        });
      });
    }

    async function connectGuestOnce(code, timeoutMs, onRuntimeError) {
      let PeerCtor;
      try {
        PeerCtor = await ensurePeerJS();
      } catch (e) {
        return { ok: false, retryable: false, reason: 'offline', error: 'Online play needs an internet connection.' };
      }

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return { ok: false, retryable: false, reason: 'offline', error: 'Online play needs an internet connection.' };
      }

      cancelGuestConnect();

      const targetPeerId = `${PEER_PREFIX}${code}`;

      return new Promise((resolve) => {
        let settled = false;
        let p;
        try {
          p = new PeerCtor(undefined, getPeerOptions());
        } catch (e) {
          resolve({ ok: false, retryable: true, reason: 'peer-error', error: 'Online play needs an internet connection.' });
          return;
        }
        peer = p;

        const finish = (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (!res.ok) {
            if (peer === p) peer = null;
            try { p.destroy(); } catch (e) {}
          }
          resolve(res);
        };

        const timer = setTimeout(() => {
          finish({
            ok: false,
            retryable: true,
            reason: 'timeout',
            error: `Could not reach room ${code}.`
          });
        }, timeoutMs);

        p.on('open', () => {
          if (settled) return;
          const conn = p.connect(targetPeerId, { reliable: true });
          const ch = wrapPeerJSConnection(conn);

          conn.on('open', () => {
            finish({ ok: true, channel: ch });
          });

          conn.on('close', () => {
            if (!settled) {
              finish({
                ok: false,
                retryable: true,
                reason: 'conn-closed',
                error: `Could not connect to room ${code}.`
              });
            }
          });

          conn.on('error', (err) => {
            if (!settled) {
              finish({
                ok: false,
                retryable: true,
                reason: (err && err.type) || 'conn-error',
                error: `Could not connect to room ${code}.`
              });
            } else if (onRuntimeError) {
              onRuntimeError('Connection interrupted.');
            }
          });
        });

        p.on('error', (err) => {
          const errType = err && err.type;
          if (!settled) {
            if (errType === 'peer-unavailable') {
              finish({
                ok: false,
                retryable: true,
                reason: 'peer-unavailable',
                error: `Room ${code} was not found.`
              });
            } else if (typeof navigator !== 'undefined' && navigator.onLine === false) {
              finish({
                ok: false,
                retryable: false,
                reason: 'offline',
                error: 'Online play needs an internet connection.'
              });
            } else {
              finish({
                ok: false,
                retryable: true,
                reason: errType || 'peer-error',
                error: 'Online play needs an internet connection.'
              });
            }
          } else if (onRuntimeError) {
            onRuntimeError('Online connection dropped.');
          }
        });
      });
    }

    async function connectGuest(code, onRuntimeError) {
      return connectGuestOnce(code, config.joinAttemptTimeoutMs || 8000, onRuntimeError);
    }

    return {
      name: 'peerjs',
      openHost,
      connectGuest,
      connectGuestOnce,
      cancelGuestConnect,
      getPeer: () => peer,
      getHostStatus: () => ({ state: hostStatus.state, text: hostStatus.text }),
      getConfig,
      setConfig,
      triggerHostRecovery: () => startHostRecovery('manual'),
      destroy
    };
  }

  // =========================================================================
  // TRANSPORT 2: MANUAL WEBRTC TRANSPORT (Aeroplane mode — iceServers: [])
  // =========================================================================

  function createManualWebRTCTransport() {
    let pairSeq = 0;
    let pendingHost = null; // { pairId, pc, dc, roomCode, seatHint }
    let pendingGuest = null; // { pc, roomId, pairId }

    function nextPairId() {
      pairSeq = (pairSeq % 99) + 1;
      return String(pairSeq).padStart(2, '0');
    }

    function cancelPendingHost() {
      if (pendingHost) {
        try { pendingHost.dc.close(); } catch (e) {}
        try { pendingHost.pc.close(); } catch (e) {}
        pendingHost = null;
      }
    }

    function cancelPendingGuest() {
      if (pendingGuest) {
        try { pendingGuest.pc.close(); } catch (e) {}
        pendingGuest = null;
      }
    }

    function destroy() {
      cancelPendingHost();
      cancelPendingGuest();
    }

    function assertWebRTCAvailable() {
      if (typeof RTCPeerConnection === 'undefined') {
        throw new Error('This browser does not support local WebRTC pairing.');
      }
    }

    async function createHostOffer(roomCode, seatHint = null) {
      assertWebRTCAvailable();
      cancelPendingHost();

      // Strictly empty iceServers: local host candidates ONLY, zero STUN/TURN/external requests
      const pc = new RTCPeerConnection({ iceServers: [] });
      const dc = pc.createDataChannel('cribbage', { ordered: true });
      const pairId = nextPairId();

      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await waitForIceGathering(pc, 4000);

        const localDesc = pc.localDescription;
        if (!localDesc || !localDesc.sdp) {
          throw new Error('Could not build local pairing code.');
        }

        const offerCode = Codec.encodePairingCode(localDesc, { roomId: roomCode, pairId });
        const decodedPreview = Codec.decodePairingCode(offerCode, { expectedType: 'offer' });

        pendingHost = { pairId, pc, dc, roomCode, seatHint };
        return {
          ok: true,
          pairId,
          offerCode,
          roomId: roomCode,
          seatHint,
          candidateCount: decodedPreview.candidateCount
        };
      } catch (err) {
        try { dc.close(); } catch (e) {}
        try { pc.close(); } catch (e) {}
        return { ok: false, error: err.message || 'Could not create pairing offer.' };
      }
    }

    async function applyGuestAnswer(answerCode) {
      if (!pendingHost) {
        return { ok: false, error: 'No active offer waiting for an answer. Generate a new offer first.' };
      }

      let decoded;
      try {
        decoded = Codec.decodePairingCode(answerCode, {
          expectedType: 'answer',
          expectedRoomId: pendingHost.roomCode,
          expectedPairId: pendingHost.pairId
        });
      } catch (err) {
        // Keep pendingHost alive so the user can retry scanning/pasting!
        return { ok: false, error: err.message };
      }

      const { pc, dc, pairId, seatHint } = pendingHost;
      try {
        await pc.setRemoteDescription({ type: 'answer', sdp: decoded.sdp });
      } catch (err) {
        return {
          ok: false,
          error: 'Could not apply guest answer code. Check you copied the full code and try again.'
        };
      }

      // Wait for data channel to open (bounded timeout so we never hang silently)
      return new Promise((resolve) => {
        if (dc.readyState === 'open') {
          pendingHost = null;
          const ch = wrapManualDataChannel(pc, dc, `aero-guest-${pairId}-${Date.now()}`);
          resolve({ ok: true, channel: ch, seatHint });
          return;
        }

        let settled = false;
        const finish = (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          dc.removeEventListener('open', onOpen);
          pc.removeEventListener('iceconnectionstatechange', onIce);
          pc.removeEventListener('connectionstatechange', onConn);
          resolve(result);
        };

        const onOpen = () => {
          pendingHost = null;
          const ch = wrapManualDataChannel(pc, dc, `aero-guest-${pairId}-${Date.now()}`);
          finish({ ok: true, channel: ch, seatHint });
        };

        const onIce = () => {
          if (pc.iceConnectionState === 'failed') {
            cancelPendingHost();
            finish({
              ok: false,
              error: 'Local connection failed. Make sure both phones are on the same Personal Hotspot and try a fresh code.'
            });
          }
        };

        const onConn = () => {
          if (pc.connectionState === 'failed') {
            cancelPendingHost();
            finish({
              ok: false,
              error: 'Local connection failed. Make sure both phones are on the same Personal Hotspot and try a fresh code.'
            });
          }
        };

        const timer = setTimeout(() => {
          cancelPendingHost();
          finish({
            ok: false,
            error: 'Timed out waiting for local connection. Check both devices share the same hotspot and try again.'
          });
        }, 12000);

        dc.addEventListener('open', onOpen);
        pc.addEventListener('iceconnectionstatechange', onIce);
        pc.addEventListener('connectionstatechange', onConn);
      });
    }

    async function acceptHostOffer(offerCode, onChannelOpen, onFail) {
      assertWebRTCAvailable();

      let decoded;
      try {
        decoded = Codec.decodePairingCode(offerCode, { expectedType: 'offer' });
      } catch (err) {
        return { ok: false, error: err.message };
      }

      cancelPendingGuest();

      // Strictly empty iceServers: local host candidates ONLY, zero STUN/TURN/external requests
      const pc = new RTCPeerConnection({ iceServers: [] });
      let opened = false;

      pc.ondatachannel = (ev) => {
        const dc = ev.channel;
        const attach = () => {
          if (opened) return;
          opened = true;
          pendingGuest = null;
          const ch = wrapManualDataChannel(pc, dc, `aero-host-${decoded.roomId}-${decoded.pairId}`);
          if (onChannelOpen) onChannelOpen(ch, decoded.roomId);
        };
        if (dc.readyState === 'open') {
          attach();
        } else {
          dc.addEventListener('open', attach, { once: true });
        }
      };

      pc.oniceconnectionstatechange = () => {
        if (!opened && pc.iceConnectionState === 'failed') {
          cancelPendingGuest();
          if (onFail) {
            onFail('Local connection failed. Check both devices are on the same Personal Hotspot and retry.');
          }
        }
      };

      try {
        await pc.setRemoteDescription({ type: 'offer', sdp: decoded.sdp });
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await waitForIceGathering(pc, 4000);

        const localDesc = pc.localDescription;
        if (!localDesc || !localDesc.sdp) {
          throw new Error('Could not build guest answer code.');
        }

        const answerCode = Codec.encodePairingCode(localDesc, {
          roomId: decoded.roomId,
          pairId: decoded.pairId
        });
        const preview = Codec.decodePairingCode(answerCode, { expectedType: 'answer' });

        pendingGuest = { pc, roomId: decoded.roomId, pairId: decoded.pairId };
        return {
          ok: true,
          answerCode,
          roomId: decoded.roomId,
          pairId: decoded.pairId,
          candidateCount: preview.candidateCount
        };
      } catch (err) {
        try { pc.close(); } catch (e) {}
        return {
          ok: false,
          error: 'Could not accept host offer code. Make sure the full code was scanned or pasted and try again.'
        };
      }
    }

    return {
      name: 'manual',
      createHostOffer,
      applyGuestAnswer,
      acceptHostOffer,
      cancelPendingHost,
      cancelPendingGuest,
      hasPendingHost: () => Boolean(pendingHost),
      getPendingHostInfo: () => (pendingHost ? { pairId: pendingHost.pairId, seatHint: pendingHost.seatHint } : null),
      destroy
    };
  }

  // =========================================================================
  // UNIFIED HOST-AUTHORITATIVE SESSION MANAGER
  // Runs identical game protocol over either PeerJS or Manual WebRTC transport.
  // =========================================================================

  function createOnlineManager(callbacks) {
    // callbacks: { onLobbyUpdate, onStateUpdate, onActionReceived, onStatusChange, onError, onGuestPaired, onHostRoomStatus, onJoinProgress }
    const peerTransport = createPeerJSTransport();
    const manualTransport = createManualWebRTCTransport();

    let activeTransport = null; // 'peerjs' | 'manual'
    let role = null; // 'host' | 'client'
    let roomCode = '';
    let localSeatIndex = 0;
    let clientToken = getClientToken();

    // Host state
    let lobby = null;
    let hostChannels = new Map(); // seatIndex -> PeerChannel
    let latestHostGameState = null;

    // Client state
    let hostChannel = null;
    let joinAttemptGen = 0;
    let joinRetrySleepTimer = null;
    let lastJoinCode = '';
    let lastJoinName = '';
    let clientAutoReconnecting = false;

    function emitStatus(msg, connected = true) {
      if (callbacks.onStatusChange) {
        callbacks.onStatusChange({ message: msg, connected, role, roomCode, transport: activeTransport });
      }
    }

    function emitError(msg) {
      if (callbacks.onError) callbacks.onError(msg);
    }

    function emitHostRoomStatus(status) {
      if (callbacks.onHostRoomStatus) {
        callbacks.onHostRoomStatus(status);
      }
    }

    function cancelJoin() {
      joinAttemptGen++;
      if (joinRetrySleepTimer) {
        clearTimeout(joinRetrySleepTimer);
        joinRetrySleepTimer = null;
      }
      clientAutoReconnecting = false;
      peerTransport.cancelGuestConnect();
    }

    function cleanup() {
      cancelJoin();
      if (hostChannel) {
        const ch = hostChannel;
        hostChannel = null;
        try { ch.close(); } catch (e) {}
      }
      for (const ch of hostChannels.values()) {
        try { ch.close(); } catch (e) {}
      }
      hostChannels.clear();
      peerTransport.destroy();
      manualTransport.destroy();
      activeTransport = null;
      role = null;
      roomCode = '';
      lastJoinCode = '';
      lastJoinName = '';
      lobby = null;
      latestHostGameState = null;
      emitHostRoomStatus({ state: null, text: '' });
    }

    function cloneLobby() {
      return lobby ? JSON.parse(JSON.stringify(lobby)) : null;
    }

    function initHostLobby(code, config, transportName, hostPeerId) {
      const maxPlayers = config.partners ? 4 : (config.playerCount || 2);
      const seats = [];
      for (let i = 0; i < maxPlayers; i++) {
        const teamIdx = config.partners ? (i % 2) : i;
        seats.push({
          index: i,
          name: i === 0 ? (config.hostName || 'Host') : '',
          color: (config.colors && config.colors[i]) || E.DEFAULT_PEG_COLORS[teamIdx % E.DEFAULT_PEG_COLORS.length],
          token: i === 0 ? clientToken : null,
          peerId: i === 0 ? hostPeerId : null,
          connected: i === 0,
          isAI: false
        });
      }

      role = 'host';
      activeTransport = transportName;
      roomCode = code;
      localSeatIndex = 0;

      lobby = {
        roomCode: code,
        transport: transportName,
        maxPlayers,
        partners: Boolean(config.partners),
        scoringStyle: config.scoringStyle || 'auto',
        targetScore: config.targetScore || 121,
        doubleSkunk: Boolean(config.doubleSkunk),
        aiDifficulty: config.aiDifficulty || 'club',
        started: false,
        seats
      };
    }

    // -----------------------------------------------------------------------
    // SHARED HOST CHANNEL PROTOCOL (Identical for PeerJS and Manual WebRTC)
    // -----------------------------------------------------------------------
    function findSeatByChannel(ch) {
      for (const [seatIdx, c] of hostChannels.entries()) {
        if (c === ch) return seatIdx;
      }
      return -1;
    }

    function handleIncomingChannel(ch, preferredSeatIndex = null) {
      ch.onMessage((msg) => {
        if (!msg || typeof msg !== 'object') return;

        if (msg.type === 'hello') {
          if (!lobby) return;
          const { name, token } = msg;
          let assignedSeat = null;

          // 0. If host explicitly re-paired a specific seat in Aeroplane mode
          if (
            preferredSeatIndex !== null &&
            preferredSeatIndex > 0 &&
            lobby.seats[preferredSeatIndex] &&
            !lobby.seats[preferredSeatIndex].connected &&
            !lobby.seats[preferredSeatIndex].isAI
          ) {
            assignedSeat = lobby.seats[preferredSeatIndex];
          }
          // 1. Reconnect existing seat by token
          if (!assignedSeat && token) {
            assignedSeat = lobby.seats.find(s => s.token === token && s.index > 0);
          }
          // 2. Reconnect disconnected seat by matching name during active game
          if (!assignedSeat && lobby.started && name) {
            assignedSeat = lobby.seats.find(
              s => s.index > 0 && !s.connected && !s.isAI && s.name.toLowerCase() === name.trim().toLowerCase()
            );
          }
          // 3. If game already started and a human seat is disconnected, allow rejoining it
          if (!assignedSeat && lobby.started) {
            assignedSeat = lobby.seats.find(s => s.index > 0 && !s.connected && !s.isAI);
          }
          // 4. If still in lobby, assign next open seat
          if (!assignedSeat && !lobby.started) {
            assignedSeat = lobby.seats.find(s => s.index > 0 && !s.token && !s.isAI);
          }

          if (!assignedSeat) {
            ch.send({ type: 'error', message: 'Room is full or game already in progress.' });
            setTimeout(() => ch.close(), 300);
            return;
          }

          // Replace any stale channel on that seat cleanly
          const prevCh = hostChannels.get(assignedSeat.index);
          if (prevCh && prevCh !== ch) {
            hostChannels.delete(assignedSeat.index);
            try { prevCh.close(); } catch (e) {}
          }

          assignedSeat.token = token || ch.id;
          assignedSeat.peerId = ch.id;
          assignedSeat.connected = true;
          if (!lobby.started || !assignedSeat.name) {
            assignedSeat.name = (name && name.trim()) || `Player ${assignedSeat.index + 1}`;
          }

          hostChannels.set(assignedSeat.index, ch);

          if (latestHostGameState && latestHostGameState.players[assignedSeat.index]) {
            latestHostGameState.players[assignedSeat.index].connected = true;
            latestHostGameState.players[assignedSeat.index].isAI = false;
            latestHostGameState.players[assignedSeat.index].peerId = ch.id;
          }

          ch.send({
            type: 'welcome',
            seatIndex: assignedSeat.index,
            roomCode,
            transport: activeTransport,
            lobby: cloneLobby()
          });

          broadcastLobby();

          if (latestHostGameState) {
            broadcastGameState(latestHostGameState);
          }

          if (callbacks.onGuestPaired) {
            callbacks.onGuestPaired({ seatIndex: assignedSeat.index, name: assignedSeat.name, lobby: cloneLobby() });
          }
          return;
        }

        if (msg.type === 'action') {
          const seatIdx = findSeatByChannel(ch);
          if (seatIdx === -1) return;
          if (callbacks.onActionReceived) {
            callbacks.onActionReceived(seatIdx, msg.action);
          }
        }
      });

      const markDisconnected = () => {
        const seatIdx = findSeatByChannel(ch);
        if (seatIdx === -1) return;
        hostChannels.delete(seatIdx);
        if (lobby && lobby.seats[seatIdx]) {
          lobby.seats[seatIdx].connected = false;
        }
        if (latestHostGameState && latestHostGameState.players[seatIdx]) {
          latestHostGameState.players[seatIdx].connected = false;
        }
        broadcastLobby();
        if (latestHostGameState) {
          broadcastGameState(latestHostGameState);
        }
      };

      ch.onClose(markDisconnected);
      ch.onError(markDisconnected);
    }

    function broadcastLobby() {
      if (role !== 'host' || !lobby) return;
      const snap = cloneLobby();
      if (callbacks.onLobbyUpdate) callbacks.onLobbyUpdate(snap);
      for (const ch of hostChannels.values()) {
        if (ch && ch.isOpen()) {
          try { ch.send({ type: 'lobby', lobby: snap }); } catch (e) {}
        }
      }
    }

    function broadcastGameState(fullState, lastBanner = null) {
      if (role !== 'host') return;
      latestHostGameState = fullState;
      if (lobby) lobby.started = true;

      if (lobby) {
        fullState.players.forEach((p, idx) => {
          if (lobby.seats[idx]) {
            p.connected = idx === 0 ? true : lobby.seats[idx].connected || p.isAI;
          }
        });
      }

      for (const [seatIdx, ch] of hostChannels.entries()) {
        if (ch && ch.isOpen()) {
          const sanitized = E.sanitizeStateForPlayer(fullState, seatIdx);
          try {
            ch.send({
              type: 'state',
              state: sanitized,
              seatIndex: seatIdx,
              banner: lastBanner
            });
          } catch (e) {}
        }
      }
    }

    function replaceSeatWithAI(seatIndex) {
      if (role !== 'host' || !lobby || !lobby.seats[seatIndex]) return false;
      const seat = lobby.seats[seatIndex];
      seat.isAI = true;
      seat.connected = true;
      if (!seat.name) seat.name = `AI Seat ${seatIndex + 1}`;
      else if (!seat.name.endsWith(' (AI)')) seat.name = `${seat.name} (AI)`;

      const oldCh = hostChannels.get(seatIndex);
      if (oldCh) {
        hostChannels.delete(seatIndex);
        try { oldCh.close(); } catch (e) {}
      }

      if (latestHostGameState && latestHostGameState.players[seatIndex]) {
        latestHostGameState.players[seatIndex].isAI = true;
        latestHostGameState.players[seatIndex].connected = true;
        latestHostGameState.players[seatIndex].name = seat.name;
      }
      broadcastLobby();
      if (latestHostGameState) {
        broadcastGameState(latestHostGameState);
      }
      return true;
    }

    // -----------------------------------------------------------------------
    // SHARED CLIENT CHANNEL PROTOCOL (Identical for PeerJS and Manual WebRTC)
    // -----------------------------------------------------------------------
    function attachClientChannel(ch, playerName, transportName, onWelcome, onJoinError) {
      hostChannel = ch;
      let welcomed = false;

      ch.onMessage((msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'welcome') {
          welcomed = true;
          clientAutoReconnecting = false;
          role = 'client';
          activeTransport = transportName;
          roomCode = msg.roomCode;
          localSeatIndex = msg.seatIndex;
          lobby = msg.lobby;
          emitStatus(
            transportName === 'manual'
              ? `Connected to Aeroplane table (${roomCode})`
              : `Connected to room ${roomCode}`,
            true
          );
          if (callbacks.onLobbyUpdate) callbacks.onLobbyUpdate(cloneLobby());
          if (onWelcome) onWelcome({ ok: true, roomCode, seatIndex: localSeatIndex, lobby: cloneLobby() });
        } else if (msg.type === 'lobby') {
          lobby = msg.lobby;
          if (callbacks.onLobbyUpdate) callbacks.onLobbyUpdate(cloneLobby());
        } else if (msg.type === 'state') {
          if (callbacks.onStateUpdate) {
            callbacks.onStateUpdate(msg.state, msg.seatIndex, msg.banner);
          }
        } else if (msg.type === 'error') {
          if (!welcomed && onJoinError) {
            if (transportName === 'manual') {
              cleanup();
              emitError(msg.message);
            }
            onJoinError(msg.message, false);
          } else {
            emitError(msg.message);
          }
        }
      });

      ch.onClose(() => {
        if (hostChannel !== ch) return;
        hostChannel = null;

        if (!welcomed) {
          if (onJoinError) {
            onJoinError('Connection closed before joining.', true);
          }
          return;
        }

        if (transportName === 'peerjs' && role === 'client' && roomCode) {
          if (clientAutoReconnecting) return;
          clientAutoReconnecting = true;
          const targetCode = roomCode;
          const targetName = lastJoinName || playerName || 'Guest';
          runGuestJoinWithRetry(targetCode, targetName, { isAutoReconnect: true }).finally(() => {
            clientAutoReconnecting = false;
          });
          return;
        }

        const dropMsg =
          transportName === 'manual'
            ? 'Disconnected from host. Tap Home → Aeroplane → Join to re-pair with a fresh code.'
            : 'Disconnected from host. Rejoin with the room code to resume.';
        emitStatus(dropMsg, false);
      });

      ch.onError(() => {
        if (hostChannel !== ch) return;
        if (welcomed) {
          emitStatus('Connection interrupted.', false);
        } else if (onJoinError) {
          onJoinError('Connection interrupted.', true);
        }
      });

      ch.send({
        type: 'hello',
        name: (playerName && playerName.trim()) || 'Guest',
        token: clientToken
      });
    }

    // -----------------------------------------------------------------------
    // PEERJS PUBLIC API (Online by Code — resilient host + guest retry loop)
    // -----------------------------------------------------------------------
    function finalNotFoundMessage(code) {
      return `Room ${code} was not found. Check the code, or ask the host to reopen the game and share a fresh join link.`;
    }

    async function attemptSingleGuestJoin(code, playerName, attemptTimeoutMs, isCancelled) {
      const connRes = await peerTransport.connectGuestOnce(code, attemptTimeoutMs, (msg) => emitStatus(msg, false));
      if (!connRes.ok) {
        return connRes;
      }
      if (isCancelled()) {
        try { connRes.channel.close(); } catch (e) {}
        peerTransport.cancelGuestConnect();
        return { ok: false, retryable: false, cancelled: true, error: '' };
      }

      return new Promise((resolve) => {
        let settled = false;
        const finish = (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (!res.ok) {
            if (hostChannel === connRes.channel) hostChannel = null;
            try { connRes.channel.close(); } catch (e) {}
            peerTransport.cancelGuestConnect();
          }
          resolve(res);
        };

        const timer = setTimeout(() => {
          finish({
            ok: false,
            retryable: true,
            reason: 'welcome-timeout',
            error: finalNotFoundMessage(code)
          });
        }, attemptTimeoutMs);

        attachClientChannel(
          connRes.channel,
          playerName,
          'peerjs',
          (welcomeRes) => finish(welcomeRes),
          (errMsg, retryable) => finish({
            ok: false,
            retryable: Boolean(retryable),
            reason: retryable ? 'conn-error' : 'rejected',
            error: errMsg
          })
        );
      });
    }

    async function runGuestJoinWithRetry(code, playerName, opts = {}) {
      const isAutoReconnect = Boolean(opts.isAutoReconnect);
      const myGen = ++joinAttemptGen;
      const cfg = peerTransport.getConfig();
      const maxAttempts = Math.max(1, cfg.joinMaxAttempts || 6);
      const attemptTimeoutMs = Math.max(300, cfg.joinAttemptTimeoutMs || 8000);
      const retryDelays = Array.isArray(cfg.joinRetryDelaysMs)
        ? cfg.joinRetryDelaysMs
        : DEFAULT_RESILIENCE_CONFIG.joinRetryDelaysMs;

      const isCancelled = () => myGen !== joinAttemptGen;
      let lastFailure = null;

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        const offlineMsg = 'Online play needs an internet connection.';
        if (!isAutoReconnect) emitError(offlineMsg);
        else emitStatus(offlineMsg, false);
        return { ok: false, error: offlineMsg };
      }

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (isCancelled()) {
          return { ok: false, cancelled: true, error: '' };
        }

        const progressMsg = `Looking for room ${code}... (attempt ${attempt})`;
        if (callbacks.onJoinProgress) {
          callbacks.onJoinProgress({
            code,
            attempt,
            maxAttempts,
            message: progressMsg,
            isAutoReconnect
          });
        }
        if (isAutoReconnect) {
          emitStatus(progressMsg, false);
        }

        const attemptStart = Date.now();
        const attemptRes = await attemptSingleGuestJoin(code, playerName, attemptTimeoutMs, isCancelled);

        if (isCancelled()) {
          if (attemptRes.ok) cleanup();
          return { ok: false, cancelled: true, error: '' };
        }

        if (attemptRes.ok) {
          lastJoinCode = code;
          lastJoinName = playerName;
          return attemptRes;
        }

        lastFailure = attemptRes;

        // Non-retryable errors (e.g. offline, room full / game in progress) stop immediately
        if (!attemptRes.retryable) {
          if (!isAutoReconnect) emitError(attemptRes.error);
          else emitStatus(attemptRes.error, false);
          return { ok: false, error: attemptRes.error };
        }

        if (attempt < maxAttempts) {
          const rawDelay = retryDelays[Math.min(attempt - 1, retryDelays.length - 1)] || 2000;
          const elapsed = Date.now() - attemptStart;
          const minFloor = Math.min(rawDelay, 1000);
          const waitMs = Math.max(minFloor, rawDelay - elapsed);
          const stillActive = await new Promise((resolve) => {
            if (isCancelled()) {
              resolve(false);
              return;
            }
            joinRetrySleepTimer = setTimeout(() => {
              joinRetrySleepTimer = null;
              resolve(!isCancelled());
            }, waitMs);
          });
          if (!stillActive) {
            return { ok: false, cancelled: true, error: '' };
          }
        }
      }

      const finalMsg =
        lastFailure && lastFailure.reason === 'offline'
          ? 'Online play needs an internet connection.'
          : finalNotFoundMessage(code);

      if (!isAutoReconnect) {
        emitError(finalMsg);
      } else {
        emitStatus(finalMsg, false);
      }
      return { ok: false, error: finalMsg };
    }

    async function hostRoom(config) {
      cleanup();
      const code = (config.roomCode || E.generateRoomCode()).toUpperCase();
      const res = await peerTransport.openHost(
        code,
        (ch) => handleIncomingChannel(ch, null),
        (msg) => emitStatus(msg, false),
        (status) => emitHostRoomStatus(status)
      );
      if (!res.ok) {
        emitError(res.error);
        return res;
      }

      initHostLobby(code, config, 'peerjs', res.hostPeerId);
      emitHostRoomStatus(peerTransport.getHostStatus());
      emitStatus(`Room ${code} open`, true);
      if (callbacks.onLobbyUpdate) callbacks.onLobbyUpdate(cloneLobby());
      return { ok: true, roomCode: code, lobby: cloneLobby() };
    }

    async function joinRoom(codeInput, playerName) {
      cleanup();
      const code = extractRoomCode(codeInput);
      if (code.length !== 4) {
        const msg = 'Enter a valid 4-character room code.';
        emitError(msg);
        return { ok: false, error: msg };
      }

      lastJoinCode = code;
      lastJoinName = playerName || 'Guest';
      return runGuestJoinWithRetry(code, lastJoinName, { isAutoReconnect: false });
    }

    // -----------------------------------------------------------------------
    // MANUAL WEBRTC PUBLIC API (Aeroplane Mode — zero external requests)
    // -----------------------------------------------------------------------
    function hostAeroplaneRoom(config) {
      cleanup();
      const code = (config.roomCode || E.generateRoomCode()).toUpperCase();
      initHostLobby(code, config, 'manual', `aero-host-${code}`);
      emitStatus(`Aeroplane table ${code} ready — swap codes to pair`, true);
      if (callbacks.onLobbyUpdate) callbacks.onLobbyUpdate(cloneLobby());
      return { ok: true, roomCode: code, lobby: cloneLobby() };
    }

    async function createAeroplaneOffer(seatHint = null) {
      if (role !== 'host' || activeTransport !== 'manual' || !lobby) {
        return { ok: false, error: 'Start an Aeroplane table first.' };
      }
      return manualTransport.createHostOffer(roomCode, seatHint);
    }

    async function completeAeroplanePairing(answerCode) {
      if (role !== 'host' || activeTransport !== 'manual' || !lobby) {
        return { ok: false, error: 'No Aeroplane table active.' };
      }
      const res = await manualTransport.applyGuestAnswer(answerCode);
      if (!res.ok) return res;

      handleIncomingChannel(res.channel, res.seatHint);
      return { ok: true };
    }

    async function acceptAeroplaneOffer(offerCode, playerName, onConnectedCallback) {
      cleanup();
      activeTransport = 'manual';
      role = 'client';

      const res = await manualTransport.acceptHostOffer(
        offerCode,
        (ch, matchedRoomId) => {
          roomCode = matchedRoomId;
          attachClientChannel(
            ch,
            playerName,
            'manual',
            (welcomeRes) => {
              if (onConnectedCallback) onConnectedCallback(welcomeRes);
            },
            (errMsg) => {
              if (onConnectedCallback) onConnectedCallback({ ok: false, error: errMsg });
            }
          );
        },
        (failMsg) => {
          emitError(failMsg);
          emitStatus(failMsg, false);
        }
      );

      if (!res.ok) {
        role = null;
        activeTransport = null;
      }
      return res;
    }

    function cancelAeroplanePairing() {
      manualTransport.cancelPendingHost();
      manualTransport.cancelPendingGuest();
    }

    // -----------------------------------------------------------------------
    // COMMON ACTION SENDING & GETTERS
    // -----------------------------------------------------------------------
    function sendAction(action) {
      if (role !== 'client' || !hostChannel || !hostChannel.isOpen()) return false;
      try {
        hostChannel.send({ type: 'action', action });
        return true;
      } catch (e) {
        return false;
      }
    }

    return {
      // PeerJS (Online by Code)
      hostRoom,
      joinRoom,
      cancelJoin,
      getHostRoomStatus: () => peerTransport.getHostStatus(),
      getPeer: () => peerTransport.getPeer(),
      getResilienceConfig: () => peerTransport.getConfig(),
      setResilienceConfig: (overrides) => peerTransport.setConfig(overrides),
      // Manual WebRTC (Aeroplane)
      hostAeroplaneRoom,
      createAeroplaneOffer,
      completeAeroplanePairing,
      acceptAeroplaneOffer,
      cancelAeroplanePairing,
      getPendingAeroHostInfo: () => manualTransport.getPendingHostInfo(),
      // Shared game session controls
      sendAction,
      broadcastLobby,
      broadcastGameState,
      replaceSeatWithAI,
      cleanup,
      getRole: () => role,
      getTransport: () => activeTransport,
      getRoomCode: () => roomCode,
      getLocalSeatIndex: () => localSeatIndex,
      getLobby: () => cloneLobby()
    };
  }

  return {
    createOnlineManager,
    createPeerJSTransport,
    createManualWebRTCTransport,
    ensurePeerJS,
    extractRoomCode,
    DEFAULT_RESILIENCE_CONFIG,
    HOST_STATUS_TEXT
  };
});
