// Cribbage UI & Application Controller
// Connects Engine, AI, Banter, Sound, Board, and PeerJS Online Transport.

(function () {
  'use strict';

  const E = window.CribbageEngine;
  const AI = window.CribbageAI;
  const Banter = window.CribbageBanter;
  const Sound = window.CribbageSound;
  const Board = window.CribbageBoard;
  const Net = window.CribbageNet;
  const QR = window.CribbageQR;
  const AeroCodec = window.CribbageAeroplaneCodec;

  const SETTINGS_KEY = 'cribbage_settings_v1';
  const SAVED_GAME_KEY = 'cribbage_saved_game_v1';
  const TALLY_KEY = 'cribbage_match_tally_v1';
  const AERO_CHANNEL_NAME = 'cribbage_aero_host_v1';
  const AERO_BRIDGE_STORAGE_KEY = 'cribbage_aero_bridge_v1';
  const TAB_ID = `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const UNMATCHED_ANSWER_NOTICE =
    'This is an answer code for a host. Open your hosted game on the device that created it, or use the in-game scanner.';
  const PEG_SWATCHES = ['#d4a438', '#c83e3b', '#2b7a78', '#6b5ce7', '#e07a5f', '#43a047'];

  const DEFAULT_SETTINGS = {
    scoringStyle: 'auto',
    targetScore: 121,
    doubleSkunk: false,
    callouts: 'on', // 'on' | 'reduced' | 'off'
    sound: true,
    aiDifficulty: 'club',
    myName: '',
    playerNames: ['Jade', 'Marcus', 'Sam', 'Alex'],
    playerColors: ['#d4a438', '#c83e3b', '#2b7a78', '#6b5ce7']
  };

  // =========================================================================
  // APPLICATION STATE
  // =========================================================================

  let settings = loadSettings();
  let matchTally = loadTally();
  let gameState = null;          // Full state locally (or sanitized state when online client)
  let localSeatIndex = 0;        // Used in solo (0) and online (host=0, client=assigned seat)
  let selectedDiscardIds = [];   // Currently selected card IDs in discard phase
  let setupContext = {
    mode: 'solo',                // 'solo' | 'pass' | 'partners' | 'online'
    onlineTab: 'host',           // 'host' | 'join'
    partnersVia: 'pass',         // 'pass' | 'online'
    playerCount: 2,
    partners: false
  };

  let aiTimer = null;
  let mugginsClaimTimer = null;
  let mugginsStealTimer = null;
  let mugginsClaimEndTs = 0;
  let mugginsStealEndTs = 0;
  let lastRenderedGameOverId = null;
  let calloutHideTimer = null;
  let highlightNobsCardId = null;
  let isOnlineGame = false;
  let activeCameraScanner = null;
  let aeroGuestName = 'Guest';
  let aeroCurrentOfferSeat = null;
  let aeroGeneratingOffer = false;
  let repairTargetSeat = null;
  let aeroChannel = null;
  let pendingIncomingAnswer = null;
  let pendingNoticePrimaryAction = null;
  let bridgeReqSeq = 0;
  const pendingBridgeResolvers = new Map();

  const sound = Sound.createSoundEngine();
  sound.setEnabled(settings.sound);
  const banter = Banter.createBanterManager();
  let boardCtrl = null;
  let netMgr = null;

  function buildAppBaseUrl() {
    return `${window.location.origin}${window.location.pathname}`;
  }

  function buildRoomJoinLink(code) {
    const clean = Net.extractRoomCode(code);
    return `${buildAppBaseUrl()}?room=${encodeURIComponent(clean)}`;
  }

  function buildAeroPairingUrl(code) {
    const clean = AeroCodec.extractPairingCode(code);
    return `${buildAppBaseUrl()}#aero=${clean}`;
  }

  function clearUrlPayload() {
    try {
      const cleanUrl = buildAppBaseUrl();
      if (window.location.search || window.location.hash) {
        window.history.replaceState(null, '', cleanUrl);
      }
    } catch (e) {}
  }

  // Expose minimal debug/test hook for verification scripts (no secrets, local only)
  window.__CRIBBAGE_APP__ = {
    getState: () => gameState,
    getSettings: () => settings,
    getNet: () => netMgr,
    getLocalSeatIndex: () => localSeatIndex,
    getQR: () => QR,
    getAeroCodec: () => AeroCodec,
    buildRoomJoinLink,
    buildAeroPairingUrl
  };

  // =========================================================================
  // STORAGE HELPERS
  // =========================================================================

  function loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (raw) {
        return Object.assign({}, DEFAULT_SETTINGS, JSON.parse(raw));
      }
    } catch (e) {}
    return Object.assign({}, DEFAULT_SETTINGS);
  }

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch (e) {}
    sound.setEnabled(settings.sound);
  }

  function loadTally() {
    try {
      const raw = localStorage.getItem(TALLY_KEY);
      if (raw) return JSON.parse(raw);
    } catch (e) {}
    return {};
  }

  function saveTally() {
    try {
      localStorage.setItem(TALLY_KEY, JSON.stringify(matchTally));
    } catch (e) {}
  }

  function recordMatchWin(winnerName) {
    if (!winnerName) return;
    matchTally[winnerName] = (matchTally[winnerName] || 0) + 1;
    saveTally();
  }

  function persistLocalGame() {
    if (!gameState || gameState.mode === 'online') return;
    try {
      if (gameState.phase === 'gameover') {
        localStorage.removeItem(SAVED_GAME_KEY);
      } else {
        localStorage.setItem(SAVED_GAME_KEY, JSON.stringify(gameState));
      }
    } catch (e) {}
  }

  function loadSavedLocalGame() {
    try {
      const raw = localStorage.getItem(SAVED_GAME_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.players && parsed.tracks && parsed.phase !== 'gameover') {
        return parsed;
      }
    } catch (e) {}
    return null;
  }

  function clearSavedLocalGame() {
    try { localStorage.removeItem(SAVED_GAME_KEY); } catch (e) {}
  }

  // =========================================================================
  // DOM REFERENCES
  // =========================================================================

  const $ = (id) => document.getElementById(id);

  const screens = {
    home: $('screen-home'),
    setup: $('screen-setup'),
    lobby: $('screen-lobby'),
    aeroplane: $('screen-aeroplane'),
    game: $('screen-game')
  };

  function showScreen(name) {
    if (name !== 'aeroplane') {
      stopCameraScanner();
    }
    Object.entries(screens).forEach(([k, el]) => {
      el.classList.toggle('hidden', k !== name);
    });
  }

  // =========================================================================
  // INITIALIZATION
  // =========================================================================

  function init() {
    boardCtrl = Board.createBoardController($('board-container'), sound);
    initOnlineManager();
    initAeroBridge();
    bindHomeEvents();
    bindSetupEvents();
    bindLobbyEvents();
    bindAeroplaneEvents();
    bindGameEvents();
    bindModalEvents();
    syncSettingsModalUI();
    registerServiceWorker();

    window.addEventListener('pagehide', () => {
      if (netMgr && netMgr.getTransport() === 'manual') {
        netMgr.cleanup();
      }
    });

    window.addEventListener('hashchange', () => {
      if (window.location.hash && window.location.hash.toLowerCase().includes('#aero=')) {
        handleAeroFragment(window.location.hash);
      }
    });

    // 1. Check URL fragment for camera-scanned Aeroplane QR (#aero=<payload>)
    if (window.location.hash && window.location.hash.toLowerCase().includes('#aero=')) {
      handleAeroFragment(window.location.hash);
      return;
    }

    // 2. Check URL for shareable online invite link (?room=XXXX)
    const params = new URLSearchParams(window.location.search);
    const inviteRoom = params.get('room');
    const cleanInvite = inviteRoom ? Net.extractRoomCode(inviteRoom) : '';
    if (cleanInvite && /^[A-Z0-9]{4}$/.test(cleanInvite)) {
      clearUrlPayload();
      routeToRoomJoinLink(cleanInvite);
      return;
    }

    // 3. Plain visit: auto-resume unfinished local game on reopen, or show Home
    const saved = loadSavedLocalGame();
    if (saved) {
      resumeSavedGame(saved);
      return;
    }

    renderHome();
    showScreen('home');
  }

  function routeToRoomJoinLink(code) {
    openSetup('online');
    setOnlineTab('join');
    $('join-code-input').value = code;

    const savedName = (settings.myName || '').trim();
    if (savedName) {
      $('join-name-input').value = savedName;
      performOnlineJoin();
    } else {
      $('join-name-input').value = '';
      $('join-name-input').placeholder = 'Your name (or tap Join)';
      const notice = $('setup-online-notice');
      if (notice) {
        notice.textContent = `Joining room ${code}. Enter your name below and tap Join Room.`;
        notice.classList.add('is-progress');
        notice.classList.remove('hidden');
      }
      setTimeout(() => {
        const inp = $('join-name-input');
        if (inp) inp.focus();
      }, 40);
    }
  }

  function registerServiceWorker() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  function initOnlineManager() {
    netMgr = Net.createOnlineManager({
      onLobbyUpdate: (lobby) => {
        if (lobby && lobby.transport === 'manual') {
          renderAeroplaneLobby(lobby);
        } else {
          renderLobby(lobby);
        }
        // If host is mid-game, refresh opponents bar so Offline / Re-pair buttons appear immediately
        if (gameState && gameState.mode === 'online' && netMgr.getRole() === 'host' && lobby && lobby.started) {
          renderGame(false);
        }
      },
      onGuestPaired: ({ seatIndex, lobby }) => {
        if (repairTargetSeat !== null && seatIndex === repairTargetSeat) {
          closeRepairModal();
        }
        if (lobby && lobby.transport === 'manual' && !lobby.started && netMgr.getRole() === 'host') {
          aeroCurrentOfferSeat = null;
          renderAeroplaneLobby(lobby);
        }
      },
      onStateUpdate: (sanitizedState, seatIdx, banner) => {
        isOnlineGame = true;
        localSeatIndex = seatIdx;
        gameState = sanitizedState;
        selectedDiscardIds = selectedDiscardIds.filter(id =>
          gameState.players[localSeatIndex] &&
          gameState.players[localSeatIndex].hand.some(c => c.id === id)
        );
        showScreen('game');
        renderGame(false);
        if (banner) {
          showCalloutBanner(banner);
        }
      },
      onActionReceived: (seatIdx, action) => {
        // Host executes validated client action on authoritative state
        if (netMgr.getRole() !== 'host' || !gameState) return;
        executeActionAuthoritative(seatIdx, action);
      },
      onStatusChange: (status) => {
        const lobbyStatus = $('lobby-status-text');
        if (lobbyStatus && status.transport !== 'manual') lobbyStatus.textContent = status.message;
        const aeroStatus = $('aero-host-status');
        if (aeroStatus && status.transport === 'manual' && netMgr.getRole() === 'host') {
          aeroStatus.textContent = status.message;
        }
        const guestWait = $('aero-guest-wait-status');
        if (guestWait && status.transport === 'manual' && netMgr.getRole() === 'client') {
          guestWait.textContent = status.message;
        }
        if (!status.connected && gameState && gameState.mode === 'online' && netMgr.getRole() === 'client') {
          $('history-ticker').textContent = status.message;
        }
      },
      onHostRoomStatus: (status) => {
        renderHostRoomHealth(status);
      },
      onJoinProgress: (info) => {
        if (!info || info.isAutoReconnect) return;
        const notice = $('setup-online-notice');
        if (notice) {
          notice.textContent = info.message;
          notice.classList.add('is-progress');
          notice.classList.remove('hidden');
        }
      },
      onError: (msg) => {
        if (netMgr && netMgr.getTransport() === 'manual') {
          showAeroError(msg);
          return;
        }
        const notice = $('setup-online-notice');
        if (notice) {
          notice.textContent = msg;
          notice.classList.remove('is-progress');
          notice.classList.remove('hidden');
        }
      }
    });
  }

  // =========================================================================
  // HOME SCREEN
  // =========================================================================

  function renderHome() {
    const saved = loadSavedLocalGame();
    const banner = $('home-resume-banner');
    if (saved) {
      banner.classList.remove('hidden');
      const modeLabel = saved.partners
        ? 'Partners (4P)'
        : saved.mode === 'solo'
        ? `Solo (${capitalize(saved.aiDifficulty)})`
        : `Pass & Play (${saved.playerCount}P)`;
      $('resume-title').textContent = `Resume ${modeLabel}`;
      $('resume-detail').textContent = saved.tracks.map(t => `${t.name}: ${t.score}`).join(' · ') + ` (Hand ${saved.handNumber})`;
    } else {
      banner.classList.add('hidden');
    }

    const tallyWrap = $('home-match-tally');
    const chips = $('home-tally-chips');
    const entries = Object.entries(matchTally).filter(([, v]) => v > 0);
    if (entries.length > 0) {
      tallyWrap.classList.remove('hidden');
      chips.innerHTML = entries
        .sort((a, b) => b[1] - a[1])
        .map(([name, wins]) => `<span class="tally-chip">${escapeHtml(name)}: ${wins}</span>`)
        .join('');
    } else {
      tallyWrap.classList.add('hidden');
    }
  }

  function bindHomeEvents() {
    document.querySelectorAll('[data-open-setup]').forEach(btn => {
      btn.addEventListener('click', () => openSetup(btn.dataset.openSetup));
    });
    $('btn-resume-game').addEventListener('click', () => {
      const saved = loadSavedLocalGame();
      if (saved) resumeSavedGame(saved);
    });
    $('btn-discard-save').addEventListener('click', () => {
      clearSavedLocalGame();
      renderHome();
    });
    $('btn-reset-tally').addEventListener('click', () => {
      matchTally = {};
      saveTally();
      renderHome();
    });
    $('btn-open-help').addEventListener('click', () => openModal('modal-help'));
    $('btn-open-settings-home').addEventListener('click', () => openModal('modal-settings'));
  }

  function resumeSavedGame(saved) {
    clearTimers();
    isOnlineGame = false;
    gameState = saved;
    localSeatIndex = 0;
    selectedDiscardIds = [];
    lastRenderedGameOverId = null;
    showScreen('game');
    renderGame(true);
    scheduleAIIfNeeded();
  }

  // =========================================================================
  // SETUP SCREEN
  // =========================================================================

  function openSetup(mode) {
    setupContext.mode = mode;
    setupContext.onlineTab = 'host';
    setupContext.partnersVia = 'pass';
    setupContext.playerCount = mode === 'partners' ? 4 : 2;
    setupContext.partners = mode === 'partners';

    $('setup-online-notice').classList.add('hidden');
    $('setup-online-notice').classList.remove('is-progress');
    $('setup-scoring-style').value = settings.scoringStyle;
    $('setup-target-score').value = String(settings.targetScore);

    const titles = {
      solo: 'Solo vs Computer',
      pass: 'Pass & Play Setup',
      partners: 'Partners (4 Players)',
      online: 'Online by Room Code',
      aeroplane: 'Aeroplane (No Internet)'
    };
    $('setup-title').textContent = titles[mode] || 'Game Setup';

    // Show/hide relevant setup blocks
    const isRemoteChoice = mode === 'online' || mode === 'aeroplane';
    $('setup-aero-intro').classList.toggle('hidden', mode !== 'aeroplane');
    $('setup-online-tabs').classList.toggle('hidden', !isRemoteChoice);
    const hostTabBtn = document.querySelector('[data-online-tab="host"]');
    const joinTabBtn = document.querySelector('[data-online-tab="join"]');
    if (hostTabBtn && joinTabBtn) {
      hostTabBtn.textContent = mode === 'aeroplane' ? 'Create Aeroplane Game' : 'Host a Room';
      joinTabBtn.textContent = mode === 'aeroplane' ? 'Join Aeroplane Game' : 'Join by Code';
    }
    $('setup-partners-transport').classList.toggle('hidden', mode !== 'partners');
    $('setup-player-count').classList.toggle('hidden', mode !== 'pass' && mode !== 'online' && mode !== 'aeroplane');
    $('setup-ai-diff').classList.toggle('hidden', mode !== 'solo');

    setOnlineTab('host');
    updatePartnersTransportUI();
    updatePlayerCountUI();
    updateAIDiffUI();
    renderSetupPlayers();
    showScreen('setup');
  }

  function setOnlineTab(tab) {
    setupContext.onlineTab = tab;
    document.querySelectorAll('[data-online-tab]').forEach(b => {
      b.classList.toggle('active', b.dataset.onlineTab === tab);
    });
    const isOnlineJoin = setupContext.mode === 'online' && tab === 'join';
    const isAeroJoin = setupContext.mode === 'aeroplane' && tab === 'join';
    $('setup-join-form').classList.toggle('hidden', !isOnlineJoin);
    $('setup-aero-join-form').classList.toggle('hidden', !isAeroJoin);
    $('setup-host-form').classList.toggle('hidden', isOnlineJoin || isAeroJoin);
    if (isOnlineJoin && !$('join-name-input').value) {
      $('join-name-input').value = settings.playerNames[0] || 'Player';
    }
    if (isAeroJoin && !$('aero-join-name-input').value) {
      $('aero-join-name-input').value = settings.playerNames[1] || settings.playerNames[0] || 'Guest';
    }
  }

  function updatePartnersTransportUI() {
    document.querySelectorAll('[data-partners-via]').forEach(b => {
      b.classList.toggle('active', b.dataset.partnersVia === setupContext.partnersVia);
    });
    const isOnlinePartners = setupContext.mode === 'partners' && setupContext.partnersVia === 'online';
    const isAeroPartners = setupContext.mode === 'partners' && setupContext.partnersVia === 'aeroplane';
    if (setupContext.mode === 'aeroplane' || isAeroPartners) {
      $('btn-start-game').textContent = 'Create Aeroplane Game';
    } else if (setupContext.mode === 'online' || isOnlinePartners) {
      $('btn-start-game').textContent = 'Create Online Room';
    } else {
      $('btn-start-game').textContent = 'Deal Cards';
    }
  }

  function updatePlayerCountUI() {
    document.querySelectorAll('#player-count-seg .seg-btn').forEach(b => {
      b.classList.toggle('active', Number(b.dataset.pcount) === setupContext.playerCount);
    });
    const showPartnersCheck =
      (setupContext.mode === 'pass' || setupContext.mode === 'online' || setupContext.mode === 'aeroplane') &&
      setupContext.playerCount === 4;
    $('setup-partners-check-row').classList.toggle('hidden', !showPartnersCheck);
    $('chk-partners-mode').checked = setupContext.partners;
  }

  function updateAIDiffUI() {
    document.querySelectorAll('#ai-diff-seg .seg-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.aidiff === settings.aiDifficulty);
    });
  }

  function renderSetupPlayers() {
    const container = $('setup-players-list');
    const isHostingRemote =
      setupContext.mode === 'online' ||
      setupContext.mode === 'aeroplane' ||
      (setupContext.mode === 'partners' && (setupContext.partnersVia === 'online' || setupContext.partnersVia === 'aeroplane'));

    if (isHostingRemote) {
      container.innerHTML = `
        <label class="field-label" for="host-name-input">Your Name (Host · Seat 1)</label>
        <input id="host-name-input" class="text-input" type="text" maxlength="20" value="${escapeAttr(settings.playerNames[0] || 'Host')}">
      `;
      return;
    }

    const count = setupContext.mode === 'solo' ? 2 : setupContext.playerCount;
    const partners = setupContext.partners && count === 4;
    let html = `<label class="field-label">Players &amp; Peg Colours</label>`;

    for (let i = 0; i < count; i++) {
      const defaultName =
        setupContext.mode === 'solo' && i === 1
          ? `Computer (${capitalize(settings.aiDifficulty)})`
          : settings.playerNames[i] || `Player ${i + 1}`;
      const teamLabel = partners ? (i % 2 === 0 ? 'Team A' : 'Team B') : `Player ${i + 1}`;
      const colorIdx = partners ? (i % 2) : i;
      const curColor = settings.playerColors[colorIdx] || PEG_SWATCHES[colorIdx % PEG_SWATCHES.length];

      html += `<div class="player-setup-row">
        <span class="player-seat-tag">${teamLabel}</span>
        <input type="text" class="text-input setup-name-input" data-pidx="${i}" maxlength="18" value="${escapeAttr(defaultName)}" ${setupContext.mode === 'solo' && i === 1 ? '' : ''}>
        <div class="color-swatches" data-color-group="${colorIdx}">
          ${(!partners || i < 2) ? PEG_SWATCHES.slice(0, 4).map(hex => `
            <button type="button" class="swatch-btn ${hex === curColor ? 'selected' : ''}" data-cidx="${colorIdx}" data-hex="${hex}" style="background:${hex}" aria-label="Peg colour ${hex}"></button>
          `).join('') : `<span class="peg-dot" style="background:${curColor}"></span>`}
        </div>
      </div>`;
    }
    container.innerHTML = html;

    container.querySelectorAll('.swatch-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.cidx);
        settings.playerColors[idx] = btn.dataset.hex;
        saveSettings();
        renderSetupPlayers();
      });
    });
  }

  function bindSetupEvents() {
    $('btn-setup-back').addEventListener('click', () => {
      netMgr.cancelJoin();
      $('btn-join-room').disabled = false;
      $('btn-join-room').textContent = 'Join Room';
      $('setup-online-notice').classList.add('hidden');
      $('setup-online-notice').classList.remove('is-progress');
      renderHome();
      showScreen('home');
    });

    document.querySelectorAll('[data-online-tab]').forEach(btn => {
      btn.addEventListener('click', () => {
        netMgr.cancelJoin();
        $('btn-join-room').disabled = false;
        $('btn-join-room').textContent = 'Join Room';
        $('setup-online-notice').classList.add('hidden');
        $('setup-online-notice').classList.remove('is-progress');
        setOnlineTab(btn.dataset.onlineTab);
      });
    });

    document.querySelectorAll('[data-partners-via]').forEach(btn => {
      btn.addEventListener('click', () => {
        setupContext.partnersVia = btn.dataset.partnersVia;
        updatePartnersTransportUI();
        renderSetupPlayers();
      });
    });

    document.querySelectorAll('#player-count-seg .seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        setupContext.playerCount = Number(btn.dataset.pcount);
        if (setupContext.playerCount !== 4) setupContext.partners = false;
        updatePlayerCountUI();
        renderSetupPlayers();
      });
    });

    $('chk-partners-mode').addEventListener('change', (e) => {
      setupContext.partners = e.target.checked;
      renderSetupPlayers();
    });

    document.querySelectorAll('#ai-diff-seg .seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        settings.aiDifficulty = btn.dataset.aidiff;
        saveSettings();
        updateAIDiffUI();
        renderSetupPlayers();
      });
    });

    $('btn-start-game').addEventListener('click', async () => {
      settings.scoringStyle = $('setup-scoring-style').value;
      settings.targetScore = Number($('setup-target-score').value) === 61 ? 61 : 121;
      saveSettings();
      syncSettingsModalUI();

      const isHostingAeroplane =
        setupContext.mode === 'aeroplane' ||
        (setupContext.mode === 'partners' && setupContext.partnersVia === 'aeroplane');

      if (isHostingAeroplane) {
        const hostName = ($('host-name-input')?.value || settings.playerNames[0] || 'Host').trim();
        settings.playerNames[0] = hostName;
        if (hostName && hostName.toLowerCase() !== 'host') settings.myName = hostName;
        saveSettings();
        $('setup-online-notice').classList.add('hidden');
        const res = netMgr.hostAeroplaneRoom({
          hostName,
          playerCount: setupContext.partners ? 4 : setupContext.playerCount,
          partners: setupContext.partners,
          scoringStyle: settings.scoringStyle,
          targetScore: settings.targetScore,
          doubleSkunk: settings.doubleSkunk,
          aiDifficulty: settings.aiDifficulty,
          colors: settings.playerColors
        });
        if (res.ok) {
          isOnlineGame = true;
          localSeatIndex = 0;
          openAeroplaneHostLobby();
        }
        return;
      }

      const isHostingOnline =
        setupContext.mode === 'online' ||
        (setupContext.mode === 'partners' && setupContext.partnersVia === 'online');

      if (isHostingOnline) {
        const hostName = ($('host-name-input')?.value || settings.playerNames[0] || 'Host').trim();
        settings.playerNames[0] = hostName;
        if (hostName && hostName.toLowerCase() !== 'host') settings.myName = hostName;
        saveSettings();
        $('setup-online-notice').classList.add('hidden');
        $('setup-online-notice').classList.remove('is-progress');
        $('btn-start-game').disabled = true;
        $('btn-start-game').textContent = 'Creating Room…';
        const res = await netMgr.hostRoom({
          hostName,
          playerCount: setupContext.partners ? 4 : setupContext.playerCount,
          partners: setupContext.partners,
          scoringStyle: settings.scoringStyle,
          targetScore: settings.targetScore,
          doubleSkunk: settings.doubleSkunk,
          aiDifficulty: settings.aiDifficulty,
          colors: settings.playerColors
        });
        $('btn-start-game').disabled = false;
        $('btn-start-game').textContent = 'Create Online Room';
        if (res.ok) {
          isOnlineGame = true;
          localSeatIndex = 0;
          showScreen('lobby');
        }
        return;
      }

      // Local game (Solo or Pass & Play)
      const count = setupContext.mode === 'solo' ? 2 : setupContext.playerCount;
      const partners = setupContext.partners && count === 4;
      const nameInputs = document.querySelectorAll('.setup-name-input');
      const players = [];
      for (let i = 0; i < count; i++) {
        const val = (nameInputs[i]?.value || `Player ${i + 1}`).trim();
        if (!(setupContext.mode === 'solo' && i === 1)) {
          settings.playerNames[i] = val;
        }
        const teamIdx = partners ? (i % 2) : i;
        players.push({
          name: val,
          color: settings.playerColors[teamIdx] || E.DEFAULT_PEG_COLORS[teamIdx],
          isAI: setupContext.mode === 'solo' && i === 1
        });
      }
      saveSettings();

      startNewLocalGame({
        mode: setupContext.mode === 'solo' ? 'solo' : 'pass',
        playerCount: count,
        partners,
        aiDifficulty: settings.aiDifficulty,
        scoringStyle: settings.scoringStyle,
        targetScore: settings.targetScore,
        doubleSkunk: settings.doubleSkunk,
        players
      });
    });

    $('join-code-input').addEventListener('input', () => {
      const raw = $('join-code-input').value;
      if (/[?&#=]/.test(raw) || raw.length > 4) {
        const extracted = Net.extractRoomCode(raw);
        if (extracted.length === 4) {
          $('join-code-input').value = extracted;
        }
      }
    });

    $('join-code-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        performOnlineJoin();
      }
    });

    $('join-name-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        performOnlineJoin();
      }
    });

    $('btn-join-room').addEventListener('click', () => {
      performOnlineJoin();
    });

    $('btn-aero-open-join').addEventListener('click', () => {
      const typed = ($('aero-join-name-input').value || '').trim();
      const name = typed || settings.myName || settings.playerNames[0] || 'Guest';
      if (typed && typed.toLowerCase() !== 'guest') {
        settings.myName = typed;
        saveSettings();
      }
      aeroGuestName = name;
      openAeroplaneGuestFlow(name);
    });
  }

  async function performOnlineJoin() {
    const rawCode = $('join-code-input').value;
    const code = Net.extractRoomCode(rawCode);
    if (code.length === 4) {
      $('join-code-input').value = code;
    }
    const typedName = ($('join-name-input').value || '').trim();
    const name = typedName || (settings.myName || '').trim() || 'Guest';
    if (typedName) {
      settings.myName = typedName;
      settings.playerNames[0] = typedName;
      saveSettings();
    }

    $('setup-online-notice').classList.add('hidden');
    $('setup-online-notice').classList.remove('is-progress');
    $('btn-join-room').disabled = true;
    $('btn-join-room').textContent = 'Connecting…';
    const res = await netMgr.joinRoom(code, name);
    if (res && res.cancelled) return;
    $('btn-join-room').disabled = false;
    $('btn-join-room').textContent = 'Join Room';
    if (res.ok) {
      $('setup-online-notice').classList.add('hidden');
      $('setup-online-notice').classList.remove('is-progress');
      isOnlineGame = true;
      localSeatIndex = res.seatIndex;
      if (!res.lobby.started) {
        showScreen('lobby');
      }
    }
  }

  // =========================================================================
  // ONLINE LOBBY
  // =========================================================================

  function renderHostRoomHealth(status) {
    const wrap = $('lobby-room-health');
    const textEl = $('lobby-room-health-text');
    if (!wrap || !textEl) return;
    const isOnlineHost = netMgr && netMgr.getRole() === 'host' && netMgr.getTransport() === 'peerjs';
    if (!isOnlineHost || !status || !status.state) {
      wrap.classList.add('hidden');
      wrap.classList.remove('health-live', 'health-reconnecting', 'health-offline');
      return;
    }
    wrap.classList.remove('hidden', 'health-live', 'health-reconnecting', 'health-offline');
    wrap.classList.add(`health-${status.state}`);
    textEl.textContent = status.text;
  }

  function renderLobby(lobby) {
    if (!lobby) return;
    $('lobby-room-code').textContent = lobby.roomCode;
    const shareBtn = $('btn-copy-link');
    if (shareBtn) {
      shareBtn.dataset.shareUrl = buildRoomJoinLink(lobby.roomCode);
    }
    renderHostRoomHealth(netMgr.getHostRoomStatus());
    const joinedCount = lobby.seats.filter(s => s.connected || s.isAI).length;
    $('lobby-status-text').textContent =
      joinedCount >= lobby.maxPlayers
        ? 'All seats ready! Host can deal.'
        : `Waiting for players (${joinedCount} / ${lobby.maxPlayers} joined)…`;

    const isHost = netMgr.getRole() === 'host';
    $('lobby-host-controls').classList.toggle('hidden', !isHost);
    $('btn-lobby-start').disabled = joinedCount < lobby.maxPlayers;

    const list = $('lobby-seats');
    list.innerHTML = lobby.seats.map((s) => {
      const teamText = lobby.partners ? ` · Team ${s.index % 2 === 0 ? 'A' : 'B'}` : '';
      const badge = s.isAI
        ? `<span class="seat-badge-online">AI Stand-in</span>`
        : s.connected
        ? `<span class="seat-badge-online">Connected</span>`
        : `<span class="seat-badge-waiting">Open Seat</span>`;
      const fillBtn = isHost && !s.connected && !s.isAI
        ? `<button type="button" class="btn btn-secondary btn-sm" data-lobby-ai="${s.index}">Add AI</button>`
        : '';
      return `<div class="lobby-seat-item">
        <div style="display:flex;align-items:center;gap:8px;">
          <span class="peg-dot" style="background:${s.color}"></span>
          <strong>${escapeHtml(s.name || `Seat ${s.index + 1}`)}</strong>
          <span style="font-size:0.8rem;opacity:0.75">${s.index === 0 ? 'Host' : ''}${teamText}</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px;">
          ${fillBtn}
          ${badge}
        </div>
      </div>`;
    }).join('');

    list.querySelectorAll('[data-lobby-ai]').forEach(btn => {
      btn.addEventListener('click', () => {
        netMgr.replaceSeatWithAI(Number(btn.dataset.lobbyAi));
      });
    });
  }

  function bindLobbyEvents() {
    $('btn-lobby-leave').addEventListener('click', () => {
      netMgr.cleanup();
      isOnlineGame = false;
      renderHome();
      showScreen('home');
    });

    $('btn-copy-code').addEventListener('click', () => {
      const code = netMgr.getRoomCode();
      if (code) {
        copyTextToClipboard(code, $('btn-copy-code'), 'Copy Code', 'Copied!');
      }
    });

    $('btn-copy-link').addEventListener('click', () => {
      shareJoinLink();
    });

    $('btn-lobby-start').addEventListener('click', () => {
      const lobby = netMgr.getLobby();
      if (!lobby || netMgr.getRole() !== 'host') return;
      startOnlineHostGame(lobby);
    });
  }

  async function shareJoinLink() {
    const code = netMgr.getRoomCode();
    if (!code) return;
    const url = buildRoomJoinLink(code);
    const btn = $('btn-copy-link');
    if (btn) btn.dataset.shareUrl = url;

    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({
          title: 'Cribbage — Join my room',
          text: `Join my Cribbage game (room ${code})`,
          url
        });
        if (btn) {
          btn.textContent = 'Shared!';
          setTimeout(() => { btn.textContent = 'Share join link'; }, 1600);
        }
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') {
          return;
        }
      }
    }

    copyTextToClipboard(url, btn, 'Share join link', 'Link Copied!');
  }

  // =========================================================================
  // AEROPLANE PAIRING LOBBY, QR SCANNER & MID-GAME RE-PAIR
  // =========================================================================

  function showAeroError(msg) {
    const el = $('aero-error-banner');
    if (!el) return;
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
    } else {
      el.textContent = msg;
      el.classList.remove('hidden');
    }
  }

  function showRepairError(msg) {
    const el = $('repair-error-banner');
    if (!el) return;
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
    } else {
      el.textContent = msg;
      el.classList.remove('hidden');
    }
  }

  function stopCameraScanner() {
    if (activeCameraScanner) {
      try { activeCameraScanner.stop(); } catch (e) {}
      activeCameraScanner = null;
    }
    const box = $('aero-scanner-box');
    if (box) box.classList.add('hidden');
    const rbox = $('repair-scanner-box');
    if (rbox) rbox.classList.add('hidden');
  }

  function startScannerInto({ boxId, videoId, title, onCode, onErr }) {
    stopCameraScanner();
    const box = $(boxId);
    const video = $(videoId);
    if (!box || !video) return;
    if (boxId === 'aero-scanner-box' && $('aero-scanner-title')) {
      $('aero-scanner-title').textContent = title || 'Point camera at QR code';
      $('aero-scanner-hint').textContent = 'Hold steady over the pairing QR code…';
    }
    box.classList.remove('hidden');
    activeCameraScanner = QR.startCameraScanner({
      videoEl: video,
      onScan: (decoded) => {
        stopCameraScanner();
        if (onCode) onCode(decoded);
      },
      onError: (errMsg) => {
        stopCameraScanner();
        if (onErr) onErr(errMsg);
      }
    });
  }

  function copyTextToClipboard(text, btnEl, defaultLabel, copiedLabel = 'Copied!') {
    if (!text) return;
    const flash = () => {
      if (!btnEl) return;
      btnEl.textContent = copiedLabel;
      setTimeout(() => { btnEl.textContent = defaultLabel; }, 1400);
    };
    const fallbackCopy = () => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      } catch (e) {}
      flash();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(flash).catch(fallbackCopy);
    } else {
      fallbackCopy();
    }
  }

  // -------------------------------------------------------------------------
  // AEROPLANE CROSS-TAB HOST BRIDGE & URL FRAGMENT ROUTING (#aero=<payload>)
  // 100% in-browser same-origin IPC (BroadcastChannel + storage fallback),
  // zero external network requests.
  // -------------------------------------------------------------------------

  function getLocalAeroHostSession() {
    if (!netMgr || netMgr.getRole() !== 'host' || netMgr.getTransport() !== 'manual') return null;
    const roomId = netMgr.getRoomCode();
    if (!roomId) return null;
    const pending = netMgr.getPendingAeroHostInfo ? netMgr.getPendingAeroHostInfo() : null;
    const lobby = netMgr.getLobby();
    let seatIdx = pending && pending.seatHint !== null && pending.seatHint !== undefined
      ? pending.seatHint
      : aeroCurrentOfferSeat;
    if ((seatIdx === null || seatIdx === undefined) && repairTargetSeat !== null) {
      seatIdx = repairTargetSeat;
    }
    const slotLabel = seatIdx !== null && seatIdx !== undefined ? `Seat ${seatIdx + 1}` : 'Guest';
    return {
      tabId: TAB_ID,
      roomId,
      pairId: pending ? pending.pairId : '',
      seatIndex: seatIdx,
      slotLabel,
      repairMode: repairTargetSeat !== null,
      started: Boolean(lobby && lobby.started)
    };
  }

  function postAeroBridgeMessage(payload) {
    const msg = Object.assign({ fromTabId: TAB_ID, ts: Date.now() }, payload);
    if (aeroChannel) {
      try { aeroChannel.postMessage(msg); } catch (e) {}
      return;
    }
    try {
      localStorage.setItem(AERO_BRIDGE_STORAGE_KEY, JSON.stringify(msg));
    } catch (e) {}
  }

  function handleAeroBridgeMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.fromTabId === TAB_ID) return;

    if (msg.type === 'aero-ping') {
      const sess = getLocalAeroHostSession();
      if (sess && sess.roomId === msg.roomId) {
        postAeroBridgeMessage({
          type: 'aero-pong',
          reqId: msg.reqId,
          roomId: sess.roomId,
          pairId: sess.pairId,
          seatIndex: sess.seatIndex,
          slotLabel: sess.slotLabel,
          repairMode: sess.repairMode,
          started: sess.started,
          hostTabId: TAB_ID
        });
      }
      return;
    }

    if (msg.type === 'aero-pong' && msg.reqId && pendingBridgeResolvers.has(msg.reqId)) {
      const resolve = pendingBridgeResolvers.get(msg.reqId);
      pendingBridgeResolvers.delete(msg.reqId);
      resolve(msg);
      return;
    }

    if (msg.type === 'aero-answer-incoming') {
      const sess = getLocalAeroHostSession();
      if (sess && sess.roomId === msg.roomId) {
        pendingIncomingAnswer = {
          answerCode: msg.answerCode,
          roomId: msg.roomId,
          pairId: msg.pairId || '',
          slotLabel: sess.slotLabel,
          isLocalTab: true,
          repairMode: sess.repairMode,
          hostTabId: TAB_ID
        };
        if (sess.repairMode) {
          $('repair-answer-input').value = msg.answerCode;
        } else {
          showAeroIncomingAnswerCard(pendingIncomingAnswer);
        }
      }
      return;
    }

    if (msg.type === 'aero-answer-apply') {
      const sess = getLocalAeroHostSession();
      if (!sess || sess.roomId !== msg.roomId) return;
      (async () => {
        const res = await netMgr.completeAeroplanePairing(msg.answerCode);
        if (res.ok) {
          hideAeroIncomingAnswerCard();
          $('aero-host-answer-input').value = '';
          $('aero-host-status').textContent = 'Channel open — finishing handshake…';
        }
        postAeroBridgeMessage({
          type: 'aero-answer-applied',
          reqId: msg.reqId,
          roomId: msg.roomId,
          slotLabel: sess.slotLabel,
          ok: Boolean(res.ok),
          error: res.error || ''
        });
      })();
      return;
    }

    if (msg.type === 'aero-answer-applied') {
      if (msg.reqId && pendingBridgeResolvers.has(msg.reqId)) {
        const resolve = pendingBridgeResolvers.get(msg.reqId);
        pendingBridgeResolvers.delete(msg.reqId);
        resolve(msg);
        return;
      }
      if (msg.ok && pendingIncomingAnswer && pendingIncomingAnswer.roomId === msg.roomId) {
        hideAeroIncomingAnswerCard();
        showAeroNoticeCard({
          title: 'Guest Connected',
          text: `${msg.slotLabel || 'Guest'} has joined Table ${msg.roomId}. Switch back to your host tab to play.`,
          homeLabel: 'Back to Home'
        });
      }
    }
  }

  function initAeroBridge() {
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        aeroChannel = new BroadcastChannel(AERO_CHANNEL_NAME);
        aeroChannel.onmessage = (ev) => handleAeroBridgeMessage(ev.data);
      } catch (e) {
        aeroChannel = null;
      }
    }
    window.addEventListener('storage', (ev) => {
      if (ev.key !== AERO_BRIDGE_STORAGE_KEY || !ev.newValue) return;
      try {
        handleAeroBridgeMessage(JSON.parse(ev.newValue));
      } catch (e) {}
    });
  }

  function queryMatchingAeroHost(roomId, timeoutMs = 450) {
    const local = getLocalAeroHostSession();
    if (local && local.roomId === roomId) {
      return Promise.resolve(Object.assign({ isLocalTab: true }, local));
    }
    return new Promise((resolve) => {
      const reqId = `ping-${TAB_ID}-${++bridgeReqSeq}`;
      const timer = setTimeout(() => {
        pendingBridgeResolvers.delete(reqId);
        resolve(null);
      }, timeoutMs);
      pendingBridgeResolvers.set(reqId, (pong) => {
        clearTimeout(timer);
        resolve(Object.assign({ isLocalTab: false }, pong));
      });
      postAeroBridgeMessage({ type: 'aero-ping', reqId, roomId });
    });
  }

  function sendApplyAnswerToHostTab(roomId, answerCode, timeoutMs = 15000) {
    return new Promise((resolve) => {
      const reqId = `apply-${TAB_ID}-${++bridgeReqSeq}`;
      const timer = setTimeout(() => {
        pendingBridgeResolvers.delete(reqId);
        resolve({ ok: false, error: 'Timed out waiting for the host tab to apply the answer. Switch to your host tab or use the in-game scanner.' });
      }, timeoutMs);
      pendingBridgeResolvers.set(reqId, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });
      postAeroBridgeMessage({ type: 'aero-answer-apply', reqId, roomId, answerCode });
    });
  }

  function hideAeroIncomingAnswerCard() {
    pendingIncomingAnswer = null;
    const card = $('aero-incoming-answer-card');
    if (card) card.classList.add('hidden');
  }

  function showAeroIncomingAnswerCard(info) {
    pendingIncomingAnswer = info;
    hideAeroNoticeCard();
    showAeroError('');
    const slot = info.slotLabel || 'Guest';
    $('aero-incoming-answer-title').textContent = `Apply answer from ${slot}?`;
    $('aero-incoming-answer-detail').textContent = info.isLocalTab
      ? `Table ${info.roomId} · Tap below to complete pairing with ${slot}.`
      : `Table ${info.roomId} is open in this browser. Tap below to connect ${slot}.`;
    const applyBtn = $('btn-aero-apply-incoming');
    applyBtn.disabled = false;
    applyBtn.textContent = `Apply answer from ${slot}`;
    $('aero-incoming-answer-card').classList.remove('hidden');

    if (!info.isLocalTab) {
      $('aero-screen-title').textContent = 'Aeroplane Host';
      const badge = $('aero-table-badge');
      badge.textContent = `Table ${info.roomId}`;
      badge.classList.remove('hidden');
      $('aero-screen-intro').classList.add('hidden');
      $('aero-host-view').classList.add('hidden');
      $('aero-guest-view').classList.add('hidden');
      showScreen('aeroplane');
    }
  }

  function hideAeroNoticeCard() {
    pendingNoticePrimaryAction = null;
    const card = $('aero-notice-card');
    if (card) card.classList.add('hidden');
    const primaryBtn = $('btn-aero-notice-primary');
    if (primaryBtn) primaryBtn.classList.add('hidden');
  }

  function showAeroNoticeCard({ title, text, primaryLabel, onPrimary, homeLabel = 'Back to Home' }) {
    stopCameraScanner();
    hideAeroIncomingAnswerCard();
    showAeroError('');

    $('aero-screen-title').textContent = title || 'Aeroplane Pairing';
    $('aero-table-badge').classList.add('hidden');
    $('aero-screen-intro').classList.add('hidden');
    $('aero-host-view').classList.add('hidden');
    $('aero-guest-view').classList.add('hidden');

    $('aero-notice-title').textContent = title || 'Aeroplane Pairing';
    $('aero-notice-text').textContent = text || '';

    const primaryBtn = $('btn-aero-notice-primary');
    const homeBtn = $('btn-aero-notice-home');
    homeBtn.textContent = homeLabel;

    if (primaryLabel && typeof onPrimary === 'function') {
      pendingNoticePrimaryAction = onPrimary;
      primaryBtn.textContent = primaryLabel;
      primaryBtn.classList.remove('hidden');
      homeBtn.classList.remove('btn-gold', 'full-width');
      homeBtn.classList.add('btn-secondary');
    } else {
      pendingNoticePrimaryAction = null;
      primaryBtn.classList.add('hidden');
      homeBtn.classList.remove('btn-secondary');
      homeBtn.classList.add('btn-gold', 'full-width');
    }

    $('aero-notice-card').classList.remove('hidden');
    showScreen('aeroplane');
  }

  async function applyPendingIncomingAnswer() {
    const info = pendingIncomingAnswer;
    if (!info) return;
    showAeroError('');
    const btn = $('btn-aero-apply-incoming');
    const slot = info.slotLabel || 'Guest';
    btn.disabled = true;
    btn.textContent = 'Connecting…';

    let res;
    if (info.isLocalTab) {
      res = await netMgr.completeAeroplanePairing(info.answerCode);
      if (res.ok) {
        hideAeroIncomingAnswerCard();
        $('aero-host-answer-input').value = '';
        $('aero-host-status').textContent = 'Channel open — finishing handshake…';
        if (info.repairMode && gameState && gameState.phase !== 'gameover') {
          showScreen('game');
        }
        postAeroBridgeMessage({
          type: 'aero-answer-applied',
          roomId: info.roomId,
          slotLabel: slot,
          ok: true
        });
        return;
      }
    } else {
      res = await sendApplyAnswerToHostTab(info.roomId, info.answerCode);
      if (res && res.ok) {
        hideAeroIncomingAnswerCard();
        showAeroNoticeCard({
          title: 'Guest Connected',
          text: `${slot} has joined Table ${info.roomId}. Switch back to your host tab to play.`,
          homeLabel: 'Back to Home'
        });
        return;
      }
    }

    btn.disabled = false;
    btn.textContent = `Apply answer from ${slot}`;
    showAeroError((res && res.error) || 'Could not apply guest answer code.');
  }

  async function handleAeroFragment(rawHash) {
    const raw = String(rawHash || '');
    if (!raw.toLowerCase().includes('#aero=')) return false;

    const payload = AeroCodec.extractPairingCode(raw);
    clearUrlPayload();

    let decoded;
    try {
      decoded = AeroCodec.decodePairingCode(payload);
    } catch (err) {
      showAeroNoticeCard({
        title: 'Invalid Pairing Link',
        text: err.message || 'That Aeroplane pairing link is invalid or incomplete.'
      });
      return true;
    }

    if (decoded.type === 'offer') {
      const startOfferGuest = () => {
        const guestName = (settings.myName && settings.myName.trim()) || settings.playerNames[1] || 'Guest';
        openAeroplaneGuestFlow(guestName);
        $('aero-guest-offer-input').value = payload;
        handleGuestSubmitOffer();
      };

      const hasInMemoryGame = Boolean(gameState && gameState.phase !== 'gameover');
      const savedLocal = !hasInMemoryGame ? loadSavedLocalGame() : null;
      if (!hasInMemoryGame && !savedLocal) {
        startOfferGuest();
      } else {
        showAeroNoticeCard({
          title: 'Aeroplane Table Invite',
          text: `You have a local game in progress. Would you like to join Aeroplane Table ${decoded.roomId} instead?`,
          primaryLabel: 'Join Aeroplane Table',
          onPrimary: startOfferGuest,
          homeLabel: 'Keep Current Game'
        });
      }
      return true;
    }

    // decoded.type === 'answer'
    const hostSession = await queryMatchingAeroHost(decoded.roomId);
    if (!hostSession) {
      showAeroNoticeCard({
        title: 'Host Pairing Code',
        text: UNMATCHED_ANSWER_NOTICE,
        homeLabel: 'Back to Home'
      });
      return true;
    }

    const answerInfo = {
      answerCode: payload,
      roomId: decoded.roomId,
      pairId: decoded.pairId,
      slotLabel: hostSession.slotLabel || 'Guest',
      isLocalTab: Boolean(hostSession.isLocalTab),
      repairMode: Boolean(hostSession.repairMode),
      hostTabId: hostSession.hostTabId || hostSession.tabId
    };

    if (!answerInfo.isLocalTab) {
      // Also notify the live host tab so it shows the same confirm prompt if the user switches tabs
      postAeroBridgeMessage({
        type: 'aero-answer-incoming',
        roomId: decoded.roomId,
        pairId: decoded.pairId,
        answerCode: payload,
        slotLabel: answerInfo.slotLabel
      });
    } else {
      if (answerInfo.repairMode) closeModals();
      showScreen('aeroplane');
    }

    showAeroIncomingAnswerCard(answerInfo);
    return true;
  }

  function openAeroplaneHostLobby() {
    stopCameraScanner();
    hideAeroIncomingAnswerCard();
    hideAeroNoticeCard();
    showAeroError('');
    aeroCurrentOfferSeat = null;
    aeroGeneratingOffer = false;

    $('aero-screen-title').textContent = 'Aeroplane Host';
    $('aero-screen-intro').classList.remove('hidden');
    $('aero-host-view').classList.remove('hidden');
    $('aero-guest-view').classList.add('hidden');
    $('aero-host-answer-input').value = '';

    const lobby = netMgr.getLobby();
    showScreen('aeroplane');
    renderAeroplaneLobby(lobby);
  }

  function openAeroplaneGuestFlow(guestName) {
    stopCameraScanner();
    hideAeroIncomingAnswerCard();
    hideAeroNoticeCard();
    showAeroError('');
    aeroGuestName = guestName || 'Guest';

    $('aero-screen-title').textContent = 'Join Aeroplane Table';
    $('aero-table-badge').classList.add('hidden');
    $('aero-screen-intro').classList.remove('hidden');
    $('aero-host-view').classList.add('hidden');
    $('aero-guest-view').classList.remove('hidden');

    $('aero-guest-step1').classList.remove('hidden');
    $('aero-guest-step2').classList.add('hidden');
    $('aero-guest-connected').classList.add('hidden');
    $('aero-guest-offer-input').value = '';
    $('aero-guest-answer-text').value = '';
    $('aero-guest-wait-status').textContent = 'Waiting for host to scan or paste your answer…';

    showScreen('aeroplane');
  }

  function renderAeroSeatsHtml(lobby, isHost) {
    return lobby.seats.map((s) => {
      const teamText = lobby.partners ? ` · Team ${s.index % 2 === 0 ? 'A' : 'B'}` : '';
      const badge = s.isAI
        ? `<span class="seat-badge-online">AI Stand-in</span>`
        : s.connected
        ? `<span class="seat-badge-online">Connected</span>`
        : `<span class="seat-badge-waiting">Open Seat</span>`;
      const fillBtn = isHost && !s.connected && !s.isAI
        ? `<button type="button" class="btn btn-secondary btn-sm" data-aero-ai="${s.index}">Add AI</button>`
        : '';
      return `<div class="lobby-seat-item">
        <div style="display:flex;align-items:center;gap:8px;">
          <span class="peg-dot" style="background:${s.color}"></span>
          <strong>${escapeHtml(s.name || `Seat ${s.index + 1}`)}</strong>
          <span style="font-size:0.8rem;opacity:0.75">${s.index === 0 ? 'Host' : ''}${teamText}</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px;">
          ${fillBtn}
          ${badge}
        </div>
      </div>`;
    }).join('');
  }

  function renderAeroplaneLobby(lobby) {
    if (!lobby || lobby.transport !== 'manual') return;

    const badge = $('aero-table-badge');
    badge.textContent = `Table ${lobby.roomCode}`;
    badge.classList.remove('hidden');

    const isHost = netMgr.getRole() === 'host';
    if (!isHost) {
      $('aero-guest-step1').classList.add('hidden');
      $('aero-guest-step2').classList.add('hidden');
      $('aero-guest-connected').classList.remove('hidden');
      $('aero-guest-seats').innerHTML = renderAeroSeatsHtml(lobby, false);
      const joinedCount = lobby.seats.filter(s => s.connected || s.isAI).length;
      $('aero-guest-lobby-status').textContent =
        joinedCount >= lobby.maxPlayers
          ? 'All seats ready! Waiting for host to deal…'
          : `Connected (${joinedCount} / ${lobby.maxPlayers} seated). Waiting for host to pair remaining players…`;
      return;
    }

    // Host view
    const seatsWrap = $('aero-host-seats');
    seatsWrap.innerHTML = renderAeroSeatsHtml(lobby, true);
    seatsWrap.querySelectorAll('[data-aero-ai]').forEach(btn => {
      btn.addEventListener('click', () => {
        aeroCurrentOfferSeat = null;
        netMgr.replaceSeatWithAI(Number(btn.dataset.aeroAi));
      });
    });

    const readyCount = lobby.seats.filter(s => s.connected || s.isAI).length;
    $('btn-aero-start').disabled = readyCount < lobby.maxPlayers;

    const nextOpen = lobby.seats.find(s => s.index > 0 && !s.connected && !s.isAI);
    const pairCard = $('aero-host-pair-card');

    if (nextOpen) {
      pairCard.classList.remove('hidden');
      $('aero-host-pair-label').textContent = `Pair Guest (Seat ${nextOpen.index + 1} of ${lobby.maxPlayers})`;
      $('aero-host-status').textContent =
        `${readyCount} / ${lobby.maxPlayers} seated — swap codes to add Seat ${nextOpen.index + 1}.`;

      if (aeroCurrentOfferSeat !== nextOpen.index && !aeroGeneratingOffer) {
        generateHostAeroOffer(nextOpen.index);
      }
    } else {
      pairCard.classList.add('hidden');
      aeroCurrentOfferSeat = null;
      $('aero-host-status').textContent = 'All seats connected! Tap Start Game to deal.';
    }
  }

  async function generateHostAeroOffer(seatIndex) {
    aeroGeneratingOffer = true;
    aeroCurrentOfferSeat = seatIndex;
    showAeroError('');
    $('aero-host-pair-meta').textContent = 'Gathering local address…';
    $('aero-host-offer-text').value = '';
    $('aero-host-answer-input').value = '';

    const res = await netMgr.createAeroplaneOffer(seatIndex);
    aeroGeneratingOffer = false;

    if (!res.ok) {
      aeroCurrentOfferSeat = null;
      $('aero-host-pair-meta').textContent = 'Could not generate code';
      showAeroError(res.error);
      return;
    }

    try {
      const qrUrl = buildAeroPairingUrl(res.offerCode);
      const info = QR.renderToCanvas($('aero-host-qr-canvas'), qrUrl, { sizePx: 280 });
      $('aero-host-offer-text').value = res.offerCode;
      $('aero-host-pair-meta').textContent = `QR v${info.version} (${info.ecLevel}) · ${res.offerCode.length} chars`;
    } catch (err) {
      $('aero-host-offer-text').value = res.offerCode;
      showAeroError('Pairing code created, but QR rendering failed: ' + err.message);
    }
  }

  async function handleHostConnectGuest() {
    const answerCode = AeroCodec.extractPairingCode($('aero-host-answer-input').value);
    showAeroError('');
    const btn = $('btn-aero-connect-guest');
    btn.disabled = true;
    btn.textContent = 'Connecting…';

    const res = await netMgr.completeAeroplanePairing(answerCode);
    btn.disabled = false;
    btn.textContent = 'Connect Guest';

    if (!res.ok) {
      showAeroError(res.error);
      return;
    }
    hideAeroIncomingAnswerCard();
    $('aero-host-answer-input').value = '';
    $('aero-host-status').textContent = 'Channel open — finishing handshake…';
  }

  async function handleGuestSubmitOffer() {
    const offerCode = AeroCodec.extractPairingCode($('aero-guest-offer-input').value);
    showAeroError('');
    const btn = $('btn-aero-make-answer');
    btn.disabled = true;
    btn.textContent = 'Creating Answer…';

    const res = await netMgr.acceptAeroplaneOffer(offerCode, aeroGuestName, (welcomeRes) => {
      if (!welcomeRes.ok) {
        showAeroError(welcomeRes.error || 'Could not join table.');
        return;
      }
      isOnlineGame = true;
      localSeatIndex = welcomeRes.seatIndex;
      if (!welcomeRes.lobby.started) {
        renderAeroplaneLobby(welcomeRes.lobby);
      }
    });

    btn.disabled = false;
    btn.textContent = 'Create Answer Code';

    if (!res.ok) {
      showAeroError(res.error);
      return;
    }

    try {
      const qrUrl = buildAeroPairingUrl(res.answerCode);
      QR.renderToCanvas($('aero-guest-qr-canvas'), qrUrl, { sizePx: 280 });
    } catch (err) {
      showAeroError('Answer created, but QR rendering failed: ' + err.message);
    }
    $('aero-guest-answer-text').value = res.answerCode;
    $('aero-guest-step1').classList.add('hidden');
    $('aero-guest-step2').classList.remove('hidden');
    $('aero-guest-wait-status').textContent = 'Waiting for host to scan or paste your answer…';
  }

  async function openRepairModal(seatIndex) {
    if (!gameState || netMgr.getRole() !== 'host' || netMgr.getTransport() !== 'manual') return;
    repairTargetSeat = seatIndex;
    stopCameraScanner();
    showRepairError('');
    const p = gameState.players[seatIndex];
    $('repair-modal-title').textContent = `Re-pair ${p ? p.name : `Seat ${seatIndex + 1}`}`;
    $('repair-offer-text').value = 'Generating fresh code…';
    $('repair-answer-input').value = '';
    openModal('modal-repair');

    const res = await netMgr.createAeroplaneOffer(seatIndex);
    if (!res.ok) {
      showRepairError(res.error);
      $('repair-offer-text').value = '';
      return;
    }
    try {
      const qrUrl = buildAeroPairingUrl(res.offerCode);
      QR.renderToCanvas($('repair-qr-canvas'), qrUrl, { sizePx: 260 });
    } catch (e) {}
    $('repair-offer-text').value = res.offerCode;
  }

  function closeRepairModal() {
    stopCameraScanner();
    repairTargetSeat = null;
    netMgr.cancelAeroplanePairing();
    closeModals();
  }

  function bindAeroplaneEvents() {
    $('btn-aero-leave').addEventListener('click', () => {
      stopCameraScanner();
      hideAeroIncomingAnswerCard();
      hideAeroNoticeCard();
      netMgr.cleanup();
      isOnlineGame = false;
      aeroCurrentOfferSeat = null;
      renderHome();
      showScreen('home');
    });

    $('btn-aero-apply-incoming').addEventListener('click', () => {
      applyPendingIncomingAnswer();
    });

    $('btn-aero-dismiss-incoming').addEventListener('click', () => {
      const wasRemoteTab = pendingIncomingAnswer && !pendingIncomingAnswer.isLocalTab;
      hideAeroIncomingAnswerCard();
      if (wasRemoteTab) {
        renderHome();
        showScreen('home');
      }
    });

    $('btn-aero-notice-primary').addEventListener('click', () => {
      const action = pendingNoticePrimaryAction;
      hideAeroNoticeCard();
      if (typeof action === 'function') action();
    });

    $('btn-aero-notice-home').addEventListener('click', () => {
      const hadActiveGame = Boolean(gameState && gameState.phase !== 'gameover');
      const savedLocal = !hadActiveGame ? loadSavedLocalGame() : null;
      const hadPrimaryChoice = Boolean(pendingNoticePrimaryAction);
      hideAeroNoticeCard();
      if (hadPrimaryChoice && hadActiveGame) {
        showScreen('game');
        return;
      }
      if (hadPrimaryChoice && savedLocal) {
        resumeSavedGame(savedLocal);
        return;
      }
      renderHome();
      showScreen('home');
    });

    $('btn-aero-scanner-cancel').addEventListener('click', () => stopCameraScanner());
    $('btn-repair-scanner-cancel').addEventListener('click', () => stopCameraScanner());

    $('btn-aero-copy-offer').addEventListener('click', () => {
      copyTextToClipboard($('aero-host-offer-text').value, $('btn-aero-copy-offer'), 'Copy Code');
    });

    $('btn-aero-regen-offer').addEventListener('click', () => {
      const lobby = netMgr.getLobby();
      if (!lobby) return;
      const nextOpen = lobby.seats.find(s => s.index > 0 && !s.connected && !s.isAI);
      if (nextOpen) {
        aeroCurrentOfferSeat = null;
        generateHostAeroOffer(nextOpen.index);
      }
    });

    $('btn-aero-host-scan').addEventListener('click', () => {
      showAeroError('');
      startScannerInto({
        boxId: 'aero-scanner-box',
        videoId: 'aero-scanner-video',
        title: 'Scan Guest Answer QR',
        onCode: (code) => {
          $('aero-host-answer-input').value = QR.extractPayload(code);
          handleHostConnectGuest();
        },
        onErr: (msg) => showAeroError(msg)
      });
    });

    $('btn-aero-connect-guest').addEventListener('click', () => handleHostConnectGuest());

    $('btn-aero-start').addEventListener('click', () => {
      stopCameraScanner();
      const lobby = netMgr.getLobby();
      if (!lobby || netMgr.getRole() !== 'host') return;
      startOnlineHostGame(lobby);
    });

    // Guest controls
    $('btn-aero-guest-scan').addEventListener('click', () => {
      showAeroError('');
      startScannerInto({
        boxId: 'aero-scanner-box',
        videoId: 'aero-scanner-video',
        title: 'Scan Host Offer QR',
        onCode: (code) => {
          $('aero-guest-offer-input').value = QR.extractPayload(code);
          handleGuestSubmitOffer();
        },
        onErr: (msg) => showAeroError(msg)
      });
    });

    $('btn-aero-make-answer').addEventListener('click', () => handleGuestSubmitOffer());

    $('btn-aero-copy-answer').addEventListener('click', () => {
      copyTextToClipboard($('aero-guest-answer-text').value, $('btn-aero-copy-answer'), 'Copy Answer');
    });

    $('btn-aero-guest-reset').addEventListener('click', () => {
      stopCameraScanner();
      netMgr.cancelAeroplanePairing();
      openAeroplaneGuestFlow(aeroGuestName);
    });

    // Mid-game re-pair modal controls
    $('btn-repair-close').addEventListener('click', () => closeRepairModal());
    $('btn-repair-copy-offer').addEventListener('click', () => {
      copyTextToClipboard($('repair-offer-text').value, $('btn-repair-copy-offer'), 'Copy Code');
    });
    $('btn-repair-scan').addEventListener('click', () => {
      showRepairError('');
      startScannerInto({
        boxId: 'repair-scanner-box',
        videoId: 'repair-scanner-video',
        title: 'Scan Guest Answer QR',
        onCode: (code) => {
          $('repair-answer-input').value = QR.extractPayload(code);
          $('btn-repair-connect').click();
        },
        onErr: (msg) => showRepairError(msg)
      });
    });
    $('btn-repair-connect').addEventListener('click', async () => {
      const code = AeroCodec.extractPairingCode($('repair-answer-input').value);
      showRepairError('');
      const btn = $('btn-repair-connect');
      btn.disabled = true;
      btn.textContent = 'Reconnecting…';
      const res = await netMgr.completeAeroplanePairing(code);
      btn.disabled = false;
      btn.textContent = 'Reconnect Player';
      if (!res.ok) {
        showRepairError(res.error);
      }
    });
  }

  function startOnlineHostGame(lobby) {
    clearTimers();
    isOnlineGame = true;
    localSeatIndex = 0;
    selectedDiscardIds = [];
    lastRenderedGameOverId = null;

    gameState = E.createGame({
      mode: 'online',
      playerCount: lobby.maxPlayers,
      partners: lobby.partners,
      aiDifficulty: lobby.aiDifficulty,
      scoringStyle: lobby.scoringStyle,
      targetScore: lobby.targetScore,
      doubleSkunk: lobby.doubleSkunk,
      players: lobby.seats.map(s => ({
        name: s.name || `Player ${s.index + 1}`,
        color: s.color,
        isAI: s.isAI,
        peerId: s.peerId,
        connected: s.connected
      }))
    });
    E.startHand(gameState);
    sound.playCard();
    showScreen('game');
    broadcastAndRenderHost();
    scheduleAIIfNeeded();
  }

  // =========================================================================
  // GAME ENGINE LIFECYCLE & ACTION DISPATCH
  // =========================================================================

  function startNewLocalGame(config) {
    clearTimers();
    isOnlineGame = false;
    localSeatIndex = 0;
    selectedDiscardIds = [];
    lastRenderedGameOverId = null;

    gameState = E.createGame(config);
    E.startHand(gameState);
    sound.playCard();
    persistLocalGame();
    showScreen('game');
    renderGame(true);
    scheduleAIIfNeeded();
  }

  function clearTimers() {
    if (aiTimer) { clearTimeout(aiTimer); aiTimer = null; }
    if (mugginsClaimTimer) { clearInterval(mugginsClaimTimer); mugginsClaimTimer = null; }
    if (mugginsStealTimer) { clearInterval(mugginsStealTimer); mugginsStealTimer = null; }
  }

  function dispatchAction(actorIndex, action) {
    if (!gameState) return;
    if (gameState.mode === 'online' && netMgr.getRole() === 'client') {
      netMgr.sendAction(action);
      return;
    }
    executeActionAuthoritative(actorIndex, action);
  }

  function executeActionAuthoritative(actorIndex, action) {
    if (!gameState) return;
    let res = { ok: false };

    if (action.type === 'discard') {
      res = E.discardToCrib(gameState, actorIndex, action.cardIds);
      if (res.ok) sound.playCard();
    } else if (action.type === 'play_card') {
      res = E.playPeggingCard(gameState, actorIndex, action.cardId);
      if (res.ok) sound.playCard();
    } else if (action.type === 'go') {
      res = E.declareGo(gameState, actorIndex);
    } else if (action.type === 'muggins_claim') {
      res = E.claimMugginsScore(gameState, actorIndex, action.points);
    } else if (action.type === 'muggins_call') {
      res = E.callMuggins(gameState, actorIndex);
      if (res.ok) sound.playMuggins();
    } else if (action.type === 'muggins_pass') {
      res = E.closeMugginsWindow(gameState);
    } else if (action.type === 'show_next') {
      res = E.advanceShow(gameState);
      if (res.ok && res.newHand) sound.playCard();
    } else if (action.type === 'rematch') {
      if (gameState.mode === 'online') {
        const lobby = netMgr.getLobby();
        if (lobby) startOnlineHostGame(lobby);
        return;
      }
      startNewLocalGame({
        mode: gameState.mode,
        playerCount: gameState.playerCount,
        partners: gameState.partners,
        aiDifficulty: gameState.aiDifficulty,
        scoringStyle: settings.scoringStyle,
        targetScore: settings.targetScore,
        doubleSkunk: settings.doubleSkunk,
        players: gameState.players.map(p => ({ name: p.name, color: p.color, isAI: p.isAI }))
      });
      return;
    }

    if (!res.ok) return;

    // Pick strongest banter banner from pending events
    let topBanner = null;
    for (const ev of gameState.pendingEvents) {
      const b = banter.fromEvent(ev, gameState, settings.callouts);
      if (b) topBanner = pickHigherPriorityBanner(topBanner, b);
    }

    selectedDiscardIds = [];
    persistLocalGame();

    if (gameState.mode === 'online' && netMgr.getRole() === 'host') {
      broadcastAndRenderHost(topBanner);
    } else {
      renderGame(false);
      if (topBanner) showCalloutBanner(topBanner);
    }

    scheduleAIIfNeeded();
  }

  function broadcastAndRenderHost(banner = null) {
    if (!gameState) return;
    netMgr.broadcastGameState(gameState, banner);
    renderGame(false);
    if (banner) showCalloutBanner(banner);
  }

  function pickHigherPriorityBanner(current, next) {
    if (!current) return next;
    const rank = {
      ambient: 1, normal: 2, sympathy: 3, heels: 4, knobs: 5,
      muggins: 6, big: 7, twenty_nine: 8, win: 9, skunk: 10, double_skunk: 11
    };
    return (rank[next.style] || 0) >= (rank[current.style] || 0) ? next : current;
  }

  // =========================================================================
  // AI TURN SCHEDULER (Host / Local only)
  // =========================================================================

  function scheduleAIIfNeeded() {
    if (aiTimer) { clearTimeout(aiTimer); aiTimer = null; }
    if (!gameState || gameState.phase === 'gameover') return;
    if (gameState.mode === 'online' && netMgr.getRole() === 'client') return;

    // 1. Discard phase: any AI player who hasn't discarded yet
    if (gameState.phase === 'discard') {
      const aiPlayer = gameState.players.find(p => p.isAI && !p.discarded);
      if (aiPlayer) {
        aiTimer = setTimeout(() => {
          const ids = AI.chooseDiscard(gameState, aiPlayer.index, gameState.aiDifficulty);
          executeActionAuthoritative(aiPlayer.index, { type: 'discard', cardIds: ids });
        }, 420);
      }
      return;
    }

    // 2. Pegging phase: current turn player is AI
    if (gameState.phase === 'pegging') {
      const turnPlayer = gameState.players[gameState.pegging.turnIndex];
      if (turnPlayer && turnPlayer.isAI) {
        aiTimer = setTimeout(() => {
          const cardId = AI.choosePeggingCard(gameState, turnPlayer.index, gameState.aiDifficulty);
          if (cardId) {
            executeActionAuthoritative(turnPlayer.index, { type: 'play_card', cardId });
          } else {
            executeActionAuthoritative(turnPlayer.index, { type: 'go' });
          }
        }, 560);
      }
      return;
    }

    // 3. Show phase in Muggins mode:
    if (gameState.phase === 'show' && gameState.scoringStyle === 'muggins') {
      const entry = gameState.show.queue[gameState.show.currentIndex];
      if (!entry) return;
      const owner = gameState.players[entry.ownerIndex];

      // AI owns the hand and hasn't claimed yet -> AI claims optimally!
      if (owner.isAI && entry.claimed === null) {
        aiTimer = setTimeout(() => {
          executeActionAuthoritative(owner.index, {
            type: 'muggins_claim',
            points: entry.scoreResult.total
          });
        }, 700);
        return;
      }

      // Human underclaimed and an opposing AI is present -> AI may call Muggins!
      if (entry.mugginsOpen) {
        const aiOpp = gameState.players.find(p => p.isAI && p.teamIndex !== owner.teamIndex);
        if (aiOpp && AI.shouldCallMuggins(gameState, gameState.aiDifficulty)) {
          aiTimer = setTimeout(() => {
            if (gameState.phase === 'show') {
              const cur = gameState.show.queue[gameState.show.currentIndex];
              if (cur && cur.mugginsOpen) {
                executeActionAuthoritative(aiOpp.index, { type: 'muggins_call' });
              }
            }
          }, 1100);
        }
      }
    }
  }

  // =========================================================================
  // DETERMINE ACTIVE VIEWER (Respecting Pass-and-Play Privacy!)
  // =========================================================================

  function getActiveViewerIndex() {
    if (!gameState) return 0;
    if (gameState.mode === 'solo') return 0;
    if (gameState.mode === 'online') return localSeatIndex;
    // Pass-and-play:
    if (gameState.privacyGate && gameState.privacyGate.active) return null;
    if (gameState.phase === 'discard') return gameState.discardTurnIndex;
    if (gameState.phase === 'pegging') return gameState.pegging.turnIndex;
    return gameState.dealerIndex;
  }

  // =========================================================================
  // GAME RENDERING
  // =========================================================================

  function renderGame(instantBoard = false) {
    if (!gameState) return;

    // 1. Top bar badges & score pills
    const isAero = gameState.mode === 'online' && netMgr.getTransport() === 'manual';
    const modeLabel = gameState.partners
      ? (isAero ? 'Partners · Aero' : 'Partners')
      : gameState.mode === 'solo'
      ? `Solo · ${capitalize(gameState.aiDifficulty)}`
      : isAero
      ? `Aeroplane (${gameState.playerCount}P)`
      : gameState.mode === 'online'
      ? `Online (${gameState.playerCount}P)`
      : `Pass & Play (${gameState.playerCount}P)`;
    $('game-mode-badge').textContent = modeLabel;

    const roomBadge = $('game-room-badge');
    if (gameState.mode === 'online' && netMgr.getRoomCode()) {
      roomBadge.textContent = isAero ? `Aero ${netMgr.getRoomCode()}` : `Room ${netMgr.getRoomCode()}`;
      roomBadge.classList.remove('hidden');
    } else {
      roomBadge.classList.add('hidden');
    }

    $('game-score-pills').innerHTML = gameState.tracks.map(t => `
      <span class="score-pill">
        <span class="peg-dot" style="background:${t.color}"></span>
        <span>${escapeHtml(t.name)}</span>
        <strong>${t.score}</strong>
      </span>
    `).join('');

    // 2. Dark walnut board & pegs
    boardCtrl.update(gameState, instantBoard);

    // 3. Pass-and-Play Privacy Curtain — STRICTLY UNMOUNT HAND FROM DOM WHEN ACTIVE!
    const curtain = $('privacy-curtain');
    if (gameState.mode === 'pass' && gameState.privacyGate && gameState.privacyGate.active) {
      const nextPlayer = gameState.players[gameState.privacyGate.targetPlayerIndex];
      $('privacy-next-name').textContent = nextPlayer ? nextPlayer.name : 'Next Player';
      $('privacy-reason').textContent =
        gameState.privacyGate.reason === 'discard'
          ? `Select ${E.discardCountForPlayer(gameState)} card${E.discardCountForPlayer(gameState) > 1 ? 's' : ''} for ${gameState.players[gameState.dealerIndex].name}'s crib.`
          : `Your turn to peg (running count: ${gameState.pegging.count}).`;
      curtain.classList.remove('hidden');
      // Guarantee NO player cards are in the DOM while gate is closed
      $('player-hand').innerHTML = '';
      $('active-player-name').textContent = 'Hidden';
      $('btn-discard-confirm').classList.add('hidden');
      $('btn-declare-go').classList.add('hidden');
      return;
    } else {
      curtain.classList.add('hidden');
    }

    const viewerIdx = getActiveViewerIndex();
    const isHostOnline = gameState.mode === 'online' && netMgr.getRole() === 'host';

    // 4. Opponents strip
    renderOpponentsBar(viewerIdx, isHostOnline);

    // 5. Starter & Crib
    renderStarterAndCrib();

    // 6. Center Play Area (Pegging vs Show)
    if (gameState.phase === 'show') {
      $('pegging-view').classList.add('hidden');
      $('show-view').classList.remove('hidden');
      renderShowView();
    } else {
      $('show-view').classList.add('hidden');
      $('pegging-view').classList.remove('hidden');
      renderPeggingView(viewerIdx);
    }

    // 7. History ticker
    $('history-ticker').textContent =
      gameState.history.length > 0
        ? gameState.history[0].text
        : `Hand ${gameState.handNumber} · ${gameState.players[gameState.dealerIndex].name}'s crib`;

    // 8. Bottom Hand Dock
    renderHandDock(viewerIdx);

    // 9. Game Over Modal
    if (gameState.phase === 'gameover' && gameState.winner) {
      if (lastRenderedGameOverId !== gameState.id) {
        lastRenderedGameOverId = gameState.id;
        recordMatchWin(gameState.winner.name);
        if (gameState.winner.skunk || gameState.winner.doubleSkunk) {
          sound.playSkunk();
        } else {
          sound.playCelebrate();
        }
        setTimeout(() => openGameOverModal(), 1100);
      }
    }
  }

  function renderOpponentsBar(viewerIdx, isHostOnline) {
    const bar = $('opponents-bar');
    const others = gameState.players.filter(p => p.index !== viewerIdx);
    bar.innerHTML = others.map(p => {
      const isTurn =
        (gameState.phase === 'pegging' && gameState.pegging.turnIndex === p.index) ||
        (gameState.phase === 'discard' && !p.discarded && (gameState.mode !== 'pass' || gameState.discardTurnIndex === p.index));
      const isDealer = p.index === gameState.dealerIndex;
      const cardsLeft = gameState.phase === 'pegging' ? p.pegHand.length : p.hand.length;
      const disconnected = gameState.mode === 'online' && !p.connected && !p.isAI;
      const isAeroHost = isHostOnline && netMgr.getTransport() === 'manual';
      const repairBtn = isAeroHost && disconnected
        ? `<button type="button" class="btn btn-gold btn-ai-takeover" data-repair-seat="${p.index}" title="Re-pair dropped player">Re-pair</button>`
        : '';
      const replaceBtn = isHostOnline && !p.isAI && (disconnected || gameState.phase !== 'gameover')
        ? `<button type="button" class="btn btn-crimson btn-ai-takeover" data-replace-ai="${p.index}" title="Replace with AI stand-in">${disconnected ? 'Replace w/ AI' : 'AI Stand-in'}</button>`
        : '';
      return `<div class="opp-chip ${isTurn ? 'is-turn' : ''} ${disconnected ? 'is-disconnected' : ''}">
        <span class="peg-dot" style="background:${p.color}"></span>
        <strong>${escapeHtml(p.name)}</strong>
        ${isDealer ? '<span class="dealer-chip">DEALER</span>' : ''}
        <span class="opp-cards-mini">${cardsLeft} card${cardsLeft === 1 ? '' : 's'}</span>
        ${disconnected ? '<span style="color:#fca5a5;font-weight:800;font-size:0.74rem;">Offline</span>' : ''}
        ${repairBtn}
        ${replaceBtn}
      </div>`;
    }).join('');

    bar.querySelectorAll('[data-repair-seat]').forEach(btn => {
      btn.addEventListener('click', () => {
        openRepairModal(Number(btn.dataset.repairSeat));
      });
    });

    bar.querySelectorAll('[data-replace-ai]').forEach(btn => {
      btn.addEventListener('click', () => {
        const seatIdx = Number(btn.dataset.replaceAi);
        if (netMgr.replaceSeatWithAI(seatIdx)) {
          renderGame(false);
          scheduleAIIfNeeded();
        }
      });
    });
  }

  function renderStarterAndCrib() {
    const starterSlot = $('starter-slot');
    if (gameState.starter) {
      starterSlot.innerHTML = '';
      starterSlot.appendChild(createCardElement(gameState.starter, { size: 'sm' }));
    } else {
      starterSlot.innerHTML = '';
      starterSlot.appendChild(createCardBackElement('sm'));
    }

    const dealerName = gameState.players[gameState.dealerIndex].name;
    $('crib-owner-label').textContent = `${dealerName}'s Crib`;
    const cribSlot = $('crib-slot');
    cribSlot.innerHTML = '';
    if (gameState.crib.length > 0) {
      cribSlot.appendChild(createCardBackElement('sm'));
      const badge = document.createElement('span');
      badge.className = 'crib-count-badge';
      badge.textContent = String(gameState.crib.length);
      cribSlot.appendChild(badge);
    }
  }

  function renderPeggingView(viewerIdx) {
    $('peg-count-value').textContent = String(gameState.pegging.count);

    const pile = $('pegging-pile');
    pile.innerHTML = '';
    if (gameState.pegging.sequence.length === 0) {
      pile.innerHTML = `<span class="pegging-empty">${
        gameState.phase === 'discard' ? 'Select cards to feed the crib' : 'Lead any card to start the count'
      }</span>`;
    } else {
      for (const entry of gameState.pegging.sequence) {
        const cardEl = createCardElement(entry.card, { size: 'md' });
        const ownerDot = document.createElement('span');
        ownerDot.className = 'peg-owner-tag';
        ownerDot.style.background = gameState.players[entry.playerIndex].color;
        cardEl.appendChild(ownerDot);
        pile.appendChild(cardEl);
      }
    }

    const prompt = $('turn-prompt');
    if (gameState.phase === 'discard') {
      const me = gameState.players[viewerIdx];
      const needed = E.discardCountForPlayer(gameState);
      if (me && !me.discarded) {
        prompt.textContent = `Tap ${needed} card${needed > 1 ? 's' : ''} to discard to ${gameState.players[gameState.dealerIndex].name}'s crib (${selectedDiscardIds.length}/${needed})`;
      } else {
        prompt.textContent = 'Waiting for other players to discard…';
      }
    } else if (gameState.phase === 'pegging') {
      const turnPlayer = gameState.players[gameState.pegging.turnIndex];
      if (turnPlayer.index === viewerIdx) {
        const legal = E.getLegalPeggingCards(gameState, viewerIdx);
        prompt.textContent = legal.length > 0
          ? `Your turn — tap a card to play (count ${gameState.pegging.count})`
          : `No card fits 31 — tap Say "Go"`;
      } else {
        prompt.textContent = gameState.pegging.lastEventText || `${turnPlayer.name}'s turn…`;
      }
    } else if (gameState.phase === 'gameover') {
      prompt.textContent = `${gameState.winner.name} pegged out!`;
    }
  }

  function renderShowView() {
    const entry = gameState.show.queue[gameState.show.currentIndex];
    if (!entry) return;

    const owner = gameState.players[entry.ownerIndex];
    $('show-owner-badge').textContent = entry.isCrib
      ? `${owner.name}'s Crib`
      : `${owner.name}'s Hand`;
    $('show-order-badge').textContent = `Counting ${gameState.show.currentIndex + 1} of ${gameState.show.queue.length}`;

    // Render 4 cards + starter
    const row = $('show-cards-row');
    row.innerHTML = '';
    for (const c of entry.cards) {
      const isNobs = highlightNobsCardId && c.id === highlightNobsCardId;
      row.appendChild(createCardElement(c, { size: 'md', nobsHighlight: isNobs }));
    }
    if (gameState.starter) {
      const sep = document.createElement('span');
      sep.className = 'show-plus-sep';
      sep.textContent = '+';
      row.appendChild(sep);
      row.appendChild(createCardElement(gameState.starter, { size: 'md' }));
    }

    const isAuto = gameState.scoringStyle === 'auto';
    $('show-auto-panel').classList.toggle('hidden', !isAuto);
    $('show-muggins-panel').classList.toggle('hidden', isAuto);

    if (isAuto) {
      stopMugginsTimers();
      const res = entry.scoreResult;
      $('show-total-badge').textContent = `${res.total} pt${res.total === 1 ? '' : 's'}`;
      $('show-chant').textContent = res.chant;
      $('show-items-list').innerHTML = res.items.length > 0
        ? res.items.map(it => `<li>${escapeHtml(it.label)} <strong>+${it.points}</strong></li>`).join('')
        : '<li>No scoring combinations (0 pts)</li>';

      const isLast = gameState.show.currentIndex === gameState.show.queue.length - 1;
      const canAdvance = gameState.mode !== 'online' || netMgr.getRole() === 'host';
      $('btn-show-next').textContent = isLast ? 'Deal Next Hand' : 'Next Hand →';
      $('btn-show-next').classList.toggle('hidden', !canAdvance);
    } else {
      renderMugginsPanel(entry);
    }
  }

  function stopMugginsTimers() {
    if (mugginsClaimTimer) { clearInterval(mugginsClaimTimer); mugginsClaimTimer = null; }
    if (mugginsStealTimer) { clearInterval(mugginsStealTimer); mugginsStealTimer = null; }
  }

  function renderMugginsPanel(entry) {
    const owner = gameState.players[entry.ownerIndex];
    const claimBox = $('muggins-claim-box');
    const stealBox = $('muggins-steal-box');
    const resolvedBox = $('muggins-resolved-box');

    const viewerIdx = getActiveViewerIndex();
    const canClaimHere =
      !owner.isAI &&
      (gameState.mode !== 'online' || viewerIdx === entry.ownerIndex);

    // State 1: Waiting for owner to claim
    if (entry.claimed === null) {
      claimBox.classList.remove('hidden');
      stealBox.classList.add('hidden');
      resolvedBox.classList.add('hidden');

      if (owner.isAI) {
        $('muggins-claim-prompt').textContent = `${owner.name} is counting their ${entry.isCrib ? 'crib' : 'hand'}…`;
        $('btn-submit-claim').disabled = true;
      } else if (!canClaimHere) {
        $('muggins-claim-prompt').textContent = `Waiting for ${owner.name} to claim points…`;
        $('btn-submit-claim').disabled = true;
      } else {
        $('muggins-claim-prompt').textContent = `${owner.name}: count your ${entry.isCrib ? 'crib' : 'hand'} and claim your points!`;
        $('btn-submit-claim').disabled = false;
        startMugginsClaimCountdown(entry.ownerIndex);
      }
      return;
    }

    // State 2: Owner under-claimed -> Muggins Steal Window open!
    if (entry.mugginsOpen) {
      claimBox.classList.add('hidden');
      stealBox.classList.remove('hidden');
      resolvedBox.classList.add('hidden');

      $('muggins-steal-prompt').textContent =
        `${owner.name} claimed ${entry.claimed}. Missed points on the table — call Muggins to steal!`;

      const btnsWrap = $('muggins-steal-buttons');
      const opponents = gameState.players.filter(p => p.teamIndex !== owner.teamIndex);

      if (gameState.mode === 'online') {
        const me = gameState.players[localSeatIndex];
        const canISteal = me && me.teamIndex !== owner.teamIndex;
        btnsWrap.innerHTML = canISteal
          ? `<button type="button" class="btn btn-crimson btn-lg" data-muggins-caller="${me.index}">MUGGINS! Steal Missed Points</button>`
          : `<span style="opacity:0.8">Opponents may call Muggins…</span>`;
      } else {
        // Solo or Pass-and-Play: show Muggins button for each human opponent
        const humanOpps = opponents.filter(p => !p.isAI);
        if (humanOpps.length > 0) {
          btnsWrap.innerHTML = humanOpps.map(opp =>
            `<button type="button" class="btn btn-crimson btn-lg" data-muggins-caller="${opp.index}">MUGGINS! (${escapeHtml(opp.name)})</button>`
          ).join('');
        } else {
          btnsWrap.innerHTML = `<span style="opacity:0.85">${opponents[0]?.name || 'Opponent'} is inspecting your count…</span>`;
        }
      }

      btnsWrap.querySelectorAll('[data-muggins-caller]').forEach(b => {
        b.addEventListener('click', () => {
          stopMugginsTimers();
          dispatchAction(Number(b.dataset.mugginsCaller), { type: 'muggins_call' });
        });
      });

      const canPass = gameState.mode !== 'online' || netMgr.getRole() === 'host';
      $('btn-muggins-pass').classList.toggle('hidden', !canPass);
      startMugginsStealCountdown();
      return;
    }

    // State 3: Resolved — show full breakdown + Continue
    stopMugginsTimers();
    claimBox.classList.add('hidden');
    stealBox.classList.add('hidden');
    resolvedBox.classList.remove('hidden');

    const res = entry.scoreResult;
    let verdict;
    if (entry.mugginsStolen > 0) {
      const thief = gameState.players[entry.mugginsWinnerIndex].name;
      verdict = `MUGGINS! ${owner.name} claimed ${entry.credited} of ${res.total} — ${thief} stole ${entry.mugginsStolen}!`;
    } else if (entry.overclaimed) {
      verdict = `${owner.name} claimed ${entry.claimed}, corrected to actual ${res.total} pts.`;
    } else if (entry.credited < res.total) {
      verdict = `${owner.name} claimed ${entry.credited} of ${res.total} (nobody called Muggins!).`;
    } else {
      verdict = `Spot on! ${owner.name} claimed ${res.total} pts.`;
    }

    $('muggins-resolved-verdict').textContent = verdict;
    $('muggins-resolved-chant').textContent = res ? res.chant : '';
    $('muggins-resolved-list').innerHTML = res && res.items.length > 0
      ? res.items.map(it => `<li>${escapeHtml(it.label)} <strong>+${it.points}</strong></li>`).join('')
      : '<li>0 points</li>';

    const isLast = gameState.show.currentIndex === gameState.show.queue.length - 1;
    const canAdvance = gameState.mode !== 'online' || netMgr.getRole() === 'host';
    $('btn-muggins-next').textContent = isLast ? 'Deal Next Hand' : 'Next Hand →';
    $('btn-muggins-next').classList.toggle('hidden', !canAdvance);
  }

  function startMugginsClaimCountdown(ownerIdx) {
    if (mugginsClaimTimer) return;
    const durationMs = 25000;
    mugginsClaimEndTs = Date.now() + durationMs;
    const bar = $('muggins-timer-bar');
    bar.style.width = '100%';
    mugginsClaimTimer = setInterval(() => {
      const left = Math.max(0, mugginsClaimEndTs - Date.now());
      bar.style.width = `${(left / durationMs) * 100}%`;
      if (left <= 0) {
        stopMugginsTimers();
        const val = parseInt($('input-claim-value').value, 10) || 0;
        dispatchAction(ownerIdx, { type: 'muggins_claim', points: val });
      }
    }, 200);
  }

  function startMugginsStealCountdown() {
    if (mugginsStealTimer) return;
    const durationMs = 10000;
    mugginsStealEndTs = Date.now() + durationMs;
    const bar = $('muggins-steal-timer-bar');
    bar.style.width = '100%';
    mugginsStealTimer = setInterval(() => {
      const left = Math.max(0, mugginsStealEndTs - Date.now());
      bar.style.width = `${(left / durationMs) * 100}%`;
      if (left <= 0) {
        stopMugginsTimers();
        if (gameState.mode !== 'online' || netMgr.getRole() === 'host') {
          dispatchAction(0, { type: 'muggins_pass' });
        }
      }
    }, 200);
  }

  function renderHandDock(viewerIdx) {
    const handEl = $('player-hand');
    const discardBtn = $('btn-discard-confirm');
    const goBtn = $('btn-declare-go');

    if (viewerIdx === null || !gameState.players[viewerIdx]) {
      handEl.innerHTML = '';
      discardBtn.classList.add('hidden');
      goBtn.classList.add('hidden');
      return;
    }

    const player = gameState.players[viewerIdx];
    $('active-player-dot').style.background = player.color;
    $('active-player-name').textContent = player.name;
    $('active-dealer-tag').classList.toggle('hidden', player.index !== gameState.dealerIndex);

    handEl.innerHTML = '';
    discardBtn.classList.add('hidden');
    goBtn.classList.add('hidden');

    if (gameState.phase === 'discard') {
      const needed = E.discardCountForPlayer(gameState);
      const canAct = !player.discarded && !player.isAI && (gameState.mode !== 'pass' || gameState.discardTurnIndex === viewerIdx);

      for (const card of player.hand) {
        if (card.hidden) continue;
        const selected = selectedDiscardIds.includes(card.id);
        const el = createCardElement(card, {
          interactive: canAct,
          selected,
          disabled: !canAct
        });
        if (canAct) {
          el.addEventListener('click', () => toggleDiscardCard(card.id, needed));
        }
        handEl.appendChild(el);
      }

      if (canAct) {
        discardBtn.classList.remove('hidden');
        discardBtn.disabled = selectedDiscardIds.length !== needed;
        discardBtn.textContent = `Send ${needed} to Crib`;
      }
      return;
    }

    if (gameState.phase === 'pegging') {
      const isMyTurn = gameState.pegging.turnIndex === viewerIdx && !player.isAI;
      const legalIds = new Set(E.getLegalPeggingCards(gameState, viewerIdx).map(c => c.id));

      for (const card of player.pegHand) {
        if (card.hidden) continue;
        const playable = isMyTurn && legalIds.has(card.id);
        const el = createCardElement(card, {
          interactive: playable,
          disabled: isMyTurn ? !playable : false
        });
        if (playable) {
          el.addEventListener('click', () => {
            dispatchAction(viewerIdx, { type: 'play_card', cardId: card.id });
          });
        }
        handEl.appendChild(el);
      }

      if (isMyTurn && legalIds.size === 0) {
        goBtn.classList.remove('hidden');
      }
      return;
    }

    // In Show or Game Over, show viewer's full 4-card hand calmly
    for (const card of player.hand) {
      if (card.hidden) continue;
      handEl.appendChild(createCardElement(card, { disabled: false }));
    }
  }

  function toggleDiscardCard(cardId, maxSelect) {
    const idx = selectedDiscardIds.indexOf(cardId);
    if (idx >= 0) {
      selectedDiscardIds.splice(idx, 1);
    } else {
      if (selectedDiscardIds.length >= maxSelect) {
        selectedDiscardIds.shift();
      }
      selectedDiscardIds.push(cardId);
    }
    sound.playCard();
    renderGame(false);
  }

  // =========================================================================
  // CRISP CODE-DRAWN CARD BUILDERS
  // =========================================================================

  function createCardElement(card, opts = {}) {
    const isRed = card.suit === 'H' || card.suit === 'D';
    const rankStr = E.RANK_LABELS[card.rank];
    const suitSym = E.SUIT_SYMBOLS[card.suit];

    const btn = document.createElement(opts.interactive ? 'button' : 'div');
    if (opts.interactive) btn.type = 'button';
    btn.className = [
      'playing-card',
      isRed ? 'is-red' : '',
      opts.size ? `card-${opts.size}` : '',
      opts.interactive ? 'is-interactive' : '',
      opts.selected ? 'is-selected' : '',
      opts.disabled ? 'is-disabled' : '',
      opts.nobsHighlight ? 'nobs-highlight' : ''
    ].filter(Boolean).join(' ');
    btn.dataset.cardId = card.id;
    btn.setAttribute('aria-label', `${rankStr} of ${E.SUIT_NAMES[card.suit]}`);
    if (opts.interactive && opts.disabled) btn.disabled = true;

    btn.innerHTML = `
      <span class="card-corner top">
        <span class="card-rank">${rankStr}</span>
        <span class="card-suit-sm">${suitSym}</span>
      </span>
      <span class="card-center-pip" aria-hidden="true">${suitSym}</span>
      <span class="card-corner bottom" aria-hidden="true">
        <span class="card-rank">${rankStr}</span>
        <span class="card-suit-sm">${suitSym}</span>
      </span>
    `;
    return btn;
  }

  function createCardBackElement(size = 'sm') {
    const div = document.createElement('div');
    div.className = `playing-card card-back card-${size}`;
    div.innerHTML = `<div class="card-back-inner">♣</div>`;
    return div;
  }

  // =========================================================================
  // CALL-OUT BANNERS, SKUNK WALK & CONFETTI
  // =========================================================================

  function showCalloutBanner(banner) {
    if (!banner || settings.callouts === 'off') return;
    const layer = $('callout-layer');
    if (calloutHideTimer) clearTimeout(calloutHideTimer);

    layer.innerHTML = '';
    const box = document.createElement('div');
    box.className = `callout-banner style-${banner.style || 'normal'}`;
    box.innerHTML = `
      <div class="callout-headline">${escapeHtml(banner.headline)}</div>
      ${banner.subline ? `<div class="callout-subline">${escapeHtml(banner.subline)}</div>` : ''}
    `;
    layer.appendChild(box);

    if (banner.shake) {
      const screenEl = screens.game;
      screenEl.classList.remove('screen-shake');
      void screenEl.offsetWidth;
      screenEl.classList.add('screen-shake');
    }

    if (banner.highlightCardId) {
      highlightNobsCardId = banner.highlightCardId;
      if (gameState && gameState.phase === 'show') renderShowView();
      setTimeout(() => { highlightNobsCardId = null; }, 2200);
    }

    if (banner.confetti) {
      launchConfetti();
      sound.playCelebrate();
    }

    if (banner.skunkWalk) {
      triggerSkunkStrut();
    }

    const dur = banner.duration || 1200;
    calloutHideTimer = setTimeout(() => {
      box.classList.add('callout-out');
      setTimeout(() => {
        if (layer.contains(box)) layer.innerHTML = '';
      }, 260);
    }, dur);
  }

  function triggerSkunkStrut() {
    const stage = $('skunk-stage');
    stage.classList.remove('hidden');
    const walker = stage.querySelector('.skunk-walker');
    walker.style.animation = 'none';
    void walker.offsetWidth;
    walker.style.animation = '';
    setTimeout(() => stage.classList.add('hidden'), 3600);
  }

  function launchConfetti() {
    const canvas = $('confetti-canvas');
    canvas.classList.remove('hidden');
    const ctx = canvas.getContext('2d');
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;

    const colors = ['#f2cf72', '#d4a438', '#ef4444', '#22c55e', '#38bdf8', '#ffffff'];
    const particles = Array.from({ length: 90 }, () => ({
      x: Math.random() * canvas.width,
      y: -20 - Math.random() * 140,
      vx: (Math.random() - 0.5) * 4.5,
      vy: 2.4 + Math.random() * 4.2,
      size: 6 + Math.random() * 6,
      rot: Math.random() * Math.PI * 2,
      vrot: (Math.random() - 0.5) * 0.25,
      color: colors[Math.floor(Math.random() * colors.length)]
    }));

    const start = performance.now();
    function frame(now) {
      const elapsed = now - start;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (const p of particles) {
        p.x += p.vx;
        p.y += p.vy;
        p.vy += 0.06;
        p.rot += p.vrot;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillStyle = p.color;
        ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.6);
        ctx.restore();
      }
      if (elapsed < 2600) {
        requestAnimationFrame(frame);
      } else {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        canvas.classList.add('hidden');
      }
    }
    requestAnimationFrame(frame);
  }

  // =========================================================================
  // GAME EVENTS & MODALS
  // =========================================================================

  function bindGameEvents() {
    $('btn-game-home').addEventListener('click', () => {
      clearTimers();
      if (gameState && gameState.mode === 'online') {
        netMgr.cleanup();
        isOnlineGame = false;
      } else {
        persistLocalGame();
      }
      renderHome();
      showScreen('home');
    });

    $('btn-game-settings').addEventListener('click', () => openModal('modal-settings'));
    $('btn-game-history').addEventListener('click', () => {
      const list = $('history-full-list');
      list.innerHTML = gameState && gameState.history.length > 0
        ? gameState.history.map(h => `<li><strong>Hand ${h.hand}:</strong> ${escapeHtml(h.text)}</li>`).join('')
        : '<li>No scoring events yet.</li>';
      openModal('modal-history');
    });

    $('btn-discard-confirm').addEventListener('click', () => {
      const viewerIdx = getActiveViewerIndex();
      if (viewerIdx === null) return;
      dispatchAction(viewerIdx, { type: 'discard', cardIds: selectedDiscardIds.slice() });
    });

    $('btn-declare-go').addEventListener('click', () => {
      const viewerIdx = getActiveViewerIndex();
      if (viewerIdx === null) return;
      dispatchAction(viewerIdx, { type: 'go' });
    });

    $('btn-reveal-hand').addEventListener('click', () => {
      if (!gameState) return;
      E.revealPrivacyGate(gameState);
      persistLocalGame();
      renderGame(false);
    });

    $('btn-show-next').addEventListener('click', () => {
      dispatchAction(localSeatIndex, { type: 'show_next' });
    });

    $('btn-muggins-next').addEventListener('click', () => {
      $('input-claim-value').value = '0';
      dispatchAction(localSeatIndex, { type: 'show_next' });
    });

    // Muggins claim controls
    const claimInput = $('input-claim-value');
    $('btn-claim-minus').addEventListener('click', () => {
      claimInput.value = String(Math.max(0, (parseInt(claimInput.value, 10) || 0) - 1));
    });
    $('btn-claim-plus').addEventListener('click', () => {
      claimInput.value = String(Math.min(29, (parseInt(claimInput.value, 10) || 0) + 1));
    });

    // Quick claim chips for common cribbage scores
    const quickVals = [0, 2, 4, 6, 8, 10, 12, 16, 20, 24];
    $('claim-quick-row').innerHTML = quickVals
      .map(v => `<button type="button" class="btn btn-secondary quick-claim-btn" data-qval="${v}">${v}</button>`)
      .join('');
    $('claim-quick-row').querySelectorAll('[data-qval]').forEach(btn => {
      btn.addEventListener('click', () => {
        claimInput.value = btn.dataset.qval;
      });
    });

    $('btn-submit-claim').addEventListener('click', () => {
      if (!gameState || gameState.phase !== 'show') return;
      const entry = gameState.show.queue[gameState.show.currentIndex];
      if (!entry) return;
      stopMugginsTimers();
      const val = parseInt(claimInput.value, 10) || 0;
      dispatchAction(entry.ownerIndex, { type: 'muggins_claim', points: val });
    });

    $('btn-muggins-pass').addEventListener('click', () => {
      stopMugginsTimers();
      dispatchAction(localSeatIndex, { type: 'muggins_pass' });
    });
  }

  function openModal(modalId) {
    $('modal-backdrop').classList.remove('hidden');
    document.querySelectorAll('#modal-backdrop > .modal-box').forEach(box => {
      box.classList.toggle('hidden', box.id !== modalId);
    });
  }

  function closeModals() {
    $('modal-backdrop').classList.add('hidden');
    document.querySelectorAll('#modal-backdrop > .modal-box').forEach(b => b.classList.add('hidden'));
  }

  function openGameOverModal() {
    if (!gameState || !gameState.winner) return;
    const w = gameState.winner;
    $('go-badge').textContent = w.doubleSkunk ? 'DOUBLE SKUNK!' : w.skunk ? 'SKUNKED!' : 'PEGGED OUT!';
    $('go-winner-title').textContent = `${w.name} Wins!`;

    const skunkEl = $('go-skunk-line');
    if (w.doubleSkunk) {
      skunkEl.textContent = `Double skunk on ${w.doubleSkunkedTracks.join(', ')} (under ${gameState.doubleSkunkLine})!`;
      skunkEl.classList.remove('hidden');
    } else if (w.skunk) {
      skunkEl.textContent = `Skunked ${w.skunkedTracks.join(', ')} (under ${gameState.skunkLine})!`;
      skunkEl.classList.remove('hidden');
    } else {
      skunkEl.classList.add('hidden');
    }

    $('go-scores').innerHTML = gameState.tracks
      .slice()
      .sort((a, b) => b.score - a.score)
      .map(t => `<div class="go-score-row">
        <span><span class="peg-dot" style="background:${t.color};margin-right:6px;"></span>${escapeHtml(t.name)}</span>
        <span>${t.score} / ${gameState.targetScore}</span>
      </div>`).join('');

    const big = gameState.stats.biggestHand;
    $('go-highlights').innerHTML = `
      <div class="go-score-row"><span>Hands played</span><span>${gameState.stats.handsPlayed}</span></div>
      <div class="go-score-row"><span>Biggest hand</span><span>${big.points > 0 ? `${big.points} (${escapeHtml(big.playerName)}${big.isCrib ? ' crib' : ''})` : '—'}</span></div>
      <div class="go-score-row"><span>Winning blow</span><span>${escapeHtml(w.reason)}</span></div>
      ${gameState.stats.mugginsSteals > 0 ? `<div class="go-score-row"><span>Muggins steals</span><span>${gameState.stats.mugginsSteals}</span></div>` : ''}
    `;

    const tallyEntries = Object.entries(matchTally).filter(([, v]) => v > 0);
    $('go-tally').innerHTML = `<strong>Session Match Tally</strong><div class="tally-chips" style="margin-top:6px;">` +
      tallyEntries.map(([n, c]) => `<span class="tally-chip">${escapeHtml(n)}: ${c}</span>`).join('') +
      `</div>`;

    const canRematch = gameState.mode !== 'online' || netMgr.getRole() === 'host';
    $('btn-rematch').classList.toggle('hidden', !canRematch);
    openModal('modal-gameover');
  }

  function syncSettingsModalUI() {
    $('opt-scoring-style').value = settings.scoringStyle;
    $('opt-target-score').value = String(settings.targetScore);
    $('opt-double-skunk').checked = settings.doubleSkunk;
    $('opt-callouts').value = settings.callouts;
    $('opt-sound').checked = settings.sound;
  }

  function bindModalEvents() {
    document.querySelectorAll('[data-close-modal]').forEach(btn => {
      btn.addEventListener('click', closeModals);
    });
    $('modal-backdrop').addEventListener('click', (e) => {
      if (e.target === $('modal-backdrop') && $('modal-gameover').classList.contains('hidden')) {
        closeModals();
      }
    });

    $('opt-scoring-style').addEventListener('change', (e) => {
      settings.scoringStyle = e.target.value;
      saveSettings();
      if (gameState && gameState.mode !== 'online') {
        gameState.scoringStyle = settings.scoringStyle;
        persistLocalGame();
      }
    });

    $('opt-target-score').addEventListener('change', (e) => {
      settings.targetScore = Number(e.target.value) === 61 ? 61 : 121;
      saveSettings();
    });

    $('opt-double-skunk').addEventListener('change', (e) => {
      settings.doubleSkunk = e.target.checked;
      saveSettings();
      if (gameState && gameState.mode !== 'online') {
        gameState.doubleSkunk = settings.doubleSkunk;
        persistLocalGame();
        renderGame(true);
      }
    });

    $('opt-callouts').addEventListener('change', (e) => {
      settings.callouts = e.target.value;
      saveSettings();
    });

    $('opt-sound').addEventListener('change', (e) => {
      settings.sound = e.target.checked;
      saveSettings();
    });

    $('btn-rematch').addEventListener('click', () => {
      closeModals();
      dispatchAction(localSeatIndex, { type: 'rematch' });
    });

    $('btn-go-home').addEventListener('click', () => {
      closeModals();
      clearSavedLocalGame();
      if (gameState && gameState.mode === 'online') {
        netMgr.cleanup();
        isOnlineGame = false;
      }
      renderHome();
      showScreen('home');
    });
  }

  // =========================================================================
  // UTILITIES
  // =========================================================================

  function capitalize(s) {
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function escapeAttr(str) {
    return escapeHtml(str).replace(/'/g, '&#39;');
  }

  // Boot!
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
