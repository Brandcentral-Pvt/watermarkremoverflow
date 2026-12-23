/**
 * ClearFrame ZoomCanvas Controller
 * Handles Split Before/After, Alpha Mask Overlay, 4x Diff Heatmap, Side-by-Side Loupe,
 * smooth wheel zoom, pan, and interactive detection box selection.
 */
(function (global) {
    'use strict';

    class ZoomCanvas {
        constructor(canvasEl, viewportEl, onSelectDetection) {
            this.canvas = canvasEl;
            this.viewport = viewportEl;
            this.ctx = canvasEl.getContext('2d');
            this.onSelectDetection = onSelectDetection;

            this.srcCanvas = null;
            this.cleanedCanvas = document.createElement('canvas');
            this.diffCanvas = document.createElement('canvas');
            this.maskCanvas = document.createElement('canvas');
            this.maskBbox = null;

            this.detections = [];
            this.selectedId = null;
            this.priorityZone = null;

            this.viewMode = 'split'; // 'split' | 'mask' | 'diff' | 'loupe'
            this.zoom = 1;
            this.panX = 0;
            this.panY = 0;
            this.splitRatio = 0.5;

            this.dragMode = null;
            this.dragStartX = 0;
            this.dragStartY = 0;
            this.panStartX = 0;
            this.panStartY = 0;

            this.onZoomChange = null;
            this.onPixelHover = null;
            this._bindEvents();
            this.resize();
        }

        resize() {
            const rect = this.viewport.getBoundingClientRect();
            const dpr = window.devicePixelRatio || 1;
            this.canvas.width = Math.max(1, Math.floor(rect.width * dpr));
            this.canvas.height = Math.max(1, Math.floor(rect.height * dpr));
            this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            this.render();
        }

        setData(srcCanvas, srcImageData, cleanedImageData, alphaStackMask, detections, regionSpec) {
            this.srcCanvas = srcCanvas;
            this.detections = detections || [];
            this.regionSpec = regionSpec || null;
            this.priorityZone = regionSpec ? regionSpec.bbox : null;

            const w = srcImageData.width;
            const h = srcImageData.height;

            this.cleanedCanvas.width = w;
            this.cleanedCanvas.height = h;
            this.cleanedCanvas.getContext('2d').putImageData(cleanedImageData, 0, 0);

            // 4x Diff Heatmap
            this.diffCanvas.width = w;
            this.diffCanvas.height = h;
            const dCtx = this.diffCanvas.getContext('2d');
            const dImg = dCtx.createImageData(w, h);
            const sData = srcImageData.data;
            const cData = cleanedImageData.data;
            const out = dImg.data;
            for (let i = 0; i < sData.length; i += 4) {
                out[i] = Math.min(255, Math.abs(sData[i] - cData[i]) * 4);
                out[i + 1] = Math.min(255, Math.abs(sData[i + 1] - cData[i + 1]) * 4);
                out[i + 2] = Math.min(255, Math.abs(sData[i + 2] - cData[i + 2]) * 4);
                out[i + 3] = 255;
            }
            dCtx.putImageData(dImg, 0, 0);

            // Active Alpha Mask Overlay
            if (alphaStackMask && alphaStackMask.width > 0 && alphaStackMask.height > 0) {
                this.maskBbox = alphaStackMask;
                this.maskCanvas.width = alphaStackMask.width;
                this.maskCanvas.height = alphaStackMask.height;
                const mCtx = this.maskCanvas.getContext('2d');
                const mImg = mCtx.createImageData(alphaStackMask.width, alphaStackMask.height);
                const mData = mImg.data;
                const buf = alphaStackMask.data;
                for (let i = 0; i < buf.length; i++) {
                    if (buf[i] > 0.005) {
                        const idx4 = i * 4;
                        mData[idx4] = 57;
                        mData[idx4 + 1] = 255;
                        mData[idx4 + 2] = 20;
                        mData[idx4 + 3] = Math.min(210, Math.round(buf[i] * 320));
                    }
                }
                mCtx.putImageData(mImg, 0, 0);
            } else {
                this.maskBbox = null;
            }

            this.render();
        }

        setRestoredImageData(srcImageData, cleanedImageData, alphaStackMask, detections) {
            if (!this.srcCanvas) return;
            this.setData(this.srcCanvas, srcImageData, cleanedImageData, alphaStackMask, detections, this.regionSpec);
        }

        fit() {
            if (!this.srcCanvas) return;
            const rect = this.viewport.getBoundingClientRect();
            const pad = 28;
            const sx = (rect.width - pad * 2) / this.srcCanvas.width;
            const sy = (rect.height - pad * 2) / this.srcCanvas.height;
            this.zoom = Math.max(0.05, Math.min(8, Math.min(sx, sy)));
            this.panX = (rect.width - this.srcCanvas.width * this.zoom) / 2;
            this.panY = (rect.height - this.srcCanvas.height * this.zoom) / 2;
            if (this.onZoomChange) this.onZoomChange(this.zoom);
            this.render();
        }

        focusDetection(det) {
            if (!this.srcCanvas) return;
            const target = det || this.detections[0] || this.priorityZone;
            if (!target) {
                this.fit();
                return;
            }
            const rect = this.viewport.getBoundingClientRect();
            const pad = 90;
            const tw = target.w || (target.maxX - target.minX) || 160;
            const th = target.h || (target.maxY - target.minY) || 160;
            const cx = (target.x !== undefined ? target.x + tw * 0.5 : (target.minX + target.maxX) * 0.5);
            const cy = (target.y !== undefined ? target.y + th * 0.5 : (target.minY + target.maxY) * 0.5);

            const sx = (rect.width - pad * 2) / (tw * 1.8);
            const sy = (rect.height - pad * 2) / (th * 1.8);
            this.zoom = Math.max(0.25, Math.min(6, Math.min(sx, sy)));
            this.panX = rect.width / 2 - cx * this.zoom;
            this.panY = rect.height / 2 - cy * this.zoom;
            if (this.onZoomChange) this.onZoomChange(this.zoom);
            this.render();
        }

        setZoomCentered(nextZoom) {
            const rect = this.viewport.getBoundingClientRect();
            const cx = rect.width / 2;
            const cy = rect.height / 2;
            const ix = (cx - this.panX) / this.zoom;
            const iy = (cy - this.panY) / this.zoom;
            this.zoom = Math.max(0.05, Math.min(12, nextZoom));
            this.panX = cx - ix * this.zoom;
            this.panY = cy - iy * this.zoom;
            if (this.onZoomChange) this.onZoomChange(this.zoom);
            this.render();
        }

        render() {
            const rect = this.viewport.getBoundingClientRect();
            const vw = rect.width;
            const vh = rect.height;
            const ctx = this.ctx;
            ctx.clearRect(0, 0, vw, vh);

            if (!this.srcCanvas) return;

            if (this.viewMode === 'loupe') {
                this._renderLoupe(vw, vh);
                return;
            }

            ctx.save();
            ctx.imageSmoothingEnabled = this.zoom < 1.5;
            const dx = this.panX;
            const dy = this.panY;
            const dw = this.srcCanvas.width * this.zoom;
            const dh = this.srcCanvas.height * this.zoom;

            if (this.viewMode === 'split') {
                const splitX = vw * this.splitRatio;
                ctx.save();
                ctx.beginPath();
                ctx.rect(0, 0, splitX, vh);
                ctx.clip();
                ctx.drawImage(this.srcCanvas, dx, dy, dw, dh);
                ctx.restore();

                ctx.save();
                ctx.beginPath();
                ctx.rect(splitX, 0, vw - splitX, vh);
                ctx.clip();
                ctx.drawImage(this.cleanedCanvas, dx, dy, dw, dh);
                ctx.restore();

                this._drawOverlays();
                this._drawSplitBar(splitX, vh);
            } else if (this.viewMode === 'mask') {
                ctx.drawImage(this.srcCanvas, dx, dy, dw, dh);
                if (this.maskBbox) {
                    ctx.drawImage(
                        this.maskCanvas,
                        dx + this.maskBbox.minX * this.zoom,
                        dy + this.maskBbox.minY * this.zoom,
                        this.maskBbox.width * this.zoom,
                        this.maskBbox.height * this.zoom
                    );
                }
                this._drawOverlays();
            } else if (this.viewMode === 'diff') {
                ctx.drawImage(this.diffCanvas, dx, dy, dw, dh);
                this._drawOverlays();
            }

            ctx.restore();
        }

        _drawOverlays() {
            const ctx = this.ctx;
            // Active Search Region boundary overlay
            if (this.regionSpec && this.regionSpec.mode !== 'full-frame') {
                ctx.save();
                ctx.strokeStyle = 'rgba(34, 211, 238, 0.55)';
                ctx.setLineDash([6, 4]);
                ctx.lineWidth = 1.4;
                if (this.regionSpec.polygon && this.regionSpec.polygon.length >= 3) {
                    ctx.beginPath();
                    this.regionSpec.polygon.forEach((pt, idx) => {
                        const sx = this.panX + pt.x * this.zoom;
                        const sy = this.panY + pt.y * this.zoom;
                        if (idx === 0) ctx.moveTo(sx, sy);
                        else ctx.lineTo(sx, sy);
                    });
                    ctx.closePath();
                    ctx.stroke();
                } else if (this.regionSpec.bbox) {
                    const z = this.regionSpec.bbox;
                    ctx.strokeRect(
                        this.panX + z.minX * this.zoom,
                        this.panY + z.minY * this.zoom,
                        (z.maxX - z.minX) * this.zoom,
                        (z.maxY - z.minY) * this.zoom
                    );
                }
                ctx.restore();
            }

            // Detection bounding boxes
            this.detections.forEach((d, idx) => {
                const sx = this.panX + d.x * this.zoom;
                const sy = this.panY + d.y * this.zoom;
                const sw = d.w * this.zoom;
                const sh = d.h * this.zoom;
                const isSel = d.id === this.selectedId;

                ctx.save();
                ctx.strokeStyle = !d.approved ? '#64748b' : (isSel ? '#39ff14' : '#22d3ee');
                ctx.lineWidth = isSel ? 2.2 : 1.5;
                if (!d.approved) ctx.setLineDash([4, 4]);
                ctx.strokeRect(sx, sy, sw, sh);
                ctx.setLineDash([]);

                ctx.fillStyle = !d.approved ? '#94a3b8' : (isSel ? '#39ff14' : '#22d3ee');
                ctx.font = '600 11px monospace';
                const tag = `#${idx + 1}${d.isStacked ? ' [STACK]' : ''} α=${d.alphaHat.toFixed(2)}`;
                ctx.fillText(tag, sx, Math.max(12, sy - 5));
                ctx.restore();
            });
        }

        _drawSplitBar(splitX, vh) {
            const ctx = this.ctx;
            ctx.save();
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(splitX, 0);
            ctx.lineTo(splitX, vh);
            ctx.stroke();

            const cy = vh / 2;
            ctx.fillStyle = '#22d3ee';
            ctx.beginPath();
            ctx.roundRect(splitX - 11, cy - 20, 22, 40, 11);
            ctx.fill();
            ctx.fillStyle = '#0b0e14';
            ctx.font = 'bold 11px sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText('⇄', splitX, cy);

            ctx.font = '600 11px sans-serif';
            ctx.textAlign = 'left';
            ctx.fillStyle = 'rgba(11, 14, 20, 0.78)';
            ctx.fillRect(12, 12, 64, 22);
            ctx.fillRect(splitX + 12, 12, 58, 22);
            ctx.fillStyle = '#e6ecf5';
            ctx.fillText('BEFORE', 20, 23);
            ctx.fillText('AFTER', splitX + 21, 23);
            ctx.restore();
        }

        _renderLoupe(vw, vh) {
            const ctx = this.ctx;
            const target = this.detections.find(d => d.id === this.selectedId) || this.detections[0];
            let sx = 0, sy = 0, sw = this.srcCanvas.width, sh = this.srcCanvas.height;

            if (target) {
                const pad = 40;
                sx = Math.max(0, Math.floor(target.x - pad));
                sy = Math.max(0, Math.floor(target.y - pad));
                sw = Math.min(this.srcCanvas.width - sx, Math.ceil(target.w + pad * 2));
                sh = Math.min(this.srcCanvas.height - sy, Math.ceil(target.h + pad * 2));
            } else if (this.priorityZone) {
                const z = this.priorityZone;
                sx = z.minX;
                sy = z.minY;
                sw = z.maxX - z.minX;
                sh = z.maxY - z.minY;
            }

            const halfW = (vw - 24) / 2;
            const availH = vh - 48;
            const scale = Math.min(halfW / sw, availH / sh);
            const dw = sw * scale;
            const dh = sh * scale;
            const dy = (vh - dh) / 2 + 10;
            const leftX = (halfW - dw) / 2 + 8;
            const rightX = halfW + 16 + (halfW - dw) / 2;

            ctx.save();
            ctx.imageSmoothingEnabled = scale < 1.5;
            ctx.drawImage(this.srcCanvas, sx, sy, sw, sh, leftX, dy, dw, dh);
            ctx.drawImage(this.cleanedCanvas, sx, sy, sw, sh, rightX, dy, dw, dh);

            ctx.strokeStyle = '#252f42';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(vw / 2, 0);
            ctx.lineTo(vw / 2, vh);
            ctx.stroke();

            ctx.fillStyle = '#8f9bb3';
            ctx.font = '600 12px sans-serif';
            ctx.fillText('ORIGINAL', leftX, dy - 10);
            ctx.fillStyle = '#22d3ee';
            ctx.fillText('CLEANED (CHANGED-PIXEL ONLY)', rightX, dy - 10);
            ctx.restore();
        }

        _bindEvents() {
            window.addEventListener('resize', () => this.resize());

            this.canvas.addEventListener('mousedown', (e) => {
                if (!this.srcCanvas || this.viewMode === 'loupe') return;
                const rect = this.canvas.getBoundingClientRect();
                const mx = e.clientX - rect.left;
                const my = e.clientY - rect.top;

                if (this.viewMode === 'split') {
                    const splitX = rect.width * this.splitRatio;
                    if (Math.abs(mx - splitX) <= 14) {
                        this.dragMode = 'split';
                        this.canvas.classList.add('dragging');
                        return;
                    }
                }

                // Check click on a detection box
                const ix = (mx - this.panX) / this.zoom;
                const iy = (my - this.panY) / this.zoom;
                for (let i = this.detections.length - 1; i >= 0; i--) {
                    const d = this.detections[i];
                    if (ix >= d.x && ix <= d.x + d.w && iy >= d.y && iy <= d.y + d.h) {
                        this.selectedId = d.id;
                        if (this.onSelectDetection) this.onSelectDetection(d.id);
                        this.render();
                        break;
                    }
                }

                this.dragMode = 'pan';
                this.dragStartX = mx;
                this.dragStartY = my;
                this.panStartX = this.panX;
                this.panStartY = this.panY;
                this.canvas.classList.add('dragging');
            });

            window.addEventListener('mousemove', (e) => {
                if (!this.dragMode) return;
                const rect = this.canvas.getBoundingClientRect();
                const mx = e.clientX - rect.left;
                const my = e.clientY - rect.top;

                if (this.dragMode === 'split') {
                    this.splitRatio = Math.max(0.02, Math.min(0.98, mx / rect.width));
                    this.render();
                } else if (this.dragMode === 'pan') {
                    this.panX = this.panStartX + (mx - this.dragStartX);
                    this.panY = this.panStartY + (my - this.dragStartY);
                    this.render();
                }
            });

            this.canvas.addEventListener('mousemove', (e) => {
                if (!this.srcCanvas || !this.onPixelHover || this.viewMode === 'loupe') return;
                const rect = this.canvas.getBoundingClientRect();
                const mx = e.clientX - rect.left;
                const my = e.clientY - rect.top;
                const ix = Math.floor((mx - this.panX) / this.zoom);
                const iy = Math.floor((my - this.panY) / this.zoom);
                if (ix >= 0 && ix < this.srcCanvas.width && iy >= 0 && iy < this.srcCanvas.height) {
                    this.onPixelHover(ix, iy);
                }
            });

            window.addEventListener('mouseup', () => {
                this.dragMode = null;
                this.canvas.classList.remove('dragging');
            });

            this.canvas.addEventListener('wheel', (e) => {
                if (!this.srcCanvas || this.viewMode === 'loupe') return;
                e.preventDefault();
                const rect = this.canvas.getBoundingClientRect();
                const mx = e.clientX - rect.left;
                const my = e.clientY - rect.top;
                const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
                const nextZoom = Math.max(0.05, Math.min(12, this.zoom * factor));

                const ix = (mx - this.panX) / this.zoom;
                const iy = (my - this.panY) / this.zoom;
                this.zoom = nextZoom;
                this.panX = mx - ix * this.zoom;
                this.panY = my - iy * this.zoom;
                if (this.onZoomChange) this.onZoomChange(this.zoom);
                this.render();
            }, { passive: false });
        }
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { ZoomCanvas };
    } else {
        global.ClearFrameZoomCanvas = ZoomCanvas;
    }
})(typeof window !== 'undefined' ? window : globalThis);
