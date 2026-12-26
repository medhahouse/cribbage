// Dark Walnut Cribbage Board Renderer (SVG)
// Classic 3-track 120-hole board (+ dynamic 4th track for 4P Individual) + Game Hole (121/61),
// brass skunk lines, and two-peg hole-to-hole animation.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CribbageBoard = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function el(tag, attrs = {}) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v));
    }
    return node;
  }

  /**
   * Computes (x, y) hole coordinates for a classic two-street serpentine board:
   * - For 121-point game:
   *   Row A (top street, left -> right): holes 1..60 (12 blocks of 5)
   *   Row B (bottom street, right -> left): holes 61..120 (12 blocks of 5)
   *   Start area at far left (hole 0), Game Hole (121) at far left between streets (classic finish!)
   * - For 61-point game:
   *   Same crisp 2-street layout (holes 1..30 top, 31..60 bottom, Game Hole 61) with larger spacing!
   */
  function createBoardController(containerEl, soundEngine) {
    let currentTarget = 121;
    let currentLaneCount = 3;
    let holeCoords = []; // holeCoords[lane][holeNumber 0..target] = {x, y}
    let pegEls = [];     // pegEls[trackIdx] = { front, back, currentFront, currentBack }
    let animTimers = new Map();
    let svg = null;
    let pegsLayer = null;
    let builtKey = '';

    function computeGeometry(targetScore, laneCount) {
      const W = 960;
      const laneGap = laneCount === 4 ? 11 : 14;
      const streetBand = (laneCount - 1) * laneGap;
      const topStreetY = 34;
      const bottomStreetY = topStreetY + streetBand + 48;
      const H = bottomStreetY + streetBand + 34;

      const half = targetScore === 61 ? 30 : 60; // holes per street
      const blocksPerStreet = half / 5;          // 6 or 12
      const startX = 66;
      const endX = W - 46;
      const usableW = endX - startX;
      const blockGap = targetScore === 61 ? 18 : 11;
      const totalBlockGaps = (blocksPerStreet - 1) * blockGap;
      const holeStep = (usableW - totalBlockGaps) / (half - 1);

      const coords = [];
      for (let lane = 0; lane < laneCount; lane++) {
        const laneArr = new Array(targetScore + 1);
        const yTop = topStreetY + lane * laneGap;
        const yBot = bottomStreetY + (laneCount - 1 - lane) * laneGap;

        // Start hole (0) on far left of top street
        laneArr[0] = { x: 28, y: yTop };

        // Top street: 1 .. half (left -> right)
        for (let h = 1; h <= half; h++) {
          const idx = h - 1;
          const block = Math.floor(idx / 5);
          const x = startX + idx * holeStep + block * blockGap;
          laneArr[h] = { x, y: yTop };
        }

        // Bottom street: half+1 .. targetScore-1 (right -> left)
        for (let h = half + 1; h < targetScore; h++) {
          const idx = h - half - 1;
          const block = Math.floor(idx / 5);
          const x = endX - (idx * holeStep + block * blockGap);
          laneArr[h] = { x, y: yBot };
        }

        // Game Hole (targetScore: 121 or 61) shared brass finish hole at far left of bottom/center
        laneArr[targetScore] = {
          x: 28,
          y: (topStreetY + streetBand + bottomStreetY) / 2
        };

        coords.push(laneArr);
      }

      return { W, H, topStreetY, bottomStreetY, streetBand, laneGap, half, coords };
    }

    function buildBoard(targetScore, laneCount, doubleSkunk) {
      const key = `${targetScore}-${laneCount}-${doubleSkunk}`;
      if (builtKey === key && svg) return;
      builtKey = key;
      currentTarget = targetScore;
      currentLaneCount = laneCount;

      const geo = computeGeometry(targetScore, laneCount);
      holeCoords = geo.coords;

      containerEl.innerHTML = '';
      svg = el('svg', {
        viewBox: `0 0 ${geo.W} ${geo.H}`,
        class: 'cribbage-board-svg',
        role: 'img',
        'aria-label': `Cribbage board to ${targetScore}`
      });

      // Defs: rich dark walnut grain gradient + brass sheen + shadow
      const defs = el('defs');
      defs.innerHTML = `
        <linearGradient id="woodBase" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="#4e2e1b"/>
          <stop offset="30%" stop-color="#3c2213"/>
          <stop offset="70%" stop-color="#341c0f"/>
          <stop offset="100%" stop-color="#28140a"/>
        </linearGradient>
        <linearGradient id="woodBevel" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#7c5234" stop-opacity="0.7"/>
          <stop offset="50%" stop-color="#261209" stop-opacity="0.2"/>
          <stop offset="100%" stop-color="#170a04" stop-opacity="0.85"/>
        </linearGradient>
        <linearGradient id="brassGrad" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="#f6df98"/>
          <stop offset="50%" stop-color="#d4a438"/>
          <stop offset="100%" stop-color="#8b6618"/>
        </linearGradient>
        <radialGradient id="holeShadow" cx="40%" cy="35%" r="65%">
          <stop offset="0%" stop-color="#0b0502"/>
          <stop offset="75%" stop-color="#1a0d06"/>
          <stop offset="100%" stop-color="#5d3b24"/>
        </radialGradient>
        <filter id="pegDrop" x="-40%" y="-40%" width="180%" height="180%">
          <feDropShadow dx="0" dy="1.8" stdDeviation="1.4" flood-color="#000" flood-opacity="0.65"/>
        </filter>
      `;
      svg.appendChild(defs);

      // Outer walnut plank
      svg.appendChild(el('rect', {
        x: 3, y: 3, width: geo.W - 6, height: geo.H - 6,
        rx: 20, ry: 20,
        fill: 'url(#woodBase)',
        stroke: '#7e5534',
        'stroke-width': 2.5
      }));

      // Inner brass inlay border
      svg.appendChild(el('rect', {
        x: 11, y: 11, width: geo.W - 22, height: geo.H - 22,
        rx: 14, ry: 14,
        fill: 'none',
        stroke: 'rgba(212, 164, 56, 0.34)',
        'stroke-width': 1.2
      }));

      // Subtle curved return track guide at right end
      const midTop = geo.topStreetY + geo.streetBand / 2;
      const midBot = geo.bottomStreetY + geo.streetBand / 2;
      const turnX = geo.W - 34;
      svg.appendChild(el('path', {
        d: `M ${geo.W - 44} ${midTop} C ${turnX + 18} ${midTop}, ${turnX + 18} ${midBot}, ${geo.W - 44} ${midBot}`,
        fill: 'none',
        stroke: 'rgba(212, 164, 56, 0.25)',
        'stroke-width': 2,
        'stroke-dasharray': '4 4'
      }));

      // Subtle inlaid track bands
      svg.appendChild(el('rect', {
        x: 54, y: geo.topStreetY - 10,
        width: geo.W - 90, height: geo.streetBand + 20,
        rx: 10, fill: 'rgba(15, 7, 3, 0.26)',
        stroke: 'rgba(212, 164, 56, 0.16)', 'stroke-width': 1
      }));
      svg.appendChild(el('rect', {
        x: 54, y: geo.bottomStreetY - 10,
        width: geo.W - 90, height: geo.streetBand + 20,
        rx: 10, fill: 'rgba(15, 7, 3, 0.26)',
        stroke: 'rgba(212, 164, 56, 0.16)', 'stroke-width': 1
      }));

      // Center decorative brass rail & milestone labels
      const centerY = (geo.topStreetY + geo.streetBand + geo.bottomStreetY) / 2;
      svg.appendChild(el('line', {
        x1: 62, y1: centerY, x2: geo.W - 52, y2: centerY,
        stroke: 'rgba(212, 164, 56, 0.2)', 'stroke-width': 1
      }));

      // Skunk line & Double-Skunk line markers!
      const skunkHole = targetScore === 61 ? 45 : 90;
      const dblSkunkHole = targetScore === 61 ? 30 : 60;

      drawLineMarker(svg, geo, skunkHole, 'S · SKUNK', '#f0c05a', true);
      drawLineMarker(svg, geo, dblSkunkHole, doubleSkunk ? 'SS · DBL SKUNK' : String(dblSkunkHole), doubleSkunk ? '#e87a5a' : '#bfa065', doubleSkunk);

      // Milestone numbers every 15 (or 10 for 61)
      const step = targetScore === 61 ? 10 : 15;
      for (let m = step; m < targetScore; m += step) {
        if (m === skunkHole || m === dblSkunkHole) continue;
        const pos = holeCoords[0][m];
        const isTop = m <= geo.half;
        const labelY = isTop ? (geo.topStreetY - 15) : (geo.bottomStreetY + geo.streetBand + 22);
        const txt = el('text', {
          x: pos.x,
          y: labelY,
          'text-anchor': 'middle',
          fill: 'rgba(232, 206, 150, 0.72)',
          'font-size': '10.5',
          'font-weight': '700',
          'font-family': 'system-ui, -apple-system, sans-serif'
        });
        txt.textContent = String(m);
        svg.appendChild(txt);
      }

      // Draw all peg holes across all lanes
      const holeR = laneCount === 4 ? 2.8 : 3.2;
      for (let lane = 0; lane < laneCount; lane++) {
        // Start hole (0)
        const s0 = holeCoords[lane][0];
        svg.appendChild(el('circle', {
          cx: s0.x, cy: s0.y, r: holeR + 0.4,
          fill: 'url(#holeShadow)',
          stroke: 'rgba(212, 164, 56, 0.35)',
          'stroke-width': 0.8
        }));

        // Holes 1..targetScore-1
        for (let h = 1; h < targetScore; h++) {
          const p = holeCoords[lane][h];
          svg.appendChild(el('circle', {
            cx: p.x, cy: p.y, r: holeR,
            fill: 'url(#holeShadow)',
            stroke: (h % 5 === 0) ? 'rgba(212, 164, 56, 0.32)' : 'rgba(90, 56, 32, 0.4)',
            'stroke-width': 0.7
          }));
        }
      }

      // Start label
      const startLabel = el('text', {
        x: 28, y: geo.topStreetY - 14,
        'text-anchor': 'middle',
        fill: '#d9b974',
        'font-size': '9',
        'font-weight': '700',
        'letter-spacing': '0.08em'
      });
      startLabel.textContent = 'START';
      svg.appendChild(startLabel);

      // Shared Game Hole (121 or 61) — inlaid brass ring
      const finishPos = holeCoords[0][targetScore];
      svg.appendChild(el('circle', {
        cx: finishPos.x, cy: finishPos.y, r: 9.5,
        fill: 'url(#brassGrad)',
        stroke: '#593b0a',
        'stroke-width': 1.2
      }));
      svg.appendChild(el('circle', {
        cx: finishPos.x, cy: finishPos.y, r: 4.8,
        fill: '#110703'
      }));
      const finLabel = el('text', {
        x: finishPos.x, y: finishPos.y + 20,
        'text-anchor': 'middle',
        fill: '#f3d27a',
        'font-size': '9.5',
        'font-weight': '800',
        'letter-spacing': '0.06em'
      });
      finLabel.textContent = String(targetScore);
      svg.appendChild(finLabel);

      // Pegs layer on top
      pegsLayer = el('g', { class: 'board-pegs-layer' });
      svg.appendChild(pegsLayer);
      pegEls = [];

      containerEl.appendChild(svg);
    }

    function drawLineMarker(svgNode, geo, holeNum, labelText, color, prominent) {
      const p0 = holeCoords[0][holeNum];
      const isTop = holeNum <= geo.half;
      const y1 = isTop ? geo.topStreetY - 12 : geo.bottomStreetY - 12;
      const y2 = isTop ? geo.topStreetY + geo.streetBand + 12 : geo.bottomStreetY + geo.streetBand + 12;
      const x = isTop ? p0.x + 5.5 : p0.x - 5.5;

      svgNode.appendChild(el('line', {
        x1: x, y1, x2: x, y2,
        stroke: color,
        'stroke-width': prominent ? 2.4 : 1.3,
        'stroke-dasharray': prominent ? 'none' : '3 2',
        opacity: prominent ? 0.92 : 0.65
      }));

      const labelY = isTop ? geo.topStreetY - 16 : geo.bottomStreetY + geo.streetBand + 23;
      const badge = el('text', {
        x,
        y: labelY,
        'text-anchor': 'middle',
        fill: color,
        'font-size': prominent ? '10' : '9.5',
        'font-weight': '800',
        'letter-spacing': '0.04em',
        'font-family': 'system-ui, -apple-system, sans-serif'
      });
      badge.textContent = labelText;
      svgNode.appendChild(badge);
    }

    function createPegNode(color, isBack) {
      const g = el('g', {
        class: isBack ? 'peg peg-back' : 'peg peg-front',
        filter: 'url(#pegDrop)'
      });
      // Brass collar
      g.appendChild(el('circle', {
        cx: 0, cy: 0, r: isBack ? 5.1 : 6.1,
        fill: '#d9b252',
        stroke: '#2c1708',
        'stroke-width': 1
      }));
      // Colored enamel peg head
      g.appendChild(el('circle', {
        cx: 0, cy: 0, r: isBack ? 3.7 : 4.6,
        fill: color,
        opacity: isBack ? 0.78 : 1
      }));
      // Specular highlight dot
      g.appendChild(el('circle', {
        cx: -1.4, cy: -1.4, r: isBack ? 1.1 : 1.5,
        fill: 'rgba(255,255,255,0.65)'
      }));
      return g;
    }

    function laneForTrack(trackIndex, trackCount) {
      // On 3-lane board with 2 tracks, use lanes 0 and 2 for generous separation
      if (currentLaneCount === 3 && trackCount === 2) {
        return trackIndex === 0 ? 0 : 2;
      }
      return Math.min(trackIndex, currentLaneCount - 1);
    }

    function placePeg(node, lane, hole) {
      const clamped = Math.max(0, Math.min(currentTarget, hole));
      const pt = holeCoords[lane][clamped];
      node.setAttribute('transform', `translate(${pt.x.toFixed(1)}, ${pt.y.toFixed(1)})`);
    }

    function animatePegHoleToHole(pegObj, trackIdx, lane, fromHole, toHole) {
      const prevTimer = animTimers.get(trackIdx);
      if (prevTimer) clearInterval(prevTimer);

      if (toHole <= fromHole) {
        placePeg(pegObj.front, lane, toHole);
        pegObj.currentFront = toHole;
        return;
      }

      let step = fromHole;
      let tick = 0;
      const intervalMs = Math.max(32, Math.min(75, Math.floor(420 / (toHole - fromHole))));
      const timer = setInterval(() => {
        step++;
        tick++;
        placePeg(pegObj.front, lane, step);
        pegObj.currentFront = step;
        if (soundEngine && tick <= 6) {
          soundEngine.playPeg(tick);
        }
        if (step >= toHole) {
          clearInterval(timer);
          animTimers.delete(trackIdx);
        }
      }, intervalMs);
      animTimers.set(trackIdx, timer);
    }

    function update(state, instant = false) {
      const laneCount = state.tracks.length > 3 ? 4 : 3;
      buildBoard(state.targetScore, laneCount, state.doubleSkunk);

      // Rebuild peg nodes if track count or colors changed
      const needsPegRebuild =
        pegEls.length !== state.tracks.length ||
        pegEls.some((p, i) => p.color !== state.tracks[i].color);

      if (needsPegRebuild) {
        for (const t of animTimers.values()) clearInterval(t);
        animTimers.clear();
        pegsLayer.innerHTML = '';
        pegEls = state.tracks.map((track, idx) => {
          const lane = laneForTrack(idx, state.tracks.length);
          const back = createPegNode(track.color, true);
          const front = createPegNode(track.color, false);
          pegsLayer.appendChild(back);
          pegsLayer.appendChild(front);
          placePeg(back, lane, track.prevScore);
          placePeg(front, lane, track.score);
          return {
            color: track.color,
            back,
            front,
            currentBack: track.prevScore,
            currentFront: track.score
          };
        });
        return;
      }

      state.tracks.forEach((track, idx) => {
        const lane = laneForTrack(idx, state.tracks.length);
        const peg = pegEls[idx];
        placePeg(peg.back, lane, track.prevScore);
        peg.currentBack = track.prevScore;

        if (instant || track.score === peg.currentFront) {
          placePeg(peg.front, lane, track.score);
          peg.currentFront = track.score;
        } else {
          animatePegHoleToHole(peg, idx, lane, peg.currentFront, track.score);
        }
      });
    }

    function destroy() {
      for (const t of animTimers.values()) clearInterval(t);
      animTimers.clear();
    }

    return { update, destroy };
  }

  return { createBoardController };
});
