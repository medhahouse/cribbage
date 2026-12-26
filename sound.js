// Subtle Web Audio synthesizer for card flicks, wooden peg clacks, and celebrations.
// Zero external audio files; gracefully silent if AudioContext is unavailable or muted.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CribbageSound = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function createSoundEngine() {
    let ctx = null;
    let enabled = true;

    function getCtx() {
      if (!enabled) return null;
      if (typeof window === 'undefined') return null;
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      if (!ctx) {
        try {
          ctx = new AC();
        } catch (e) {
          return null;
        }
      }
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      return ctx;
    }

    function setEnabled(val) {
      enabled = Boolean(val);
    }

    function isEnabled() {
      return enabled;
    }

    // Soft linen card slide / snap
    function playCard() {
      const c = getCtx();
      if (!c) return;
      const now = c.currentTime;
      const bufSize = Math.floor(c.sampleRate * 0.055);
      const buffer = c.createBuffer(1, bufSize, c.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < bufSize; i++) {
        const env = Math.sin((i / bufSize) * Math.PI);
        data[i] = (Math.random() * 2 - 1) * env * 0.14;
      }
      const noise = c.createBufferSource();
      noise.buffer = buffer;

      const filter = c.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(1400, now);
      filter.Q.setValueAtTime(1.1, now);

      const gain = c.createGain();
      gain.gain.setValueAtTime(0.28, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.055);

      noise.connect(filter);
      filter.connect(gain);
      gain.connect(c.destination);
      noise.start(now);
    }

    // Warm wooden peg tap into walnut hole
    function playPeg(stepIndex = 0) {
      const c = getCtx();
      if (!c) return;
      const now = c.currentTime;
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.type = 'triangle';
      const baseFreq = 310 + Math.min(stepIndex, 10) * 14;
      osc.frequency.setValueAtTime(baseFreq, now);
      osc.frequency.exponentialRampToValueAtTime(135, now + 0.045);

      gain.gain.setValueAtTime(0.14, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.05);

      osc.connect(gain);
      gain.connect(c.destination);
      osc.start(now);
      osc.stop(now + 0.055);
    }

    // Warm brassy chord for 24+, 29, or Pegged Out win
    function playCelebrate() {
      const c = getCtx();
      if (!c) return;
      const now = c.currentTime;
      const freqs = [392.0, 493.88, 587.33, 783.99];
      freqs.forEach((f, idx) => {
        const osc = c.createOscillator();
        const gain = c.createGain();
        osc.type = 'sine';
        const t = now + idx * 0.065;
        osc.frequency.setValueAtTime(f, t);
        gain.gain.setValueAtTime(0.001, t);
        gain.gain.linearRampToValueAtTime(0.11, t + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.45);
        osc.connect(gain);
        gain.connect(c.destination);
        osc.start(t);
        osc.stop(t + 0.48);
      });
    }

    // Rubber stamp thud for Muggins steal
    function playMuggins() {
      const c = getCtx();
      if (!c) return;
      const now = c.currentTime;
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(165, now);
      osc.frequency.exponentialRampToValueAtTime(62, now + 0.14);

      const filter = c.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(420, now);

      gain.gain.setValueAtTime(0.16, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);

      osc.connect(filter);
      filter.connect(gain);
      gain.connect(c.destination);
      osc.start(now);
      osc.stop(now + 0.18);
    }

    // Playful descending slide for Skunk
    function playSkunk() {
      const c = getCtx();
      if (!c) return;
      const now = c.currentTime;
      [311.13, 293.66, 277.18, 233.08].forEach((f, i) => {
        const osc = c.createOscillator();
        const gain = c.createGain();
        osc.type = 'triangle';
        const t = now + i * 0.14;
        osc.frequency.setValueAtTime(f, t);
        gain.gain.setValueAtTime(0.11, t);
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.13);
        osc.connect(gain);
        gain.connect(c.destination);
        osc.start(t);
        osc.stop(t + 0.14);
      });
    }

    return {
      setEnabled,
      isEnabled,
      playCard,
      playPeg,
      playCelebrate,
      playMuggins,
      playSkunk
    };
  }

  return { createSoundEngine };
});
