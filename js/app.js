/**
 * ClearFrame Studio — Main Application Controller
 * Pure vanilla ES6+ client-side studio (works via file:// with zero build steps).
 */
(function () {
    'use strict';

    const Profiles = window.ClearFrameProfiles;
    const Engine = window.ClearFrameEngine;
    const ZoomCanvas = window.ClearFrameZoomCanvas;
    const Telemetry = window.ClearFrameTelemetry;

    const state = {
        queue: [],          // { id, name, width, height, srcCanvas, srcImageData, detections, regionSpec, profileTier, detectionMs, trace }
        activeIndex: -1,
        selectedProfile: 'auto',
        regionMode: 'corner-polygon',
        autoApproveBatch: true,
        outputDirHandle: null,
        zoomCanvas: null,
        consoleUI: null,
        lastRestore: null
    };

    const el = {
        imageDimsBadge: document.getElementById('imageDimsBadge'),
        loadSyntheticBtn: document.getElementById('loadSyntheticBtn'),
        modeBtns: Array.from(document.querySelectorAll('.mode-btn')),

        dropZone: document.getElementById('dropZone'),
        fileInput: document.getElementById('fileInput'),
        browseBtn: document.getElementById('browseBtn'),
        imageQueue: document.getElementById('imageQueue'),

        profileSelect: document.getElementById('profileSelect'),
        searchRegionMode: document.getElementById('search-region-mode'),
        importProfileBtn: document.getElementById('importProfileBtn'),
        profileJsonInput: document.getElementById('profileJsonInput'),
        rescanBtn: document.getElementById('rescanBtn'),

        autoApproveToggle: document.getElementById('autoApproveToggle'),
        inputFolderBtn: document.getElementById('inputFolderBtn'),
        inputFolderFallback: document.getElementById('inputFolderFallback'),
        outputFolderBtn: document.getElementById('outputFolderBtn'),
        outputFolderLabel: document.getElementById('outputFolderLabel'),
        batchStatus: document.getElementById('batchStatus'),

        downloadPngBtn: document.getElementById('downloadPngBtn'),
        downloadJpgBtn: document.getElementById('downloadJpgBtn'),

        canvasViewport: document.getElementById('canvasViewport'),
        canvas: document.getElementById('diagnosticCanvas'),
        emptyState: document.getElementById('emptyState'),
        zoomOutBtn: document.getElementById('zoomOutBtn'),
        zoomInBtn: document.getElementById('zoomInBtn'),
        zoomFitBtn: document.getElementById('zoomFitBtn'),
        zoom100Btn: document.getElementById('zoom100Btn'),
        focusDetBtn: document.getElementById('focusDetBtn'),
        zoomReadout: document.getElementById('zoomReadout'),

        telProfile: document.getElementById('telProfile'),
        telDetections: document.getElementById('telDetections'),
        telPixelsChanged: document.getElementById('telPixelsChanged'),
        telMeanAlpha: document.getElementById('telMeanAlpha'),
        telTiming: document.getElementById('telTiming'),

        approvalSidebar: document.getElementById('approval-sidebar'),
        cntTotal: document.getElementById('cntTotal'),
        cntApproved: document.getElementById('cntApproved'),
        cntKept: document.getElementById('cntKept'),
        approveAllBtn: document.getElementById('approveAllBtn'),
        rejectAllBtn: document.getElementById('rejectAllBtn'),
        addManualBtn: document.getElementById('addManualBtn'),
        detectionsList: document.getElementById('detectionsList')
    };

    function init() {
        state.consoleUI = new Telemetry.TelemetryConsoleUI();
        state.zoomCanvas = new ZoomCanvas(el.canvas, el.canvasViewport, (detId) => {
            renderDetectionsSidebar();
            const item = getActiveItem();
            const det = item && item.detections.find(d => d.id === detId);
            if (det && state.zoomCanvas.viewMode === 'loupe') {
                state.zoomCanvas.render();
            }
        });
        state.zoomCanvas.onZoomChange = (z) => {
            el.zoomReadout.textContent = `${Math.round(z * 100)}%`;
        };
        state.zoomCanvas.onPixelHover = (ix, iy) => {
            if (!state.consoleUI || !state.consoleUI.isOpen) return;
            const item = getActiveItem();
            if (!item || !state.lastRestore) return;
            const probeData = Engine.probePixel(
                item.srcImageData,
                state.lastRestore.cleanedImageData,
                state.lastRestore.alphaStackMask,
                item.detections,
                ix,
                iy
            );
            state.consoleUI.updatePixelProbe(probeData);
        };

        populateProfileDropdown();
        bindEvents();
        loadSyntheticTest();
    }

    function populateProfileDropdown() {
        const current = el.profileSelect.value || 'auto';
        el.profileSelect.innerHTML = '<option value="auto">Auto-Select (1K / 2K)</option>';
        const all = Profiles.getAllProfiles();
        Object.keys(all).forEach(tier => {
            const p = all[tier];
            const opt = document.createElement('option');
            opt.value = tier;
            opt.textContent = `${tier} (${p.width}×${p.height}, ${p.boxW}×${p.boxH})`;
            el.profileSelect.appendChild(opt);
        });
        el.profileSelect.value = current;
    }

    function getActiveItem() {
        if (state.activeIndex < 0 || state.activeIndex >= state.queue.length) return null;
        return state.queue[state.activeIndex];
    }

    function loadSyntheticTest() {
        const srcCanvas = Engine.createSyntheticDiagnosticImage();
        const srcImageData = srcCanvas.getContext('2d').getImageData(0, 0, srcCanvas.width, srcCanvas.height);
        addImageItem({
            id: `synth_${Date.now()}`,
            name: 'cobblestone_stacked_2K.png',
            width: srcCanvas.width,
            height: srcCanvas.height,
            srcCanvas,
            srcImageData
        });
    }

    function addImageItem(item) {
        state.queue.push(item);
        state.activeIndex = state.queue.length - 1;
        renderQueue();
        runDetectionOnActive();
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
                if (!item.detections) runDetectionOnActive();
                else applyRestorationAndRender(true);
            });
            el.imageQueue.appendChild(row);
        });
    }

    function runDetectionOnActive() {
        const item = getActiveItem();
        if (!item) return;

        el.emptyState.style.display = 'none';
        el.imageDimsBadge.textContent = `${item.width} × ${item.height}`;
        el.downloadPngBtn.disabled = false;
        el.downloadJpgBtn.disabled = false;
        el.addManualBtn.disabled = false;
        el.rescanBtn.disabled = false;

        const allProfiles = Profiles.getAllProfiles();
        const prof = state.selectedProfile === 'auto' ? null : allProfiles[state.selectedProfile];
        const trace = Telemetry.createTrace({ name: item.name, width: item.width, height: item.height });

        const detResult = Engine.detectWatermarks(item.srcImageData, {
            profile: prof,
            regionMode: state.regionMode,
            maxPasses: 5,
            trace
        });
        item.detections = detResult.detections;
        item.regionSpec = detResult.regionSpec;
        item.profileTier = detResult.profileTier;
        item.detectionMs = detResult.detectionMs;
        item.trace = trace;

        if (item.detections.length > 0) {
            state.zoomCanvas.selectedId = item.detections[0].id;
        }
        recomputeActivePreview(true);
    }

    function applyRestorationAndRender(autoFit = false) {
        recomputeActivePreview(autoFit);
    }

    /**
     * Deterministic Live Re-Composition from Immutable Source (item.srcImageData).
     */
    function recomputeActivePreview(autoFit = false) {
        const item = getActiveItem();
        if (!item) return;

        const allMatches = item.detections || [];
        const activeMatches = allMatches.filter(m => m.approved === true);
        const res = Engine.restoreApprovedLayers(item.srcImageData, activeMatches, { trace: item.trace });
        state.lastRestore = res;

        if (item.trace) {
            item.trace.totalMs = (item.detectionMs || 0) + res.telemetry.restorationMs;
            state.consoleUI.setTrace(item.trace);
        }

        if (autoFit) {
            state.zoomCanvas.setData(
                item.srcCanvas,
                item.srcImageData,
                res.cleanedImageData,
                res.alphaStackMask,
                allMatches,
                item.regionSpec
            );
            state.zoomCanvas.fit();
        } else {
            state.zoomCanvas.regionSpec = item.regionSpec;
            state.zoomCanvas.setRestoredImageData(
                item.srcImageData,
                res.cleanedImageData,
                res.alphaStackMask,
                allMatches
            );
        }

        updateApprovalCounters(allMatches);
        updateTelemetry(item, res);
        renderDetectionsSidebar();
    }

    function updateApprovalCounters(matches) {
        const total = matches.length;
        const approved = matches.filter(m => m.approved === true).length;
        const kept = total - approved;
        if (el.cntTotal) el.cntTotal.textContent = String(total);
        if (el.cntApproved) el.cntApproved.textContent = String(approved);
        if (el.cntKept) el.cntKept.textContent = String(kept);
    }

    function updateTelemetry(item, res) {
        const activeCount = (item.detections || []).filter(d => d.approved).length;
        const totalCount = (item.detections || []).length;
        el.telProfile.textContent = item.profileTier || '—';
        el.telDetections.textContent = `${activeCount} active / ${totalCount} found`;
        el.telPixelsChanged.textContent = `${res.telemetry.totalPixelsChanged.toLocaleString()} px`;
        el.telMeanAlpha.textContent = res.telemetry.meanAlpha.toFixed(3);
        el.telTiming.textContent = `${(item.detectionMs || 0).toFixed(1)} ms det / ${res.telemetry.restorationMs.toFixed(1)} ms rest`;
    }

    function createThumbnailDataUrl(srcCanvas, det) {
        const pad = 12;
        const sx = Math.max(0, Math.floor(det.x - pad));
        const sy = Math.max(0, Math.floor(det.y - pad));
        const sw = Math.min(srcCanvas.width - sx, Math.ceil(det.w + pad * 2));
        const sh = Math.min(srcCanvas.height - sy, Math.ceil(det.h + pad * 2));
        const c = document.createElement('canvas');
        c.width = 56;
        c.height = 56;
        if (sw > 0 && sh > 0) {
            c.getContext('2d').drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, 56, 56);
        }
        return c.toDataURL('image/png');
    }

    function renderDetectionsSidebar() {
        const item = getActiveItem();
        el.detectionsList.innerHTML = '';
        if (!item || !item.detections || item.detections.length === 0) {
            el.detectionsList.innerHTML = '<div class="det-empty">No watermarks detected. Click "+ Add Manual Mask" to place one manually.</div>';
            return;
        }

        item.detections.forEach((det, idx) => {
            const card = document.createElement('div');
            card.className = 'det-card' +
                (det.id === state.zoomCanvas.selectedId ? ' selected' : '') +
                (!det.approved ? ' kept' : '');
            card.dataset.matchId = det.id;

            const thumbUrl = createThumbnailDataUrl(item.srcCanvas, det);
            const scorePct = Math.round((det.simTotal || 0) * 100);

            card.innerHTML = `
                <div class="det-head">
                    <img class="det-thumb" src="${thumbUrl}" alt="Detection #${idx + 1}" />
                    <div class="det-meta">
                        <div class="det-title-row">
                            <strong>Mask #${idx + 1}</strong>
                            ${det.isStacked ? `<span class="tag-stack">STACKED L${det.layerIndex}</span>` : '<span class="tag-primary">PRIMARY</span>'}
                        </div>
                        <div class="det-sub">Sim: ${scorePct}% · α̂=${det.alphaHat.toFixed(2)}</div>
                        <div class="det-toggle-row">
                            <button type="button" class="toggle-pill ${det.approved ? 'active-remove' : ''}" data-action="remove" data-match-id="${det.id}">Remove</button>
                            <button type="button" class="toggle-pill ${!det.approved ? 'active-keep' : ''}" data-action="keep" data-match-id="${det.id}">Keep</button>
                            <button type="button" class="toggle-pill" data-action="focus" data-match-id="${det.id}" title="Zoom to mask">🔍</button>
                            <button type="button" class="toggle-pill btn-delete-match" data-action="delete" data-match-id="${det.id}" title="Delete mask">×</button>
                        </div>
                    </div>
                </div>
                <div class="det-fields">
                    <label>X <input type="number" data-field="x" data-match-id="${det.id}" value="${Math.round(det.x)}" /></label>
                    <label>Y <input type="number" data-field="y" data-match-id="${det.id}" value="${Math.round(det.y)}" /></label>
                    <label>W <input type="number" data-field="w" data-match-id="${det.id}" min="12" max="149" value="${Math.round(det.w)}" /></label>
                    <label>H <input type="number" data-field="h" data-match-id="${det.id}" min="12" max="149" value="${Math.round(det.h)}" /></label>
                    <label>Ang° <input type="number" data-field="angle" data-match-id="${det.id}" step="0.5" min="-45" max="45" value="${det.angle || 0}" /></label>
                    <label>α̂ <input type="number" data-field="alphaHat" data-match-id="${det.id}" step="0.01" min="0.05" max="0.85" value="${det.alphaHat.toFixed(2)}" /></label>
                </div>
            `;

            el.detectionsList.appendChild(card);
        });
    }

    function addManualMask() {
        const item = getActiveItem();
        if (!item) return;
        const prof = Profiles.selectBestProfileForImage(item.width, item.height);
        const w = Math.min(149, Math.round((prof.boxW * item.width) / prof.width));
        const h = Math.min(149, Math.round((prof.boxH * item.width) / prof.width));
        const x = Math.max(0, Math.min(item.width - w, Math.round((prof.boxX * item.width) / prof.width)));
        const y = Math.max(0, Math.min(item.height - h, Math.round((prof.boxY * item.height) / prof.height)));

        const newDet = {
            id: `manual_${Date.now()}`,
            x,
            y,
            w,
            h,
            angle: 0,
            sigma: 0.55,
            alphaHat: 0.35,
            simTotal: 1.0,
            profileTier: prof.tier,
            layerIndex: (item.detections || []).length + 1,
            isStacked: (item.detections || []).length > 0,
            approved: true
        };
        item.detections.push(newDet);
        state.zoomCanvas.selectedId = newDet.id;
        applyRestorationAndRender(false);
        state.zoomCanvas.focusDetection(newDet);
    }

    /* ---------------- File Loading & Batch Folder Export ---------------- */

    function handleFiles(fileList) {
        const files = Array.from(fileList || []).filter(f => f.type.startsWith('image/'));
        if (files.length === 0) return;

        files.forEach(file => {
            loadImageFile(file).then(imgEl => {
                const c = document.createElement('canvas');
                c.width = imgEl.naturalWidth;
                c.height = imgEl.naturalHeight;
                const cCtx = c.getContext('2d');
                cCtx.drawImage(imgEl, 0, 0);
                const srcImageData = cCtx.getImageData(0, 0, c.width, c.height);
                addImageItem({
                    id: `${file.name}_${file.size}_${Date.now()}`,
                    name: file.name,
                    width: c.width,
                    height: c.height,
                    srcCanvas: c,
                    srcImageData
                });
            });
        });
    }

    function loadImageFile(file) {
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(file);
            const img = new Image();
            img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
            img.onerror = (e) => { URL.revokeObjectURL(url); reject(e); };
            img.src = url;
        });
    }

    async function pickOutputFolder() {
        if (typeof window.showDirectoryPicker === 'function') {
            try {
                state.outputDirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
                el.outputFolderLabel.textContent = `Output: ${state.outputDirHandle.name}`;
                return;
            } catch (err) {
                if (err.name === 'AbortError') return;
            }
        }
        el.outputFolderLabel.textContent = 'Output: Browser Downloads (fallback)';
    }

    async function processBatchFiles(files) {
        const imgFiles = Array.from(files || []).filter(f => f.type.startsWith('image/'));
        if (imgFiles.length === 0) {
            el.batchStatus.textContent = 'No image files found.';
            return;
        }

        el.batchStatus.textContent = `Batch: 0 / ${imgFiles.length}...`;
        const allProfiles = Profiles.getAllProfiles();
        const profOverride = state.selectedProfile === 'auto' ? null : allProfiles[state.selectedProfile];

        for (let i = 0; i < imgFiles.length; i++) {
            const file = imgFiles[i];
            const imgEl = await loadImageFile(file);
            const c = document.createElement('canvas');
            c.width = imgEl.naturalWidth;
            c.height = imgEl.naturalHeight;
            const cCtx = c.getContext('2d');
            cCtx.drawImage(imgEl, 0, 0);
            const srcImageData = cCtx.getImageData(0, 0, c.width, c.height);

            const detRes = Engine.detectWatermarks(srcImageData, {
                profile: profOverride,
                regionMode: state.regionMode,
                maxPasses: 5
            });
            if (state.autoApproveBatch) {
                const restRes = Engine.restoreApprovedLayers(srcImageData, detRes.detections);
                cCtx.putImageData(restRes.cleanedImageData, 0, 0);
                const outName = file.name.replace(/\.[^.]+$/, '') + '_cleaned.png';
                await saveCanvasOutput(c, outName, 'image/png');
            } else {
                addImageItem({
                    id: `batch_${i}_${Date.now()}`,
                    name: file.name,
                    width: c.width,
                    height: c.height,
                    srcCanvas: c,
                    srcImageData,
                    detections: detRes.detections,
                    regionSpec: detRes.regionSpec,
                    profileTier: detRes.profileTier,
                    detectionMs: detRes.detectionMs
                });
            }

            el.batchStatus.textContent = `Batch: ${i + 1} / ${imgFiles.length} (${file.name})`;
            await new Promise(r => setTimeout(r, 40));
        }

        el.batchStatus.textContent = `Batch complete (${imgFiles.length} image(s)).`;
    }

    async function saveCanvasOutput(canvas, filename, mimeType) {
        const blob = await new Promise(resolve => canvas.toBlob(resolve, mimeType, 0.95));
        if (!blob) return;

        if (state.outputDirHandle) {
            try {
                const fileHandle = await state.outputDirHandle.getFileHandle(filename, { create: true });
                const writable = await fileHandle.createWritable();
                await writable.write(blob);
                await writable.close();
                return;
            } catch (err) {
                // Fallback to browser download
            }
        }

        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function bindEvents() {
        el.loadSyntheticBtn.addEventListener('click', loadSyntheticTest);

        el.modeBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                el.modeBtns.forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                state.zoomCanvas.viewMode = btn.dataset.mode;
                state.zoomCanvas.render();
            });
        });

        el.browseBtn.addEventListener('click', () => el.fileInput.click());
        el.dropZone.addEventListener('click', (e) => {
            if (e.target !== el.browseBtn) el.fileInput.click();
        });
        el.fileInput.addEventListener('change', (e) => handleFiles(e.target.files));

        el.dropZone.addEventListener('dragover', (e) => {
            e.preventDefault();
            el.dropZone.classList.add('drag-over');
        });
        el.dropZone.addEventListener('dragleave', () => el.dropZone.classList.remove('drag-over'));
        el.dropZone.addEventListener('drop', (e) => {
            e.preventDefault();
            el.dropZone.classList.remove('drag-over');
            handleFiles(e.dataTransfer.files);
        });

        el.profileSelect.addEventListener('change', () => {
            state.selectedProfile = el.profileSelect.value;
        });
        if (el.searchRegionMode) {
            el.searchRegionMode.addEventListener('change', () => {
                state.regionMode = el.searchRegionMode.value;
                runDetectionOnActive();
            });
        }
        el.rescanBtn.addEventListener('click', runDetectionOnActive);

        // Single delegated click listener on #approval-sidebar
        el.approvalSidebar.addEventListener('click', (e) => {
            const btn = e.target.closest('button');
            if (btn) {
                if (btn.id === 'addManualBtn') {
                    addManualMask();
                    return;
                }
                if (btn.id === 'approveAllBtn') {
                    const item = getActiveItem();
                    if (!item) return;
                    item.detections.forEach(d => { d.approved = true; });
                    recomputeActivePreview(false);
                    return;
                }
                if (btn.id === 'rejectAllBtn') {
                    const item = getActiveItem();
                    if (!item) return;
                    item.detections.forEach(d => { d.approved = false; });
                    recomputeActivePreview(false);
                    return;
                }

                const action = btn.dataset.action;
                const matchId = btn.dataset.matchId;
                if (action && matchId) {
                    e.stopPropagation();
                    const item = getActiveItem();
                    if (!item) return;
                    const idx = item.detections.findIndex(d => d.id === matchId);
                    if (idx === -1) return;

                    if (action === 'remove') {
                        item.detections[idx].approved = true;
                        recomputeActivePreview(false);
                    } else if (action === 'keep') {
                        item.detections[idx].approved = false;
                        recomputeActivePreview(false);
                    } else if (action === 'delete') {
                        item.detections.splice(idx, 1);
                        if (state.zoomCanvas.selectedId === matchId) {
                            state.zoomCanvas.selectedId = item.detections[0] ? item.detections[0].id : null;
                        }
                        recomputeActivePreview(false);
                    } else if (action === 'focus') {
                        state.zoomCanvas.selectedId = matchId;
                        state.zoomCanvas.focusDetection(item.detections[idx]);
                        renderDetectionsSidebar();
                    }
                    return;
                }
            }

            if (e.target.tagName === 'INPUT') return;
            const card = e.target.closest('.det-card');
            if (card && card.dataset.matchId) {
                state.zoomCanvas.selectedId = card.dataset.matchId;
                renderDetectionsSidebar();
                state.zoomCanvas.render();
            }
        });

        // Single delegated change listener on #approval-sidebar for (X, Y, W, H, Angle, Opacity)
        el.approvalSidebar.addEventListener('change', (e) => {
            const inp = e.target;
            if (!inp || inp.tagName !== 'INPUT' || !inp.dataset.field || !inp.dataset.matchId) return;
            const item = getActiveItem();
            if (!item) return;
            const det = item.detections.find(d => d.id === inp.dataset.matchId);
            if (!det) return;

            const f = inp.dataset.field;
            const val = parseFloat(inp.value);
            if (!Number.isFinite(val)) return;
            if (f === 'w' || f === 'h') {
                det[f] = Math.max(12, Math.min(149, Math.round(val)));
            } else if (f === 'alphaHat') {
                det[f] = Math.max(0.05, Math.min(0.85, val));
            } else {
                det[f] = val;
            }
            recomputeActivePreview(false);
        });

        el.importProfileBtn.addEventListener('click', () => el.profileJsonInput.click());
        el.profileJsonInput.addEventListener('change', async (e) => {
            const file = e.target.files && e.target.files[0];
            if (!file) return;
            try {
                const text = await file.text();
                const prof = Profiles.registerProfile(text);
                populateProfileDropdown();
                el.profileSelect.value = prof.tier;
                state.selectedProfile = prof.tier;
                runDetectionOnActive();
            } catch (err) {
                el.batchStatus.textContent = `Profile error: ${err.message}`;
            }
        });

        el.autoApproveToggle.addEventListener('change', () => {
            state.autoApproveBatch = el.autoApproveToggle.checked;
        });

        el.outputFolderBtn.addEventListener('click', pickOutputFolder);
        el.inputFolderBtn.addEventListener('click', async () => {
            if (typeof window.showDirectoryPicker === 'function') {
                try {
                    const dirHandle = await window.showDirectoryPicker({ mode: 'read' });
                    const files = [];
                    for await (const entry of dirHandle.values()) {
                        if (entry.kind === 'file') {
                            files.push(await entry.getFile());
                        }
                    }
                    await processBatchFiles(files);
                    return;
                } catch (err) {
                    if (err.name === 'AbortError') return;
                }
            }
            el.inputFolderFallback.click();
        });
        el.inputFolderFallback.addEventListener('change', (e) => processBatchFiles(e.target.files));

        el.zoomInBtn.addEventListener('click', () => state.zoomCanvas.setZoomCentered(state.zoomCanvas.zoom * 1.25));
        el.zoomOutBtn.addEventListener('click', () => state.zoomCanvas.setZoomCentered(state.zoomCanvas.zoom / 1.25));
        el.zoomFitBtn.addEventListener('click', () => state.zoomCanvas.fit());
        el.zoom100Btn.addEventListener('click', () => state.zoomCanvas.setZoomCentered(1));
        el.focusDetBtn.addEventListener('click', () => state.zoomCanvas.focusDetection());

        el.downloadPngBtn.addEventListener('click', () => {
            const item = getActiveItem();
            if (!item) return;
            const outName = item.name.replace(/\.[^.]+$/, '') + '_cleaned.png';
            saveCanvasOutput(state.zoomCanvas.cleanedCanvas, outName, 'image/png');
        });
        el.downloadJpgBtn.addEventListener('click', () => {
            const item = getActiveItem();
            if (!item) return;
            const outName = item.name.replace(/\.[^.]+$/, '') + '_cleaned.jpg';
            saveCanvasOutput(state.zoomCanvas.cleanedCanvas, outName, 'image/jpeg');
        });
    }

    document.addEventListener('DOMContentLoaded', init);
})();
