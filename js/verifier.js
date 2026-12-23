/**
 * Changed-Pixel-Only Trial-Inversion & Alpha-Shape Verifier
 * + 6-DOF Sub-Pixel Coordinate Descent Refinement
 */
(function (global) {
    'use strict';

    const Masks = global.ClearFrameMasks || (typeof require !== 'undefined' ? require('./masks.js') : null);
    const Scanner = global.ClearFrameScanner || (typeof require !== 'undefined' ? require('./quadrant-scanner.js') : null);

    function huberTrimmedMedian(values) {
        if (values.length === 0) return 0;
        const sorted = values.slice().sort((a, b) => a - b);
        let est = sorted[Math.floor(sorted.length * 0.5)];
        const delta = 0.06;

        // 4-step IRLS Huber refinement
        for (let iter = 0; iter < 4; iter++) {
            let num = 0;
            let den = 0;
            for (let i = 0; i < sorted.length; i++) {
                const r = Math.abs(sorted[i] - est);
                const w = r <= delta ? 1.0 : delta / r;
                num += sorted[i] * w;
                den += w;
            }
            if (den > 0) est = num / den;
        }
        return est;
    }

    function sampleRGB(rgba, w, h, fx, fy) {
        const x = Math.max(0, Math.min(w - 1, Math.round(fx)));
        const y = Math.max(0, Math.min(h - 1, Math.round(fy)));
        const idx = (y * w + x) * 4;
        return [rgba[idx], rgba[idx + 1], rgba[idx + 2]];
    }

    function sampleLumBilinear(rgba, w, h, fx, fy) {
        const cx = Math.max(0, Math.min(w - 1.001, fx));
        const cy = Math.max(0, Math.min(h - 1.001, fy));
        const x0 = Math.floor(cx);
        const y0 = Math.floor(cy);
        const tx = cx - x0;
        const ty = cy - y0;

        const i00 = (y0 * w + x0) * 4;
        const i10 = (y0 * w + x0 + 1) * 4;
        const i01 = ((y0 + 1) * w + x0) * 4;
        const i11 = ((y0 + 1) * w + x0 + 1) * 4;

        const l00 = 0.299 * rgba[i00] + 0.587 * rgba[i00 + 1] + 0.114 * rgba[i00 + 2];
        const l10 = 0.299 * rgba[i10] + 0.587 * rgba[i10 + 1] + 0.114 * rgba[i10 + 2];
        const l01 = 0.299 * rgba[i01] + 0.587 * rgba[i01 + 1] + 0.114 * rgba[i01 + 2];
        const l11 = 0.299 * rgba[i11] + 0.587 * rgba[i11 + 1] + 0.114 * rgba[i11 + 2];

        const top = l00 + (l10 - l00) * tx;
        const bot = l01 + (l11 - l01) * tx;
        return top + (bot - top) * ty;
    }

    /**
     * Fix 1: Pre-Gate Sub-Pixel Alignment Snap (dx, dy in {-2..+2} then +/-0.5 px)
     * Maximizes contour inlier alignment BEFORE S_stepDrop and Sim_total >= 0.45 gate.
     */
    function quickAlignBeforeGate(rgba, imgW, imgH, x, y, kernel, alphaHat, regionSpec) {
        const contour = kernel.contour;
        const kw = kernel.w;
        const kh = kernel.h;
        const eps = 1e-5;

        function scorePos(px0, py0) {
            if (px0 < 0 || py0 < 0 || px0 + kw > imgW || py0 + kh > imgH) return -1;
            if (regionSpec && Scanner && !Scanner.isCenterInsideRegion(px0 + kw * 0.5, py0 + kh * 0.5, regionSpec)) return -1;
            let inliers = 0;
            let gradSum = 0;
            for (let i = 0; i < contour.length; i++) {
                const pt = contour[i];
                const px = px0 + pt.x;
                const py = py0 + pt.y;
                const lIn = sampleLumBilinear(rgba, imgW, imgH, px + pt.nx * 1.5, py + pt.ny * 1.5);
                const lOut = sampleLumBilinear(rgba, imgW, imgH, px - pt.nx * 1.5, py - pt.ny * 1.5);
                const g = lIn - lOut;
                const aEst = g / (255 - lOut + eps);
                if (g > 2.0 && Math.abs(aEst - alphaHat) < Math.max(0.10, alphaHat * 0.55)) {
                    inliers++;
                }
                gradSum += Math.max(-10, Math.min(35, g));
            }
            return inliers + (gradSum / (contour.length * 35)) * 0.5;
        }

        let bestX = x;
        let bestY = y;
        let bestScore = scorePos(x, y);

        // Coarse integer 5x5 snap (-2..+2)
        for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
                if (dx === 0 && dy === 0) continue;
                const s = scorePos(x + dx, y + dy);
                if (s > bestScore) {
                    bestScore = s;
                    bestX = x + dx;
                    bestY = y + dy;
                }
            }
        }

        // Half-pixel refinement (+/-0.5 px)
        const cx = bestX;
        const cy = bestY;
        for (const dy of [-0.5, 0, 0.5]) {
            for (const dx of [-0.5, 0, 0.5]) {
                if (dx === 0 && dy === 0) continue;
                const s = scorePos(cx + dx, cy + dy);
                if (s > bestScore) {
                    bestScore = s;
                    bestX = cx + dx;
                    bestY = cy + dy;
                }
            }
        }

        return { x: bestX, y: bestY };
    }

    /**
     * Evaluate a candidate (x, y, kernel) via Lock 1 (Alpha-Shape) + Lock 2 (Changed-Pixel Healing).
     * If diagnosticOut is provided, populates full math breakdown even when rejected.
     */
    function verifyCandidate(rgba, imgW, imgH, x, y, kernel, diagnosticOut = null, regionSpec = null) {
        const kw = kernel.w;
        const kh = kernel.h;
        if (x < 0 || y < 0 || x + kw > imgW || y + kh > imgH) {
            if (diagnosticOut) diagnosticOut.rejectReason = 'OUT_OF_BOUNDS';
            return null;
        }
        if (regionSpec && Scanner && !Scanner.isCenterInsideRegion(x + kw * 0.5, y + kh * 0.5, regionSpec)) {
            if (diagnosticOut) diagnosticOut.rejectReason = 'OUTSIDE_SEARCH_REGION';
            return null;
        }

        const contour = kernel.contour;
        if (!contour || contour.length < 12) {
            if (diagnosticOut) diagnosticOut.rejectReason = 'INSUFFICIENT_CONTOUR';
            return null;
        }

        // 1. Dynamic Per-Instance Opacity (alpha_hat_k) via IRLS Huber-trimmed median
        const alphaSamples = [];
        const chromaScores = [];
        const eps = 1e-5;
        let outSumR = 0, outSumG = 0, outSumB = 0, outCnt = 0;
        let inSumR = 0, inSumG = 0, inSumB = 0, inCnt = 0;

        for (let i = 0; i < contour.length; i++) {
            const pt = contour[i];
            const px = x + pt.x;
            const py = y + pt.y;

            const inRGB = sampleRGB(rgba, imgW, imgH, px + pt.nx * 1.5, py + pt.ny * 1.5);
            const outRGB = sampleRGB(rgba, imgW, imgH, px - pt.nx * 1.5, py - pt.ny * 1.5);

            outSumR += outRGB[0]; outSumG += outRGB[1]; outSumB += outRGB[2]; outCnt++;
            inSumR += inRGB[0]; inSumG += inRGB[1]; inSumB += inRGB[2]; inCnt++;

            const maxIn = Math.max(inRGB[0], inRGB[1], inRGB[2]);
            if (maxIn >= 252) continue; // Skip clipped highlights

            const lIn = 0.299 * inRGB[0] + 0.587 * inRGB[1] + 0.114 * inRGB[2];
            const lOut = 0.299 * outRGB[0] + 0.587 * outRGB[1] + 0.114 * outRGB[2];
            if (lOut >= 248) continue;

            const aEst = (lIn - lOut) / (255 - lOut + eps);
            if (aEst > 0.03 && aEst < 0.85) {
                alphaSamples.push(aEst);
            }

            // Chromatic white-lift alignment
            const dr = inRGB[0] - outRGB[0];
            const dg = inRGB[1] - outRGB[1];
            const db = inRGB[2] - outRGB[2];
            const wr = 255 - outRGB[0];
            const wg = 255 - outRGB[1];
            const wb = 255 - outRGB[2];
            const dNorm = Math.hypot(dr, dg, db);
            const wNorm = Math.hypot(wr, wg, wb);
            if (dNorm > 2.0 && wNorm > 2.0) {
                const cosC = (dr * wr + dg * wg + db * wb) / (dNorm * wNorm);
                chromaScores.push(Math.max(0, cosC));
            }
        }

        const meanOutRGB = outCnt > 0 ? [Math.round(outSumR / outCnt), Math.round(outSumG / outCnt), Math.round(outSumB / outCnt)] : [0, 0, 0];
        const meanInRGB = inCnt > 0 ? [Math.round(inSumR / inCnt), Math.round(inSumG / inCnt), Math.round(inSumB / inCnt)] : [0, 0, 0];
        if (diagnosticOut) {
            diagnosticOut.outRGB = meanOutRGB;
            diagnosticOut.inRGB = meanInRGB;
        }

        if (alphaSamples.length < 8) {
            if (diagnosticOut) diagnosticOut.rejectReason = 'TOO_FEW_ALPHA_SAMPLES';
            return null;
        }

        let alphaHat = huberTrimmedMedian(alphaSamples);
        if (diagnosticOut) diagnosticOut.alphaHat = alphaHat;
        const minAlphaFloor = (diagnosticOut && diagnosticOut.fromPeelNeighborhood === true) ? 0.08 : 0.12;
        if (alphaHat < minAlphaFloor || alphaHat > 0.65) {
            if (alphaHat < minAlphaFloor - 0.01 || alphaHat > 0.72) {
                if (diagnosticOut) diagnosticOut.rejectReason = `ALPHA_OUT_OF_RANGE (${alphaHat.toFixed(3)} < ${minAlphaFloor.toFixed(2)})`;
                return null;
            }
            alphaHat = Math.max(minAlphaFloor, Math.min(0.65, alphaHat));
            if (diagnosticOut) diagnosticOut.alphaHat = alphaHat;
        }

        // 2. Outer-ring background luminance L_bg (from alpha_norm < 0.05) for stack energy tracking
        let bgSum = 0;
        let bgCnt = 0;
        const alphaBuf = kernel.alpha;
        for (let ly = 0; ly < kh; ly += 2) {
            const imgRow = (y + ly) * imgW;
            const kRow = ly * kw;
            for (let lx = 0; lx < kw; lx += 2) {
                if (alphaBuf[kRow + lx] >= 0.05) continue;
                const idx = (imgRow + x + lx) * 4;
                bgSum += 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
                bgCnt++;
            }
        }
        if (bgCnt < 10) return null;
        const lBg = bgSum / bgCnt;

        // Compute stack energy before/after for Peel-and-Rescan
        let energyBefore = 0;
        let energyAfter = 0;
        for (let ly = 0; ly < kh; ly++) {
            const imgRow = (y + ly) * imgW;
            const kRow = ly * kw;
            for (let lx = 0; lx < kw; lx++) {
                const aNorm = alphaBuf[kRow + lx];
                if (aNorm <= 0.15) continue;

                const idx = (imgRow + x + lx) * 4;
                const lObs = 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
                const aEff = Math.min(0.95, alphaHat * aNorm);
                const lTrial = Math.max(0, Math.min(255, (lObs - aEff * 255) / (1 - aEff)));

                const errBefore = Math.abs(lObs - lBg);
                const errAfter = Math.abs(lTrial - lBg);
                energyBefore += errBefore * errBefore;
                energyAfter += errAfter * errAfter;
            }
        }

        // 3. Fix 1: Local Paired S_changed for Split-Tone Backgrounds
        let pairedTotal = 0;
        let pairedHealed = 0;
        for (let i = 0; i < contour.length; i++) {
            const pt = contour[i];
            const px = x + pt.x;
            const py = y + pt.y;
            const lIn = sampleLumBilinear(rgba, imgW, imgH, px + pt.nx * 1.5, py + pt.ny * 1.5);
            const lOut = sampleLumBilinear(rgba, imgW, imgH, px - pt.nx * 1.5, py - pt.ny * 1.5);
            if (lIn >= 252 || lOut >= 248) continue;

            const lTrialIn = Math.max(0, Math.min(255, (lIn - alphaHat * 255) / (1 - alphaHat)));
            pairedTotal++;
            if (Math.abs(lTrialIn - lOut) < Math.abs(lIn - lOut)) {
                pairedHealed++;
            }
        }

        const sChanged = pairedTotal > 0 ? pairedHealed / pairedTotal : 0;
        const sChroma = chromaScores.length > 0
            ? chromaScores.reduce((a, b) => a + b, 0) / chromaScores.length
            : 0;
        if (diagnosticOut) {
            diagnosticOut.sChanged = sChanged;
            diagnosticOut.sChroma = sChroma;
        }
        if (sChanged < 0.45 && sChroma < 0.75) {
            if (diagnosticOut) diagnosticOut.rejectReason = `DARKENS_BACKGROUND (S_changed=${sChanged.toFixed(2)}, S_chroma=${sChroma.toFixed(2)})`;
            return null;
        }

        // Fix 1: Pre-Gate Sub-Pixel Alignment Snap when chromatic & healing signals are strong
        let evalX = x;
        let evalY = y;
        if (sChroma >= 0.65 && sChanged >= 0.65) {
            const snapped = quickAlignBeforeGate(rgba, imgW, imgH, x, y, kernel, alphaHat, regionSpec);
            evalX = snapped.x;
            evalY = snapped.y;
        }

        // 4. Boundary Step Gradient Drop (65% cleanest trimmed inliers) & 4-Arm Symmetry Gate
        let inliers = 0;
        const stepSamples = [];
        const armHits = [0, 0, 0, 0];
        const armTotal = [0, 0, 0, 0];
        const halfW = kw * 0.5;
        const halfH = kh * 0.5;

        for (let i = 0; i < contour.length; i++) {
            const pt = contour[i];
            const px = evalX + pt.x;
            const py = evalY + pt.y;
            const q = (pt.y < halfH ? 0 : 2) + (pt.x < halfW ? 0 : 1);
            armTotal[q]++;

            const lIn = sampleLumBilinear(rgba, imgW, imgH, px + pt.nx * 1.5, py + pt.ny * 1.5);
            const lOut = sampleLumBilinear(rgba, imgW, imgH, px - pt.nx * 1.5, py - pt.ny * 1.5);

            const aIn = Math.min(0.95, alphaHat * 0.85);
            const lInTrial = Math.max(0, Math.min(255, (lIn - aIn * 255) / (1 - aIn)));

            const gBefore = Math.max(0, lIn - lOut);
            const gAfter = Math.abs(lInTrial - lOut);
            const dropRatio = gBefore > 1.0 ? (gBefore - gAfter) / gBefore : 0;

            stepSamples.push({ gBefore, gAfter, dropRatio });

            const aEst = (lIn - lOut) / (255 - lOut + eps);
            if (lIn - lOut > 2.0 && Math.abs(aEst - alphaHat) < Math.max(0.10, alphaHat * 0.55)) {
                inliers++;
                armHits[q]++;
            }
        }

        // Fix 2: 4-Arm Concave Symmetry Gate (Primary detections only: >= 3/4 arms with armInlier >= 0.40)
        if (!(diagnosticOut && diagnosticOut.fromPeelNeighborhood === true)) {
            let passingArms = 0;
            for (let q = 0; q < 4; q++) {
                if (armTotal[q] > 0 && (armHits[q] / armTotal[q]) >= 0.40) {
                    passingArms++;
                }
            }
            if (passingArms < 3) {
                if (diagnosticOut) diagnosticOut.rejectReason = `ARM_SYMMETRY_FAIL (${passingArms}/4 arms)`;
                return null;
            }
        }

        // Sort by cleanest step reduction (top 65% trimmed inliers)
        stepSamples.sort((a, b) => b.dropRatio - a.dropRatio);
        const trimCount = Math.max(1, Math.ceil(stepSamples.length * 0.65));
        let trimBefore = 0;
        let trimAfter = 0;
        for (let i = 0; i < trimCount; i++) {
            trimBefore += stepSamples[i].gBefore;
            trimAfter += stepSamples[i].gAfter;
        }

        const sInlier = inliers / contour.length;
        const sStepDrop = trimBefore > 1e-3
            ? Math.max(0, Math.min(1, (trimBefore - trimAfter) / trimBefore))
            : 0;

        const simTotal =
            0.40 * sInlier +
            0.35 * sStepDrop +
            0.15 * sChroma +
            0.10 * sChanged;

        if (diagnosticOut) {
            diagnosticOut.sInlier = sInlier;
            diagnosticOut.sStepDrop = sStepDrop;
            diagnosticOut.simTotal = simTotal;
        }

        if (simTotal < 0.45) {
            if (diagnosticOut) diagnosticOut.rejectReason = `SIM_BELOW_0.45 (${simTotal.toFixed(3)})`;
            return null;
        }

        return {
            x: Math.round(evalX),
            y: Math.round(evalY),
            w: kw,
            h: kh,
            angle: kernel.angle,
            sigma: kernel.sigma,
            alphaHat,
            simTotal,
            outRGB: meanOutRGB,
            inRGB: meanInRGB,
            scores: {
                inlier: sInlier,
                stepDrop: sStepDrop,
                chroma: sChroma,
                changed: sChanged
            },
            energyBefore,
            energyAfter,
            kernel
        };
    }

    /**
     * 6-DOF Sub-Pixel Coordinate Descent (dx, dy, dsx, dsy, alpha_k, sigma_k).
     */
    function refineCandidate6DOF(rgba, imgW, imgH, profile, initialMatch, regionSpec = null) {
        let best = initialMatch;

        // 1. Position refinement (dx, dy in {-2, -1, 0, +1, +2})
        for (const step of [2, 1]) {
            let improved = true;
            while (improved) {
                improved = false;
                for (const [dx, dy] of [[-step, 0], [step, 0], [0, -step], [0, step]]) {
                    const m = verifyCandidate(rgba, imgW, imgH, best.x + dx, best.y + dy, best.kernel, null, regionSpec);
                    if (m && m.simTotal > best.simTotal + 0.003) {
                        best = m;
                        improved = true;
                    }
                }
            }
        }

        // 2. Anisotropic size & PSF sigma refinement (dw, dh, sigma)
        const baseW = best.w;
        const baseH = best.h;
        for (const [dw, dh] of [[-2, -2], [2, 2], [-2, 0], [2, 0], [0, -2], [0, 2]]) {
            const nw = baseW + dw;
            const nh = baseH + dh;
            if (nw < 12 || nh < 12 || nw >= Masks.MAX_MASK_DIM || nh >= Masks.MAX_MASK_DIM) continue;
            const k = Masks.buildKernel(profile, nw, nh, best.angle, best.sigma);
            const m = verifyCandidate(rgba, imgW, imgH, best.x - Math.round(dw / 2), best.y - Math.round(dh / 2), k, null, regionSpec);
            if (m && m.simTotal > best.simTotal + 0.004) {
                best = m;
            }
        }

        // 3. PSF sigma selection {0.0, 0.55, 1.10, 1.65}
        for (const sig of Masks.PSF_SIGMAS) {
            if (Math.abs(sig - best.sigma) < 0.05) continue;
            const k = Masks.buildKernel(profile, best.w, best.h, best.angle, sig);
            const m = verifyCandidate(rgba, imgW, imgH, best.x, best.y, k, null, regionSpec);
            if (m && m.simTotal > best.simTotal + 0.003) {
                best = m;
            }
        }

        return best;
    }

    /**
     * Fix 2: Non-Phantom Overlap Dominance Gate for secondary/stacked candidates.
     * Any candidate whose center lies within 22 px of an existing match must prove
     * S_stepDrop >= 0.25, alphaHat >= 0.12, and energyAfter < 0.85 * energyBefore.
     */
    function passesSecondaryLayerGate(cand, existingMatches) {
        const cx = cand.x + cand.w * 0.5;
        const cy = cand.y + cand.h * 0.5;
        const nearExisting = existingMatches.some(m => {
            const mx = m.x + m.w * 0.5;
            const my = m.y + m.h * 0.5;
            return Math.hypot(cx - mx, cy - my) < 22.0;
        });

        if (!nearExisting) {
            return { ok: true, isStacked: false };
        }

        if (cand.scores.stepDrop < 0.25) {
            return { ok: false, isStacked: true, reason: `PHANTOM_STEPDROP (${cand.scores.stepDrop.toFixed(2)} < 0.25)` };
        }
        if (cand.alphaHat < 0.12) {
            return { ok: false, isStacked: true, reason: `PHANTOM_ALPHA (${cand.alphaHat.toFixed(3)} < 0.12)` };
        }
        if (cand.energyAfter >= 0.85 * cand.energyBefore) {
            return { ok: false, isStacked: true, reason: 'PHANTOM_NO_ENERGY_DROP (>=0.85)' };
        }
        return { ok: true, isStacked: true };
    }

    /**
     * Fix 3: Dynamic Multi-Pass Opacity Recalibration.
     * For touching/overlapping detections, re-estimate alphaHat using only the
     * non-overlapping contour points (masking out points where any other match has alpha_norm > 0.10).
     */
    function recalibrateClusterOpacities(srcRgba, imgW, imgH, detections, profiles) {
        if (!detections || detections.length < 2) return;
        const eps = 1e-5;
        const defaultProf = Object.values(profiles)[0];

        // Build kernels for each detection
        const kernels = detections.map(d => {
            const prof = profiles[d.profileTier] || defaultProf;
            return Masks.buildKernel(prof, Math.max(8, Math.round(d.w)), Math.max(8, Math.round(d.h)), d.angle || 0, Number.isFinite(d.sigma) ? d.sigma : 0.55);
        });

        for (let i = 0; i < detections.length; i++) {
            const d = detections[i];
            const k = kernels[i];

            // Check if any other detection's bbox is close/touching
            let touchesOther = false;
            for (let j = 0; j < detections.length; j++) {
                if (i === j) continue;
                const o = detections[j];
                if (d.x <= o.x + o.w + 4 && d.x + d.w + 4 >= o.x &&
                    d.y <= o.y + o.h + 4 && d.y + d.h + 4 >= o.y) {
                    touchesOther = true;
                    break;
                }
            }
            if (!touchesOther) continue;

            const cleanSamples = [];
            for (let ci = 0; ci < k.contour.length; ci++) {
                const pt = k.contour[ci];
                const gx = d.x + pt.x;
                const gy = d.y + pt.y;

                // Mask out points where any other detection has alpha_norm > 0.10
                let overlapped = false;
                for (let j = 0; j < detections.length; j++) {
                    if (i === j) continue;
                    const o = detections[j];
                    const lx = Math.round(gx - o.x);
                    const ly = Math.round(gy - o.y);
                    if (lx >= 0 && lx < o.w && ly >= 0 && ly < o.h) {
                        if (kernels[j].alpha[ly * o.w + lx] > 0.10) {
                            overlapped = true;
                            break;
                        }
                    }
                }
                if (overlapped) continue;

                const lIn = sampleLumBilinear(srcRgba, imgW, imgH, gx + pt.nx * 1.5, gy + pt.ny * 1.5);
                const lOut = sampleLumBilinear(srcRgba, imgW, imgH, gx - pt.nx * 1.5, gy - pt.ny * 1.5);
                if (lIn >= 252 || lOut >= 248) continue;

                const aEst = (lIn - lOut) / (255 - lOut + eps);
                if (aEst > 0.04 && aEst < 0.80) {
                    cleanSamples.push(aEst);
                }
            }

            if (cleanSamples.length >= 12) {
                const newAlpha = huberTrimmedMedian(cleanSamples);
                if (newAlpha >= 0.08 && newAlpha <= 0.65) {
                    d.alphaHat = newAlpha;
                }
            }
        }
    }

    const api = {
        verifyCandidate,
        refineCandidate6DOF,
        passesSecondaryLayerGate,
        recalibrateClusterOpacities
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    } else {
        global.ClearFrameVerifier = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
