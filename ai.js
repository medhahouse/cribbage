// Cribbage AI — Casual, Club, and Expert difficulties
// Works for 2P Solo AND as an online AI stand-in for 2P / 3P / 4P / Partners.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./engine.js'));
  } else {
    root.CribbageAI = factory(root.CribbageEngine);
  }
})(typeof self !== 'undefined' ? self : this, function (E) {
  'use strict';

  // Empirical expected crib value adjustments for a 2-card discard (2P)
  // Positive = strong cards for crib; scaled when own crib vs opponent crib
  function estimateCribPairValue(c1, c2) {
    let val = 0;
    const v1 = E.cardValue(c1);
    const v2 = E.cardValue(c2);
    const r1 = c1.rank;
    const r2 = c2.rank;

    // Pair in discard
    if (r1 === r2) val += 2.3;
    // Fifteen in discard
    if (v1 + v2 === 15) val += 2.6;
    // Fives are golden in the crib
    if (r1 === 5) val += 1.9;
    if (r2 === 5) val += 1.9;
    // Sequential cards (run potential)
    const diff = Math.abs(r1 - r2);
    if (diff === 1) val += 1.15;
    else if (diff === 2) val += 0.55;
    // 2+3 is especially strong (makes 5)
    if ((r1 === 2 && r2 === 3) || (r1 === 3 && r2 === 2)) val += 1.1;
    // 7+8 makes 15 and sequential
    if ((r1 === 7 && r2 === 8) || (r1 === 8 && r2 === 7)) val += 0.8;
    // Jack (potential nobs)
    if (r1 === 11) val += 0.25;
    if (r2 === 11) val += 0.25;
    // Same suit (minor flush potential in crib)
    if (c1.suit === c2.suit) val += 0.18;
    // Kings and Aces are relatively weak in crib
    if (r1 === 13 || r1 === 1) val -= 0.25;
    if (r2 === 13 || r2 === 1) val -= 0.25;

    return val;
  }

  function estimateSingleCribCardValue(c) {
    let val = 0;
    if (c.rank === 5) val += 2.1;
    else if (c.rank === 2 || c.rank === 3) val += 0.7;
    else if (c.rank === 7 || c.rank === 8) val += 0.65;
    else if (c.rank === 11) val += 0.35;
    else if (c.rank === 1 || c.rank === 13) val -= 0.25;
    return val;
  }

  /**
   * Fast exact scoring of a 4-card hand + starter without building breakdown strings.
   */
  function fastScoreHand(h0, h1, h2, h3, s) {
    const cards = [h0, h1, h2, h3, s];
    const v = [
      h0.rank >= 10 ? 10 : h0.rank,
      h1.rank >= 10 ? 10 : h1.rank,
      h2.rank >= 10 ? 10 : h2.rank,
      h3.rank >= 10 ? 10 : h3.rank,
      s.rank >= 10 ? 10 : s.rank
    ];
    let total = 0;

    // Fifteens (unrolled bitmask over 5 cards)
    for (let mask = 1; mask < 32; mask++) {
      let sum = 0;
      if (mask & 1) sum += v[0];
      if (mask & 2) sum += v[1];
      if (mask & 4) sum += v[2];
      if (mask & 8) sum += v[3];
      if (mask & 16) sum += v[4];
      if (sum === 15) total += 2;
    }

    // Rank frequencies for pairs & runs
    const freq = new Int8Array(14);
    freq[h0.rank]++;
    freq[h1.rank]++;
    freq[h2.rank]++;
    freq[h3.rank]++;
    freq[s.rank]++;

    // Pairs
    for (let r = 1; r <= 13; r++) {
      const f = freq[r];
      if (f === 2) total += 2;
      else if (f === 3) total += 6;
      else if (f === 4) total += 12;
    }

    // Runs
    let r = 1;
    while (r <= 13) {
      if (freq[r] > 0) {
        let len = 0;
        let mult = 1;
        while (r <= 13 && freq[r] > 0) {
          mult *= freq[r];
          len++;
          r++;
        }
        if (len >= 3) total += len * mult;
      } else {
        r++;
      }
    }

    // Flush
    if (h0.suit === h1.suit && h1.suit === h2.suit && h2.suit === h3.suit) {
      total += (s.suit === h0.suit ? 5 : 4);
    }

    // Nobs
    for (let i = 0; i < 4; i++) {
      if (cards[i].rank === 11 && cards[i].suit === s.suit) {
        total += 1;
        break;
      }
    }

    return total;
  }

  function buildUnseenDeck(knownCards) {
    const known = new Set(knownCards.map(c => c.id));
    const unseen = [];
    for (const s of E.SUITS) {
      for (let r = 1; r <= 13; r++) {
        const c = E.makeCard(r, s);
        if (!known.has(c.id)) unseen.push(c);
      }
    }
    return unseen;
  }

  /**
   * Choose card IDs to discard to the crib.
   */
  function chooseDiscard(state, playerIndex, difficulty = null) {
    const diff = difficulty || state.aiDifficulty || 'club';
    const player = state.players[playerIndex];
    const hand = player.hand;
    const discardCount = E.discardCountForPlayer(state);
    const dealer = state.players[state.dealerIndex];
    const isOwnTeamCrib = player.teamIndex === dealer.teamIndex;

    // Generate all discard combinations
    const combos = [];
    if (discardCount === 2) {
      for (let i = 0; i < hand.length; i++) {
        for (let j = i + 1; j < hand.length; j++) {
          const disc = [hand[i], hand[j]];
          const keep = hand.filter((_, idx) => idx !== i && idx !== j);
          combos.push({ keep, disc });
        }
      }
    } else {
      for (let i = 0; i < hand.length; i++) {
        const disc = [hand[i]];
        const keep = hand.filter((_, idx) => idx !== i);
        combos.push({ keep, disc });
      }
    }

    // Casual: lightly prefers keeping obvious pairs/15s, with noise
    if (diff === 'casual') {
      let best = combos[0];
      let bestScore = -1e9;
      for (const c of combos) {
        // Quick base hand value without cut + random noise
        const base = score4WithoutStarter(c.keep);
        const noise = (Math.random() - 0.5) * 4.5;
        const val = base + noise;
        if (val > bestScore) {
          bestScore = val;
          best = c;
        }
      }
      return best.disc.map(c => c.id);
    }

    // Club: evaluate average hand value on a 12-card sample + simple crib heuristic
    if (diff === 'club') {
      const unseen = buildUnseenDeck(hand);
      const sampleStep = Math.max(1, Math.floor(unseen.length / 12));
      let best = combos[0];
      let bestScore = -1e9;
      for (const c of combos) {
        let sum = 0;
        let cnt = 0;
        for (let u = 0; u < unseen.length; u += sampleStep) {
          sum += fastScoreHand(c.keep[0], c.keep[1], c.keep[2], c.keep[3], unseen[u]);
          cnt++;
        }
        const avgHand = sum / cnt;
        const cribEst = discardCount === 2
          ? estimateCribPairValue(c.disc[0], c.disc[1]) * 0.75
          : estimateSingleCribCardValue(c.disc[0]) * 0.75;
        const total = avgHand + (isOwnTeamCrib ? cribEst : -cribEst) + (Math.random() - 0.5) * 0.4;
        if (total > bestScore) {
          bestScore = total;
          best = c;
        }
      }
      return best.disc.map(c => c.id);
    }

    // Expert: exact expected value over ALL unseen cut cards + refined crib EV + pegging synergy
    const unseen = buildUnseenDeck(hand);
    const myTrack = state.tracks[player.teamIndex];
    const endgameWeight = myTrack.score >= state.targetScore - 15 ? 0.35 : 1.0;

    let best = combos[0];
    let bestScore = -1e9;

    for (const c of combos) {
      let sum = 0;
      for (let u = 0; u < unseen.length; u++) {
        sum += fastScoreHand(c.keep[0], c.keep[1], c.keep[2], c.keep[3], unseen[u]);
      }
      const avgHand = sum / unseen.length;

      const cribEst = discardCount === 2
        ? estimateCribPairValue(c.disc[0], c.disc[1])
        : estimateSingleCribCardValue(c.disc[0]);

      // Small pegging flexibility bonus: keeping at least one low card (<= 4) helps reach 31 / avoid Go
      const lowCount = c.keep.filter(x => E.cardValue(x) <= 4).length;
      const pegBonus = lowCount === 1 || lowCount === 2 ? 0.25 : 0;

      // In endgame when pone counts before dealer, prioritize hand over opponent crib slightly
      const cribFactor = isOwnTeamCrib ? 1.0 : -1.0 * endgameWeight;
      const total = avgHand + cribEst * cribFactor + pegBonus;

      if (total > bestScore) {
        bestScore = total;
        best = c;
      }
    }

    return best.disc.map(c => c.id);
  }

  function score4WithoutStarter(cards) {
    let pts = 0;
    for (let mask = 1; mask < 16; mask++) {
      let sum = 0;
      for (let i = 0; i < 4; i++) if (mask & (1 << i)) sum += E.cardValue(cards[i]);
      if (sum === 15) pts += 2;
    }
    for (let i = 0; i < 4; i++) {
      for (let j = i + 1; j < 4; j++) {
        if (cards[i].rank === cards[j].rank) pts += 2;
      }
    }
    if (cards.every(c => c.suit === cards[0].suit)) pts += 4;
    return pts;
  }

  /**
   * Choose which card to play during pegging (or null if must declare Go).
   */
  function choosePeggingCard(state, playerIndex, difficulty = null) {
    const diff = difficulty || state.aiDifficulty || 'club';
    const legal = E.getLegalPeggingCards(state, playerIndex);
    if (legal.length === 0) return null;
    if (legal.length === 1) return legal[0].id;

    const seqCards = state.pegging.sequence.map(e => e.card);
    const count = state.pegging.count;
    const player = state.players[playerIndex];
    const remainingHand = player.pegHand;

    // Casual: sometimes takes immediate points, otherwise plays randomly
    if (diff === 'casual') {
      if (Math.random() < 0.6) {
        let best = legal[0];
        let bestPts = -1;
        for (const c of legal) {
          const r = E.scorePeggingPlay(seqCards, c, count);
          if (r.points > bestPts) {
            bestPts = r.points;
            best = c;
          }
        }
        if (bestPts > 0) return best.id;
      }
      return legal[Math.floor(Math.random() * legal.length)].id;
    }

    // Club: maximize immediate pegging points, avoid leaving count at 5 or 21
    if (diff === 'club') {
      let best = legal[0];
      let bestScore = -1e9;
      for (const c of legal) {
        const res = E.scorePeggingPlay(seqCards, c, count);
        let score = res.points * 3.0;
        if (res.newCount === 5 || res.newCount === 21) score -= 2.2;
        if (count === 0 && E.cardValue(c) <= 4) score += 0.6;
        score += Math.random() * 0.25;
        if (score > bestScore) {
          bestScore = score;
          best = c;
        }
      }
      return best.id;
    }

    // Expert: tactical pegging
    // - Immediate winning peg-out takes absolute priority
    // - Strong weight on immediate points (15, 31, pairs, runs)
    // - Holding back a small card to make 31 or trap
    // - Avoiding giving opponent easy 15 (leaving 5), easy 31 (leaving 21), easy pair royal, or easy runs
    // - Leading from a pair when holding a pair (so if opponent pairs, AI can pair-royal!)
    const myTrack = state.tracks[player.teamIndex];
    const neededToWin = state.targetScore - myTrack.score;

    const rankCounts = {};
    for (const c of remainingHand) {
      rankCounts[c.rank] = (rankCounts[c.rank] || 0) + 1;
    }

    let best = legal[0];
    let bestScore = -1e9;

    for (const c of legal) {
      const res = E.scorePeggingPlay(seqCards, c, count);
      const nextCount = res.newCount;

      // Instant win check
      if (res.points >= neededToWin) {
        return c.id;
      }

      let score = res.points * 4.0;

      // Count-specific tactical penalties / bonuses
      if (count === 0) {
        // Opening lead tactics:
        // Never lead a 5 (gives opponent 4/13 chance of immediate 15)
        if (c.rank === 5) score -= 3.0;
        // Prefer leading a card <= 4 (safe from immediate 15, leaves room to control 15/31)
        if (E.cardValue(c) <= 4) score += 1.4;
        // Leading from a pair (not 5s) invites a trap for pair royal!
        if (rankCounts[c.rank] >= 2 && c.rank !== 5) score += 1.1;
        // Leading a card whose value pairs with another in hand to sum to 15 (e.g. hold 7 & 8 -> lead 7? risky if opp has 8, actually 4 + 10 = 14)
        // Prefer keeping a low card (A/2/3) if we have another good lead to snag 31 later
        if (E.cardValue(c) <= 2 && remainingHand.filter(x => E.cardValue(x) <= 4).length === 1) {
          score -= 0.7;
        }
      } else {
        // Mid-sequence tactics:
        // Avoid leaving count at 5 (opp plays any 10-card for 15)
        if (nextCount === 5) score -= 3.2;
        // Avoid leaving count at 21 (opp plays any 10-card for 31)
        if (nextCount === 21) score -= 2.8;
        // Leaving count at 10..14 when opponent can make 15 is mildly risky
        if (nextCount >= 6 && nextCount <= 14) score -= 0.35;
        // Pushing count to 22..29 makes it hard for opponent to play; 27..30 often forces Go!
        if (nextCount >= 27 && nextCount <= 30) score += 1.2;

        // Check if we are creating a 2-card run opportunity for opponent
        const lastCard = seqCards[seqCards.length - 1];
        if (lastCard) {
          const rankGap = Math.abs(lastCard.rank - c.rank);
          if ((rankGap === 1 || rankGap === 2) && res.points === 0 && nextCount <= 25) {
            // Unless we also hold a card that extends it safely, avoid giving away a run
            score -= 1.6;
          }
          // Pairing when opponent might have a third of that rank is slightly risky if we didn't score big,
          // UNLESS we hold a third ourselves
          if (lastCard.rank === c.rank && rankCounts[c.rank] >= 2) {
            score += 0.8;
          }
        }

        // Holding back a small card to make 31 with remaining hand
        const others = remainingHand.filter(x => x.id !== c.id);
        const canStillFollow = others.some(x => nextCount + E.cardValue(x) <= 31);
        if (nextCount < 31 && nextCount >= 22 && canStillFollow) {
          score += 0.6;
        }
        // Bonus if playing this card leaves a card that hits 31 if opponent says Go
        if (others.some(x => nextCount + E.cardValue(x) === 31)) {
          score += 1.0;
        }
      }

      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }

    return best.id;
  }

  /**
   * Decide whether AI calls Muggins when a human under-claims.
   */
  function shouldCallMuggins(state, difficulty = null) {
    const diff = difficulty || state.aiDifficulty || 'club';
    if (diff === 'expert') return true;
    if (diff === 'club') return Math.random() < 0.85;
    return Math.random() < 0.5;
  }

  return {
    chooseDiscard,
    choosePeggingCard,
    shouldCallMuggins,
    fastScoreHand
  };
});
