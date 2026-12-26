// PeerJS Host-Authoritative Online Multiplayer Transport
// - Loads PeerJS lazily from CDN only when online mode is used.
// - If offline or CDN unavailable, cleanly reports "Online play needs an internet connection."
// - Host owns the rules engine and broadcasts per-player sanitized states.
// - Clients send actions only, and can reconnect mid-game by room code using a persistent seat token.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./engine.js'));
  } else {
    root.CribbageNet = factory(root.CribbageEngine);
  }
})(typeof self !== 'undefined' ? self : this, function (E) {
  'use strict';

  const PEERJS_URLS = [
    'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js',
    'https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js'
  ];
  const PEER_PREFIX = 'crib2026-room-';
  const CLIENT_TOKEN_KEY = 'cribbage_online_token_v1';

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
    // Default: public PeerJS cloud broker with standard STUN servers
    const opts = {
      debug: 0,
      config: {
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' }
        ]
      }
    };
    return opts;
  }

  function createOnlineManager(callbacks) {
    // callbacks: { onLobbyUpdate, onStateUpdate, onActionReceived, onStatusChange, onError }
    let peer = null;
    let role = null; // 'host' | 'client'
    let roomCode = '';
    let localSeatIndex = 0;
    let clientToken = getClientToken();

    // Host state
    let lobby = null; // { roomCode, maxPlayers, partners, scoringStyle, targetScore, doubleSkunk, aiDifficulty, seats: [{ index, name, color, token, peerId, connected, isAI }] }
    let hostConnections = new Map(); // seatIndex -> DataConnection
    let latestHostGameState = null;

    // Client state
    let hostConn = null;

    function emitStatus(msg, connected = true) {
      if (callbacks.onStatusChange) callbacks.onStatusChange({ message: msg, connected, role, roomCode });
    }

    function emitError(msg) {
      if (callbacks.onError) callbacks.onError(msg);
    }

    function cleanup() {
      if (hostConn) {
        try { hostConn.close(); } catch (e) {}
        hostConn = null;
      }
      for (const conn of hostConnections.values()) {
        try { conn.close(); } catch (e) {}
      }
      hostConnections.clear();
      if (peer) {
        try { peer.destroy(); } catch (e) {}
        peer = null;
      }
      role = null;
      roomCode = '';
      lobby = null;
      latestHostGameState = null;
    }

    // -----------------------------------------------------------------------
    // HOST FLOW
    // -----------------------------------------------------------------------
    async function hostRoom(config) {
      cleanup();
      let PeerCtor;
      try {
        PeerCtor = await ensurePeerJS();
      } catch (e) {
        emitError('Online play needs an internet connection.');
        return { ok: false, error: 'Online play needs an internet connection.' };
      }

      const maxPlayers = config.partners ? 4 : (config.playerCount || 2);
      const code = (config.roomCode || E.generateRoomCode()).toUpperCase();
      const hostPeerId = `${PEER_PREFIX}${code}`;

      return new Promise((resolve) => {
        let settled = false;
        const p = new PeerCtor(hostPeerId, getPeerOptions());
        peer = p;

        const openTimeout = setTimeout(() => {
          if (!settled) {
            settled = true;
            cleanup();
            const msg = 'Online play needs an internet connection.';
            emitError(msg);
            resolve({ ok: false, error: msg });
          }
        }, 12000);

        p.on('open', () => {
          if (settled) return;
          settled = true;
          clearTimeout(openTimeout);

          role = 'host';
          roomCode = code;
          localSeatIndex = 0;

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

          lobby = {
            roomCode: code,
            maxPlayers,
            partners: Boolean(config.partners),
            scoringStyle: config.scoringStyle || 'auto',
            targetScore: config.targetScore || 121,
            doubleSkunk: Boolean(config.doubleSkunk),
            aiDifficulty: config.aiDifficulty || 'club',
            started: false,
            seats
          };

          emitStatus(`Room ${code} open`, true);
          if (callbacks.onLobbyUpdate) callbacks.onLobbyUpdate(cloneLobby());
          resolve({ ok: true, roomCode: code, lobby: cloneLobby() });
        });

        p.on('connection', (conn) => {
          handleIncomingClient(conn);
        });

        p.on('error', (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(openTimeout);
            const msg =
              err && err.type === 'unavailable-id'
                ? 'Room code already in use. Please try creating a new room.'
                : 'Online play needs an internet connection.';
            cleanup();
            emitError(msg);
            resolve({ ok: false, error: msg });
          } else {
            emitStatus(`Network notice: ${err.type || err.message}`, false);
          }
        });
      });
    }

    function cloneLobby() {
      return lobby ? JSON.parse(JSON.stringify(lobby)) : null;
    }

    function handleIncomingClient(conn) {
      conn.on('data', (msg) => {
        if (!msg || typeof msg !== 'object') return;

        if (msg.type === 'hello') {
          const { name, token } = msg;
          let assignedSeat = null;

          // 1. Reconnect existing seat by token (or matching name if seat disconnected!)
          if (token) {
            assignedSeat = lobby.seats.find(s => s.token === token && s.index > 0);
          }
          if (!assignedSeat && lobby.started && name) {
            assignedSeat = lobby.seats.find(
              s => s.index > 0 && !s.connected && !s.isAI && s.name.toLowerCase() === name.trim().toLowerCase()
            );
          }
          // 2. If game already started and a human seat is disconnected (not AI), allow rejoining it
          if (!assignedSeat && lobby.started) {
            assignedSeat = lobby.seats.find(s => s.index > 0 && !s.connected && !s.isAI);
          }
          // 3. If still in lobby, assign next open seat
          if (!assignedSeat && !lobby.started) {
            assignedSeat = lobby.seats.find(s => s.index > 0 && !s.token && !s.isAI);
          }

          if (!assignedSeat) {
            conn.send({ type: 'error', message: 'Room is full or game already in progress.' });
            setTimeout(() => conn.close(), 300);
            return;
          }

          assignedSeat.token = token || conn.peer;
          assignedSeat.peerId = conn.peer;
          assignedSeat.connected = true;
          if (!lobby.started || !assignedSeat.name) {
            assignedSeat.name = (name && name.trim()) || `Player ${assignedSeat.index + 1}`;
          }

          hostConnections.set(assignedSeat.index, conn);

          // Update game state connected flag if game is active
          if (latestHostGameState && latestHostGameState.players[assignedSeat.index]) {
            latestHostGameState.players[assignedSeat.index].connected = true;
            latestHostGameState.players[assignedSeat.index].isAI = false;
            latestHostGameState.players[assignedSeat.index].peerId = conn.peer;
          }

          conn.send({
            type: 'welcome',
            seatIndex: assignedSeat.index,
            roomCode,
            lobby: cloneLobby()
          });

          broadcastLobby();

          // If game already running, immediately re-sync sanitized state to the reconnected client!
          if (latestHostGameState) {
            broadcastGameState(latestHostGameState);
          }
          return;
        }

        if (msg.type === 'action') {
          // Verify sender owns this seatIndex
          const seatIdx = findSeatByConn(conn);
          if (seatIdx === -1) return;
          if (callbacks.onActionReceived) {
            callbacks.onActionReceived(seatIdx, msg.action);
          }
        }
      });

      const markDisconnected = () => {
        const seatIdx = findSeatByConn(conn);
        if (seatIdx === -1) return;
        hostConnections.delete(seatIdx);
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

      conn.on('close', markDisconnected);
      conn.on('error', markDisconnected);
    }

    function findSeatByConn(conn) {
      for (const [seatIdx, c] of hostConnections.entries()) {
        if (c === conn) return seatIdx;
      }
      return -1;
    }

    function broadcastLobby() {
      if (role !== 'host' || !lobby) return;
      const snap = cloneLobby();
      if (callbacks.onLobbyUpdate) callbacks.onLobbyUpdate(snap);
      for (const conn of hostConnections.values()) {
        if (conn && conn.open) {
          try { conn.send({ type: 'lobby', lobby: snap }); } catch (e) {}
        }
      }
    }

    function broadcastGameState(fullState, lastBanner = null) {
      if (role !== 'host') return;
      latestHostGameState = fullState;
      if (lobby) lobby.started = true;

      // Sync connection flags from lobby
      if (lobby) {
        fullState.players.forEach((p, idx) => {
          if (lobby.seats[idx]) {
            p.connected = idx === 0 ? true : lobby.seats[idx].connected || p.isAI;
          }
        });
      }

      for (const [seatIdx, conn] of hostConnections.entries()) {
        if (conn && conn.open) {
          const sanitized = E.sanitizeStateForPlayer(fullState, seatIdx);
          try {
            conn.send({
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

      const oldConn = hostConnections.get(seatIndex);
      if (oldConn) {
        try { oldConn.close(); } catch (e) {}
        hostConnections.delete(seatIndex);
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
    // CLIENT FLOW
    // -----------------------------------------------------------------------
    async function joinRoom(codeInput, playerName) {
      cleanup();
      let PeerCtor;
      try {
        PeerCtor = await ensurePeerJS();
      } catch (e) {
        emitError('Online play needs an internet connection.');
        return { ok: false, error: 'Online play needs an internet connection.' };
      }

      const code = String(codeInput || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (code.length !== 4) {
        const msg = 'Enter a valid 4-character room code.';
        emitError(msg);
        return { ok: false, error: msg };
      }

      const hostPeerId = `${PEER_PREFIX}${code}`;

      return new Promise((resolve) => {
        let settled = false;
        const p = new PeerCtor(undefined, getPeerOptions());
        peer = p;

        const timeout = setTimeout(() => {
          if (!settled) {
            settled = true;
            cleanup();
            const msg = `Could not reach room ${code}. Check the code and your internet connection.`;
            emitError(msg);
            resolve({ ok: false, error: msg });
          }
        }, 14000);

        p.on('open', () => {
          const conn = p.connect(hostPeerId, { reliable: true });
          hostConn = conn;

          conn.on('open', () => {
            conn.send({
              type: 'hello',
              name: (playerName && playerName.trim()) || 'Guest',
              token: clientToken
            });
          });

          conn.on('data', (msg) => {
            if (!msg || typeof msg !== 'object') return;
            if (msg.type === 'welcome') {
              if (!settled) {
                settled = true;
                clearTimeout(timeout);
                role = 'client';
                roomCode = msg.roomCode;
                localSeatIndex = msg.seatIndex;
                lobby = msg.lobby;
                emitStatus(`Connected to room ${roomCode}`, true);
                if (callbacks.onLobbyUpdate) callbacks.onLobbyUpdate(cloneLobby());
                resolve({ ok: true, roomCode, seatIndex: localSeatIndex, lobby: cloneLobby() });
              }
            } else if (msg.type === 'lobby') {
              lobby = msg.lobby;
              if (callbacks.onLobbyUpdate) callbacks.onLobbyUpdate(cloneLobby());
            } else if (msg.type === 'state') {
              if (callbacks.onStateUpdate) {
                callbacks.onStateUpdate(msg.state, msg.seatIndex, msg.banner);
              }
            } else if (msg.type === 'error') {
              if (!settled) {
                settled = true;
                clearTimeout(timeout);
                cleanup();
                emitError(msg.message);
                resolve({ ok: false, error: msg.message });
              } else {
                emitError(msg.message);
              }
            }
          });

          conn.on('close', () => {
            if (settled) {
              emitStatus('Disconnected from host. Rejoin with the room code to resume.', false);
            }
          });

          conn.on('error', () => {
            if (!settled) {
              settled = true;
              clearTimeout(timeout);
              cleanup();
              const msg = `Could not connect to room ${code}.`;
              emitError(msg);
              resolve({ ok: false, error: msg });
            } else {
              emitStatus('Connection interrupted.', false);
            }
          });
        });

        p.on('error', (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            cleanup();
            const msg =
              err && err.type === 'peer-unavailable'
                ? `Room ${code} was not found.`
                : 'Online play needs an internet connection.';
            emitError(msg);
            resolve({ ok: false, error: msg });
          } else {
            emitStatus('Online connection dropped.', false);
          }
        });
      });
    }

    function sendAction(action) {
      if (role !== 'client' || !hostConn || !hostConn.open) return false;
      try {
        hostConn.send({ type: 'action', action });
        return true;
      } catch (e) {
        return false;
      }
    }

    return {
      hostRoom,
      joinRoom,
      sendAction,
      broadcastLobby,
      broadcastGameState,
      replaceSeatWithAI,
      cleanup,
      getRole: () => role,
      getRoomCode: () => roomCode,
      getLocalSeatIndex: () => localSeatIndex,
      getLobby: () => cloneLobby()
    };
  }

  return { createOnlineManager, ensurePeerJS };
});
