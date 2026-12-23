/**
 * Strict Region-Containment Candidate Scanner
 * Supports 'corner-polygon' (Default), 'quadrant-4', and 'full-frame' modes
 * with hard coordinate clipping in both 0.25x Pyramid Scan and 180x180 Local Rescan.
 */
(function (global) {
    'use strict';

    const REF_W = 1792;
    const REF_H = 2400;

    // Exact 5-point corner polygon normalized from 1792 x 2400
    const DEFAULT_CORNER_POLYGON = [
        [1365 / 1792, 1956 / 2400],
        [1331 / 1792, 1985 / 2400],
        [1337 / 1792, 2383 / 2400],
        [1764 / 1792, 1965 / 2400],
        [1775 / 1792, 2369 / 2400]
    ];

    function buildSortedCornerPolygon(imgW, imgH) {
        const pts = DEFAULT_CORNER_POLYGON.map(([u, v]) => ({
            x: Math.max(0, Math.min(imgW - 1, Math.round(u * imgW))),
            y: Math.max(0, Math.min(imgH - 1, Math.round(v * imgH)))
        }));
        let cx = 0, cy = 0;
        for (let i = 0; i < pts.length; i++) {
            cx += pts[i].x;
            cy += pts[i].y;
        }
        cx /= pts.length;
        cy /= pts.length;

        return pts
            .map(p => ({ x: p.x, y: p.y, a: Math.atan2(p.y - cy, p.x - cx) }))
            .sort((p1, p2) => p1.a - p2.a)
            .map(({ x, y }) => ({ x, y }));
    }

    function pointInPolygon(px, py, poly) {
        let inside = false;
        for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
            const xi = poly[i].x, yi = poly[i].y;
            const xj = poly[j].x, yj = poly[j].y;
            const intersect = ((yi > py) !== (yj > py)) &&
                (px < ((xj - xi) * (py - yi)) / ((yj - yi) || 1e-9) + xi);
            if (intersect) inside = !inside;
        }
        return inside;
    }

    /**
     * Build active search region specification for 'corner-polygon' | 'quadrant-4' | 'full-frame'.
     */
    function getRegionSpec(regionMode, imgW, imgH) {
        const mode = regionMode || 'corner-polygon';
        if (mode === 'full-frame') {
            return {
                mode,
                bbox: { minX: 0, minY: 0, maxX: imgW - 1, maxY: imgH - 1 },
                polygon: null
            };
        }
        if (mode === 'quadrant-4') {
            return {
                mode,
                bbox: {
                    minX: Math.floor(imgW / 2),
                    minY: Math.floor(imgH / 2),
                    maxX: imgW - 1,
                    maxY: imgH - 1
                },
                polygon: null
            };
        }

        // Default: 'corner-polygon'
        const polygon = buildSortedCornerPolygon(imgW, imgH);
        let minX = imgW - 1, minY = imgH - 1, maxX = 0, maxY = 0;
        for (let i = 0; i < polygon.length; i++) {
            if (polygon[i].x < minX) minX = polygon[i].x;
            if (polygon[i].y < minY) minY = polygon[i].y;
            if (polygon[i].x > maxX) maxX = polygon[i].x;
            if (polygon[i].y > maxY) maxY = polygon[i].y;
        }
        return {
            mode: 'corner-polygon',
            bbox: { minX, minY, maxX, maxY },
            polygon
        };
    }

    /**
     * Hard geometric containment check for candidate center (cx, cy).
     */
    function isCenterInsideRegion(cx, cy, regionSpec) {
        if (!regionSpec) return true;
        const b = regionSpec.bbox;
        if (cx < b.minX || cx > b.maxX || cy < b.minY || cy > b.maxY) {
            return false;
        }
        if (regionSpec.polygon) {
            return pointInPolygon(cx, cy, regionSpec.polygon);
        }
        return true;
    }

    function computeLuminance(rgba, w, h) {
        const lum = new Float32Array(w * h);
        for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
            lum[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
        }
        return lum;
    }

    function downsample4x(lum, w, h) {
        const pw = Math.max(1, Math.floor(w * 0.25));
        const ph = Math.max(1, Math.floor(h * 0.25));
        const out = new Float32Array(pw * ph);

        for (let py = 0; py < ph; py++) {
            const sy0 = py * 4;
            const syMax = Math.min(h, sy0 + 4);
            for (let px = 0; px < pw; px++) {
                const sx0 = px * 4;
                const sxMax = Math.min(w, sx0 + 4);
                let sum = 0;
                let cnt = 0;
                for (let y = sy0; y < syMax; y++) {
                    const row = y * w;
                    for (let x = sx0; x < sxMax; x++) {
                        sum += lum[row + x];
                        cnt++;
                    }
                }
                out[py * pw + px] = sum / cnt;
            }
        }
        return { lum: out, w: pw, h: ph };
    }

    function scoreContourWeber(lum, w, h, topX, topY, contour, scaleFactor = 1.0) {
        let sum = 0;
        let valid = 0;
        const step = 1.5 * scaleFactor;

        for (let i = 0; i < contour.length; i++) {
            const pt = contour[i];
            const cx = topX + pt.x * scaleFactor;
            const cy = topY + pt.y * scaleFactor;

            const ix = Math.round(cx + pt.nx * step);
            const iy = Math.round(cy + pt.ny * step);
            const ox = Math.round(cx - pt.nx * step);
            const oy = Math.round(cy - pt.ny * step);

            if (ix < 0 || ix >= w || iy < 0 || iy >= h || ox < 0 || oy >= h || oy < 0) {
                continue;
            }

            const lIn = lum[iy * w + ix];
            const lOut = lum[oy * w + ox];
            let diff = lIn - lOut;
            if (diff > 35) diff = 35;
            else if (diff < -35) diff = -35;

            sum += diff / 35;
            valid++;
        }

        return valid >= 12 ? sum / valid : -1;
    }

    function applyNMS(candidates, dMin, maxKeep) {
        candidates.sort((a, b) => b.score - a.score);
        const kept = [];
        const dMinSq = dMin * dMin;

        for (let i = 0; i < candidates.length; i++) {
            const c = candidates[i];
            let suppressed = false;
            for (let j = 0; j < kept.length; j++) {
                const k = kept[j];
                const dx = (c.x + c.w * 0.5) - (k.x + k.w * 0.5);
                const dy = (c.y + c.h * 0.5) - (k.y + k.h * 0.5);
                if (dx * dx + dy * dy < dMinSq) {
                    suppressed = true;
                    break;
                }
            }
            if (!suppressed) {
                kept.push(c);
                if (kept.length >= maxKeep) break;
            }
        }
        return kept;
    }

    /**
     * Scan strictly within the selected regionSpec ('corner-polygon' | 'quadrant-4' | 'full-frame').
     */
    function scanCandidates(rgba, imgW, imgH, profile, variants, regionMode = 'corner-polygon') {
        const lumFull = computeLuminance(rgba, imgW, imgH);
        const pyr = downsample4x(lumFull, imgW, imgH);
        const regionSpec = getRegionSpec(regionMode, imgW, imgH);
        const b = regionSpec.bbox;

        const scanVariants = variants.filter(v =>
            v.angle === 0 || Math.abs(v.angle) === 15
        );

        const rawPeaks = [];

        for (let vi = 0; vi < scanVariants.length; vi++) {
            const v = scanVariants[vi];
            const vwPyr = Math.max(4, Math.round(v.w * 0.25));
            const vhPyr = Math.max(4, Math.round(v.h * 0.25));

            // Hard clip Tier-1 pyramid search loop bounds to selected region bbox
            const minPx = Math.max(0, Math.floor((b.minX - v.w * 0.5) * 0.25));
            const minPy = Math.max(0, Math.floor((b.minY - v.h * 0.5) * 0.25));
            const maxPx = Math.min(pyr.w - vwPyr, Math.ceil((b.maxX - v.w * 0.5) * 0.25));
            const maxPy = Math.min(pyr.h - vhPyr, Math.ceil((b.maxY - v.h * 0.5) * 0.25));

            const pyrContour = [];
            const strideC = Math.max(1, Math.floor(v.contour.length / 48));
            for (let ci = 0; ci < v.contour.length; ci += strideC) {
                pyrContour.push(v.contour[ci]);
            }

            const localCandidates = [];
            for (let py = minPy; py <= maxPy; py++) {
                for (let px = minPx; px <= maxPx; px++) {
                    const fullX = px * 4;
                    const fullY = py * 4;
                    const cx = fullX + v.w * 0.5;
                    const cy = fullY + v.h * 0.5;

                    // Hard polygon/quadrant containment check
                    if (!isCenterInsideRegion(cx, cy, regionSpec)) continue;

                    const s = scoreContourWeber(pyr.lum, pyr.w, pyr.h, px, py, pyrContour, 0.25);
                    if (s <= 0.04) continue;

                    localCandidates.push({
                        x: fullX,
                        y: fullY,
                        w: v.w,
                        h: v.h,
                        angle: v.angle,
                        sigma: v.sigma,
                        variant: v,
                        score: s,
                        inPriorityZone: regionSpec.mode !== 'full-frame'
                    });
                }
            }

            if (localCandidates.length > 0) {
                const topV = applyNMS(localCandidates, Math.max(4, v.w * 0.25), 10);
                for (let k = 0; k < topV.length; k++) {
                    rawPeaks.push(topV[k]);
                }
            }
        }

        const baseW = Math.round((profile.boxW * imgW) / profile.width);
        const top24 = applyNMS(rawPeaks, Math.max(8, baseW * 0.25), 24);

        // Inject native anchor only if its center is inside the active region
        const nativeX = Math.round((profile.boxX * imgW) / profile.width);
        const nativeY = Math.round((profile.boxY * imgH) / profile.height);
        const nativeVar = variants.find(v => Math.abs(v.sx - 1.0) < 0.02 && Math.abs(v.sy - 1.0) < 0.02 && v.angle === 0) || variants[0];
        if (nativeVar) {
            const nx = Math.max(0, Math.min(imgW - nativeVar.w, nativeX));
            const ny = Math.max(0, Math.min(imgH - nativeVar.h, nativeY));
            if (isCenterInsideRegion(nx + nativeVar.w * 0.5, ny + nativeVar.h * 0.5, regionSpec)) {
                top24.unshift({
                    x: nx,
                    y: ny,
                    w: nativeVar.w,
                    h: nativeVar.h,
                    angle: nativeVar.angle,
                    sigma: nativeVar.sigma,
                    variant: nativeVar,
                    score: 0.99,
                    inPriorityZone: true,
                    isNativeAnchor: true
                });
            }
        }

        return { candidates: top24, lumFull, regionSpec };
    }

    /**
     * Fix 2: Full-Polygon Peel-and-Rescan (Tier 3).
     * Scans:
     *   1) Entire active region bbox (minX..maxX, minY..maxY) at stride = 2 px (d_min = 4.0 px)
     *   2) Dense 160x160 micro-offset zone around (centerX, centerY) at stride = 1 px (d_min = 3.0 px)
     */
    function scanLocalNeighborhood(lumFull, imgW, imgH, centerX, centerY, variants, regionSpec) {
        const b = regionSpec ? regionSpec.bbox : { minX: 0, minY: 0, maxX: imgW - 1, maxY: imgH - 1 };
        const halfMicro = 80; // 160 x 160 micro-offset zone
        const microMinX = Math.max(b.minX, Math.floor(centerX - halfMicro));
        const microMinY = Math.max(b.minY, Math.floor(centerY - halfMicro));
        const microMaxX = Math.min(b.maxX, Math.ceil(centerX + halfMicro));
        const microMaxY = Math.min(b.maxY, Math.ceil(centerY + halfMicro));

        const localVariants = variants.filter(v => v.angle === 0 || Math.abs(v.angle) === 7.5);
        const peaks = [];

        for (let vi = 0; vi < localVariants.length; vi++) {
            const v = localVariants[vi];
            const subC = [];
            const step = Math.max(1, Math.floor(v.contour.length / 40));
            for (let ci = 0; ci < v.contour.length; ci += step) {
                subC.push(v.contour[ci]);
            }

            // 1. Full active region scan at stride = 2 px
            const fullMinX = Math.max(0, Math.floor(b.minX - v.w * 0.5));
            const fullMinY = Math.max(0, Math.floor(b.minY - v.h * 0.5));
            const fullMaxX = Math.min(imgW - v.w, Math.ceil(b.maxX - v.w * 0.5));
            const fullMaxY = Math.min(imgH - v.h, Math.ceil(b.maxY - v.h * 0.5));

            const vPeaksFull = [];
            for (let y = fullMinY; y <= fullMaxY; y += 2) {
                for (let x = fullMinX; x <= fullMaxX; x += 2) {
                    if (regionSpec && !isCenterInsideRegion(x + v.w * 0.5, y + v.h * 0.5, regionSpec)) {
                        continue;
                    }
                    const s = scoreContourWeber(lumFull, imgW, imgH, x, y, subC, 1.0);
                    if (s > 0.06) {
                        vPeaksFull.push({
                            x, y, w: v.w, h: v.h,
                            angle: v.angle, sigma: v.sigma,
                            variant: v, score: s
                        });
                    }
                }
            }
            if (vPeaksFull.length > 0) {
                const kept = applyNMS(vPeaksFull, 4.0, 8);
                for (let k = 0; k < kept.length; k++) peaks.push(kept[k]);
            }

            // 2. Dense 160x160 micro-offset zone at stride = 1 px
            const mMinX = Math.max(0, Math.floor(microMinX - v.w * 0.5));
            const mMinY = Math.max(0, Math.floor(microMinY - v.h * 0.5));
            const mMaxX = Math.min(imgW - v.w, Math.ceil(microMaxX - v.w * 0.5));
            const mMaxY = Math.min(imgH - v.h, Math.ceil(microMaxY - v.h * 0.5));

            const vPeaksMicro = [];
            for (let y = mMinY; y <= mMaxY; y++) {
                for (let x = mMinX; x <= mMaxX; x++) {
                    if (regionSpec && !isCenterInsideRegion(x + v.w * 0.5, y + v.h * 0.5, regionSpec)) {
                        continue;
                    }
                    const s = scoreContourWeber(lumFull, imgW, imgH, x, y, subC, 1.0);
                    if (s > 0.06) {
                        vPeaksMicro.push({
                            x, y, w: v.w, h: v.h,
                            angle: v.angle, sigma: v.sigma,
                            variant: v, score: s
                        });
                    }
                }
            }
            if (vPeaksMicro.length > 0) {
                const kept = applyNMS(vPeaksMicro, 3.0, 6);
                for (let k = 0; k < kept.length; k++) peaks.push(kept[k]);
            }
        }

        return applyNMS(peaks, 4.0, 16);
    }

    const api = {
        DEFAULT_CORNER_POLYGON,
        getRegionSpec,
        isCenterInsideRegion,
        computeLuminance,
        scanCandidates,
        scanLocalNeighborhood
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    } else {
        global.ClearFrameScanner = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
