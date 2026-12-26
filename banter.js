// Cribbage Table Talk & Call-outs Engine
// Warm pub banter for family play, with strict frequency governance & On/Reduced/Off support.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CribbageBanter = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function createBanterManager() {
    let knobsToggle = 0;
    let ambientUsedThisHand = false;
    let lastEventHadAmbient = false;
    let lastHandNumber = -1;

    function pick(arr) {
      return arr[Math.floor(Math.random() * arr.length)];
    }

    function resetHand(handNumber) {
      if (handNumber !== lastHandNumber) {
        lastHandNumber = handNumber;
        ambientUsedThisHand = false;
        lastEventHadAmbient = false;
      }
    }

    /**
     * Decide whether an ambient line is allowed right now.
     * Rules from BRIEF.md:
     * - Only when mode === 'on' (not 'reduced' or 'off')
     * - At most ONE ambient line per hand
     * - NEVER on consecutive scoring events
     */
    function canFireAmbient(settingMode, isScoringEvent = false) {
      if (settingMode !== 'on') return false;
      if (ambientUsedThisHand) return false;
      if (isScoringEvent && lastEventHadAmbient) return false;
      return true;
    }

    function markAmbientUsed() {
      ambientUsedThisHand = true;
      lastEventHadAmbient = true;
    }

    function markScoringEventWithoutAmbient() {
      lastEventHadAmbient = false;
    }

    function nextKnobsHeadline() {
      const text = knobsToggle % 2 === 0 ? 'KNOBS!' : 'KNIBS!';
      knobsToggle++;
      return text;
    }

    /**
     * Build a call-out banner descriptor from an engine event.
     * settingMode: 'on' | 'reduced' | 'off'
     * Returns null or {
     *   headline: string,
     *   subline?: string,
     *   style: 'normal' | 'knobs' | 'heels' | 'big' | 'twenty_nine' | 'muggins' | 'skunk' | 'double_skunk' | 'win' | 'sympathy' | 'ambient',
     *   shake?: boolean,
     *   confetti?: boolean,
     *   skunkWalk?: boolean,
     *   highlightCardId?: string,
     *   duration?: number
     * }
     */
    function fromEvent(event, state, settingMode = 'on') {
      if (settingMode === 'off') return null;
      resetHand(state.handNumber);

      // 1. Game Over / Pegged Out / Skunk!
      if (event.type === 'gameover') {
        const w = event.winner;
        if (w.doubleSkunk) {
          return {
            headline: 'DOUBLE SKUNKED!',
            subline: `${w.name} PEGGED OUT! ${w.doubleSkunkedTracks.join(', ')} never even reached ${state.doubleSkunkLine}. Brutal!`,
            style: 'double_skunk',
            confetti: true,
            skunkWalk: true,
            duration: 3200
          };
        }
        if (w.skunk) {
          return {
            headline: 'SKUNKED!',
            subline: `PEGGED OUT! ${w.name} takes it — ${w.skunkedTracks.join(', ')} left behind the skunk line!`,
            style: 'skunk',
            confetti: true,
            skunkWalk: true,
            duration: 3000
          };
        }
        return {
          headline: 'PEGGED OUT!',
          subline: `${w.name} takes the game! Put the kettle on.`,
          style: 'win',
          confetti: true,
          duration: 2800
        };
      }

      // 2. His Heels on the cut
      if (event.type === 'cut' && event.hisHeels) {
        markScoringEventWithoutAmbient();
        const dealer = state.players[event.dealerIndex].name;
        return {
          headline: 'HIS HEELS!',
          subline: `Two for ${dealer}'s heels on the cut!`,
          style: 'heels',
          shake: true,
          duration: 1700
        };
      }

      // 3. Muggins Steal
      if (event.type === 'muggins_steal') {
        markScoringEventWithoutAmbient();
        const caller = state.players[event.callerIndex].name;
        const owner = state.players[event.ownerIndex].name;
        return {
          headline: 'MUGGINS!',
          subline: `${caller} pockets ${event.points} off ${owner}'s table!`,
          style: 'muggins',
          shake: true,
          duration: 2100
        };
      }

      // 4. Hand / Crib Show Scoring
      if (event.type === 'show_score' || event.type === 'muggins_claim') {
        const res = event.scoreResult;
        const pts = event.type === 'show_score' ? event.points : event.credited;
        const owner = state.players[event.ownerIndex].name;
        const isCrib = event.isCrib;

        // Perfect 29!
        if (res && res.total === 29) {
          markScoringEventWithoutAmbient();
          return {
            headline: 'TWENTY-NINE!',
            subline: `${owner} hit the mythical 29! Frame that hand!`,
            style: 'twenty_nine',
            confetti: true,
            shake: true,
            duration: 3200
          };
        }
        // 28 Hand!
        if (res && res.total === 28) {
          markScoringEventWithoutAmbient();
          return {
            headline: 'TWENTY-EIGHT!',
            subline: `${owner} — one Jack off perfection!`,
            style: 'big',
            confetti: true,
            duration: 2500
          };
        }
        // 24+ Hand!
        if (res && res.total >= 24) {
          markScoringEventWithoutAmbient();
          return {
            headline: `${res.total} POINTS!`,
            subline: `${owner} brings the thunder!`,
            style: 'big',
            confetti: true,
            duration: 2200
          };
        }
        // Nobs scored! (Always gets KNOBS!/KNIBS! event call-out)
        if (res && res.nobs > 0) {
          markScoringEventWithoutAmbient();
          return {
            headline: nextKnobsHeadline(),
            subline: `${owner} scores ${pts}${isCrib ? ' in the crib' : ''} — including one for his nobs!`,
            style: 'knobs',
            shake: true,
            highlightCardId: res.nobsCard ? res.nobsCard.id : null,
            duration: 1800
          };
        }

        // Pub teasing for 0-point or 1-point hands (only in 'on' mode, or brief in 'reduced')
        if (pts === 1) {
          markScoringEventWithoutAmbient();
          return {
            headline: 'ONE. JUST THE ONE.',
            subline: settingMode === 'on' ? `Don't spend it all at once, ${owner}.` : `${owner} scores 1`,
            style: 'sympathy',
            duration: 1500
          };
        }
        if (pts === 0) {
          markScoringEventWithoutAmbient();
          return {
            headline: 'NINETEEN!',
            subline: settingMode === 'on'
              ? pick([
                  `Zero points for ${owner}. Classic nineteen.`,
                  `Fresh air for ${owner}. Better luck next deal.`
                ])
              : `${owner} scores 0`,
            style: 'sympathy',
            duration: 1500
          };
        }

        // Fat crib ambient crowing
        if (isCrib && pts >= 10 && canFireAmbient(settingMode, true)) {
          markAmbientUsed();
          return {
            headline: 'THE CRIB PROVIDES.',
            subline: `${owner} scoops ${pts} from the box!`,
            style: 'normal',
            duration: 1700
          };
        }

        // Close finish ambient line (both/multiple tracks past 100 on 121 game, or 48 on 61 game)
        const stretchMark = state.targetScore === 61 ? 48 : 100;
        const tracksInStretch = state.tracks.filter(t => t.score >= stretchMark).length;
        if (tracksInStretch >= 2 && canFireAmbient(settingMode, true)) {
          markAmbientUsed();
          return {
            headline: 'DOWN THE STRETCH THEY COME.',
            subline: `${owner} adds ${pts} — every peg counts now!`,
            style: 'ambient',
            duration: 1600
          };
        }

        markScoringEventWithoutAmbient();
        return null;
      }

      // 5. Pegging Play (classic cadence calls)
      if (event.type === 'peg_play') {
        if (event.points > 0) {
          markScoringEventWithoutAmbient();
          const headline = event.events.map(e => e.callout.toUpperCase()).join(' · ');
          return {
            headline,
            subline: `${state.players[event.playerIndex].name} pegs +${event.points}`,
            style: event.points >= 6 ? 'big' : 'normal',
            duration: 1200
          };
        }
        // Ambient line on a non-scoring card laid (sparingly)
        if (canFireAmbient(settingMode, false) && Math.random() < 0.14) {
          markAmbientUsed();
          return {
            headline: 'A PIECE LAID IS A PIECE PLAYED.',
            subline: '',
            style: 'ambient',
            duration: 1200
          };
        }
        return null;
      }

      // 6. Go call / Go point / Last card
      if (event.type === 'go_call') {
        if (canFireAmbient(settingMode, false) && Math.random() < 0.4) {
          markAmbientUsed();
          return {
            headline: 'NOTHING FOR IT. GO.',
            subline: `${state.players[event.playerIndex].name} passes`,
            style: 'ambient',
            duration: 1150
          };
        }
        return {
          headline: 'GO',
          subline: `${state.players[event.playerIndex].name} can't play`,
          style: 'normal',
          duration: 950
        };
      }

      if (event.type === 'go_point') {
        markScoringEventWithoutAmbient();
        return {
          headline: 'GO FOR ONE',
          subline: `${state.players[event.playerIndex].name} pegs +1`,
          style: 'normal',
          duration: 1100
        };
      }

      if (event.type === 'last_card') {
        markScoringEventWithoutAmbient();
        return {
          headline: 'LAST CARD FOR ONE',
          subline: `${state.players[event.playerIndex].name} pegs +1`,
          style: 'normal',
          duration: 1150
        };
      }

      // 7. Discard to crib (ambient "Feed the crib." sparingly)
      if (event.type === 'discard') {
        if (canFireAmbient(settingMode, false) && Math.random() < 0.18) {
          markAmbientUsed();
          return {
            headline: 'FEED THE CRIB.',
            subline: `${state.players[event.dealerIndex].name}'s box is growing`,
            style: 'ambient',
            duration: 1100
          };
        }
        return null;
      }

      return null;
    }

    return {
      fromEvent,
      resetHand,
      nextKnobsHeadline
    };
  }

  return { createBanterManager };
});
