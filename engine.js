// Cribbage Rules Engine — Pure JS (works in Browser & Node)
// Implements standard ACC cribbage rules for 2P, 3P, 4P Individual, and 4P Partners.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CribbageEngine = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SUITS = ['S', 'H', 'D', 'C'];
  const SUIT_SYMBOLS = { S: '♠', H: '♥', D: '♦', C: '♣' };
  const SUIT_NAMES = { S: 'Spades', H: 'Hearts', D: 'Diamonds', C: 'Clubs' };
  const RANK_LABELS = {
    1: 'A', 2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7',
    8: '8', 9: '9', 10: '10', 11: 'J', 12: 'Q', 13: 'K'
  };
  const DEFAULT_PEG_COLORS = ['#d4a438', '#c83e3b', '#2b7a78', '#6b5ce7'];
  const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

  function cardValue(card) {
    return card.rank >= 10 ? 10 : card.rank;
  }

  function cardId(card) {
    return `${RANK_LABELS[card.rank]}${card.suit}`;
  }

  function cardLabel(card) {
    return `${RANK_LABELS[card.rank]}${SUIT_SYMBOLS[card.suit]}`;
  }

  function makeCard(rank, suit) {
    return { rank, suit, id: `${RANK_LABELS[rank]}${suit}` };
  }

  function parseCard(str) {
    const s = str.trim().toUpperCase();
    const suit = s.slice(-1);
    const rankStr = s.slice(0, -1);
    const rankMap = { A: 1, J: 11, Q: 12, K: 13 };
    const rank = rankMap[rankStr] || parseInt(rankStr, 10);
    if (!SUITS.includes(suit) || !rank || rank < 1 || rank > 13) {
      throw new Error(`Invalid card string: ${str}`);
    }
    return makeCard(rank, suit);
  }

  function createDeck() {
    const deck = [];
    for (const suit of SUITS) {
      for (let rank = 1; rank <= 13; rank++) {
        deck.push(makeCard(rank, suit));
      }
    }
    return deck;
  }

  function shuffleDeck(deck, rng = Math.random) {
    const arr = deck.slice();
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
    return arr;
  }

  function sortCards(cards) {
    return cards.slice().sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      return SUITS.indexOf(a.suit) - SUITS.indexOf(b.suit);
    });
  }

  function generateRoomCode(rng = Math.random) {
    let code = '';
    for (let i = 0; i < 4; i++) {
      code += ROOM_ALPHABET[Math.floor(rng() * ROOM_ALPHABET.length)];
    }
    return code;
  }

  // =========================================================================
  // EXACT HAND / CRIB SCORING
  // =========================================================================

  /**
   * Score a 4-card hand (or crib) with a 1-card starter.
   * Returns detailed breakdown, traditional chant, and total points.
   */
  function scoreHand(handCards, starter, isCrib = false) {
    if (!handCards || handCards.length !== 4 || !starter) {
      throw new Error('scoreHand requires exactly 4 hand cards and 1 starter card');
    }

    const all = handCards.concat([starter]);
    const items = [];
    let total = 0;

    // 1. Fifteens (all 31 non-empty subsets)
    const fifteenCombos = [];
    for (let mask = 1; mask < 32; mask++) {
      let sum = 0;
      const combo = [];
      for (let i = 0; i < 5; i++) {
        if (mask & (1 << i)) {
          sum += cardValue(all[i]);
          combo.push(all[i]);
        }
      }
      if (sum === 15) {
        fifteenCombos.push(combo);
      }
    }
    if (fifteenCombos.length > 0) {
      const pts = fifteenCombos.length * 2;
      total += pts;
      fifteenCombos.forEach((combo, idx) => {
        items.push({
          type: 'fifteen',
          points: 2,
          runningTotal: (idx + 1) * 2,
          cards: combo,
          label: `Fifteen (${combo.map(cardLabel).join(' + ')})`
        });
      });
    }

    // 2. Pairs (grouped by rank)
    const byRank = {};
    for (const c of all) {
      if (!byRank[c.rank]) byRank[c.rank] = [];
      byRank[c.rank].push(c);
    }
    const sortedRanks = Object.keys(byRank).map(Number).sort((a, b) => a - b);
    let pairPoints = 0;
    const pairItems = [];
    for (const r of sortedRanks) {
      const group = byRank[r];
      if (group.length === 2) {
        pairPoints += 2;
        pairItems.push({
          type: 'pair',
          points: 2,
          cards: group,
          label: `Pair of ${RANK_LABELS[r]}s`
        });
      } else if (group.length === 3) {
        pairPoints += 6;
        pairItems.push({
          type: 'pair_royal',
          points: 6,
          cards: group,
          label: `Pair royal of ${RANK_LABELS[r]}s`
        });
      } else if (group.length === 4) {
        pairPoints += 12;
        pairItems.push({
          type: 'double_pair_royal',
          points: 12,
          cards: group,
          label: `Double pair royal of ${RANK_LABELS[r]}s`
        });
      }
    }
    for (const pi of pairItems) {
      total += pi.points;
      pi.runningTotal = total;
      items.push(pi);
    }

    // 3. Runs (maximal contiguous runs of length >= 3)
    let runPoints = 0;
    const runItems = [];
    let r = 1;
    while (r <= 13) {
      if (byRank[r] && byRank[r].length > 0) {
        let start = r;
        let mult = 1;
        const runCards = [];
        while (r <= 13 && byRank[r] && byRank[r].length > 0) {
          mult *= byRank[r].length;
          runCards.push(...byRank[r]);
          r++;
        }
        const len = r - start;
        if (len >= 3) {
          const pts = len * mult;
          runPoints += pts;
          const seqText = [];
          for (let k = start; k < r; k++) seqText.push(RANK_LABELS[k]);
          let desc;
          if (mult === 1) desc = `Run of ${len} (${seqText.join('-')})`;
          else if (mult === 2) desc = `Double run of ${len} (${seqText.join('-')})`;
          else if (mult === 3) desc = `Triple run of ${len} (${seqText.join('-')})`;
          else if (mult === 4) desc = `Double-double run of ${len} (${seqText.join('-')})`;
          else desc = `${mult}× run of ${len} (${seqText.join('-')})`;

          runItems.push({
            type: 'run',
            length: len,
            multiplier: mult,
            points: pts,
            cards: runCards,
            label: desc
          });
        }
      } else {
        r++;
      }
    }
    for (const ri of runItems) {
      total += ri.points;
      ri.runningTotal = total;
      items.push(ri);
    }

    // 4. Flush
    let flushPoints = 0;
    const handSuit = handCards[0].suit;
    const allHandSameSuit = handCards.every(c => c.suit === handSuit);
    if (allHandSameSuit) {
      const starterMatches = starter.suit === handSuit;
      if (starterMatches) {
        flushPoints = 5;
        total += 5;
        items.push({
          type: 'flush',
          points: 5,
          runningTotal: total,
          cards: all,
          label: `Five-card flush in ${SUIT_NAMES[handSuit]}`
        });
      } else if (!isCrib) {
        flushPoints = 4;
        total += 4;
        items.push({
          type: 'flush',
          points: 4,
          runningTotal: total,
          cards: handCards.slice(),
          label: `Four-card flush in ${SUIT_NAMES[handSuit]}`
        });
      }
    }

    // 5. His Nobs (Jack in hand/crib matching starter's suit)
    let nobsPoints = 0;
    const nobsCard = handCards.find(c => c.rank === 11 && c.suit === starter.suit);
    if (nobsCard) {
      nobsPoints = 1;
      total += 1;
      items.push({
        type: 'nobs',
        points: 1,
        runningTotal: total,
        cards: [nobsCard],
        label: `His Nobs (${cardLabel(nobsCard)})`
      });
    }

    const chant = buildTraditionalChant(fifteenCombos.length, pairItems, runItems, flushPoints, nobsPoints, total);
    const summary = buildHandSummary(fifteenCombos.length, pairItems, runItems, flushPoints, nobsPoints, total);

    return {
      total,
      fifteens: fifteenCombos.length * 2,
      fifteenCount: fifteenCombos.length,
      pairs: pairPoints,
      runs: runPoints,
      flush: flushPoints,
      nobs: nobsPoints,
      nobsCard: nobsCard || null,
      items,
      chant,
      summary
    };
  }

  function buildTraditionalChant(fifteenCount, pairItems, runItems, flushPoints, nobsPoints, total) {
    if (total === 0) return 'Nineteen! (Zero points.)';
    const parts = [];
    let acc = 0;
    for (let i = 0; i < fifteenCount; i++) {
      acc += 2;
      parts.push(`Fifteen ${acc}`);
    }
    for (const p of pairItems) {
      acc += p.points;
      if (p.points === 2) parts.push(`a pair is ${acc}`);
      else if (p.points === 6) parts.push(`a pair royal makes ${acc}`);
      else parts.push(`a double pair royal makes ${acc}`);
    }
    for (const r of runItems) {
      acc += r.points;
      if (r.multiplier === 1) parts.push(`a run of ${r.length} for ${acc}`);
      else if (r.multiplier === 2) parts.push(`a double run makes ${acc}`);
      else if (r.multiplier === 3) parts.push(`a triple run makes ${acc}`);
      else parts.push(`a double-double run makes ${acc}`);
    }
    if (flushPoints > 0) {
      acc += flushPoints;
      parts.push(`a flush of ${flushPoints} makes ${acc}`);
    }
    if (nobsPoints > 0) {
      acc += 1;
      parts.push(`and one for his nobs is ${acc}`);
    }
    if (parts.length === 1) return `${parts[0]}.`;
    const first = parts[0];
    const rest = parts.slice(1);
    return `${first}, ${rest.join(', ')}.`;
  }

  function buildHandSummary(fifteenCount, pairItems, runItems, flushPoints, nobsPoints, total) {
    if (total === 0) return 'zero points';
    const bits = [];
    if (runItems.length > 0) {
      for (const r of runItems) {
        if (r.multiplier === 1) bits.push(`run of ${r.length}`);
        else if (r.multiplier === 2) bits.push(`double run of ${r.length}`);
        else if (r.multiplier === 3) bits.push(`triple run of ${r.length}`);
        else bits.push(`double-double run`);
      }
    }
    if (fifteenCount === 1) bits.push('one fifteen');
    else if (fifteenCount > 1) bits.push(`${fifteenCount} fifteens`);
    if (pairItems.length > 0) {
      for (const p of pairItems) {
        if (p.points === 2) bits.push('a pair');
        else if (p.points === 6) bits.push('pair royal');
        else bits.push('double pair royal');
      }
    }
    if (flushPoints > 0) bits.push(`${flushPoints}-card flush`);
    if (nobsPoints > 0) bits.push('nobs');
    if (bits.length <= 1) return bits.join('');
    return `${bits.slice(0, -1).join(', ')} and ${bits[bits.length - 1]}`;
  }

  // =========================================================================
  // EXACT PEGGING SCORING
  // =========================================================================

  /**
   * Evaluate points scored when `card` is appended to `sequenceCards` (cards played
   * since the last reset to 0) resulting in `newCount` (must be <= 31).
   */
  function scorePeggingPlay(sequenceCardsBefore, card, countBefore) {
    const newCount = countBefore + cardValue(card);
    if (newCount > 31) {
      return { valid: false, points: 0, events: [], newCount };
    }
    const seq = sequenceCardsBefore.concat([card]);
    let points = 0;
    const events = [];

    // Fifteen
    if (newCount === 15) {
      points += 2;
      events.push({ type: 'fifteen', points: 2, callout: 'Fifteen for two' });
    }

    // Thirty-one
    if (newCount === 31) {
      points += 2;
      events.push({ type: 'thirty_one', points: 2, callout: 'Thirty-one for two' });
    }

    // Pairs from the end of sequence
    let sameRankCount = 1;
    for (let i = seq.length - 2; i >= 0; i--) {
      if (seq[i].rank === card.rank) {
        sameRankCount++;
      } else {
        break;
      }
    }
    if (sameRankCount === 2) {
      points += 2;
      events.push({ type: 'pair', points: 2, callout: 'Pair for two' });
    } else if (sameRankCount === 3) {
      points += 6;
      events.push({ type: 'pair_royal', points: 6, callout: 'Pair royal for six' });
    } else if (sameRankCount === 4) {
      points += 12;
      events.push({ type: 'double_pair_royal', points: 12, callout: 'Double pair royal for twelve' });
    }

    // Runs (longest suffix length >= 3 forming consecutive distinct ranks in any order)
    let bestRun = 0;
    for (let len = seq.length; len >= 3; len--) {
      const slice = seq.slice(seq.length - len);
      const seen = new Set();
      let min = 99;
      let max = -1;
      let dup = false;
      for (const c of slice) {
        if (seen.has(c.rank)) {
          dup = true;
          break;
        }
        seen.add(c.rank);
        if (c.rank < min) min = c.rank;
        if (c.rank > max) max = c.rank;
      }
      if (!dup && max - min === len - 1) {
        bestRun = len;
        break;
      }
    }
    if (bestRun >= 3) {
      const words = { 3: 'three', 4: 'four', 5: 'five', 6: 'six', 7: 'seven' };
      points += bestRun;
      events.push({
        type: 'run',
        length: bestRun,
        points: bestRun,
        callout: `Run of ${words[bestRun] || bestRun}`
      });
    }

    return { valid: true, points, events, newCount };
  }

  // =========================================================================
  // GAME STATE MACHINE
  // =========================================================================

  /**
   * Create a fresh Cribbage game state.
   * config: {
   *   mode: 'solo' | 'pass' | 'online',
   *   playerCount: 2 | 3 | 4,
   *   partners: boolean (only valid when playerCount === 4),
   *   aiDifficulty: 'casual' | 'club' | 'expert',
   *   scoringStyle: 'auto' | 'muggins',
   *   targetScore: 121 | 61,
   *   doubleSkunk: boolean,
   *   players: [{ name, color, isAI, peerId }],
   *   dealerIndex?: number
   * }
   */
  function createGame(config) {
    const mode = config.mode || 'solo';
    const playerCount = config.partners ? 4 : (config.playerCount || 2);
    const partners = Boolean(config.partners && playerCount === 4);
    const targetScore = config.targetScore === 61 ? 61 : 121;
    const scoringStyle = config.scoringStyle === 'muggins' ? 'muggins' : 'auto';
    const doubleSkunk = Boolean(config.doubleSkunk);
    const aiDifficulty = config.aiDifficulty || 'club';

    const defaultNames =
      mode === 'solo'
        ? ['You', 'Computer']
        : partners
        ? ['Player 1', 'Player 2', 'Player 3', 'Player 4']
        : ['Player 1', 'Player 2', 'Player 3', 'Player 4'].slice(0, playerCount);

    const players = [];
    for (let i = 0; i < playerCount; i++) {
      const cfg = (config.players && config.players[i]) || {};
      const teamIndex = partners ? (i % 2) : i;
      players.push({
        index: i,
        name: (cfg.name && cfg.name.trim()) || defaultNames[i],
        color: cfg.color || DEFAULT_PEG_COLORS[teamIndex % DEFAULT_PEG_COLORS.length],
        isAI: cfg.isAI !== undefined ? Boolean(cfg.isAI) : (mode === 'solo' && i === 1),
        teamIndex,
        peerId: cfg.peerId || null,
        connected: cfg.connected !== undefined ? Boolean(cfg.connected) : true,
        hand: [],          // Current cards in hand (full 4 kept cards after discard)
        pegHand: [],       // Remaining cards to play in pegging
        discarded: false
      });
    }

    const trackCount = partners ? 2 : playerCount;
    const tracks = [];
    for (let t = 0; t < trackCount; t++) {
      const members = players.filter(p => p.teamIndex === t);
      const name = partners
        ? `${members[0].name} & ${members[1].name}`
        : members[0].name;
      tracks.push({
        index: t,
        name,
        color: members[0].color,
        score: 0,
        prevScore: 0, // Back peg position
        memberIndices: members.map(m => m.index)
      });
    }

    const initialDealer = typeof config.dealerIndex === 'number'
      ? ((config.dealerIndex % playerCount) + playerCount) % playerCount
      : Math.floor(Math.random() * playerCount);

    const state = {
      id: `crib-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
      version: 1,
      mode,
      playerCount,
      partners,
      aiDifficulty,
      scoringStyle,
      targetScore,
      doubleSkunk,
      skunkLine: targetScore === 61 ? 45 : 90,
      doubleSkunkLine: targetScore === 61 ? 30 : 60,
      players,
      tracks,
      dealerIndex: initialDealer,
      handNumber: 0,
      phase: 'init', // 'discard' | 'cut' | 'pegging' | 'show' | 'gameover'
      deck: [],
      crib: [],
      starter: null,
      // Discard tracking
      discardTurnIndex: 0,
      // Pegging tracking
      pegging: {
        turnIndex: 0,
        count: 0,
        sequence: [],      // [{ card, playerIndex }] in current 0..31 run
        allPlayed: [],     // [{ card, playerIndex, countAfter, points }] across whole hand
        passed: [],        // player indices who passed in current 0..31 run
        lastPlayedBy: null,
        lastEventText: ''
      },
      // Show / Hand counting tracking
      show: {
        queue: [],         // [{ ownerIndex, isCrib, cards, scoreResult, claimed, mugginsOpen, mugginsWinner, mugginsStolen, resolved }]
        currentIndex: 0
      },
      // Privacy gate for pass-and-play
      privacyGate: {
        active: false,
        targetPlayerIndex: null,
        reason: ''
      },
      // Stats & History
      history: [],
      stats: {
        biggestHand: { points: 0, playerName: '', summary: '', isCrib: false },
        handsPlayed: 0,
        peggingPointsByTrack: tracks.map(() => 0),
        handPointsByTrack: tracks.map(() => 0),
        cribPointsByTrack: tracks.map(() => 0),
        mugginsSteals: 0
      },
      winner: null, // { trackIndex, name, score, skunk, doubleSkunk, reason, handNumber }
      pendingEvents: [] // ephemeral UI/banter notifications produced by last action
    };

    return state;
  }

  function discardCountForPlayer(state) {
    return state.playerCount === 2 ? 2 : 1;
  }

  function cardsDealtPerPlayer(state) {
    return state.playerCount === 2 ? 6 : 5;
  }

  function addEvent(state, event) {
    state.pendingEvents.push(event);
  }

  function clearPendingEvents(state) {
    state.pendingEvents = [];
  }

  function pushHistory(state, text) {
    state.history.unshift({
      hand: state.handNumber,
      text,
      ts: Date.now()
    });
    if (state.history.length > 60) state.history.length = 60;
  }

  function addPoints(state, playerIndex, points, category, reason) {
    if (points <= 0 || state.phase === 'gameover') return false;
    const player = state.players[playerIndex];
    const track = state.tracks[player.teamIndex];
    const prev = track.score;
    const next = Math.min(state.targetScore, prev + points);
    track.prevScore = prev;
    track.score = next;

    if (category === 'pegging') state.stats.peggingPointsByTrack[track.index] += points;
    else if (category === 'crib') state.stats.cribPointsByTrack[track.index] += points;
    else if (category === 'hand') state.stats.handPointsByTrack[track.index] += points;

    addEvent(state, {
      type: 'score',
      playerIndex,
      trackIndex: track.index,
      points,
      from: prev,
      to: next,
      category,
      reason
    });

    if (next >= state.targetScore) {
      finalizeWinner(state, track.index, reason || 'pegged out');
      return true;
    }
    return false;
  }

  function finalizeWinner(state, winningTrackIndex, reason) {
    state.phase = 'gameover';
    state.privacyGate = { active: false, targetPlayerIndex: null, reason: '' };
    const winTrack = state.tracks[winningTrackIndex];
    const otherTracks = state.tracks.filter(t => t.index !== winningTrackIndex);
    const lowestLoser = Math.min(...otherTracks.map(t => t.score));
    const anySkunked = otherTracks.some(t => t.score <= state.skunkLine);
    const anyDoubleSkunked = state.doubleSkunk && otherTracks.some(t => t.score <= state.doubleSkunkLine);
    const skunkedTracks = otherTracks.filter(t => t.score <= state.skunkLine).map(t => t.name);
    const doubleSkunkedTracks = state.doubleSkunk
      ? otherTracks.filter(t => t.score <= state.doubleSkunkLine).map(t => t.name)
      : [];

    state.winner = {
      trackIndex: winningTrackIndex,
      name: winTrack.name,
      score: winTrack.score,
      lowestLoser,
      skunk: anySkunked,
      doubleSkunk: anyDoubleSkunked,
      skunkedTracks,
      doubleSkunkedTracks,
      reason,
      handNumber: state.handNumber
    };

    pushHistory(state, `${winTrack.name} won the game (${winTrack.score}–${otherTracks.map(t => t.score).join('/')})!`);
    addEvent(state, {
      type: 'gameover',
      winner: state.winner
    });
  }

  function getNextHumanInDiscard(state, startIndex) {
    for (let offset = 0; offset < state.playerCount; offset++) {
      const idx = (startIndex + offset) % state.playerCount;
      if (!state.players[idx].discarded) {
        return idx;
      }
    }
    return -1;
  }

  function setPrivacyGateIfNeeded(state, playerIndex, reason) {
    if (state.mode === 'pass' && playerIndex !== null && !state.players[playerIndex].isAI) {
      state.privacyGate = {
        active: true,
        targetPlayerIndex: playerIndex,
        reason
      };
    } else {
      state.privacyGate = { active: false, targetPlayerIndex: null, reason: '' };
    }
  }

  /**
   * Deal a new hand. Optionally pass a pre-built deck (for deterministic tests).
   */
  function startHand(state, customDeck = null) {
    if (state.phase === 'gameover') return state;
    clearPendingEvents(state);

    if (state.handNumber > 0) {
      state.dealerIndex = (state.dealerIndex + 1) % state.playerCount;
    }
    state.handNumber += 1;
    state.stats.handsPlayed = state.handNumber;

    const deck = customDeck ? customDeck.slice() : shuffleDeck(createDeck());
    const perPlayer = cardsDealtPerPlayer(state);

    state.crib = [];
    state.starter = null;
    for (const p of state.players) {
      p.hand = [];
      p.pegHand = [];
      p.discarded = false;
    }

    // Deal round-robin starting left of dealer
    for (let c = 0; c < perPlayer; c++) {
      for (let offset = 1; offset <= state.playerCount; offset++) {
        const pIdx = (state.dealerIndex + offset) % state.playerCount;
        state.players[pIdx].hand.push(deck.shift());
      }
    }
    // 3-player game deals 1 extra card face down directly to the crib
    if (state.playerCount === 3) {
      state.crib.push(deck.shift());
    }

    for (const p of state.players) {
      p.hand = sortCards(p.hand);
    }

    state.deck = deck;
    state.phase = 'discard';
    state.discardTurnIndex = (state.dealerIndex + 1) % state.playerCount;
    state.pegging = {
      turnIndex: (state.dealerIndex + 1) % state.playerCount,
      count: 0,
      sequence: [],
      allPlayed: [],
      passed: [],
      lastPlayedBy: null,
      lastEventText: ''
    };
    state.show = { queue: [], currentIndex: 0 };

    addEvent(state, {
      type: 'deal',
      handNumber: state.handNumber,
      dealerIndex: state.dealerIndex
    });

    // In pass-and-play, gate for the first player to discard
    if (state.mode === 'pass') {
      setPrivacyGateIfNeeded(state, state.discardTurnIndex, 'discard');
    } else {
      state.privacyGate = { active: false, targetPlayerIndex: null, reason: '' };
    }

    return state;
  }

  function revealPrivacyGate(state) {
    if (state.privacyGate.active) {
      state.privacyGate.active = false;
    }
    return state;
  }

  /**
   * Player discards cardIds to the crib.
   * In solo/online, players may discard in any order (or sequentially in pass-and-play).
   */
  function discardToCrib(state, playerIndex, cardIds) {
    clearPendingEvents(state);
    if (state.phase !== 'discard') {
      return { ok: false, error: 'Not in discard phase' };
    }
    const player = state.players[playerIndex];
    if (!player || player.discarded) {
      return { ok: false, error: 'Player already discarded' };
    }
    if (state.mode === 'pass' && playerIndex !== state.discardTurnIndex) {
      return { ok: false, error: 'Not this player’s turn to discard' };
    }

    const needed = discardCountForPlayer(state);
    const uniqueIds = Array.from(new Set(cardIds));
    if (uniqueIds.length !== needed) {
      return { ok: false, error: `Must discard exactly ${needed} card(s)` };
    }

    const toCrib = [];
    const remaining = [];
    for (const c of player.hand) {
      if (uniqueIds.includes(c.id)) toCrib.push(c);
      else remaining.push(c);
    }
    if (toCrib.length !== needed) {
      return { ok: false, error: 'Selected card not in hand' };
    }

    player.hand = sortCards(remaining);
    player.pegHand = sortCards(remaining);
    player.discarded = true;
    state.crib.push(...toCrib);

    addEvent(state, {
      type: 'discard',
      playerIndex,
      count: needed,
      dealerIndex: state.dealerIndex
    });

    // Check if everyone has discarded
    const allDiscarded = state.players.every(p => p.discarded);
    if (allDiscarded) {
      cutStarterAndBeginPegging(state);
    } else {
      const nextIdx = getNextHumanInDiscard(state, (playerIndex + 1) % state.playerCount);
      state.discardTurnIndex = nextIdx;
      if (state.mode === 'pass') {
        setPrivacyGateIfNeeded(state, nextIdx, 'discard');
      }
    }

    return { ok: true };
  }

  function cutStarterAndBeginPegging(state, cutIndex = null) {
    const idx = cutIndex !== null
      ? Math.max(0, Math.min(state.deck.length - 1, cutIndex))
      : Math.floor(Math.random() * state.deck.length);
    const starter = state.deck.splice(idx, 1)[0];
    state.starter = starter;
    state.crib = sortCards(state.crib);

    addEvent(state, {
      type: 'cut',
      starter,
      dealerIndex: state.dealerIndex,
      hisHeels: starter.rank === 11
    });

    if (starter.rank === 11) {
      const dealerName = state.players[state.dealerIndex].name;
      pushHistory(state, `${dealerName} scored 2 for His Heels (${cardLabel(starter)} cut)`);
      const won = addPoints(state, state.dealerIndex, 2, 'pegging', 'His Heels');
      if (won) return;
    }

    state.phase = 'pegging';
    const firstPlayer = (state.dealerIndex + 1) % state.playerCount;
    state.pegging.turnIndex = firstPlayer;
    state.pegging.count = 0;
    state.pegging.sequence = [];
    state.pegging.passed = [];
    state.pegging.lastPlayedBy = null;
    state.pegging.lastEventText = `${state.players[firstPlayer].name} leads`;

    if (state.mode === 'pass') {
      setPrivacyGateIfNeeded(state, firstPlayer, 'pegging');
    } else {
      state.privacyGate = { active: false, targetPlayerIndex: null, reason: '' };
    }
  }

  function getLegalPeggingCards(state, playerIndex) {
    if (state.phase !== 'pegging') return [];
    const player = state.players[playerIndex];
    if (!player) return [];
    const remaining = 31 - state.pegging.count;
    return player.pegHand.filter(c => cardValue(c) <= remaining);
  }

  function anyCardsLeftInPegging(state) {
    return state.players.some(p => p.pegHand.length > 0);
  }

  function nextPlayerWithCardsNotPassed(state, afterIndex) {
    for (let offset = 1; offset <= state.playerCount; offset++) {
      const idx = (afterIndex + offset) % state.playerCount;
      if (state.players[idx].pegHand.length > 0 && !state.pegging.passed.includes(idx)) {
        return idx;
      }
    }
    return -1;
  }

  function nextPlayerWithCards(state, afterIndex) {
    for (let offset = 1; offset <= state.playerCount; offset++) {
      const idx = (afterIndex + offset) % state.playerCount;
      if (state.players[idx].pegHand.length > 0) {
        return idx;
      }
    }
    return -1;
  }

  /**
   * Play a card during pegging.
   */
  function playPeggingCard(state, playerIndex, cardIdToPlay) {
    clearPendingEvents(state);
    if (state.phase !== 'pegging') {
      return { ok: false, error: 'Not in pegging phase' };
    }
    if (state.pegging.turnIndex !== playerIndex) {
      return { ok: false, error: 'Not your turn' };
    }
    const player = state.players[playerIndex];
    const cardIdx = player.pegHand.findIndex(c => c.id === cardIdToPlay);
    if (cardIdx === -1) {
      return { ok: false, error: 'Card not in hand' };
    }
    const card = player.pegHand[cardIdx];
    const seqCards = state.pegging.sequence.map(entry => entry.card);
    const evalResult = scorePeggingPlay(seqCards, card, state.pegging.count);
    if (!evalResult.valid) {
      return { ok: false, error: 'Cannot exceed 31' };
    }

    // Remove card from pegHand and append to sequence
    player.pegHand.splice(cardIdx, 1);
    state.pegging.count = evalResult.newCount;
    state.pegging.sequence.push({ card, playerIndex });
    state.pegging.allPlayed.push({
      card,
      playerIndex,
      countAfter: evalResult.newCount,
      points: evalResult.points
    });
    state.pegging.lastPlayedBy = playerIndex;

    addEvent(state, {
      type: 'peg_play',
      playerIndex,
      card,
      count: evalResult.newCount,
      points: evalResult.points,
      events: evalResult.events
    });

    if (evalResult.points > 0) {
      const desc = evalResult.events.map(e => e.callout).join(', ');
      state.pegging.lastEventText = `${player.name}: ${desc} (+${evalResult.points})`;
      pushHistory(state, `${player.name} pegged ${evalResult.points} (${desc})`);
      const won = addPoints(state, playerIndex, evalResult.points, 'pegging', desc);
      if (won) return { ok: true };
    } else {
      state.pegging.lastEventText = `${player.name} played ${cardLabel(card)} (${evalResult.newCount})`;
    }

    // Check if count hit 31
    if (state.pegging.count === 31) {
      // Reset sequence
      state.pegging.count = 0;
      state.pegging.sequence = [];
      state.pegging.passed = [];

      if (!anyCardsLeftInPegging(state)) {
        // 31 on the very last card does NOT award an extra last-card point
        enterShowPhase(state);
        return { ok: true };
      }

      const nextIdx = nextPlayerWithCards(state, playerIndex);
      const prevIdx = playerIndex;
      state.pegging.turnIndex = nextIdx;
      if (state.mode === 'pass' && nextIdx !== prevIdx) {
        setPrivacyGateIfNeeded(state, nextIdx, 'pegging');
      }
      return { ok: true };
    }

    // Check if ALL cards across all players are now played
    if (!anyCardsLeftInPegging(state)) {
      // Last card scores 1 (since count < 31)
      addEvent(state, {
        type: 'last_card',
        playerIndex,
        points: 1,
        callout: 'Last card for one'
      });
      state.pegging.lastEventText = `${player.name}: Last card for one (+1)`;
      pushHistory(state, `${player.name} pegged 1 (Last card)`);
      const won = addPoints(state, playerIndex, 1, 'pegging', 'Last card for one');
      if (won) return { ok: true };

      enterShowPhase(state);
      return { ok: true };
    }

    // Advance turn to next player with cards who has not passed
    const nextIdx = nextPlayerWithCardsNotPassed(state, playerIndex);
    if (nextIdx === -1) {
      // Everyone else with cards already passed, and current player has 0 cards left -> Go point to lastPlayedBy
      resolveGoPointAndReset(state, playerIndex);
      return { ok: true };
    }

    state.pegging.turnIndex = nextIdx;
    if (state.mode === 'pass' && nextIdx !== playerIndex) {
      setPrivacyGateIfNeeded(state, nextIdx, 'pegging');
    }
    return { ok: true };
  }

  /**
   * Declare "Go" when current player has no legal card <= 31.
   */
  function declareGo(state, playerIndex) {
    clearPendingEvents(state);
    if (state.phase !== 'pegging') {
      return { ok: false, error: 'Not in pegging phase' };
    }
    if (state.pegging.turnIndex !== playerIndex) {
      return { ok: false, error: 'Not your turn' };
    }
    const legal = getLegalPeggingCards(state, playerIndex);
    if (legal.length > 0) {
      return { ok: false, error: 'You have a playable card and cannot say Go' };
    }

    if (!state.pegging.passed.includes(playerIndex)) {
      state.pegging.passed.push(playerIndex);
    }

    addEvent(state, {
      type: 'go_call',
      playerIndex,
      callout: 'Go'
    });
    state.pegging.lastEventText = `${state.players[playerIndex].name} says "Go"`;

    const nextIdx = nextPlayerWithCardsNotPassed(state, playerIndex);
    if (nextIdx === -1) {
      // All players with remaining cards have now passed -> Go point to lastPlayedBy
      resolveGoPointAndReset(state, playerIndex);
      return { ok: true };
    }

    state.pegging.turnIndex = nextIdx;
    if (state.mode === 'pass' && nextIdx !== playerIndex) {
      setPrivacyGateIfNeeded(state, nextIdx, 'pegging');
    }
    return { ok: true };
  }

  function resolveGoPointAndReset(state, actingPlayerIndex) {
    const scorerIdx = state.pegging.lastPlayedBy;
    const scorer = state.players[scorerIdx];
    addEvent(state, {
      type: 'go_point',
      playerIndex: scorerIdx,
      points: 1,
      callout: 'Go for one'
    });
    state.pegging.lastEventText = `${scorer.name}: Go for one (+1)`;
    pushHistory(state, `${scorer.name} pegged 1 (Go)`);
    const won = addPoints(state, scorerIdx, 1, 'pegging', 'Go for one');
    if (won) return;

    // Reset count and sequence
    state.pegging.count = 0;
    state.pegging.sequence = [];
    state.pegging.passed = [];

    if (!anyCardsLeftInPegging(state)) {
      enterShowPhase(state);
      return;
    }

    // Next lead is player clockwise after last scorer who still has cards
    const nextLead = nextPlayerWithCards(state, scorerIdx);
    state.pegging.turnIndex = nextLead;
    if (state.mode === 'pass' && nextLead !== actingPlayerIndex) {
      setPrivacyGateIfNeeded(state, nextLead, 'pegging');
    }
  }

  // =========================================================================
  // SHOW / HAND COUNTING PHASE (AUTO & MUGGINS)
  // =========================================================================

  function enterShowPhase(state) {
    state.phase = 'show';
    state.privacyGate = { active: false, targetPlayerIndex: null, reason: '' };
    const queue = [];

    // Counting order: left of dealer clockwise around to dealer last, then dealer's crib last
    for (let offset = 1; offset <= state.playerCount; offset++) {
      const pIdx = (state.dealerIndex + offset) % state.playerCount;
      const cards = state.players[pIdx].hand.slice();
      const result = scoreHand(cards, state.starter, false);
      queue.push({
        ownerIndex: pIdx,
        isCrib: false,
        cards,
        scoreResult: result,
        claimed: null,
        credited: 0,
        mugginsAvailable: 0,
        mugginsOpen: false,
        mugginsWinnerIndex: null,
        mugginsStolen: 0,
        mugginsPassedBy: [],
        resolved: false
      });
    }

    // Dealer's crib last
    const cribCards = state.crib.slice();
    const cribResult = scoreHand(cribCards, state.starter, true);
    queue.push({
      ownerIndex: state.dealerIndex,
      isCrib: true,
      cards: cribCards,
      scoreResult: cribResult,
      claimed: null,
      credited: 0,
      mugginsAvailable: 0,
      mugginsOpen: false,
      mugginsWinnerIndex: null,
      mugginsStolen: 0,
      mugginsPassedBy: [],
      resolved: false
    });

    state.show = {
      queue,
      currentIndex: 0
    };

    addEvent(state, {
      type: 'show_start',
      entryIndex: 0
    });

    // In Auto mode, immediately score the first hand on arrival so it animates right away
    if (state.scoringStyle === 'auto') {
      applyCurrentShowEntryAuto(state);
    }
  }

  function recordBiggestHand(state, ownerName, points, summary, isCrib) {
    if (points > state.stats.biggestHand.points) {
      state.stats.biggestHand = {
        points,
        playerName: ownerName,
        summary,
        isCrib
      };
    }
  }

  function applyCurrentShowEntryAuto(state) {
    const entry = state.show.queue[state.show.currentIndex];
    if (!entry || entry.resolved) return;

    const owner = state.players[entry.ownerIndex];
    const pts = entry.scoreResult.total;
    entry.claimed = pts;
    entry.credited = pts;
    entry.resolved = true;

    const kind = entry.isCrib ? 'crib' : 'hand';
    recordBiggestHand(state, owner.name, pts, entry.scoreResult.summary, entry.isCrib);
    pushHistory(
      state,
      `${owner.name} scored ${pts} (${entry.isCrib ? 'crib: ' : ''}${entry.scoreResult.summary})`
    );

    addEvent(state, {
      type: 'show_score',
      entryIndex: state.show.currentIndex,
      ownerIndex: entry.ownerIndex,
      isCrib: entry.isCrib,
      points: pts,
      scoreResult: entry.scoreResult
    });

    if (pts > 0) {
      addPoints(state, entry.ownerIndex, pts, kind, entry.isCrib ? 'Crib' : 'Hand');
    }
  }

  /**
   * Muggins mode: owner claims `claimedPoints` for the current show entry.
   */
  function claimMugginsScore(state, playerIndex, claimedPoints) {
    clearPendingEvents(state);
    if (state.phase !== 'show' || state.scoringStyle !== 'muggins') {
      return { ok: false, error: 'Not in Muggins show phase' };
    }
    const entry = state.show.queue[state.show.currentIndex];
    if (!entry || entry.resolved || entry.claimed !== null) {
      return { ok: false, error: 'Current hand already claimed' };
    }
    if (entry.ownerIndex !== playerIndex) {
      return { ok: false, error: 'Only the hand owner can claim' };
    }

    const actual = entry.scoreResult.total;
    const rawClaim = Math.max(0, Math.min(29, Math.floor(Number(claimedPoints) || 0)));
    const overclaimed = rawClaim > actual;
    const credited = Math.min(rawClaim, actual);
    const diff = actual - credited;

    entry.claimed = rawClaim;
    entry.credited = credited;
    entry.overclaimed = overclaimed;
    entry.mugginsAvailable = diff;

    const owner = state.players[entry.ownerIndex];
    const kind = entry.isCrib ? 'crib' : 'hand';
    recordBiggestHand(state, owner.name, actual, entry.scoreResult.summary, entry.isCrib);

    addEvent(state, {
      type: 'muggins_claim',
      entryIndex: state.show.currentIndex,
      ownerIndex: entry.ownerIndex,
      isCrib: entry.isCrib,
      claimed: rawClaim,
      credited,
      actual,
      overclaimed,
      mugginsAvailable: diff,
      scoreResult: entry.scoreResult
    });

    if (credited > 0) {
      pushHistory(
        state,
        `${owner.name} claimed ${credited}${diff > 0 ? ` (of ${actual})` : ''} (${entry.isCrib ? 'crib: ' : ''}${entry.scoreResult.summary})`
      );
      const won = addPoints(state, entry.ownerIndex, credited, kind, entry.isCrib ? 'Crib claim' : 'Hand claim');
      if (won) {
        entry.resolved = true;
        return { ok: true, won: true };
      }
    } else {
      pushHistory(
        state,
        `${owner.name} claimed 0${diff > 0 ? ` (of ${actual})` : ''} (${entry.isCrib ? 'crib' : 'hand'})`
      );
    }

    if (diff > 0) {
      entry.mugginsOpen = true;
    } else {
      entry.mugginsOpen = false;
      entry.resolved = true;
    }

    return { ok: true, mugginsAvailable: diff };
  }

  /**
   * Muggins mode: an opponent calls Muggins to steal `actual - credited`.
   */
  function callMuggins(state, callerPlayerIndex) {
    clearPendingEvents(state);
    if (state.phase !== 'show' || state.scoringStyle !== 'muggins') {
      return { ok: false, error: 'Not in Muggins show phase' };
    }
    const entry = state.show.queue[state.show.currentIndex];
    if (!entry || !entry.mugginsOpen || entry.resolved) {
      return { ok: false, error: 'Muggins window is not open' };
    }
    const owner = state.players[entry.ownerIndex];
    const caller = state.players[callerPlayerIndex];
    if (!caller || caller.teamIndex === owner.teamIndex) {
      return { ok: false, error: 'Only an opponent can call Muggins' };
    }

    const stolen = entry.mugginsAvailable;
    entry.mugginsOpen = false;
    entry.mugginsWinnerIndex = callerPlayerIndex;
    entry.mugginsStolen = stolen;
    entry.resolved = true;
    state.stats.mugginsSteals += 1;

    addEvent(state, {
      type: 'muggins_steal',
      callerIndex: callerPlayerIndex,
      ownerIndex: entry.ownerIndex,
      points: stolen,
      actual: entry.scoreResult.total,
      claimed: entry.credited
    });

    pushHistory(state, `MUGGINS! ${caller.name} stole ${stolen} from ${owner.name}`);
    addPoints(state, callerPlayerIndex, stolen, 'hand', 'Muggins!');
    return { ok: true, stolen };
  }

  /**
   * Close Muggins window without a steal (window timed out or opponents passed).
   */
  function closeMugginsWindow(state) {
    clearPendingEvents(state);
    if (state.phase !== 'show') return { ok: false, error: 'Not in show phase' };
    const entry = state.show.queue[state.show.currentIndex];
    if (!entry) return { ok: false, error: 'No show entry' };
    entry.mugginsOpen = false;
    entry.resolved = true;
    return { ok: true };
  }

  /**
   * Advance from current resolved show entry to the next hand/crib, or deal the next hand.
   */
  function advanceShow(state, customNextDeck = null) {
    clearPendingEvents(state);
    if (state.phase !== 'show') {
      return { ok: false, error: 'Not in show phase' };
    }
    const entry = state.show.queue[state.show.currentIndex];
    if (entry && !entry.resolved) {
      return { ok: false, error: 'Current show entry not yet resolved' };
    }

    if (state.show.currentIndex + 1 < state.show.queue.length) {
      state.show.currentIndex += 1;
      if (state.scoringStyle === 'auto') {
        applyCurrentShowEntryAuto(state);
      }
      return { ok: true, phase: state.phase };
    }

    // All hands and crib counted — start next hand
    startHand(state, customNextDeck);
    return { ok: true, phase: state.phase, newHand: true };
  }

  // =========================================================================
  // PRIVACY & ONLINE STATE SANITIZATION
  // =========================================================================

  /**
   * Return a deep-cloned view of state safe to send to `viewerPlayerIndex`
   * (or safe to render when privacy gate is active: viewerPlayerIndex = null).
   * Never exposes hidden hand cards or face-down crib/deck cards!
   */
  function sanitizeStateForPlayer(state, viewerPlayerIndex) {
    const clone = JSON.parse(JSON.stringify(state));
    // Never expose the undealt deck
    clone.deck = clone.deck.map(() => ({ hidden: true }));

    // Crib is hidden until the crib's turn in Show (or gameover)
    const cribRevealed =
      clone.phase === 'gameover' ||
      (clone.phase === 'show' &&
        clone.show.queue[clone.show.currentIndex] &&
        clone.show.queue[clone.show.currentIndex].isCrib);
    if (!cribRevealed) {
      clone.crib = clone.crib.map(() => ({ hidden: true }));
    }

    // Player hands: during discard/pegging, ONLY viewerPlayerIndex sees their own hand.
    // During show, only entries up to currentIndex are revealed!
    const revealedOwnersInShow = new Set();
    if (clone.phase === 'show') {
      for (let i = 0; i <= clone.show.currentIndex; i++) {
        const q = clone.show.queue[i];
        if (q && !q.isCrib) revealedOwnersInShow.add(q.ownerIndex);
      }
    }

    clone.players = clone.players.map((p) => {
      const canSeeHand =
        clone.phase === 'gameover' ||
        p.index === viewerPlayerIndex ||
        revealedOwnersInShow.has(p.index);
      if (!canSeeHand) {
        p.hand = p.hand.map(() => ({ hidden: true }));
        p.pegHand = p.pegHand.map(() => ({ hidden: true }));
      }
      return p;
    });

    // In show queue, hide future unrevealed entries' cards & scoreResults
    if (clone.phase === 'show') {
      clone.show.queue = clone.show.queue.map((q, idx) => {
        if (idx > clone.show.currentIndex) {
          return {
            ownerIndex: q.ownerIndex,
            isCrib: q.isCrib,
            cards: q.cards.map(() => ({ hidden: true })),
            scoreResult: null,
            claimed: null,
            credited: 0,
            mugginsAvailable: 0,
            mugginsOpen: false,
            mugginsWinnerIndex: null,
            mugginsStolen: 0,
            resolved: false
          };
        }
        // In Muggins mode before claim, hide scoreResult from clients so they can't peek via devtools
        if (clone.scoringStyle === 'muggins' && q.claimed === null) {
          return Object.assign({}, q, { scoreResult: null });
        }
        return q;
      });
    }

    return clone;
  }

  return {
    SUITS,
    SUIT_SYMBOLS,
    SUIT_NAMES,
    RANK_LABELS,
    DEFAULT_PEG_COLORS,
    ROOM_ALPHABET,
    cardValue,
    cardId,
    cardLabel,
    makeCard,
    parseCard,
    createDeck,
    shuffleDeck,
    sortCards,
    generateRoomCode,
    scoreHand,
    scorePeggingPlay,
    createGame,
    discardCountForPlayer,
    cardsDealtPerPlayer,
    startHand,
    revealPrivacyGate,
    discardToCrib,
    cutStarterAndBeginPegging,
    getLegalPeggingCards,
    playPeggingCard,
    declareGo,
    claimMugginsScore,
    callMuggins,
    closeMugginsWindow,
    advanceShow,
    sanitizeStateForPlayer
  };
});
