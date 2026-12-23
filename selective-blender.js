/**
 * Selective Watermark Region Blender
 * Pure vanilla ES6+ computer vision engine for polygon-restricted
 * watermark segmentation and selective reverse alpha-blending.
 */
(function (global) {
    'use strict';

    const REF_WIDTH = 1792;
    const REF_HEIGHT = 2400;

    const DEFAULT_COORDS = [
        '1365,1956',
        '1331,1985',
        '1337,2383',
        '1764,1965',
        '1775,2369'
    ];

    const DEFAULT_PARAMS = {
        alphaMin: 0.08,
        alphaMax: 0.65,
        bgRadius: 40,
        chromaMin: 0.88,
        featherRadius: 0.5,
        alphaStrength: 1.0,
        gradTolerance: 12.0,
        minComponentArea: 64
    };

    /**
     * Parse coordinate strings ["x,y", ...] into { x, y } objects.
     * @param {string[]|string} input
     * @returns {Array<{x: number, y: number}>}
     */
    function parseCoordinates(input) {
        let items = input;
        if (typeof input === 'string') {
            const trimmed = input.trim();
            if (trimmed.startsWith('[')) {
                items = JSON.parse(trimmed);
            } else {
                items = trimmed.split(/\r?\n|;/).map(s => s.trim()).filter(Boolean);
            }
        }
        if (!Array.isArray(items) || items.length < 3) {
            throw new Error('Polygon requires at least 3 coordinate pairs.');
        }
        return items.map((item, idx) => {
            if (typeof item === 'object' && item !== null && Number.isFinite(item.x) && Number.isFinite(item.y)) {
                return { x: Number(item.x), y: Number(item.y) };
            }
            const parts = String(item).replace(/[\[\]()]/g, '').split(',').map(s => Number(s.trim()));
            if (parts.length !== 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) {
                throw new Error(`Invalid coordinate at index ${idx}: "${item}"`);
            }
            return { x: parts[0], y: parts[1] };
        });
    }

    /**
     * Map reference coordinates (1792 x 2400) proportionally to (width, height)
     * and sort counter-clockwise around the centroid to guarantee a non-self-intersecting polygon.
     * @param {Array<{x: number, y: number}>} coords
     * @param {number} width
     * @param {number} height
     * @param {boolean} autoScale
     * @returns {Array<{x: number, y: number}>}
     */
    function mapAndSortPolygon(coords, width, height, autoScale = true) {
        const mapped = coords.map(pt => {
            const px = autoScale ? Math.round((pt.x / REF_WIDTH) * width) : Math.round(pt.x);
            const py = autoScale ? Math.round((pt.y / REF_HEIGHT) * height) : Math.round(pt.y);
            return {
                x: Math.max(0, Math.min(width - 1, px)),
                y: Math.max(0, Math.min(height - 1, py))
            };
        });
        return sortVerticesCCW(mapped);
    }

    /**
     * Sort vertices counter-clockwise around their centroid.
     * @param {Array<{x: number, y: number}>} vertices
     * @returns {Array<{x: number, y: number}>}
     */
    function sortVerticesCCW(vertices) {
        const n = vertices.length;
        let cx = 0;
        let cy = 0;
        for (let i = 0; i < n; i++) {
            cx += vertices[i].x;
            cy += vertices[i].y;
        }
        cx /= n;
        cy /= n;

        return vertices
            .map(v => ({
                x: v.x,
                y: v.y,
                angle: Math.atan2(v.y - cy, v.x - cx)
            }))
            .sort((a, b) => a.angle - b.angle)
            .map(({ x, y }) => ({ x, y }));
    }

    /**
     * Convert image-space vertices back to reference 1792x2400 coordinate strings.
     * @param {Array<{x: number, y: number}>} vertices
     * @param {number} width
     * @param {number} height
     * @param {boolean} autoScale
     * @returns {string[]}
     */
    function verticesToCoordStrings(vertices, width, height, autoScale = true) {
        return vertices.map(v => {
            const rx = autoScale ? Math.round((v.x / width) * REF_WIDTH) : Math.round(v.x);
            const ry = autoScale ? Math.round((v.y / height) * REF_HEIGHT) : Math.round(v.y);
            return `${rx},${ry}`;
        });
    }

    /**
     * Compute tight bounding box for polygon vertices clamped to image dimensions.
     */
    function getPolygonBoundingBox(vertices, width, height) {
        let minX = width - 1;
        let minY = height - 1;
        let maxX = 0;
        let maxY = 0;
        for (let i = 0; i < vertices.length; i++) {
            const vx = vertices[i].x;
            const vy = vertices[i].y;
            if (vx < minX) minX = vx;
            if (vy < minY) minY = vy;
            if (vx > maxX) maxX = vx;
            if (vy > maxY) maxY = vy;
        }
        minX = Math.max(0, Math.floor(minX));
        minY = Math.max(0, Math.floor(minY));
        maxX = Math.min(width - 1, Math.ceil(maxX));
        maxY = Math.min(height - 1, Math.ceil(maxY));
        return {
            minX,
            minY,
            maxX,
            maxY,
            width: Math.max(0, maxX - minX + 1),
            height: Math.max(0, maxY - minY + 1)
        };
    }

    /**
     * Ray-casting point-in-polygon inclusion mask inside the polygon bounding box.
     * @returns {Uint8Array} Binary mask of size bbox.width * bbox.height
     */
    function buildPolygonMask(vertices, bbox) {
        const bw = bbox.width;
        const bh = bbox.height;
        const mask = new Uint8Array(bw * bh);
        const n = vertices.length;

        for (let ly = 0; ly < bh; ly++) {
            const py = bbox.minY + ly;
            const rowOffset = ly * bw;
            for (let lx = 0; lx < bw; lx++) {
                const px = bbox.minX + lx;
                let inside = false;
                for (let i = 0, j = n - 1; i < n; j = i++) {
                    const xi = vertices[i].x;
                    const yi = vertices[i].y;
                    const xj = vertices[j].x;
                    const yj = vertices[j].y;

                    const intersect = ((yi > py) !== (yj > py)) &&
                        (px < ((xj - xi) * (py - yi)) / ((yj - yi) || 1e-9) + xi);
                    if (intersect) inside = !inside;
                }
                if (inside) {
                    mask[rowOffset + lx] = 1;
                }
            }
        }
        return mask;
    }

    /**
     * Fast O(1)-per-pixel 1D sliding window extremum (min or max) using a monotonic deque.
     * @param {Uint8Array} src - Single-channel 2D buffer (size w * h)
     * @param {Uint8Array} dst - Output buffer (size w * h)
     * @param {number} w
     * @param {number} h
     * @param {number} radius
     * @param {boolean} isMin - true for erosion (min), false for dilation (max)
     */
    function slidingWindow1DPasses(src, dst, w, h, radius, isMin) {
        const temp = new Uint8Array(w * h);
        const maxLen = Math.max(w, h);
        const dequeIdx = new Int32Array(maxLen);

        // Horizontal pass: src -> temp
        for (let y = 0; y < h; y++) {
            const row = y * w;
            let head = 0;
            let tail = 0;

            for (let x = 0; x < w + radius; x++) {
                if (x < w) {
                    const val = src[row + x];
                    while (tail > head) {
                        const backVal = src[row + dequeIdx[tail - 1]];
                        if (isMin ? backVal >= val : backVal <= val) {
                            tail--;
                        } else {
                            break;
                        }
                    }
                    dequeIdx[tail++] = x;
                }

                const outX = x - radius;
                if (outX >= 0) {
                    const minValid = outX - radius;
                    while (head < tail && dequeIdx[head] < minValid) {
                        head++;
                    }
                    temp[row + outX] = src[row + dequeIdx[head]];
                }
            }
        }

        // Vertical pass: temp -> dst
        for (let x = 0; x < w; x++) {
            let head = 0;
            let tail = 0;

            for (let y = 0; y < h + radius; y++) {
                if (y < h) {
                    const val = temp[y * w + x];
                    while (tail > head) {
                        const backVal = temp[dequeIdx[tail - 1] * w + x];
                        if (isMin ? backVal >= val : backVal <= val) {
                            tail--;
                        } else {
                            break;
                        }
                    }
                    dequeIdx[tail++] = y;
                }

                const outY = y - radius;
                if (outY >= 0) {
                    const minValid = outY - radius;
                    while (head < tail && dequeIdx[head] < minValid) {
                        head++;
                    }
                    dst[outY * w + x] = temp[dequeIdx[head] * w + x];
                }
            }
        }
    }

    /**
     * Estimate unwatermarked background surface RGB inside the padded ROI
     * using separable morphological grayscale opening (erosion followed by dilation).
     * Guided naturally by unmasked border pixels in the padded margin around P(x, y).
     */
    function estimateBackgroundSurface(srcData, imgW, imgH, bbox, bgRadius) {
        const pad = bgRadius + 2;
        const pMinX = Math.max(0, bbox.minX - pad);
        const pMinY = Math.max(0, bbox.minY - pad);
        const pMaxX = Math.min(imgW - 1, bbox.maxX + pad);
        const pMaxY = Math.min(imgH - 1, bbox.maxY + pad);
        const pw = pMaxX - pMinX + 1;
        const ph = pMaxY - pMinY + 1;
        const len = pw * ph;

        const rCh = new Uint8Array(len);
        const gCh = new Uint8Array(len);
        const bCh = new Uint8Array(len);

        for (let ly = 0; ly < ph; ly++) {
            const sy = pMinY + ly;
            const dstRow = ly * pw;
            const srcRow = sy * imgW;
            for (let lx = 0; lx < pw; lx++) {
                const idx4 = (srcRow + pMinX + lx) * 4;
                const dIdx = dstRow + lx;
                rCh[dIdx] = srcData[idx4];
                gCh[dIdx] = srcData[idx4 + 1];
                bCh[dIdx] = srcData[idx4 + 2];
            }
        }

        const eroded = new Uint8Array(len);
        const rOpen = new Uint8Array(len);
        const gOpen = new Uint8Array(len);
        const bOpen = new Uint8Array(len);

        slidingWindow1DPasses(rCh, eroded, pw, ph, bgRadius, true);
        slidingWindow1DPasses(eroded, rOpen, pw, ph, bgRadius, false);

        slidingWindow1DPasses(gCh, eroded, pw, ph, bgRadius, true);
        slidingWindow1DPasses(eroded, gOpen, pw, ph, bgRadius, false);

        slidingWindow1DPasses(bCh, eroded, pw, ph, bgRadius, true);
        slidingWindow1DPasses(eroded, bOpen, pw, ph, bgRadius, false);

        // Crop back to exact bbox dimensions and apply light separable box smooth (radius 4)
        // to eliminate square morphological block edges
        const bw = bbox.width;
        const bh = bbox.height;
        const bgR = new Uint8Array(bw * bh);
        const bgG = new Uint8Array(bw * bh);
        const bgB = new Uint8Array(bw * bh);
        const offX = bbox.minX - pMinX;
        const offY = bbox.minY - pMinY;

        for (let ly = 0; ly < bh; ly++) {
            const dstRow = ly * bw;
            for (let lx = 0; lx < bw; lx++) {
                let sr = 0, sg = 0, sb = 0, cnt = 0;
                for (let ky = -3; ky <= 3; ky += 3) {
                    const py = Math.max(0, Math.min(ph - 1, ly + offY + ky));
                    const pRow = py * pw;
                    for (let kx = -3; kx <= 3; kx += 3) {
                        const px = Math.max(0, Math.min(pw - 1, lx + offX + kx));
                        const si = pRow + px;
                        sr += rOpen[si];
                        sg += gOpen[si];
                        sb += bOpen[si];
                        cnt++;
                    }
                }
                const di = dstRow + lx;
                bgR[di] = Math.round(sr / cnt);
                bgG[di] = Math.round(sg / cnt);
                bgB[di] = Math.round(sb / cnt);
            }
        }

        return { bgR, bgG, bgB };
    }

    /**
     * 8-connected component filtering to remove isolated noise specks smaller than minArea
     * or weak background-texture blotches whose mean implied alpha is below minMeanAlpha.
     */
    function filterConnectedComponents(mask, bw, bh, minArea, alphaImplied, minMeanAlpha) {
        if (minArea <= 1) return;
        const total = bw * bh;
        const visited = new Uint8Array(total);
        const stack = new Int32Array(total);
        const comp = new Int32Array(total);

        const dx = [-1, 0, 1, -1, 1, -1, 0, 1];
        const dy = [-1, -1, -1, 0, 0, 1, 1, 1];

        for (let i = 0; i < total; i++) {
            if (mask[i] === 0 || visited[i] === 1) continue;

            let sp = 0;
            let compLen = 0;
            let alphaSum = 0;
            stack[sp++] = i;
            visited[i] = 1;

            while (sp > 0) {
                const curr = stack[--sp];
                comp[compLen++] = curr;
                if (alphaImplied) alphaSum += alphaImplied[curr];
                const cx = curr % bw;
                const cy = (curr - cx) / bw;

                for (let d = 0; d < 8; d++) {
                    const nx = cx + dx[d];
                    const ny = cy + dy[d];
                    if (nx < 0 || nx >= bw || ny < 0 || ny >= bh) continue;
                    const nIdx = ny * bw + nx;
                    if (mask[nIdx] === 1 && visited[nIdx] === 0) {
                        visited[nIdx] = 1;
                        stack[sp++] = nIdx;
                    }
                }
            }

            const meanAlpha = compLen > 0 ? alphaSum / compLen : 0;
            if (compLen < minArea || (alphaImplied && meanAlpha < minMeanAlpha)) {
                for (let k = 0; k < compLen; k++) {
                    mask[comp[k]] = 0;
                }
            }
        }
    }

    /**
     * Fill any interior holes inside connected watermark components (flood-fill from ROI border).
     */
    function fillMaskHoles(mask, polyMask, bw, bh) {
        const total = bw * bh;
        const outside = new Uint8Array(total);
        const queue = new Int32Array(total);
        let head = 0;
        let tail = 0;

        // Seed from all border pixels where mask === 0
        for (let x = 0; x < bw; x++) {
            if (mask[x] === 0) { outside[x] = 1; queue[tail++] = x; }
            const bIdx = (bh - 1) * bw + x;
            if (mask[bIdx] === 0 && outside[bIdx] === 0) { outside[bIdx] = 1; queue[tail++] = bIdx; }
        }
        for (let y = 1; y < bh - 1; y++) {
            const lIdx = y * bw;
            if (mask[lIdx] === 0 && outside[lIdx] === 0) { outside[lIdx] = 1; queue[tail++] = lIdx; }
            const rIdx = y * bw + (bw - 1);
            if (mask[rIdx] === 0 && outside[rIdx] === 0) { outside[rIdx] = 1; queue[tail++] = rIdx; }
        }

        const dx = [-1, 1, 0, 0];
        const dy = [0, 0, -1, 1];
        while (head < tail) {
            const curr = queue[head++];
            const cx = curr % bw;
            const cy = (curr - cx) / bw;
            for (let d = 0; d < 4; d++) {
                const nx = cx + dx[d];
                const ny = cy + dy[d];
                if (nx < 0 || nx >= bw || ny < 0 || ny >= bh) continue;
                const nIdx = ny * bw + nx;
                if (mask[nIdx] === 0 && outside[nIdx] === 0) {
                    outside[nIdx] = 1;
                    queue[tail++] = nIdx;
                }
            }
        }

        for (let i = 0; i < total; i++) {
            if (outside[i] === 0 && polyMask[i] === 1) {
                mask[i] = 1;
            }
        }
    }

    /**
     * Expand watermark mask by 1px into anti-aliased fringe pixels where alphaImplied > 0.015.
     */
    function expandAntiAliasedFringe(mask, polyMask, alphaImplied, bw, bh) {
        const snapshot = new Uint8Array(mask);
        const dx = [-1, 0, 1, -1, 1, -1, 0, 1];
        const dy = [-1, -1, -1, 0, 0, 1, 1, 1];
        for (let y = 0; y < bh; y++) {
            const row = y * bw;
            for (let x = 0; x < bw; x++) {
                const i = row + x;
                if (snapshot[i] === 1 || polyMask[i] === 0) continue;
                if (alphaImplied[i] <= 0.015) continue;
                for (let d = 0; d < 8; d++) {
                    const nx = x + dx[d];
                    const ny = y + dy[d];
                    if (nx < 0 || nx >= bw || ny < 0 || ny >= bh) continue;
                    if (snapshot[ny * bw + nx] === 1) {
                        mask[i] = 1;
                        break;
                    }
                }
            }
        }
    }

    /**
     * Propagate clean background RGB inward from unmasked boundary pixels (wmMask === 0)
     * into wmMask === 1 via multi-source BFS, then recompute alphaImplied for wmMask pixels.
     * Eliminates uncleaned square centers inside large 2K watermark stars.
     */
    function inpaintBackgroundAndRecomputeAlpha(wmMask, bgR, bgG, bgB, src, imgW, bbox, alphaImplied) {
        const bw = bbox.width;
        const bh = bbox.height;
        const total = bw * bh;
        const known = new Uint8Array(total);
        const inR = new Float32Array(total);
        const inG = new Float32Array(total);
        const inB = new Float32Array(total);
        const queue = new Int32Array(total);
        let head = 0;
        let tail = 0;

        const dx = [-1, 1, 0, 0];
        const dy = [0, 0, -1, 1];

        // Seed from wmMask === 0 pixels that are adjacent to wmMask === 1, using actual clean src RGB
        for (let y = 0; y < bh; y++) {
            const row = y * bw;
            const imgRow = (bbox.minY + y) * imgW;
            for (let x = 0; x < bw; x++) {
                const i = row + x;
                if (wmMask[i] === 1) continue;
                let touchesWm = false;
                for (let d = 0; d < 4; d++) {
                    const nx = x + dx[d];
                    const ny = y + dy[d];
                    if (nx >= 0 && nx < bw && ny >= 0 && ny < bh && wmMask[ny * bw + nx] === 1) {
                        touchesWm = true;
                        break;
                    }
                }
                if (touchesWm) {
                    const idx4 = (imgRow + bbox.minX + x) * 4;
                    known[i] = 1;
                    inR[i] = src[idx4];
                    inG[i] = src[idx4 + 1];
                    inB[i] = src[idx4 + 2];
                    queue[tail++] = i;
                }
            }
        }

        // BFS inward into wmMask === 1
        while (head < tail) {
            const curr = queue[head++];
            const cx = curr % bw;
            const cy = (curr - cx) / bw;

            for (let d = 0; d < 4; d++) {
                const nx = cx + dx[d];
                const ny = cy + dy[d];
                if (nx < 0 || nx >= bw || ny < 0 || ny >= bh) continue;
                const nIdx = ny * bw + nx;
                if (wmMask[nIdx] === 1 && known[nIdx] === 0) {
                    // Average all already-known 4-neighbors for smooth gradient interpolation
                    let sr = 0, sg = 0, sb = 0, cnt = 0;
                    for (let k = 0; k < 4; k++) {
                        const kx = nx + dx[k];
                        const ky = ny + dy[k];
                        if (kx >= 0 && kx < bw && ky >= 0 && ky < bh) {
                            const kIdx = ky * bw + kx;
                            if (known[kIdx] === 1) {
                                sr += inR[kIdx];
                                sg += inG[kIdx];
                                sb += inB[kIdx];
                                cnt++;
                            }
                        }
                    }
                    if (cnt > 0) {
                        inR[nIdx] = sr / cnt;
                        inG[nIdx] = sg / cnt;
                        inB[nIdx] = sb / cnt;
                        known[nIdx] = 1;
                        queue[tail++] = nIdx;
                    }
                }
            }
        }

        // Recompute alphaImplied inside wmMask using the clean interpolated background
        const eps = 1e-5;
        for (let y = 0; y < bh; y++) {
            const row = y * bw;
            const imgRow = (bbox.minY + y) * imgW;
            for (let x = 0; x < bw; x++) {
                const i = row + x;
                if (wmMask[i] === 0 || known[i] === 0) continue;

                const idx4 = (imgRow + bbox.minX + x) * 4;
                const rBg = inR[i];
                const gBg = inG[i];
                const bBg = inB[i];

                const dr = src[idx4] - rBg;
                const dg = src[idx4 + 1] - gBg;
                const db = src[idx4 + 2] - bBg;

                const wr = 255 - rBg;
                const wg = 255 - gBg;
                const wb = 255 - bBg;

                const wSq = wr * wr + wg * wg + wb * wb;
                const dot = dr * wr + dg * wg + db * wb;
                alphaImplied[i] = Math.max(0, Math.min(0.99, dot / (wSq + eps)));
            }
        }
    }

    /**
     * Separable Gaussian blur on Float32Array alpha map.
     */
    function gaussianFeather(alphaMap, bw, bh, sigma) {
        if (sigma <= 0.05) return alphaMap;
        const radius = Math.max(1, Math.ceil(sigma * 2.5));
        const kSize = radius * 2 + 1;
        const kernel = new Float32Array(kSize);
        let sum = 0;
        const twoSigmaSq = 2 * sigma * sigma;
        for (let i = -radius; i <= radius; i++) {
            const w = Math.exp(-(i * i) / twoSigmaSq);
            kernel[i + radius] = w;
            sum += w;
        }
        for (let i = 0; i < kSize; i++) {
            kernel[i] /= sum;
        }

        const temp = new Float32Array(bw * bh);
        const out = new Float32Array(bw * bh);

        // Horizontal pass
        for (let y = 0; y < bh; y++) {
            const row = y * bw;
            for (let x = 0; x < bw; x++) {
                let acc = 0;
                for (let k = -radius; k <= radius; k++) {
                    const sx = Math.max(0, Math.min(bw - 1, x + k));
                    acc += alphaMap[row + sx] * kernel[k + radius];
                }
                temp[row + x] = acc;
            }
        }

        // Vertical pass
        for (let x = 0; x < bw; x++) {
            for (let y = 0; y < bh; y++) {
                let acc = 0;
                for (let k = -radius; k <= radius; k++) {
                    const sy = Math.max(0, Math.min(bh - 1, y + k));
                    acc += temp[sy * bw + x] * kernel[k + radius];
                }
                out[y * bw + x] = acc;
            }
        }

        return out;
    }

    /**
     * Compute Sobel gradient magnitude at (lx, ly) on a padded luminance buffer.
     */
    function sobelMag(lum, stride, px, py) {
        const r0 = (py - 1) * stride + px;
        const r1 = py * stride + px;
        const r2 = (py + 1) * stride + px;

        const gx =
            -lum[r0 - 1] + lum[r0 + 1] +
            -2 * lum[r1 - 1] + 2 * lum[r1 + 1] +
            -lum[r2 - 1] + lum[r2 + 1];

        const gy =
            -lum[r0 - 1] - 2 * lum[r0] - lum[r0 + 1] +
            lum[r2 - 1] + 2 * lum[r2] + lum[r2 + 1];

        return Math.sqrt(gx * gx + gy * gy);
    }

    /**
     * Stateful processor that caches background surface estimation for < 20ms slider updates.
     */
    class SelectiveWatermarkProcessor {
        constructor() {
            this._bgCacheKey = '';
            this._bgCache = null;
            this._polyCacheKey = '';
            this._polyCache = null;
        }

        invalidateCache() {
            this._bgCacheKey = '';
            this._bgCache = null;
            this._polyCacheKey = '';
            this._polyCache = null;
        }

        /**
         * Run full segmentation + selective reverse alpha-blending.
         * @param {ImageData} srcImageData - Original unmodified ImageData
         * @param {Array<{x: number, y: number}>} vertices - Sorted polygon vertices in image coordinates
         * @param {Object} userParams - Slider parameters
         * @param {string} imageId - Cache identifier for the loaded image
         * @returns {Object} { cleanedImageData, bbox, polyMask, wmMask, alphaFinal, telemetry }
         */
        process(srcImageData, vertices, userParams = {}, imageId = 'default') {
            const t0 = performance.now();
            const params = Object.assign({}, DEFAULT_PARAMS, userParams);
            const imgW = srcImageData.width;
            const imgH = srcImageData.height;
            const src = srcImageData.data;

            const polyKey = `${imageId}|${imgW}x${imgH}|${vertices.map(v => `${v.x},${v.y}`).join(';')}`;
            if (this._polyCacheKey !== polyKey) {
                const bbox = getPolygonBoundingBox(vertices, imgW, imgH);
                const polyMask = buildPolygonMask(vertices, bbox);
                let polygonArea = 0;
                for (let i = 0; i < polyMask.length; i++) {
                    if (polyMask[i]) polygonArea++;
                }
                this._polyCache = { bbox, polyMask, polygonArea };
                this._polyCacheKey = polyKey;
            }

            const { bbox, polyMask, polygonArea } = this._polyCache;
            const bw = bbox.width;
            const bh = bbox.height;

            // Prepare output buffer as exact bit-for-bit copy of source
            const outData = new Uint8ClampedArray(src);
            const cleanedImageData = new ImageData(outData, imgW, imgH);

            if (bw <= 0 || bh <= 0 || polygonArea === 0) {
                return {
                    cleanedImageData,
                    bbox,
                    polyMask,
                    wmMask: new Uint8Array(0),
                    alphaFinal: new Float32Array(0),
                    telemetry: {
                        polygonArea: 0,
                        watermarkPixels: 0,
                        watermarkPercent: 0,
                        untouchedPolygonPixels: 0,
                        untouchedPercent: 100,
                        meanAlpha: 0,
                        processingMs: performance.now() - t0
                    }
                };
            }

            // 1. Background Surface Estimation (cached by image + bbox + bgRadius)
            const bgKey = `${imageId}|${bbox.minX},${bbox.minY},${bw},${bh}|r=${params.bgRadius}`;
            if (this._bgCacheKey !== bgKey) {
                this._bgCache = estimateBackgroundSurface(src, imgW, imgH, bbox, params.bgRadius);
                this._bgCacheKey = bgKey;
            }
            const { bgR, bgG, bgB } = this._bgCache;

            // 2. Per-Pixel Implied Alpha + Conditions A & B + Trial Luminance Buffer
            const totalRoi = bw * bh;
            const alphaImplied = new Float32Array(totalRoi);
            const candidateAB = new Uint8Array(totalRoi);

            // 1-px padded luminance buffers for Sobel gradient check (Condition C)
            const sobW = bw + 2;
            const sobH = bh + 2;
            const lumObs = new Float32Array(sobW * sobH);
            const lumTrial = new Float32Array(sobW * sobH);

            // Fill padded luminance from original image
            for (let sy = -1; sy <= bh; sy++) {
                const iy = Math.max(0, Math.min(imgH - 1, bbox.minY + sy));
                const sobRow = (sy + 1) * sobW;
                const imgRow = iy * imgW;
                for (let sx = -1; sx <= bw; sx++) {
                    const ix = Math.max(0, Math.min(imgW - 1, bbox.minX + sx));
                    const idx4 = (imgRow + ix) * 4;
                    const l = 0.299 * src[idx4] + 0.587 * src[idx4 + 1] + 0.114 * src[idx4 + 2];
                    const sIdx = sobRow + (sx + 1);
                    lumObs[sIdx] = l;
                    lumTrial[sIdx] = l;
                }
            }

            const eps = 1e-5;
            for (let ly = 0; ly < bh; ly++) {
                const iy = bbox.minY + ly;
                const roiRow = ly * bw;
                const imgRow = iy * imgW;
                const sobRow = (ly + 1) * sobW;

                for (let lx = 0; lx < bw; lx++) {
                    const i = roiRow + lx;
                    if (polyMask[i] === 0) continue;

                    const idx4 = (imgRow + bbox.minX + lx) * 4;
                    const rObs = src[idx4];
                    const gObs = src[idx4 + 1];
                    const bObs = src[idx4 + 2];

                    const rBg = bgR[i];
                    const gBg = bgG[i];
                    const bBg = bgB[i];

                    const dr = rObs - rBg;
                    const dg = gObs - gBg;
                    const db = bObs - bBg;

                    const wr = 255 - rBg;
                    const wg = 255 - gBg;
                    const wb = 255 - bBg;

                    const wSq = wr * wr + wg * wg + wb * wb;
                    const dot = dr * wr + dg * wg + db * wb;
                    const aImp = dot / (wSq + eps);
                    alphaImplied[i] = aImp;

                    // Condition A: Valid Opacity Range
                    if (aImp < params.alphaMin || aImp > params.alphaMax) continue;

                    // Condition B: Chromatic White-Lift Alignment
                    const dNorm = Math.sqrt(dr * dr + dg * dg + db * db);
                    const wNorm = Math.sqrt(wSq);
                    const sChroma = (dot / (wNorm + eps)) / (dNorm + eps);
                    if (sChroma < params.chromaMin) continue;

                    candidateAB[i] = 1;

                    // Simulate trial reverse-blending for Condition C
                    const aTrial = Math.min(0.95, Math.max(0, aImp));
                    const denom = 1 - aTrial;
                    const invR = Math.max(0, Math.min(255, (rObs - aTrial * 255) / denom));
                    const invG = Math.max(0, Math.min(255, (gObs - aTrial * 255) / denom));
                    const invB = Math.max(0, Math.min(255, (bObs - aTrial * 255) / denom));
                    lumTrial[sobRow + (lx + 1)] = 0.299 * invR + 0.587 * invG + 0.114 * invB;
                }
            }

            // 3. Condition C: Trial-Blend Gradient Healing
            const wmMask = new Uint8Array(totalRoi);
            for (let ly = 0; ly < bh; ly++) {
                const roiRow = ly * bw;
                const py = ly + 1;
                for (let lx = 0; lx < bw; lx++) {
                    const i = roiRow + lx;
                    if (candidateAB[i] === 0) continue;

                    const px = lx + 1;
                    const gObs = sobelMag(lumObs, sobW, px, py);
                    const gTrial = sobelMag(lumTrial, sobW, px, py);

                    if (gTrial <= gObs + params.gradTolerance) {
                        wmMask[i] = 1;
                    }
                }
            }

            // 4. Morphological Cleanup (8-connected component filtering + hole-fill + 1px AA fringe)
            filterConnectedComponents(wmMask, bw, bh, params.minComponentArea, alphaImplied, params.alphaMin + 0.03);
            fillMaskHoles(wmMask, polyMask, bw, bh);
            expandAntiAliasedFringe(wmMask, polyMask, alphaImplied, bw, bh);

            // 4b. For hole-filled / core pixels where morphological opening saw the watermark core,
            // propagate clean background RGB inward from the immediate non-watermark boundary
            // and recompute alphaImplied so large star centers are 100% restored.
            inpaintBackgroundAndRecomputeAlpha(wmMask, bgR, bgG, bgB, src, imgW, bbox, alphaImplied);

            // 5. Soft Boundary Feathering
            const rawAlphaFinal = new Float32Array(totalRoi);
            for (let i = 0; i < totalRoi; i++) {
                if (wmMask[i] === 1) {
                    rawAlphaFinal[i] = Math.max(0, Math.min(0.99, alphaImplied[i]));
                }
            }
            const alphaFinal = gaussianFeather(rawAlphaFinal, bw, bh, params.featherRadius);

            // 6. Selective Reverse Alpha-Blending & Highlight Protection
            let watermarkPixels = 0;
            let alphaSum = 0;

            for (let ly = 0; ly < bh; ly++) {
                const iy = bbox.minY + ly;
                const roiRow = ly * bw;
                const imgRow = iy * imgW;

                for (let lx = 0; lx < bw; lx++) {
                    const i = roiRow + lx;
                    // Strictly zero outside polygon
                    if (polyMask[i] === 0) {
                        alphaFinal[i] = 0;
                        continue;
                    }

                    const aScaled = Math.min(0.99, alphaFinal[i] * params.alphaStrength);
                    alphaFinal[i] = aScaled;

                    if (aScaled <= 0.005) {
                        // Do NOT touch pixel — already copied bit-for-bit
                        continue;
                    }

                    const idx4 = (imgRow + bbox.minX + lx) * 4;
                    const rObs = src[idx4];
                    const gObs = src[idx4 + 1];
                    const bObs = src[idx4 + 2];

                    // RGB >= 253 Clipped Highlight Guard
                    const maxCh = Math.max(rObs, gObs, bObs);
                    let aEff = aScaled;
                    if (maxCh >= 253) {
                        aEff = aScaled * Math.max(0.0, (255 - maxCh) / 2.0);
                    }

                    if (aEff <= 0.005) {
                        continue;
                    }

                    const denom = 1 - aEff;
                    const rClean = Math.round(Math.max(0, Math.min(255, (rObs - aEff * 255) / denom)));
                    const gClean = Math.round(Math.max(0, Math.min(255, (gObs - aEff * 255) / denom)));
                    const bClean = Math.round(Math.max(0, Math.min(255, (bObs - aEff * 255) / denom)));

                    outData[idx4] = rClean;
                    outData[idx4 + 1] = gClean;
                    outData[idx4 + 2] = bClean;
                    // Alpha channel (idx4 + 3) stays bit-for-bit untouched

                    watermarkPixels++;
                    alphaSum += aEff;
                }
            }

            const untouchedPolygonPixels = Math.max(0, polygonArea - watermarkPixels);
            const processingMs = performance.now() - t0;

            return {
                cleanedImageData,
                bbox,
                polyMask,
                wmMask,
                alphaFinal,
                telemetry: {
                    polygonArea,
                    watermarkPixels,
                    watermarkPercent: polygonArea > 0 ? (watermarkPixels / polygonArea) * 100 : 0,
                    untouchedPolygonPixels,
                    untouchedPercent: polygonArea > 0 ? (untouchedPolygonPixels / polygonArea) * 100 : 100,
                    meanAlpha: watermarkPixels > 0 ? alphaSum / watermarkPixels : 0,
                    processingMs
                }
            };
        }
    }

    /**
     * Generate a synthetic 2K (1792 x 2400) diagnostic test image with:
     * - Rich warm/textured photographic gradient background (to expose any brown-star darkening bugs)
     * - Single + stacked semi-transparent white star watermarks inside the 5-point polygon
     * - A clean area inside the polygon and a bright white object outside the polygon
     */
    function createSyntheticTestImage() {
        const w = REF_WIDTH;
        const h = REF_HEIGHT;
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');

        // Smooth warm studio gradient background
        const grad = ctx.createLinearGradient(0, 0, w, h);
        grad.addColorStop(0, '#2a221d');
        grad.addColorStop(0.55, '#6b4c38');
        grad.addColorStop(1, '#8c654a');
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, w, h);

        // Subtle texture bands across the lower-right corner
        for (let y = 1850; y < 2400; y += 24) {
            ctx.fillStyle = 'rgba(255, 220, 185, 0.04)';
            ctx.fillRect(1200, y, 592, 10);
        }

        // Bright white non-watermark label outside polygon (left of polygon)
        ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
        ctx.beginPath();
        ctx.roundRect(1020, 2060, 220, 140, 18);
        ctx.fill();

        // Draw 4-pointed star watermark helper
        function drawStarWatermark(cx, cy, outerR, innerR, alpha) {
            ctx.save();
            ctx.translate(cx, cy);
            ctx.fillStyle = `rgba(255, 255, 255, ${alpha})`;
            ctx.beginPath();
            for (let i = 0; i < 8; i++) {
                const r = i % 2 === 0 ? outerR : innerR;
                const angle = (i * Math.PI) / 4;
                const px = Math.cos(angle) * r;
                const py = Math.sin(angle) * r;
                if (i === 0) ctx.moveTo(px, py);
                else ctx.lineTo(px, py);
            }
            ctx.closePath();
            ctx.fill();
            ctx.restore();
        }

        // Primary star watermark inside bottom-right polygon (~alpha 0.34)
        drawStarWatermark(1610, 2210, 72, 18, 0.34);
        // Stacked secondary smaller star watermark overlapping slightly (~alpha 0.26)
        drawStarWatermark(1495, 2120, 46, 12, 0.26);

        return canvas;
    }

    const api = {
        REF_WIDTH,
        REF_HEIGHT,
        DEFAULT_COORDS,
        DEFAULT_PARAMS,
        parseCoordinates,
        mapAndSortPolygon,
        sortVerticesCCW,
        verticesToCoordStrings,
        getPolygonBoundingBox,
        buildPolygonMask,
        SelectiveWatermarkProcessor,
        createSyntheticTestImage
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    } else {
        global.SelectiveBlender = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
