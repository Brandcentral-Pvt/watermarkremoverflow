/**
 * ClearFrame AI-Agent & Mathematical Diagnostics Console
 * Captures structured PipelineTrace telemetry and renders the 4-tab developer drawer.
 */
(function (global) {
    'use strict';

    function createTrace(imageMeta = {}) {
        return {
            timestamp: new Date().toISOString(),
            image: {
                name: imageMeta.name || 'unknown',
                width: imageMeta.width || 0,
                height: imageMeta.height || 0
            },
            steps: [],
            candidates: [], // Accepted & rejected candidates with full sub-scores
            restoration: null,
            totalMs: 0
        };
    }

    function recordStep(trace, stepName, details, ms) {
        if (!trace) return;
        trace.steps.push({
            stepName,
            ms: Number((ms || 0).toFixed(2)),
            details
        });
    }

    function recordCandidate(trace, candReport) {
        if (!trace) return;
        trace.candidates.push(candReport);
    }

    function buildAgentMarkdown(trace) {
        if (!trace) return '# ClearFrame Studio — No Telemetry Recorded\n';

        const accepted = trace.candidates.filter(c => c.status === 'ACCEPTED');
        const rejected = trace.candidates.filter(c => c.status !== 'ACCEPTED');

        const lines = [];
        lines.push(`# ClearFrame Studio — AI-Agent Mathematical & Pipeline Diagnostic Report`);
        lines.push(`- **Image:** \`${trace.image.name}\` (${trace.image.width} × ${trace.image.height})`);
        lines.push(`- **Timestamp:** ${trace.timestamp}`);
        lines.push(`- **Total Pipeline Time:** ${trace.totalMs.toFixed(2)} ms`);
        lines.push(`- **Candidates Evaluated:** ${trace.candidates.length} (${accepted.length} Accepted ≥ 0.45, ${rejected.length} Rejected < 0.45)`);
        lines.push('');

        lines.push('## 1. Pipeline Execution Trace');
        trace.steps.forEach((s, idx) => {
            lines.push(`### ${idx + 1}. \`${s.stepName}\` (${s.ms.toFixed(2)} ms)`);
            lines.push('```json');
            lines.push(JSON.stringify(s.details, null, 2));
            lines.push('```');
        });

        lines.push('## 2. Per-Watermark Mathematical Breakdown');
        lines.push('Composite formula: `Sim_total = 0.40 * S_inlier + 0.35 * S_stepDrop + 0.15 * S_chroma + 0.10 * S_changed >= 0.45`');
        lines.push('');

        if (accepted.length > 0) {
            lines.push('### Accepted Detections');
            accepted.forEach((c, i) => {
                lines.push(`- **#${i + 1} [${c.phase}]** Box=(${c.x}, ${c.y}, ${c.w}×${c.h}) Norm1000=[${c.normBox.join(', ')}] | Scale=(${c.sx.toFixed(2)}, ${c.sy.toFixed(2)}, r=${c.rxy.toFixed(2)}) Ang=${c.angle}° σ=${c.sigma}px | α̂=${c.alphaHat.toFixed(3)} | Sim=${c.simTotal.toFixed(3)} (inlier=${c.sInlier.toFixed(2)}, stepDrop=${c.sStepDrop.toFixed(2)}, chroma=${c.sChroma.toFixed(2)}, changed=${c.sChanged.toFixed(2)}) | OutRGB=(${c.outRGB.join(',')}) InRGB=(${c.inRGB.join(',')})`);
            });
            lines.push('');
        }

        if (rejected.length > 0) {
            lines.push('### Top Rejected Candidates (Why They Failed)');
            rejected.slice(0, 10).forEach((c, i) => {
                lines.push(`- **Rej #${i + 1} [${c.phase}]** Box=(${c.x}, ${c.y}, ${c.w}×${c.h}) | Reason: \`${c.rejectReason}\` | α̂=${(c.alphaHat || 0).toFixed(3)} | Sim=${(c.simTotal || 0).toFixed(3)} (inlier=${(c.sInlier || 0).toFixed(2)}, stepDrop=${(c.sStepDrop || 0).toFixed(2)}, chroma=${(c.sChroma || 0).toFixed(2)}, changed=${(c.sChanged || 0).toFixed(2)})`);
            });
            lines.push('');
        }

        if (trace.restoration) {
            lines.push('## 3. Stack Restoration Summary');
            lines.push('```json');
            lines.push(JSON.stringify(trace.restoration, null, 2));
            lines.push('```');
        }

        return lines.join('\n');
    }

    /**
     * UI Controller for #math-agent-console drawer.
     */
    class TelemetryConsoleUI {
        constructor() {
            this.drawer = document.getElementById('math-agent-console');
            this.toggleBtn = document.getElementById('toggleConsoleBtn');
            this.badge = document.getElementById('consoleBadge');
            this.closeBtn = document.getElementById('closeConsoleBtn');
            this.resizeHandle = document.getElementById('consoleResizeHandle');

            this.copyBtn = document.getElementById('copyAgentContextBtn');
            this.downloadBtn = document.getElementById('downloadTelemetryBtn');
            this.clearBtn = document.getElementById('clearConsoleBtn');

            this.tabs = Array.from(document.querySelectorAll('.console-tab'));
            this.panes = {
                trace: document.getElementById('paneTrace'),
                math: document.getElementById('paneMath'),
                probe: document.getElementById('paneProbe'),
                agent: document.getElementById('paneAgent')
            };

            this.showRejectedToggle = document.getElementById('showRejectedToggle');
            this.trace = null;
            this.isOpen = false;
            this.activeTab = 'trace';

            this._bindEvents();
        }

        _bindEvents() {
            if (this.toggleBtn) {
                this.toggleBtn.addEventListener('click', () => this.toggle());
            }
            if (this.closeBtn) {
                this.closeBtn.addEventListener('click', () => this.setOpen(false));
            }

            this.tabs.forEach(tab => {
                tab.addEventListener('click', () => {
                    this.tabs.forEach(t => t.classList.remove('active'));
                    tab.classList.add('active');
                    this.activeTab = tab.dataset.tab;
                    Object.keys(this.panes).forEach(k => {
                        if (this.panes[k]) {
                            this.panes[k].classList.toggle('active', k === this.activeTab);
                        }
                    });
                });
            });

            if (this.showRejectedToggle) {
                this.showRejectedToggle.addEventListener('change', () => this.renderMathTab());
            }

            if (this.copyBtn) {
                this.copyBtn.addEventListener('click', async () => {
                    const md = buildAgentMarkdown(this.trace);
                    try {
                        await navigator.clipboard.writeText(md);
                        const orig = this.copyBtn.textContent;
                        this.copyBtn.textContent = 'Copied!';
                        setTimeout(() => { this.copyBtn.textContent = orig; }, 1400);
                    } catch (_) {
                        // Fallback textarea copy
                        const ta = document.createElement('textarea');
                        ta.value = md;
                        document.body.appendChild(ta);
                        ta.select();
                        document.execCommand('copy');
                        ta.remove();
                    }
                });
            }

            if (this.downloadBtn) {
                this.downloadBtn.addEventListener('click', () => {
                    if (!this.trace) return;
                    const blob = new Blob([JSON.stringify(this.trace, null, 2)], { type: 'application/json' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    const base = (this.trace.image.name || 'image').replace(/\.[^.]+$/, '');
                    a.href = url;
                    a.download = `telemetry_${base}.json`;
                    document.body.appendChild(a);
                    a.click();
                    a.remove();
                    setTimeout(() => URL.revokeObjectURL(url), 1000);
                });
            }

            if (this.clearBtn) {
                this.clearBtn.addEventListener('click', () => {
                    this.trace = null;
                    this.renderAll();
                });
            }

            // Resizable drawer handle
            if (this.resizeHandle && this.drawer) {
                let dragging = false;
                let startY = 0;
                let startH = 300;
                this.resizeHandle.addEventListener('mousedown', (e) => {
                    dragging = true;
                    startY = e.clientY;
                    startH = this.drawer.getBoundingClientRect().height;
                    document.body.style.cursor = 'ns-resize';
                    e.preventDefault();
                });
                window.addEventListener('mousemove', (e) => {
                    if (!dragging) return;
                    const nextH = Math.max(160, Math.min(window.innerHeight * 0.65, startH + (startY - e.clientY)));
                    this.drawer.style.height = `${nextH}px`;
                    window.dispatchEvent(new Event('resize'));
                });
                window.addEventListener('mouseup', () => {
                    if (!dragging) return;
                    dragging = false;
                    document.body.style.cursor = '';
                });
            }
        }

        toggle() {
            this.setOpen(!this.isOpen);
        }

        setOpen(open) {
            this.isOpen = open;
            if (this.drawer) this.drawer.hidden = !open;
            if (this.toggleBtn) this.toggleBtn.classList.toggle('active', open);
            window.dispatchEvent(new Event('resize'));
            if (open) this.renderAll();
        }

        updateBadge(markCount, totalMs) {
            if (this.badge) {
                this.badge.textContent = `[${markCount} Mark${markCount === 1 ? '' : 's'} · ${Math.round(totalMs)}ms]`;
            }
        }

        setTrace(trace) {
            this.trace = trace;
            const acceptedCount = trace ? trace.candidates.filter(c => c.status === 'ACCEPTED').length : 0;
            this.updateBadge(acceptedCount, trace ? trace.totalMs : 0);
            if (this.isOpen) {
                this.renderAll();
            }
        }

        renderAll() {
            this.renderTraceTab();
            this.renderMathTab();
            this.renderAgentTab();
        }

        renderTraceTab() {
            const pane = this.panes.trace;
            if (!pane) return;
            if (!this.trace || this.trace.steps.length === 0) {
                pane.innerHTML = '<div class="det-empty">No pipeline execution trace recorded yet.</div>';
                return;
            }
            pane.innerHTML = this.trace.steps.map(s => `
                <div class="trace-step">
                    <div class="trace-step-head">
                        <span class="trace-step-title">${escapeHtml(s.stepName)}</span>
                        <span class="trace-step-time">${s.ms.toFixed(2)} ms</span>
                    </div>
                    <div class="trace-kv">${escapeHtml(JSON.stringify(s.details, null, 2))}</div>
                </div>
            `).join('');
        }

        renderMathTab() {
            const listEl = document.getElementById('mathCandGrid');
            if (!listEl) return;
            if (!this.trace || this.trace.candidates.length === 0) {
                listEl.innerHTML = '<div class="det-empty">No candidates evaluated yet.</div>';
                return;
            }

            const showRej = this.showRejectedToggle ? this.showRejectedToggle.checked : true;
            const items = this.trace.candidates.filter(c => showRej || c.status === 'ACCEPTED');

            listEl.innerHTML = items.map((c, idx) => {
                const isAcc = c.status === 'ACCEPTED';
                const sizeOk = c.w < 150 && c.h < 150;
                return `
                    <div class="math-cand-card ${isAcc ? 'accepted' : 'rejected'}">
                        <div class="math-cand-head">
                            <strong>#${idx + 1} [${escapeHtml(c.phase)}] (${c.x}, ${c.y}, ${c.w}×${c.h})</strong>
                            <span class="${isAcc ? 'status-pass' : 'status-fail'}">${c.status}${c.rejectReason ? ' · ' + escapeHtml(c.rejectReason) : ''}</span>
                        </div>
                        <div class="math-sub-line">
                            Norm[0..1000]: [${c.normBox.join(', ')}] | Scale=(${c.sx.toFixed(2)}, ${c.sy.toFixed(2)}, r=${c.rxy.toFixed(2)}) | θ=${c.angle}° | σ=${c.sigma}px | Size&lt;150: ${sizeOk ? 'PASS' : 'REJECTED'}
                        </div>
                        <div class="math-eq-line">
                            Sim = 0.40(${(c.sInlier || 0).toFixed(2)}) + 0.35(${(c.sStepDrop || 0).toFixed(2)}) + 0.15(${(c.sChroma || 0).toFixed(2)}) + 0.10(${(c.sChanged || 0).toFixed(2)}) = <strong>${(c.simTotal || 0).toFixed(3)}</strong> (≥ 0.45)
                        </div>
                        <div class="math-sub-line">
                            α̂=${(c.alphaHat || 0).toFixed(3)} | OutRGB=(${c.outRGB.join(',')}) | InRGB=(${c.inRGB.join(',')}) | Cluster=${c.clusterId || '—'}
                        </div>
                    </div>
                `;
            }).join('');
        }

        renderAgentTab() {
            const pre = document.getElementById('agentPayloadPre');
            if (!pre) return;
            pre.textContent = buildAgentMarkdown(this.trace);
        }

        updatePixelProbe(probeData) {
            const pane = this.panes.probe;
            if (!pane || !probeData) return;
            const { x, y, obsRGB, cleanRGB, layerAlphas, alphaStack, alphaEff, status } = probeData;

            const layerHtml = layerAlphas.length > 0
                ? layerAlphas.map(l => `α_${l.index} = ${l.alpha.toFixed(4)}`).join(' · ')
                : 'None (0.0000)';

            pane.innerHTML = `
                <div class="probe-grid">
                    <div class="probe-box">
                        <h3>Coordinates &amp; Observed Pixel</h3>
                        <div>Pixel: <span class="probe-val">(${x}, ${y})</span></div>
                        <div>Observed RGB: <span class="probe-val">(${obsRGB[0]}, ${obsRGB[1]}, ${obsRGB[2]})</span></div>
                        <div>Status: <span class="probe-val">${escapeHtml(status)}</span></div>
                    </div>
                    <div class="probe-box">
                        <h3>Layer &amp; Stack Alpha</h3>
                        <div>Per-Layer: <span class="probe-val">${layerHtml}</span></div>
                        <div>α_stack(x,y): <span class="probe-val">${alphaStack.toFixed(4)}</span></div>
                        <div>α_eff(x,y): <span class="probe-val">${alphaEff.toFixed(4)}</span></div>
                    </div>
                    <div class="probe-box">
                        <h3>Reverse Alpha-Blend Equation</h3>
                        <div>I_clean = (I_obs - α_eff × 255) / (1 - α_eff)</div>
                        <div>Restored RGB: <span class="probe-val">(${cleanRGB[0]}, ${cleanRGB[1]}, ${cleanRGB[2]})</span></div>
                        <div>Delta ΔI: <span class="probe-val">(${cleanRGB[0] - obsRGB[0]}, ${cleanRGB[1] - obsRGB[1]}, ${cleanRGB[2] - obsRGB[2]})</span></div>
                    </div>
                </div>
            `;
        }
    }

    function escapeHtml(str) {
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }

    const api = {
        createTrace,
        recordStep,
        recordCandidate,
        buildAgentMarkdown,
        TelemetryConsoleUI
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    } else {
        global.ClearFrameTelemetry = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
