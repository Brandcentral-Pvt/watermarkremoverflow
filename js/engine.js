/**
 * ClearFrame Hybrid Detection & Pixel-Restricted Stack Restoration Engine
 * Combines Alpha-Shape Template Matching + Changed-Pixel-Only Verification
 * + Iterative Peel-and-Rescan for Stacked & Micro-Offset Watermarks.
 */
(function (global) {
    'use strict';

    const Profiles = global.ClearFrameProfiles || (typeof require !== 'undefined' ? require('./profiles.js') : null);
    const Masks = global.ClearFrameMasks || (typeof require !== 'undefined' ? require('./masks.js') : null);
    const Scanner = global.ClearFrameScanner || (typeof require !== 'undefined' ? require('./quadrant-scanner.js') : null);
    const Verifier = global.ClearFrameVerifier || (typeof require !== 'undefined' ? require('./verifier.js') : null);
    const Telemetry = global.ClearFrameTelemetry || (typeof require !== 'undefined' ? require('./telemetry-console.js') : null);

    function toNormBox(x, y, w, h, imgW, imgH) {
        return [
            Math.round((y / imgH) * 1000),
            Math.round((x / imgW) * 1000),
            Math.round(((y + h) / imgH) * 1000),
            Math.round(((x + w) / imgW) * 1000)
        ];
    }

    function buildCandReport(phase, x, y, w, h, imgW, imgH, profile, angle, sigma, status, diag, clusterId) {
        const baseW = Math.round((profile.boxW * imgW) / profile.width) || 1;
        const baseH = Math.round((profile.boxH * imgW) / profile.width) || 1;
        const sx = w / baseW;
        const sy = h / baseH;
        return {
            phase,
            status,
            rejectReason: diag.rejectReason || '',
            x, y, w, h,
            normBox: toNormBox(x, y, w, h, imgW, imgH),
            sx, sy,
            rxy: sx / (sy || 1),
            angle: angle || 0,
            sigma: sigma || 0,
            alphaHat: diag.alphaHat || 0,
            sInlier: diag.sInlier || 0,
            sStepDrop: diag.sStepDrop || 0,
            sChroma: diag.sChroma || 0,
            sChanged: diag.sChanged || 0,
            simTotal: diag.simTotal || 0,
            outRGB: diag.outRGB || [0, 0, 0],
            inRGB: diag.inRGB || [0, 0, 0],
            clusterId: clusterId || '—'
        };
    }

    function matchDistance(a, b) {
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const dw = a.w - b.w;
        const dh = a.h - b.h;
        return Math.sqrt(dx * dx + dy * dy + 0.5 * (dw * dw + dh * dh));
    }

    /**
     * Peel a verified match from a temporary working RGBA buffer for iterative rescanning.
     */
    function peelMatchFromBuffer(rgba, imgW, imgH, match) {
        const { x, y, w, h, alphaHat, kernel } = match;
        const alphaBuf = kernel.alpha;

        for (let ly = 0; ly < h; ly++) {
            const iy = y + ly;
            if (iy < 0 || iy >= imgH) continue;
            const imgRow = iy * imgW;
            const kRow = ly * w;
            for (let lx = 0; lx < w; lx++) {
                const ix = x + lx;
                if (ix < 0 || ix >= imgW) continue;
                const aNorm = alphaBuf[kRow + lx];
                if (aNorm <= 0.01) continue;

                const aEff = Math.min(0.95, alphaHat * aNorm);
                if (aEff <= 0.005) continue;

                const idx = (imgRow + ix) * 4;
                const denom = 1 - aEff;
                rgba[idx] = Math.round(Math.max(0, Math.min(255, (rgba[idx] - aEff * 255) / denom)));
                rgba[idx + 1] = Math.round(Math.max(0, Math.min(255, (rgba[idx + 1] - aEff * 255) / denom)));
                rgba[idx + 2] = Math.round(Math.max(0, Math.min(255, (rgba[idx + 2] - aEff * 255) / denom)));
            }
        }
    }

    /**
     * Run full detection pipeline:
     * 1. Priority Corner Zone + 0.25x Full-Image Pyramid Scan
     * 2. Lock 1 + Lock 2 Verification & 6-DOF Sub-Pixel Refinement
     * 3. Iterative Peel-and-Rescan (maxPasses = 5) in 180x180 neighborhood
     */
    function detectWatermarks(srcImageData, options = {}) {
        const t0 = performance.now();
        const imgW = srcImageData.width;
        const imgH = srcImageData.height;
        const srcRgba = srcImageData.data;
        const trace = options.trace || null;

        // [Step 1] Masks.match & normalizeAlphaProfile
        const t1 = performance.now();
        const profile = options.profile || Profiles.selectBestProfileForImage(imgW, imgH);
        const normInfo = Masks.denoiseAndNormalizeAlpha(profile);
        const variants = Masks.generateMaskVariants(profile, imgW);
        const baseW = Math.round((profile.boxW * imgW) / profile.width);
        const baseH = Math.round((profile.boxH * imgW) / profile.width);
        if (trace && Telemetry) {
            Telemetry.recordStep(trace, '[Step 1] Masks.match & normalizeAlphaProfile()', {
                profileTier: profile.tier,
                nativeRes: `${profile.width}x${profile.height}`,
                targetRes: `${imgW}x${imgH}`,
                alphaFloor: Number(normInfo.alphaFloor.toFixed(4)),
                alphaPlateau: Number(normInfo.alphaPlateau.toFixed(4)),
                proportionalBase: `${baseW}x${baseH}`,
                variantCount: variants.length,
                maxMaskDimExclusion: Masks.MAX_MASK_DIM
            }, performance.now() - t1);
        }

        // [Step 2] QuadrantScanner.scanCandidates
        const t2 = performance.now();
        const regionMode = options.regionMode || 'corner-polygon';
        const { candidates, regionSpec } = Scanner.scanCandidates(srcRgba, imgW, imgH, profile, variants, regionMode);
        if (trace && Telemetry) {
            const nativeCand = candidates.find(c => c.isNativeAnchor);
            Telemetry.recordStep(trace, '[Step 2] QuadrantScanner.scanCandidates()', {
                regionMode: regionSpec.mode,
                regionBbox: regionSpec.bbox,
                pyramidDims: `${Math.floor(imgW * 0.25)}x${Math.floor(imgH * 0.25)}`,
                weberClamp: '[-35, +35]',
                nativeAnchorInjected: nativeCand ? { x: nativeCand.x, y: nativeCand.y, w: nativeCand.w, h: nativeCand.h } : null,
                candidatesQueued: candidates.length
            }, performance.now() - t2);
        }

        // [Step 3] Verifier.verifyCandidate + Peel-and-Rescan
        const t3 = performance.now();
        const verifiedPool = [];
        for (let i = 0; i < candidates.length; i++) {
            const c = candidates[i];
            const diag = {};
            const m = Verifier.verifyCandidate(srcRgba, imgW, imgH, c.x, c.y, c.variant, diag, regionSpec);
            if (m) {
                const refined = Verifier.refineCandidate6DOF(srcRgba, imgW, imgH, profile, m, regionSpec);
                const dup = verifiedPool.some(existing => matchDistance(existing, refined) < 3.5);
                if (!dup) {
                    verifiedPool.push(refined);
                }
            } else if (trace && Telemetry) {
                Telemetry.recordCandidate(trace, buildCandReport(
                    'Tier-2 Verify', c.x, c.y, c.w, c.h, imgW, imgH, profile, c.angle, c.sigma, 'REJECTED', diag, '—'
                ));
            }
        }

        // Sort by composite score descending
        verifiedPool.sort((a, b) => b.simTotal - a.simTotal);

        const detections = [];
        const workRgba = new Uint8ClampedArray(srcRgba);

        // Accept primary verified matches (non-overlapping)
        for (let i = 0; i < verifiedPool.length; i++) {
            const m = verifiedPool[i];
            const overlaps = detections.some(d => matchDistance(d, m) < Math.max(12, d.w * 0.35));
            if (!overlaps) {
                const clusterId = `C${detections.length + 1}`;
                const detIdx = detections.length;
                detections.push({
                    id: `wm_${detIdx}_${Math.round(m.x)}_${Math.round(m.y)}`,
                    clusterId,
                    x: m.x,
                    y: m.y,
                    w: m.w,
                    h: m.h,
                    angle: m.angle,
                    sigma: m.sigma,
                    alphaHat: m.alphaHat,
                    simTotal: m.simTotal,
                    scores: m.scores,
                    outRGB: m.outRGB,
                    inRGB: m.inRGB,
                    profileTier: profile.tier,
                    layerIndex: 1,
                    isStacked: false,
                    approved: true
                });
                if (trace && Telemetry) {
                    Telemetry.recordCandidate(trace, buildCandReport(
                        'Primary Match', m.x, m.y, m.w, m.h, imgW, imgH, profile, m.angle, m.sigma, 'ACCEPTED',
                        {
                            alphaHat: m.alphaHat,
                            sInlier: m.scores.inlier,
                            sStepDrop: m.scores.stepDrop,
                            sChroma: m.scores.chroma,
                            sChanged: m.scores.changed,
                            simTotal: m.simTotal,
                            outRGB: m.outRGB,
                            inRGB: m.inRGB
                        },
                        clusterId
                    ));
                }
                peelMatchFromBuffer(workRgba, imgW, imgH, m);
            }
        }

        // Iterative Peel-and-Rescan for Stacked & Micro-Offset Watermarks (maxPasses = 5)
        const maxPasses = options.maxPasses || 5;
        const primaryAnchors = detections.slice();
        let peelRescanHits = 0;

        for (let aIdx = 0; aIdx < primaryAnchors.length; aIdx++) {
            const anchor = primaryAnchors[aIdx];
            let layerCount = 1;

            for (let pass = 1; pass < maxPasses; pass++) {
                const lumWork = Scanner.computeLuminance(workRgba, imgW, imgH);
                const cx = anchor.x + anchor.w * 0.5;
                const cy = anchor.y + anchor.h * 0.5;
                const localPeaks = Scanner.scanLocalNeighborhood(lumWork, imgW, imgH, cx, cy, variants, regionSpec);

                let bestStacked = null;
                for (let pi = 0; pi < localPeaks.length; pi++) {
                    const p = localPeaks[pi];
                    const diag = {};
                    const m = Verifier.verifyCandidate(workRgba, imgW, imgH, p.x, p.y, p.variant, diag, regionSpec);
                    if (!m) continue;

                    if (m.energyAfter >= 0.90 * m.energyBefore) {
                        if (trace && Telemetry && pi === 0) {
                            Telemetry.recordCandidate(trace, buildCandReport(
                                `Peel Pass ${pass + 1}`, p.x, p.y, p.w, p.h, imgW, imgH, profile, p.angle, p.sigma, 'REJECTED',
                                Object.assign({}, diag, { rejectReason: 'NO_STACK_ENERGY_DROP (>=0.90)' }), anchor.clusterId
                            ));
                        }
                        continue;
                    }

                    const refined = Verifier.refineCandidate6DOF(workRgba, imgW, imgH, profile, m, regionSpec);
                    if (refined.energyAfter >= 0.90 * refined.energyBefore) continue;

                    // Fix 2: Non-Phantom Overlap Dominance Gate
                    const gate = Verifier.passesSecondaryLayerGate(refined, detections);
                    if (!gate.ok) {
                        if (trace && Telemetry) {
                            Telemetry.recordCandidate(trace, buildCandReport(
                                `Peel Pass ${pass + 1}`, refined.x, refined.y, refined.w, refined.h, imgW, imgH, profile,
                                refined.angle, refined.sigma, 'REJECTED',
                                {
                                    alphaHat: refined.alphaHat,
                                    sInlier: refined.scores.inlier,
                                    sStepDrop: refined.scores.stepDrop,
                                    sChroma: refined.scores.chroma,
                                    sChanged: refined.scores.changed,
                                    simTotal: refined.simTotal,
                                    outRGB: refined.outRGB,
                                    inRGB: refined.inRGB,
                                    rejectReason: gate.reason
                                },
                                anchor.clusterId
                            ));
                        }
                        continue;
                    }

                    const isDup = detections.some(d => matchDistance(d, refined) < 3.5);
                    if (!isDup && (!bestStacked || refined.simTotal > bestStacked.simTotal)) {
                        bestStacked = refined;
                    }
                }

                if (!bestStacked) break;

                layerCount++;
                peelRescanHits++;
                const detIdx = detections.length;
                detections.push({
                    id: `wm_${detIdx}_${Math.round(bestStacked.x)}_${Math.round(bestStacked.y)}`,
                    clusterId: anchor.clusterId,
                    x: bestStacked.x,
                    y: bestStacked.y,
                    w: bestStacked.w,
                    h: bestStacked.h,
                    angle: bestStacked.angle,
                    sigma: bestStacked.sigma,
                    alphaHat: bestStacked.alphaHat,
                    simTotal: bestStacked.simTotal,
                    scores: bestStacked.scores,
                    outRGB: bestStacked.outRGB,
                    inRGB: bestStacked.inRGB,
                    profileTier: profile.tier,
                    layerIndex: layerCount,
                    isStacked: true,
                    approved: true
                });
                if (trace && Telemetry) {
                    Telemetry.recordCandidate(trace, buildCandReport(
                        `Peel Pass ${pass + 1}`, bestStacked.x, bestStacked.y, bestStacked.w, bestStacked.h, imgW, imgH, profile,
                        bestStacked.angle, bestStacked.sigma, 'ACCEPTED',
                        {
                            alphaHat: bestStacked.alphaHat,
                            sInlier: bestStacked.scores.inlier,
                            sStepDrop: bestStacked.scores.stepDrop,
                            sChroma: bestStacked.scores.chroma,
                            sChanged: bestStacked.scores.changed,
                            simTotal: bestStacked.simTotal,
                            outRGB: bestStacked.outRGB,
                            inRGB: bestStacked.inRGB
                        },
                        anchor.clusterId
                    ));
                }
                peelMatchFromBuffer(workRgba, imgW, imgH, bestStacked);
            }
        }

        // Fix 3: Dynamic Multi-Pass Opacity Recalibration for touching/stacked detections
        Verifier.recalibrateClusterOpacities(srcRgba, imgW, imgH, detections, Profiles.getAllProfiles());

        if (trace && Telemetry) {
            Telemetry.recordStep(trace, '[Step 3] Verifier.verifyAndRefineCandidates() (Peel-and-Rescan)', {
                primaryAccepted: primaryAnchors.length,
                fromPeelNeighborhood: peelRescanHits,
                totalAccepted: detections.length,
                dedupThresholdPx: 3.5,
                maxPasses
            }, performance.now() - t3);
        }

        return {
            detections,
            profileTier: profile.tier,
            regionSpec,
            priorityZone: regionSpec.bbox,
            detectionMs: performance.now() - t0
        };
    }

    /**
     * Pixel-Restricted Stack Restoration:
     * Combines approved layers via alpha_stack = 1 - prod(1 - alpha_k),
     * applies 1.5 px perimeter feathering, RGB >= 253 highlight guard, and tangential de-ringing.
     * Every pixel with alpha_stack <= 0.005 remains 100% bit-for-bit untouched.
     */
    function restoreApprovedLayers(srcImageData, detections, options = {}) {
        const t0 = performance.now();
        const imgW = srcImageData.width;
        const imgH = srcImageData.height;
        const src = srcImageData.data;
        const out = new Uint8ClampedArray(src);
        const cleanedImageData = new ImageData(out, imgW, imgH);

        const active = detections.filter(d => d.approved !== false);
        if (active.length === 0) {
            return {
                cleanedImageData,
                alphaStackMask: null,
                telemetry: {
                    totalPixelsChanged: 0,
                    meanAlpha: 0,
                    activeLayers: 0,
                    restorationMs: performance.now() - t0
                }
            };
        }

        const profiles = Profiles.getAllProfiles();
        const defaultProfile = Profiles.selectBestProfileForImage(imgW, imgH);

        // Compute tight union bounding box of all active layers
        let minX = imgW - 1, minY = imgH - 1, maxX = 0, maxY = 0;
        for (const d of active) {
            minX = Math.min(minX, Math.max(0, Math.floor(d.x) - 3));
            minY = Math.min(minY, Math.max(0, Math.floor(d.y) - 3));
            maxX = Math.max(maxX, Math.min(imgW - 1, Math.ceil(d.x + d.w) + 3));
            maxY = Math.max(maxY, Math.min(imgH - 1, Math.ceil(d.y + d.h) + 3));
        }

        const bw = Math.max(0, maxX - minX + 1);
        const bh = Math.max(0, maxY - minY + 1);
        if (bw <= 0 || bh <= 0) {
            return {
                cleanedImageData,
                alphaStackMask: null,
                telemetry: { totalPixelsChanged: 0, meanAlpha: 0, activeLayers: 0, restorationMs: performance.now() - t0 }
            };
        }

        // Accumulate product (1 - alpha_k)
        const oneMinusProd = new Float32Array(bw * bh);
        oneMinusProd.fill(1.0);

        for (const d of active) {
            const prof = profiles[d.profileTier] || defaultProfile;
            const kw = Math.max(8, Math.round(d.w));
            const kh = Math.max(8, Math.round(d.h));
            const kernel = Masks.buildKernel(prof, kw, kh, d.angle || 0, Number.isFinite(d.sigma) ? d.sigma : 0.55);
            const dx0 = Math.round(d.x);
            const dy0 = Math.round(d.y);
            const aHat = Math.max(0.01, Math.min(0.95, d.alphaHat));

            for (let ly = 0; ly < kh; ly++) {
                const iy = dy0 + ly;
                if (iy < minY || iy > maxY) continue;
                const bRow = (iy - minY) * bw;
                const kRow = ly * kw;
                for (let lx = 0; lx < kw; lx++) {
                    const ix = dx0 + lx;
                    if (ix < minX || ix > maxX) continue;
                    const ak = Math.min(0.95, aHat * kernel.alpha[kRow + lx]);
                    if (ak > 0.001) {
                        oneMinusProd[bRow + (ix - minX)] *= (1.0 - ak);
                    }
                }
            }
        }

        let alphaStack = new Float32Array(bw * bh);
        for (let i = 0; i < alphaStack.length; i++) {
            alphaStack[i] = 1.0 - oneMinusProd[i];
        }

        // 1.5 px perimeter feathering (only softly feathers near active pixels without leaking far)
        const featherSigma = Number.isFinite(options.featherSigma) ? options.featherSigma : 0.75;
        if (featherSigma > 0.05) {
            const feathered = Masks.renderAlphaKernel(alphaStack, bw, bh, bw, bh, 0, featherSigma);
            for (let i = 0; i < alphaStack.length; i++) {
                // Keep core crisp, feather perimeter
                alphaStack[i] = alphaStack[i] > 0.005 ? Math.max(alphaStack[i], feathered[i]) : (feathered[i] > 0.01 ? feathered[i] : 0);
            }
        }

        let totalPixelsChanged = 0;
        let clippedHighlightPixels = 0;
        let deRingedPixels = 0;
        let alphaSum = 0;

        for (let ly = 0; ly < bh; ly++) {
            const iy = minY + ly;
            const bRow = ly * bw;
            const imgRow = iy * imgW;

            for (let lx = 0; lx < bw; lx++) {
                const aStack = alphaStack[bRow + lx];
                // Strictly untouched if alpha_stack <= 0.005
                if (aStack <= 0.005) continue;

                const ix = minX + lx;
                const idx = (imgRow + ix) * 4;
                const rObs = src[idx];
                const gObs = src[idx + 1];
                const bObs = src[idx + 2];

                // RGB >= 253 Clipped Highlight Guard
                const maxCh = Math.max(rObs, gObs, bObs);
                let aEff = Math.min(0.95, aStack);
                if (maxCh >= 253) {
                    aEff = aEff * Math.max(0.0, (255 - maxCh) / 2.0);
                    clippedHighlightPixels++;
                }
                if (aEff <= 0.005) continue;

                const denom = 1.0 - aEff;
                let rClean = (rObs - aEff * 255) / denom;
                let gClean = (gObs - aEff * 255) / denom;
                let bClean = (bObs - aEff * 255) / denom;

                // Tangential de-ringing for negative JPEG halos along perimeter (0.005 < aStack < 0.18)
                if (aStack < 0.18 && ly > 0 && ly < bh - 1 && lx > 0 && lx < bw - 1) {
                    const nIdx = ((iy - 1) * imgW + ix) * 4;
                    const sIdx = ((iy + 1) * imgW + ix) * 4;
                    const refMinR = Math.min(src[nIdx], src[sIdx]) - 8;
                    const refMinG = Math.min(src[nIdx + 1], src[sIdx + 1]) - 8;
                    const refMinB = Math.min(src[nIdx + 2], src[sIdx + 2]) - 8;
                    let deringed = false;
                    if (rClean < refMinR) { rClean = 0.5 * rClean + 0.5 * refMinR; deringed = true; }
                    if (gClean < refMinG) { gClean = 0.5 * gClean + 0.5 * refMinG; deringed = true; }
                    if (bClean < refMinB) { bClean = 0.5 * bClean + 0.5 * refMinB; deringed = true; }
                    if (deringed) deRingedPixels++;
                }

                out[idx] = Math.round(Math.max(0, Math.min(255, rClean)));
                out[idx + 1] = Math.round(Math.max(0, Math.min(255, gClean)));
                out[idx + 2] = Math.round(Math.max(0, Math.min(255, bClean)));
                totalPixelsChanged++;
                alphaSum += aEff;
            }
        }

        const restTelemetry = {
            totalPixelsChanged,
            clippedHighlightPixels,
            deRingedPixels,
            meanAlpha: totalPixelsChanged > 0 ? alphaSum / totalPixelsChanged : 0,
            activeLayers: active.length,
            featherSigma,
            restorationMs: performance.now() - t0
        };

        if (options.trace && Telemetry) {
            options.trace.restoration = restTelemetry;
            Telemetry.recordStep(options.trace, '[Step 4] Engine.restoreApprovedLayers()', {
                clusters: Array.from(new Set(active.map(d => d.clusterId || 'C1'))),
                stackEquation: 'alpha_stack = 1 - prod_k(1 - alpha_k)',
                activeLayers: active.length,
                totalPixelsChanged,
                clippedHighlightPixels,
                deRingedPixels,
                featherSigma
            }, restTelemetry.restorationMs);
        }

        return {
            cleanedImageData,
            alphaStackMask: { data: alphaStack, minX, minY, width: bw, height: bh },
            telemetry: restTelemetry
        };
    }

    /**
     * Create a realistic 2K (1792x2400) cobblestone/stone diagnostic test image
     * with stacked + slightly tilted 4-point sparkle watermarks in the bottom-right zone
     * using the calibrated 2K alpha mask profile!
     */
    function createSyntheticDiagnosticImage() {
        const w = 1792;
        const h = 2400;
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');

        // Textured stone/cobblestone background
        const grad = ctx.createLinearGradient(0, 0, w, h);
        grad.addColorStop(0, '#3a3530');
        grad.addColorStop(0.6, '#6e645b');
        grad.addColorStop(1, '#8b7e72');
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, w, h);

        // Cobblestone blocks in bottom-right corner
        for (let y = 1850; y < h; y += 56) {
            const offset = ((y / 56) % 2) * 44;
            for (let x = 1200; x < w; x += 92) {
                ctx.fillStyle = ((x + y) % 184 === 0) ? 'rgba(255,245,230,0.06)' : 'rgba(20,16,12,0.08)';
                ctx.fillRect(x + offset, y, 86, 50);
            }
        }

        const imgData = ctx.getImageData(0, 0, w, h);
        const data = imgData.data;
        const prof = Profiles.BUILTIN_PROFILES['3x4_2K'];
        const norm = Masks.denoiseAndNormalizeAlpha(prof);

        // Stamp primary 2K sparkle at native (boxX=1433, boxY=2041) with alpha=0.35
        function stampSparkle(px, py, kw, kh, angle, alphaVal) {
            const k = Masks.renderAlphaKernel(norm.data, norm.width, norm.height, kw, kh, angle, 0.4);
            for (let ly = 0; ly < kh; ly++) {
                const iy = py + ly;
                if (iy < 0 || iy >= h) continue;
                for (let lx = 0; lx < kw; lx++) {
                    const ix = px + lx;
                    if (ix < 0 || ix >= w) continue;
                    const a = alphaVal * k[ly * kw + lx];
                    if (a <= 0.002) continue;
                    const idx = (iy * w + ix) * 4;
                    data[idx] = Math.round(data[idx] * (1 - a) + 255 * a);
                    data[idx + 1] = Math.round(data[idx + 1] * (1 - a) + 255 * a);
                    data[idx + 2] = Math.round(data[idx + 2] * (1 - a) + 255 * a);
                }
            }
        }

        // Primary native mark + stacked slightly offset mark
        stampSparkle(1433, 2041, 122, 122, 0, 0.35);
        stampSparkle(1439, 2046, 114, 118, 4, 0.24);

        ctx.putImageData(imgData, 0, 0);
        return canvas;
    }

    /**
     * Compute exact per-pixel math for Live Pixel Probe (Tab 3).
     */
    function probePixel(srcImageData, cleanedImageData, alphaStackMask, detections, x, y) {
        const w = srcImageData.width;
        const h = srcImageData.height;
        const px = Math.max(0, Math.min(w - 1, Math.round(x)));
        const py = Math.max(0, Math.min(h - 1, Math.round(y)));
        const idx = (py * w + px) * 4;

        const obsRGB = [srcImageData.data[idx], srcImageData.data[idx + 1], srcImageData.data[idx + 2]];
        const cleanRGB = [cleanedImageData.data[idx], cleanedImageData.data[idx + 1], cleanedImageData.data[idx + 2]];

        const profiles = Profiles.getAllProfiles();
        const defaultProfile = Profiles.selectBestProfileForImage(w, h);
        const layerAlphas = [];

        (detections || []).forEach((d, i) => {
            if (d.approved === false) return;
            const dx = Math.round(d.x);
            const dy = Math.round(d.y);
            const kw = Math.max(8, Math.round(d.w));
            const kh = Math.max(8, Math.round(d.h));
            if (px >= dx && px < dx + kw && py >= dy && py < dy + kh) {
                const prof = profiles[d.profileTier] || defaultProfile;
                const k = Masks.buildKernel(prof, kw, kh, d.angle || 0, Number.isFinite(d.sigma) ? d.sigma : 0.55);
                const ak = Math.min(0.95, d.alphaHat * k.alpha[(py - dy) * kw + (px - dx)]);
                if (ak > 0.001) {
                    layerAlphas.push({ index: i + 1, alpha: ak });
                }
            }
        });

        let alphaStack = 0;
        if (alphaStackMask && px >= alphaStackMask.minX && px < alphaStackMask.minX + alphaStackMask.width &&
            py >= alphaStackMask.minY && py < alphaStackMask.minY + alphaStackMask.height) {
            alphaStack = alphaStackMask.data[(py - alphaStackMask.minY) * alphaStackMask.width + (px - alphaStackMask.minX)];
        }

        const maxCh = Math.max(obsRGB[0], obsRGB[1], obsRGB[2]);
        let alphaEff = Math.min(0.95, alphaStack);
        let status = 'Untouched (α ≤ 0.005)';
        if (alphaStack > 0.005) {
            if (maxCh >= 253) {
                alphaEff = alphaEff * Math.max(0.0, (255 - maxCh) / 2.0);
                status = alphaEff > 0.005 ? 'Highlight-Guarded (RGB ≥ 253)' : 'Untouched (Highlight-Clamped)';
            } else if (alphaStack < 0.18 && (cleanRGB[0] !== obsRGB[0] || cleanRGB[1] !== obsRGB[1] || cleanRGB[2] !== obsRGB[2])) {
                status = 'Reverse-Blended / De-Ringed Perimeter';
            } else {
                status = 'Reverse-Blended';
            }
        }

        return { x: px, y: py, obsRGB, cleanRGB, layerAlphas, alphaStack, alphaEff, status };
    }

    const api = {
        detectWatermarks,
        restoreApprovedLayers,
        probePixel,
        createSyntheticDiagnosticImage
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    } else {
        global.ClearFrameEngine = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
