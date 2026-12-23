/**
 * Alpha Mask Denoising, Normalization, Multi-Variant Kernel Extraction & Contour Normals
 */
(function (global) {
    'use strict';

    const MAX_MASK_DIM = 150;
    const UNIFORM_SCALES = [0.80, 0.90, 1.00, 1.10, 1.20, 1.30];
    const ANISO_RATIOS = [0.88, 0.94, 1.00, 1.06, 1.14];
    const PRIMARY_SCALES = [0.90, 1.00, 1.10, 1.20];
    const ROTATION_ANGLES = [-15, -7.5, 0, 7.5, 15];
    const PSF_SIGMAS = [0.0, 0.55, 1.10, 1.65];

    const normCache = new Map();
    const variantCache = new Map();

    /**
     * Strip outer 2-px border noise floor and normalize interior plateau to [0, 1].
     * @param {Object} profile
     * @returns {{ data: Float32Array, width: number, height: number, alphaFloor: number, alphaPlateau: number }}
     */
    function denoiseAndNormalizeAlpha(profile) {
        if (normCache.has(profile.tier)) {
            return normCache.get(profile.tier);
        }

        const w = profile.boxW;
        const h = profile.boxH;
        const raw = profile.alpha;

        let alphaFloor = profile.alphaFloor;
        if (!Number.isFinite(alphaFloor)) {
            const borderVals = [];
            for (let y = 0; y < h; y++) {
                for (let x = 0; x < w; x++) {
                    if (x < 2 || x >= w - 2 || y < 2 || y >= h - 2) {
                        borderVals.push(raw[y * w + x]);
                    }
                }
            }
            borderVals.sort((a, b) => a - b);
            alphaFloor = borderVals[Math.floor(borderVals.length * 0.5)] || 0.07;
        }

        let alphaPlateau = profile.alphaPlateau;
        if (!Number.isFinite(alphaPlateau)) {
            const coreVals = [];
            for (let y = 2; y < h - 2; y++) {
                for (let x = 2; x < w - 2; x++) {
                    coreVals.push(raw[y * w + x]);
                }
            }
            coreVals.sort((a, b) => a - b);
            alphaPlateau = coreVals[Math.floor(coreVals.length * 0.98)] || 0.35;
        }

        const denom = Math.max(0.05, alphaPlateau - alphaFloor);
        const norm = new Float32Array(w * h);

        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const i = y * w + x;
                // Strip outer 2-px border noise completely
                if (x < 2 || x >= w - 2 || y < 2 || y >= h - 2) {
                    norm[i] = 0;
                    continue;
                }
                const v = (raw[i] - alphaFloor) / denom;
                norm[i] = v <= 0 ? 0 : (v >= 1 ? 1 : v);
            }
        }

        const result = { data: norm, width: w, height: h, alphaFloor, alphaPlateau };
        normCache.set(profile.tier, result);
        return result;
    }

    /**
     * Separable Gaussian blur on a Float32Array buffer.
     */
    function blurFloatBuffer(src, w, h, sigma) {
        if (!sigma || sigma <= 0.05) return src;
        const radius = Math.max(1, Math.ceil(sigma * 2.5));
        const kSize = radius * 2 + 1;
        const kernel = new Float32Array(kSize);
        let sum = 0;
        const twoSigSq = 2 * sigma * sigma;
        for (let i = -radius; i <= radius; i++) {
            const v = Math.exp(-(i * i) / twoSigSq);
            kernel[i + radius] = v;
            sum += v;
        }
        for (let i = 0; i < kSize; i++) kernel[i] /= sum;

        const tmp = new Float32Array(w * h);
        const out = new Float32Array(w * h);

        for (let y = 0; y < h; y++) {
            const row = y * w;
            for (let x = 0; x < w; x++) {
                let acc = 0;
                for (let k = -radius; k <= radius; k++) {
                    const sx = x + k;
                    if (sx >= 0 && sx < w) acc += src[row + sx] * kernel[k + radius];
                }
                tmp[row + x] = acc;
            }
        }

        for (let x = 0; x < w; x++) {
            for (let y = 0; y < h; y++) {
                let acc = 0;
                for (let k = -radius; k <= radius; k++) {
                    const sy = y + k;
                    if (sy >= 0 && sy < h) acc += tmp[sy * w + x] * kernel[k + radius];
                }
                out[y * w + x] = acc;
            }
        }
        return out;
    }

    /**
     * Resample normalized alpha kernel to (dstW, dstH) with rotation angleDeg and PSF blur sigma.
     */
    function renderAlphaKernel(normData, srcW, srcH, dstW, dstH, angleDeg = 0, sigma = 0) {
        const out = new Float32Array(dstW * dstH);
        const rad = (-angleDeg * Math.PI) / 180;
        const cosA = Math.cos(rad);
        const sinA = Math.sin(rad);

        const dstCx = (dstW - 1) / 2;
        const dstCy = (dstH - 1) / 2;
        const srcCx = (srcW - 1) / 2;
        const srcCy = (srcH - 1) / 2;
        const scaleX = srcW / dstW;
        const scaleY = srcH / dstH;

        for (let dy = 0; dy < dstH; dy++) {
            const ry = dy - dstCy;
            const row = dy * dstW;
            for (let dx = 0; dx < dstW; dx++) {
                const rx = dx - dstCx;
                const sx = (rx * cosA - ry * sinA) * scaleX + srcCx;
                const sy = (rx * sinA + ry * cosA) * scaleY + srcCy;

                if (sx < 0 || sx >= srcW - 1 || sy < 0 || sy >= srcH - 1) continue;

                const x0 = Math.floor(sx);
                const y0 = Math.floor(sy);
                const fx = sx - x0;
                const fy = sy - y0;

                const i00 = y0 * srcW + x0;
                const a00 = normData[i00];
                const a10 = normData[i00 + 1];
                const a01 = normData[i00 + srcW];
                const a11 = normData[i00 + srcW + 1];

                const top = a00 + (a10 - a00) * fx;
                const bot = a01 + (a11 - a01) * fx;
                out[row + dx] = top + (bot - top) * fy;
            }
        }

        return blurFloatBuffer(out, dstW, dstH, sigma);
    }

    /**
     * Extract sparse active-contour points (0.12 < alpha < 0.88) with inward unit normals.
     */
    function extractContourNormals(alphaBuf, w, h, maxSamples = 140) {
        const candidates = [];
        for (let y = 1; y < h - 1; y++) {
            for (let x = 1; x < w - 1; x++) {
                const a = alphaBuf[y * w + x];
                if (a <= 0.12 || a >= 0.88) continue;

                const r0 = (y - 1) * w + x;
                const r1 = y * w + x;
                const r2 = (y + 1) * w + x;

                const gx =
                    -alphaBuf[r0 - 1] + alphaBuf[r0 + 1] +
                    -2 * alphaBuf[r1 - 1] + 2 * alphaBuf[r1 + 1] +
                    -alphaBuf[r2 - 1] + alphaBuf[r2 + 1];

                const gy =
                    -alphaBuf[r0 - 1] - 2 * alphaBuf[r0] - alphaBuf[r0 + 1] +
                    alphaBuf[r2 - 1] + 2 * alphaBuf[r2] + alphaBuf[r2 + 1];

                const mag = Math.hypot(gx, gy);
                if (mag > 0.08) {
                    // Inward normal points toward higher alpha (interior of sparkle)
                    candidates.push({
                        x,
                        y,
                        nx: gx / mag,
                        ny: gy / mag,
                        alpha: a
                    });
                }
            }
        }

        if (candidates.length <= maxSamples) return candidates;
        const step = candidates.length / maxSamples;
        const sampled = [];
        for (let i = 0; i < maxSamples; i++) {
            sampled.push(candidates[Math.floor(i * step)]);
        }
        return sampled;
    }

    /**
     * Build a single kernel object for any (w, h, angle, sigma).
     */
    function buildKernel(profile, w, h, angle = 0, sigma = 0.55) {
        const norm = denoiseAndNormalizeAlpha(profile);
        const alpha = renderAlphaKernel(norm.data, norm.width, norm.height, w, h, angle, sigma);
        const contour = extractContourNormals(alpha, w, h, 140);
        return {
            profileTier: profile.tier,
            w,
            h,
            angle,
            sigma,
            alpha,
            contour
        };
    }

    /**
     * Generate multi-variant shape kernels scaled proportionally to image width W.
     * Enforces MAX_MASK_DIM = 150 exclusion.
     */
    function generateMaskVariants(profile, imgW) {
        const cacheKey = `${profile.tier}|${imgW}`;
        if (variantCache.has(cacheKey)) {
            return variantCache.get(cacheKey);
        }

        const norm = denoiseAndNormalizeAlpha(profile);
        const baseW = Math.round((profile.boxW * imgW) / profile.width);
        const baseH = Math.round((profile.boxH * imgW) / profile.width);

        const variants = [];
        const seen = new Set();

        function tryAdd(sx, sy, angle, sigma, isPrimaryScan) {
            const w = Math.max(12, Math.round(baseW * sx));
            const h = Math.max(12, Math.round(baseH * sy));
            // Strict Size Exclusion: reject any variant >= 150px
            if (w >= MAX_MASK_DIM || h >= MAX_MASK_DIM) return;

            const key = `${w}x${h}|${angle}|${sigma}`;
            if (seen.has(key)) return;
            seen.add(key);

            const alpha = renderAlphaKernel(norm.data, norm.width, norm.height, w, h, angle, sigma);
            const contour = extractContourNormals(alpha, w, h, 128);
            if (contour.length < 16) return;

            variants.push({
                profileTier: profile.tier,
                w,
                h,
                sx,
                sy,
                angle,
                sigma,
                isPrimaryScan,
                alpha,
                contour
            });
        }

        // 1. Uniform scales across rotation angles (sigma = 0.55 for robust scanning)
        for (const s of UNIFORM_SCALES) {
            const angles = PRIMARY_SCALES.includes(s) ? ROTATION_ANGLES : [0];
            for (const ang of angles) {
                tryAdd(s, s, ang, 0.55, true);
            }
        }

        // 2. Anisotropic ratios (r_xy = sx / sy) at primary scales
        for (const s of PRIMARY_SCALES) {
            for (const r of ANISO_RATIOS) {
                if (r === 1.00) continue;
                const sx = s * Math.sqrt(r);
                const sy = s / Math.sqrt(r);
                tryAdd(sx, sy, 0, 0.55, true);
            }
        }

        variantCache.set(cacheKey, variants);
        return variants;
    }

    const api = {
        MAX_MASK_DIM,
        UNIFORM_SCALES,
        ANISO_RATIOS,
        ROTATION_ANGLES,
        PSF_SIGMAS,
        denoiseAndNormalizeAlpha,
        renderAlphaKernel,
        extractContourNormals,
        buildKernel,
        generateMaskVariants
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    } else {
        global.ClearFrameMasks = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
