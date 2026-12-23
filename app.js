/**
 * Interactive Manual Watermark Region Testing Studio (UI & Canvas Controller)
 * Pure vanilla ES6+ — works directly via file:// with zero dependencies.
 */
(function () {
    'use strict';

    const SB = window.SelectiveBlender;

    const state = {
        processor: new SB.SelectiveWatermarkProcessor(),
        queue: [],          // { id, name, width, height, srcCanvas, srcImageData }
        activeIndex: -1,
        rawCoords: SB.parseCoordinates(SB.DEFAULT_COORDS),
        autoScale: true,
        vertices: [],       // Sorted image-space vertices [{x, y}, ...]
        params: Object.assign({}, SB.DEFAULT_PARAMS),
        result: null,       // Latest processor.process() output
        offCleaned: document.createElement('canvas'),
        offMask: document.createElement('canvas'),
        offDiff: document.createElement('canvas'),

        // Viewport & interaction
        viewMode: 'split',  // 'split' | 'mask' | 'diff' | 'loupe'
        zoom: 1,
        panX: 0,
        panY: 0,
        splitRatio: 0.5,    // 0..1 across viewport width
        dragTarget: null,   // null | 'pan' | 'split' | { type: 'vertex', index: number }
        dragStartX: 0,
        dragStartY: 0,
        panStartX: 0,
        panStartY: 0,
        rafPending: false
    };

    // DOM Elements
    const el = {
        imageDimsBadge: document.getElementById('imageDimsBadge'),
        loadSyntheticBtn: document.getElementById('loadSyntheticBtn'),
        dropZone: document.getElementById('dropZone'),
        fileInput: document.getElementById('fileInput'),
        browseBtn: document.getElementById('browseBtn'),
        imageQueue: document.getElementById('imageQueue'),
        autoScaleToggle: document.getElementById('autoScaleToggle'),
        polyCoordsInput: document.getElementById('polyCoordsInput'),
        applyPolyBtn: document.getElementById('applyPolyBtn'),
        resetPolyBtn: document.getElementById('resetPolyBtn'),
        polyError: document.getElementById('polyError'),
        resetParamsBtn: document.getElementById('resetParamsBtn'),

        sliderAlphaMin: document.getElementById('sliderAlphaMin'),
        sliderAlphaMax: document.getElementById('sliderAlphaMax'),
        sliderBgRadius: document.getElementById('sliderBgRadius'),
        sliderChromaMin: document.getElementById('sliderChromaMin'),
        sliderFeather: document.getElementById('sliderFeather'),
        sliderStrength: document.getElementById('sliderStrength'),

        valAlphaMin: document.getElementById('valAlphaMin'),
        valAlphaMax: document.getElementById('valAlphaMax'),
        valBgRadius: document.getElementById('valBgRadius'),
        valChromaMin: document.getElementById('valChromaMin'),
        valFeather: document.getElementById('valFeather'),
        valStrength: document.getElementById('valStrength'),

        canvasViewport: document.getElementById('canvasViewport'),
        canvas: document.getElementById('diagnosticCanvas'),
        emptyState: document.getElementById('emptyState'),
        zoomOutBtn: document.getElementById('zoomOutBtn'),
        zoomInBtn: document.getElementById('zoomInBtn'),
        zoomFitBtn: document.getElementById('zoomFitBtn'),
        zoom100Btn: document.getElementById('zoom100Btn'),
        focusPolyBtn: document.getElementById('focusPolyBtn'),
        zoomReadout: document.getElementById('zoomReadout'),

        telPolyArea: document.getElementById('telPolyArea'),
        telWmBlended: document.getElementById('telWmBlended'),
        telCleanUntouched: document.getElementById('telCleanUntouched'),
        telMeanAlpha: document.getElementById('telMeanAlpha'),
        telProcTime: document.getElementById('telProcTime'),

        downloadPngBtn: document.getElementById('downloadPngBtn'),
        downloadJpgBtn: document.getElementById('downloadJpgBtn'),
        batchFolderInput: document.getElementById('batchFolderInput'),
        batchFolderBtn: document.getElementById('batchFolderBtn'),
        batchStatus: document.getElementById('batchStatus'),
        modeBtns: Array.from(document.querySelectorAll('.mode-btn'))
    };

    const ctx = el.canvas.getContext('2d');

    function init() {
        syncCoordTextarea(SB.DEFAULT_COORDS);
        bindEvents();
        resizeCanvas();
        // Auto-load synthetic 2K test image so studio is immediately ready
        loadSyntheticTestImage();
    }

    function syncCoordTextarea(coordStrings) {
        el.polyCoordsInput.value = JSON.stringify(coordStrings);
    }

    function getActiveImage() {
        if (state.activeIndex < 0 || state.activeIndex >= state.queue.length) return null;
        return state.queue[state.activeIndex];
    }

    function loadSyntheticTestImage() {
        const srcCanvas = SB.createSyntheticTestImage();
        const srcCtx = srcCanvas.getContext('2d');
        const srcImageData = srcCtx.getImageData(0, 0, srcCanvas.width, srcCanvas.height);
        addOrReplaceImage({
            id: `synthetic-${Date.now()}`,
            name: 'synthetic_2k_test.png',
            width: srcCanvas.width,
            height: srcCanvas.height,
            srcCanvas,
            srcImageData
        });
    }

    function addOrReplaceImage(item) {
        state.queue.push(item);
        state.activeIndex = state.queue.length - 1;
        renderQueue();
        activateCurrentImage();
    }

    function renderQueue() {
        if (state.queue.length <= 1) {
            el.imageQueue.hidden = true;
            return;
        }
        el.imageQueue.hidden = false;
        el.imageQueue.innerHTML = '';
        state.queue.forEach((item, idx) => {
            const row = document.createElement('div');
            row.className = 'queue-item' + (idx === state.activeIndex ? ' active' : '');
            row.textContent = `${item.name} (${item.width}×${item.height})`;
            row.addEventListener('click', () => {
                state.activeIndex = idx;
                renderQueue();
                activateCurrentImage();
            });
            el.imageQueue.appendChild(row);
        });
    }

    function activateCurrentImage() {
        const img = getActiveImage();
        if (!img) return;
        el.emptyState.style.display = 'none';
        el.imageDimsBadge.textContent = `${img.width} × ${img.height}`;
        el.downloadPngBtn.disabled = false;
        el.downloadJpgBtn.disabled = false;

        state.vertices = SB.mapAndSortPolygon(state.rawCoords, img.width, img.height, state.autoScale);
        runProcessing();
        fitToViewport();
    }

    function scheduleProcessing() {
        if (state.rafPending) return;
        state.rafPending = true;
        requestAnimationFrame(() => {
            state.rafPending = false;
            runProcessing();
        });
    }

    function runProcessing() {
        const img = getActiveImage();
        if (!img) return;

        const res = state.processor.process(img.srcImageData, state.vertices, state.params, img.id);
        state.result = res;

        // Update offscreen cleaned canvas
        state.offCleaned.width = img.width;
        state.offCleaned.height = img.height;
        state.offCleaned.getContext('2d').putImageData(res.cleanedImageData, 0, 0);

        // Update offscreen mask canvas (ROI sized)
        const { bbox, wmMask } = res;
        if (bbox.width > 0 && bbox.height > 0) {
            state.offMask.width = bbox.width;
            state.offMask.height = bbox.height;
            const mCtx = state.offMask.getContext('2d');
            const mImg = mCtx.createImageData(bbox.width, bbox.height);
            const mData = mImg.data;
            for (let i = 0; i < wmMask.length; i++) {
                if (wmMask[i] === 1) {
                    const idx4 = i * 4;
                    mData[idx4] = 57;
                    mData[idx4 + 1] = 255;
                    mData[idx4 + 2] = 20;
                    mData[idx4 + 3] = 145;
                }
            }
            mCtx.putImageData(mImg, 0, 0);
        }

        // Update offscreen 4x Diff Heatmap canvas
        state.offDiff.width = img.width;
        state.offDiff.height = img.height;
        const dCtx = state.offDiff.getContext('2d');
        const dImg = dCtx.createImageData(img.width, img.height);
        const src = img.srcImageData.data;
        const cln = res.cleanedImageData.data;
        const dst = dImg.data;
        for (let i = 0; i < src.length; i += 4) {
            dst[i] = Math.min(255, Math.abs(src[i] - cln[i]) * 4);
            dst[i + 1] = Math.min(255, Math.abs(src[i + 1] - cln[i + 1]) * 4);
            dst[i + 2] = Math.min(255, Math.abs(src[i + 2] - cln[i + 2]) * 4);
            dst[i + 3] = 255;
        }
        dCtx.putImageData(dImg, 0, 0);

        updateTelemetry(res.telemetry);
        renderCanvas();
    }

    function updateTelemetry(t) {
        el.telPolyArea.textContent = `${t.polygonArea.toLocaleString()} px`;
        el.telWmBlended.textContent = `${t.watermarkPixels.toLocaleString()} px (${t.watermarkPercent.toFixed(2)}%)`;
        el.telCleanUntouched.textContent = `${t.untouchedPolygonPixels.toLocaleString()} px (${t.untouchedPercent.toFixed(2)}%)`;
        el.telMeanAlpha.textContent = t.watermarkPixels > 0 ? t.meanAlpha.toFixed(3) : '0.000';
        el.telProcTime.textContent = `${t.processingMs.toFixed(2)} ms`;
    }

    /* ---------------- Viewport & Rendering ---------------- */

    function resizeCanvas() {
        const rect = el.canvasViewport.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        el.canvas.width = Math.max(1, Math.floor(rect.width * dpr));
        el.canvas.height = Math.max(1, Math.floor(rect.height * dpr));
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        renderCanvas();
    }

    function fitToViewport() {
        const img = getActiveImage();
        if (!img) return;
        const rect = el.canvasViewport.getBoundingClientRect();
        const pad = 28;
        const scaleX = (rect.width - pad * 2) / img.width;
        const scaleY = (rect.height - pad * 2) / img.height;
        state.zoom = Math.max(0.05, Math.min(8, Math.min(scaleX, scaleY)));
        state.panX = (rect.width - img.width * state.zoom) / 2;
        state.panY = (rect.height - img.height * state.zoom) / 2;
        updateZoomReadout();
        renderCanvas();
    }

    function focusPolygon() {
        const img = getActiveImage();
        if (!img || !state.result) return;
        const bbox = state.result.bbox;
        if (bbox.width <= 0 || bbox.height <= 0) return;

        const rect = el.canvasViewport.getBoundingClientRect();
        const pad = 60;
        const scaleX = (rect.width - pad * 2) / bbox.width;
        const scaleY = (rect.height - pad * 2) / bbox.height;
        state.zoom = Math.max(0.1, Math.min(8, Math.min(scaleX, scaleY)));
        const cx = bbox.minX + bbox.width / 2;
        const cy = bbox.minY + bbox.height / 2;
        state.panX = rect.width / 2 - cx * state.zoom;
        state.panY = rect.height / 2 - cy * state.zoom;
        updateZoomReadout();
        renderCanvas();
    }

    function setZoomCentered(newZoom) {
        const rect = el.canvasViewport.getBoundingClientRect();
        const cx = rect.width / 2;
        const cy = rect.height / 2;
        const imgX = (cx - state.panX) / state.zoom;
        const imgY = (cy - state.panY) / state.zoom;
        state.zoom = Math.max(0.05, Math.min(12, newZoom));
        state.panX = cx - imgX * state.zoom;
        state.panY = cy - imgY * state.zoom;
        updateZoomReadout();
        renderCanvas();
    }

    function updateZoomReadout() {
        el.zoomReadout.textContent = `${Math.round(state.zoom * 100)}%`;
    }

    function renderCanvas() {
        const rect = el.canvasViewport.getBoundingClientRect();
        const vw = rect.width;
        const vh = rect.height;
        ctx.clearRect(0, 0, vw, vh);

        const img = getActiveImage();
        if (!img || !state.result) return;

        if (state.viewMode === 'loupe') {
            renderSideBySideLoupe(vw, vh, img);
            return;
        }

        ctx.save();
        ctx.imageSmoothingEnabled = state.zoom < 1.5;

        const drawX = state.panX;
        const drawY = state.panY;
        const drawW = img.width * state.zoom;
        const drawH = img.height * state.zoom;

        if (state.viewMode === 'split') {
            const splitScreenX = vw * state.splitRatio;

            // Left side: Original (Before)
            ctx.save();
            ctx.beginPath();
            ctx.rect(0, 0, splitScreenX, vh);
            ctx.clip();
            ctx.drawImage(img.srcCanvas, drawX, drawY, drawW, drawH);
            ctx.restore();

            // Right side: Cleaned (After)
            ctx.save();
            ctx.beginPath();
            ctx.rect(splitScreenX, 0, vw - splitScreenX, vh);
            ctx.clip();
            ctx.drawImage(state.offCleaned, drawX, drawY, drawW, drawH);
            ctx.restore();

            drawPolygonOverlay();
            drawSplitBar(splitScreenX, vh);
        } else if (state.viewMode === 'mask') {
            ctx.drawImage(img.srcCanvas, drawX, drawY, drawW, drawH);
            const bbox = state.result.bbox;
            if (bbox.width > 0 && bbox.height > 0) {
                ctx.drawImage(
                    state.offMask,
                    drawX + bbox.minX * state.zoom,
                    drawY + bbox.minY * state.zoom,
                    bbox.width * state.zoom,
                    bbox.height * state.zoom
                );
            }
            drawPolygonOverlay();
        } else if (state.viewMode === 'diff') {
            ctx.drawImage(state.offDiff, drawX, drawY, drawW, drawH);
            drawPolygonOverlay();
        }

        ctx.restore();
    }

    function drawPolygonOverlay() {
        const verts = state.vertices;
        if (!verts || verts.length < 3) return;

        ctx.save();
        ctx.beginPath();
        verts.forEach((v, idx) => {
            const sx = state.panX + v.x * state.zoom;
            const sy = state.panY + v.y * state.zoom;
            if (idx === 0) ctx.moveTo(sx, sy);
            else ctx.lineTo(sx, sy);
        });
        ctx.closePath();
        ctx.strokeStyle = '#22d3ee';
        ctx.lineWidth = 1.75;
        ctx.setLineDash([6, 4]);
        ctx.stroke();
        ctx.setLineDash([]);

        // Draggable vertex handles
        verts.forEach((v, idx) => {
            const sx = state.panX + v.x * state.zoom;
            const sy = state.panY + v.y * state.zoom;
            ctx.beginPath();
            ctx.arc(sx, sy, 6, 0, Math.PI * 2);
            ctx.fillStyle = '#0b0e14';
            ctx.fill();
            ctx.lineWidth = 2;
            ctx.strokeStyle = '#22d3ee';
            ctx.stroke();

            ctx.fillStyle = '#22d3ee';
            ctx.font = '10px monospace';
            ctx.fillText(`V${idx + 1}`, sx + 8, sy - 6);
        });
        ctx.restore();
    }

    function drawSplitBar(splitX, vh) {
        ctx.save();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(splitX, 0);
        ctx.lineTo(splitX, vh);
        ctx.stroke();

        // Center pill handle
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

        // Badges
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

    function renderSideBySideLoupe(vw, vh, img) {
        const bbox = state.result.bbox;
        if (bbox.width <= 0 || bbox.height <= 0) return;

        const pad = 24;
        const sx = Math.max(0, bbox.minX - pad);
        const sy = Math.max(0, bbox.minY - pad);
        const sw = Math.min(img.width - sx, bbox.width + pad * 2);
        const sh = Math.min(img.height - sy, bbox.height + pad * 2);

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

        // Left: Original
        ctx.drawImage(img.srcCanvas, sx, sy, sw, sh, leftX, dy, dw, dh);
        // Right: Cleaned
        ctx.drawImage(state.offCleaned, sx, sy, sw, sh, rightX, dy, dw, dh);

        // Divider
        ctx.strokeStyle = '#252f42';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(vw / 2, 0);
        ctx.lineTo(vw / 2, vh);
        ctx.stroke();

        // Labels
        ctx.fillStyle = '#8f9bb3';
        ctx.font = '600 12px sans-serif';
        ctx.fillText('ORIGINAL (POLYGON ROI)', leftX, dy - 10);
        ctx.fillStyle = '#22d3ee';
        ctx.fillText('CLEANED (SELECTIVE REVERSE-BLEND)', rightX, dy - 10);
        ctx.restore();
    }

    /* ---------------- Event Bindings ---------------- */

    function bindEvents() {
        window.addEventListener('resize', resizeCanvas);

        el.loadSyntheticBtn.addEventListener('click', loadSyntheticTestImage);

        // Mode switcher
        el.modeBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                el.modeBtns.forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                state.viewMode = btn.dataset.mode;
                renderCanvas();
            });
        });

        // File upload & Drag-Drop
        el.browseBtn.addEventListener('click', () => el.fileInput.click());
        el.dropZone.addEventListener('click', (e) => {
            if (e.target !== el.browseBtn) el.fileInput.click();
        });
        el.fileInput.addEventListener('change', (e) => handleFiles(e.target.files));

        el.dropZone.addEventListener('dragover', (e) => {
            e.preventDefault();
            el.dropZone.classList.add('drag-over');
        });
        el.dropZone.addEventListener('dragleave', () => {
            el.dropZone.classList.remove('drag-over');
        });
        el.dropZone.addEventListener('drop', (e) => {
            e.preventDefault();
            el.dropZone.classList.remove('drag-over');
            handleFiles(e.dataTransfer.files);
        });

        // Polygon controls
        el.autoScaleToggle.addEventListener('change', () => {
            state.autoScale = el.autoScaleToggle.checked;
            const img = getActiveImage();
            if (img) {
                state.vertices = SB.mapAndSortPolygon(state.rawCoords, img.width, img.height, state.autoScale);
                runProcessing();
            }
        });

        el.applyPolyBtn.addEventListener('click', () => {
            try {
                el.polyError.textContent = '';
                const parsed = SB.parseCoordinates(el.polyCoordsInput.value);
                state.rawCoords = parsed;
                const img = getActiveImage();
                if (img) {
                    state.vertices = SB.mapAndSortPolygon(state.rawCoords, img.width, img.height, state.autoScale);
                    runProcessing();
                }
            } catch (err) {
                el.polyError.textContent = err.message;
            }
        });

        el.resetPolyBtn.addEventListener('click', () => {
            el.polyError.textContent = '';
            state.rawCoords = SB.parseCoordinates(SB.DEFAULT_COORDS);
            syncCoordTextarea(SB.DEFAULT_COORDS);
            const img = getActiveImage();
            if (img) {
                state.vertices = SB.mapAndSortPolygon(state.rawCoords, img.width, img.height, state.autoScale);
                runProcessing();
            }
        });

        // Sliders
        bindSlider(el.sliderAlphaMin, el.valAlphaMin, 'alphaMin', v => v.toFixed(2));
        bindSlider(el.sliderAlphaMax, el.valAlphaMax, 'alphaMax', v => v.toFixed(2));
        bindSlider(el.sliderBgRadius, el.valBgRadius, 'bgRadius', v => `${Math.round(v)} px`);
        bindSlider(el.sliderChromaMin, el.valChromaMin, 'chromaMin', v => v.toFixed(2));
        bindSlider(el.sliderFeather, el.valFeather, 'featherRadius', v => `${v.toFixed(1)} px`);
        bindSlider(el.sliderStrength, el.valStrength, 'alphaStrength', v => `${v.toFixed(2)}×`);

        el.resetParamsBtn.addEventListener('click', () => {
            state.params = Object.assign({}, SB.DEFAULT_PARAMS);
            el.sliderAlphaMin.value = state.params.alphaMin;
            el.sliderAlphaMax.value = state.params.alphaMax;
            el.sliderBgRadius.value = state.params.bgRadius;
            el.sliderChromaMin.value = state.params.chromaMin;
            el.sliderFeather.value = state.params.featherRadius;
            el.sliderStrength.value = state.params.alphaStrength;

            el.valAlphaMin.textContent = state.params.alphaMin.toFixed(2);
            el.valAlphaMax.textContent = state.params.alphaMax.toFixed(2);
            el.valBgRadius.textContent = `${state.params.bgRadius} px`;
            el.valChromaMin.textContent = state.params.chromaMin.toFixed(2);
            el.valFeather.textContent = `${state.params.featherRadius.toFixed(1)} px`;
            el.valStrength.textContent = `${state.params.alphaStrength.toFixed(2)}×`;
            scheduleProcessing();
        });

        // Zoom controls
        el.zoomInBtn.addEventListener('click', () => setZoomCentered(state.zoom * 1.25));
        el.zoomOutBtn.addEventListener('click', () => setZoomCentered(state.zoom / 1.25));
        el.zoomFitBtn.addEventListener('click', fitToViewport);
        el.zoom100Btn.addEventListener('click', () => setZoomCentered(1));
        el.focusPolyBtn.addEventListener('click', focusPolygon);

        // Canvas pointer interactions (vertex drag, split bar drag, pan, wheel zoom)
        el.canvas.addEventListener('mousedown', onCanvasMouseDown);
        window.addEventListener('mousemove', onCanvasMouseMove);
        window.addEventListener('mouseup', onCanvasMouseUp);
        el.canvas.addEventListener('wheel', onCanvasWheel, { passive: false });

        // Export & Batch
        el.downloadPngBtn.addEventListener('click', () => downloadCurrent('image/png', 'png'));
        el.downloadJpgBtn.addEventListener('click', () => downloadCurrent('image/jpeg', 'jpg'));
        el.batchFolderBtn.addEventListener('click', () => el.batchFolderInput.click());
        el.batchFolderInput.addEventListener('change', (e) => runBatchProcess(e.target.files));
    }

    function bindSlider(inputEl, readoutEl, key, formatter) {
        inputEl.addEventListener('input', () => {
            const val = parseFloat(inputEl.value);
            state.params[key] = val;
            readoutEl.textContent = formatter(val);
            scheduleProcessing();
        });
    }

    function onCanvasMouseDown(e) {
        if (!getActiveImage() || state.viewMode === 'loupe') return;
        const rect = el.canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;

        // 1. Check draggable vertex handles (12px hit radius)
        for (let i = 0; i < state.vertices.length; i++) {
            const sx = state.panX + state.vertices[i].x * state.zoom;
            const sy = state.panY + state.vertices[i].y * state.zoom;
            if (Math.hypot(mx - sx, my - sy) <= 12) {
                state.dragTarget = { type: 'vertex', index: i };
                el.canvas.classList.add('dragging');
                return;
            }
        }

        // 2. Check split bar in split mode
        if (state.viewMode === 'split') {
            const splitX = rect.width * state.splitRatio;
            if (Math.abs(mx - splitX) <= 14) {
                state.dragTarget = 'split';
                el.canvas.classList.add('dragging');
                return;
            }
        }

        // 3. Pan canvas
        state.dragTarget = 'pan';
        state.dragStartX = mx;
        state.dragStartY = my;
        state.panStartX = state.panX;
        state.panStartY = state.panY;
        el.canvas.classList.add('dragging');
    }

    function onCanvasMouseMove(e) {
        if (!state.dragTarget) return;
        const rect = el.canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;

        if (state.dragTarget === 'pan') {
            state.panX = state.panStartX + (mx - state.dragStartX);
            state.panY = state.panStartY + (my - state.dragStartY);
            renderCanvas();
        } else if (state.dragTarget === 'split') {
            state.splitRatio = Math.max(0.02, Math.min(0.98, mx / rect.width));
            renderCanvas();
        } else if (state.dragTarget.type === 'vertex') {
            const img = getActiveImage();
            if (!img) return;
            const ix = Math.max(0, Math.min(img.width - 1, Math.round((mx - state.panX) / state.zoom)));
            const iy = Math.max(0, Math.min(img.height - 1, Math.round((my - state.panY) / state.zoom)));
            state.vertices[state.dragTarget.index] = { x: ix, y: iy };

            const coordStrings = SB.verticesToCoordStrings(state.vertices, img.width, img.height, state.autoScale);
            state.rawCoords = SB.parseCoordinates(coordStrings);
            syncCoordTextarea(coordStrings);
            scheduleProcessing();
        }
    }

    function onCanvasMouseUp() {
        if (!state.dragTarget) return;
        if (state.dragTarget.type === 'vertex') {
            const img = getActiveImage();
            if (img) {
                state.vertices = SB.sortVerticesCCW(state.vertices);
                const coordStrings = SB.verticesToCoordStrings(state.vertices, img.width, img.height, state.autoScale);
                state.rawCoords = SB.parseCoordinates(coordStrings);
                syncCoordTextarea(coordStrings);
                scheduleProcessing();
            }
        }
        state.dragTarget = null;
        el.canvas.classList.remove('dragging');
    }

    function onCanvasWheel(e) {
        if (!getActiveImage() || state.viewMode === 'loupe') return;
        e.preventDefault();
        const rect = el.canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
        const nextZoom = Math.max(0.05, Math.min(12, state.zoom * factor));

        const imgX = (mx - state.panX) / state.zoom;
        const imgY = (my - state.panY) / state.zoom;
        state.zoom = nextZoom;
        state.panX = mx - imgX * state.zoom;
        state.panY = my - imgY * state.zoom;
        updateZoomReadout();
        renderCanvas();
    }

    /* ---------------- File Loading & Export ---------------- */

    function handleFiles(fileList) {
        const files = Array.from(fileList || []).filter(f => f.type.startsWith('image/'));
        if (files.length === 0) return;

        files.forEach(file => {
            const url = URL.createObjectURL(file);
            const imgEl = new Image();
            imgEl.onload = () => {
                const c = document.createElement('canvas');
                c.width = imgEl.naturalWidth;
                c.height = imgEl.naturalHeight;
                const cCtx = c.getContext('2d');
                cCtx.drawImage(imgEl, 0, 0);
                const srcImageData = cCtx.getImageData(0, 0, c.width, c.height);
                URL.revokeObjectURL(url);

                addOrReplaceImage({
                    id: `${file.name}-${file.size}-${Date.now()}`,
                    name: file.name,
                    width: c.width,
                    height: c.height,
                    srcCanvas: c,
                    srcImageData
                });
            };
            imgEl.src = url;
        });
    }

    function downloadCurrent(mimeType, ext) {
        const img = getActiveImage();
        if (!img || !state.result) return;
        const baseName = img.name.replace(/\.[^.]+$/, '');
        triggerCanvasDownload(state.offCleaned, `${baseName}_cleaned.${ext}`, mimeType);
    }

    function triggerCanvasDownload(canvas, filename, mimeType) {
        canvas.toBlob(blob => {
            if (!blob) return;
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        }, mimeType, 0.95);
    }

    async function runBatchProcess(fileList) {
        const files = Array.from(fileList || []).filter(f => f.type.startsWith('image/'));
        if (files.length === 0) {
            el.batchStatus.textContent = 'No image files found in folder.';
            return;
        }

        const batchProc = new SB.SelectiveWatermarkProcessor();
        el.batchStatus.textContent = `Processing 0 / ${files.length}...`;

        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            const imgEl = await loadImageFile(file);
            const c = document.createElement('canvas');
            c.width = imgEl.naturalWidth;
            c.height = imgEl.naturalHeight;
            const cCtx = c.getContext('2d');
            cCtx.drawImage(imgEl, 0, 0);
            const srcImageData = cCtx.getImageData(0, 0, c.width, c.height);

            const verts = SB.mapAndSortPolygon(state.rawCoords, c.width, c.height, state.autoScale);
            const res = batchProc.process(srcImageData, verts, state.params, `batch-${i}`);
            cCtx.putImageData(res.cleanedImageData, 0, 0);

            const baseName = file.name.replace(/\.[^.]+$/, '');
            triggerCanvasDownload(c, `${baseName}_cleaned.png`, 'image/png');
            el.batchStatus.textContent = `Processed ${i + 1} / ${files.length}: ${file.name}`;
            await new Promise(r => setTimeout(r, 120));
        }

        el.batchStatus.textContent = `Completed ${files.length} image(s).`;
    }

    function loadImageFile(file) {
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(file);
            const imgEl = new Image();
            imgEl.onload = () => {
                URL.revokeObjectURL(url);
                resolve(imgEl);
            };
            imgEl.onerror = (err) => {
                URL.revokeObjectURL(url);
                reject(err);
            };
            imgEl.src = url;
        });
    }

    document.addEventListener('DOMContentLoaded', init);
})();
