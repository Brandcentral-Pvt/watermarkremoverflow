# ClearFrame Studio — Hybrid Alpha-Shape & Changed-Pixel-Only Watermark Removal Algorithm

This document describes the complete mathematical, detection, verification, and pixel-restoration pipeline implemented in **ClearFrame Studio** (`D:\manualtestwatermarkremoval`).

---

## 1. System Overview & Module Map

| Module | Responsibility |
| :--- | :--- |
| [js/profiles.js](file:///d:/manualtestwatermarkremoval/js/profiles.js) | Stores calibrated 1K (`3x4_1K`, `62×62`) and 2K (`3x4_2K`, `122×122`) alpha mask profiles and supports runtime JSON profile import. |
| [js/masks.js](file:///d:/manualtestwatermarkremoval/js/masks.js) | Strips border noise floors, normalizes $\alpha_{\text{norm}} \in [0, 1]$, generates scale/anisotropy/rotation/PSF kernel variants, and extracts sparse active-contour inward normals. |
| [js/quadrant-scanner.js](file:///d:/manualtestwatermarkremoval/js/quadrant-scanner.js) | Enforces spatial region containment (`corner-polygon`, `quadrant-4`, `full-frame`), runs the `0.25×` pyramid Weber contrast scan, and performs Tier-3 full-polygon + micro-offset peel-rescans. |
| [js/verifier.js](file:///d:/manualtestwatermarkremoval/js/verifier.js) | Runs 2-Lock verification (Alpha-Shape + Changed-Pixel-Only healing), pre-gate sub-pixel snapping, 4-arm symmetry gating, 6-DOF refinement, phantom stack suppression, and cluster opacity recalibration. |
| [js/engine.js](file:///d:/manualtestwatermarkremoval/js/engine.js) | Orchestrates iterative peel-and-rescan (`maxPasses = 5`), combines overlapping layers via $\alpha_{\text{stack}}$, applies reverse alpha-blending with highlight protection and de-ringing, and provides `probePixel`. |
| [js/zoom-canvas.js](file:///d:/manualtestwatermarkremoval/js/zoom-canvas.js) | Renders the 4 diagnostic views (`Split Before/After`, `Mask Overlay`, `4× Diff Heatmap`, `Side-by-Side Loupe`) and region/detection overlays. |

---

## 2. Calibrated Alpha Mask Profiles & Kernel Extraction

### 2.1 Built-In Calibrated Profiles
- **`3x4_1K`**: `896 × 1200` reference, `62 × 62` box at `(716, 1020)`, $\alpha_{\text{floor}} = 0.0706$, $\alpha_{\text{plateau}} = 0.3490$.
- **`3x4_2K`**: `1792 × 2400` reference, `122 × 122` box at `(1433, 2041)`, $\alpha_{\text{floor}} = 0.0850$, $\alpha_{\text{plateau}} = 0.3569$.

### 2.2 Denoising & Normalization (`denoiseAndNormalizeAlpha`)
The outer 2-pixel border (`x < 2 || x >= boxW - 2 || y < 2 || y >= boxH - 2`) is zeroed to strip sensor/compression floor noise, and interior values are normalized to $[0, 1]$:
$$\alpha_{\text{norm}}(i) = \min\left(1.0,\; \max\left(0.0,\; \frac{\alpha_{\text{raw}}(i) - \alpha_{\text{floor}}}{\alpha_{\text{plateau}} - \alpha_{\text{floor}}}\right)\right)$$

### 2.3 Multi-Variant Shape Kernels (`generateMaskVariants`)
For an image of width $W$, proportional base dimensions are $\text{baseW} = \text{round}(\text{boxW} \cdot W / \text{profile.width})$ and $\text{baseH} = \text{round}(\text{boxH} \cdot W / \text{profile.width})$. Kernels are generated across:
- **Uniform scales**: $s \in \{0.80, 0.90, 1.00, 1.10, 1.20, 1.30\}$
- **Anisotropic ratios**: $r_{xy} = s_x / s_y \in \{0.88, 0.94, 1.00, 1.06, 1.14\}$ at primary scales $\{0.90, 1.00, 1.10, 1.20\}$
- **Rotations**: $\theta \in \{-15^\circ, -7.5^\circ, 0^\circ, +7.5^\circ, +15^\circ\}$
- **PSF edge softness**: separable Gaussian $\sigma \in \{0.0, 0.55, 1.10, 1.65\}\text{ px}$
- **Size exclusion**: Any variant with `w >= 150 || h >= 150` (`MAX_MASK_DIM = 150`) is rejected.

### 2.4 Sparse Active-Contour Normals (`extractContourNormals`)
Using Sobel gradients $(g_x, g_y)$ on $\alpha_{\text{norm}}$, up to `140` boundary points where $0.12 < \alpha_{\text{norm}} < 0.88$ and $\|\nabla \alpha\| > 0.08$ are sampled with inward unit normals:
$$\hat{n} = \frac{(g_x, g_y)}{\sqrt{g_x^2 + g_y^2}}$$

---

## 3. Spatial Region Containment & Candidate Search (`js/quadrant-scanner.js`)

### 3.1 Search Region Modes (`getRegionSpec`)
1. **`corner-polygon` (Default)**: Strictly restricts scanning and verification to the 5-point polygon normalized from `1792 × 2400`:
   `[(1365, 1956), (1331, 1985), (1337, 2383), (1764, 1965), (1775, 2369)]`, sorted counter-clockwise around its centroid.
2. **`quadrant-4`**: Strictly restricts to $x \ge \lfloor W/2 \rfloor,\; y \ge \lfloor H/2 \rfloor$.
3. **`full-frame`**: Scans `0..W, 0..H`.

Both Tier-1 pyramid loops and Tier-3 peel-rescan loops clip their bounding boxes to `regionSpec.bbox` and enforce `isCenterInsideRegion(cx, cy, regionSpec)`.

### 3.2 `0.25×` Pyramid Weber Contrast Scan (`scanCandidates`)
Luminance $L = 0.299 R + 0.587 G + 0.114 B$ is downsampled by `0.25×` (`4×4` box average). At `stride = 1 px`, each contour sample evaluates soft-clamped Weber contrast along $\hat{n}$:
$$\text{score} = \frac{1}{N} \sum_{i=1}^{N} \frac{\text{clamp}_{[-35, +35]}\big(L_{\text{in}}(i) - L_{\text{out}}(i)\big)}{35}$$
Non-maximum suppression (`d_min = 0.25 * baseW`) keeps the top `24` peaks, plus the scaled native anchor `(boxX, boxY)` if its center lies inside `regionSpec`.

---

## 4. 2-Lock Verification & Conditions (`js/verifier.js`)

Every candidate `(x, y, kernel)` must pass both **Lock 1 (Alpha-Shape)** and **Lock 2 (Changed-Pixel Healing)** inside `verifyCandidate`:

### 4.1 Dynamic Opacity Estimation ($\hat{\alpha}_k$)
For unclipped contour pairs ($I_{\text{in}} < 252$, $L_{\text{out}} < 248$) sampled at $\pm 1.5 \cdot \hat{n}_i$:
$$\alpha_i = \frac{L_{\text{in}, i} - L_{\text{out}, i}}{255 - L_{\text{out}, i} + \epsilon}$$
$\hat{\alpha}_k$ is solved using a 4-iteration **IRLS Huber-trimmed median** ($\delta = 0.06$).
- **Tier-Separated Opacity Floor**:
  - Primary detections: $\hat{\alpha}_k \in [0.12, 0.65]$ (rejects low-opacity skin/shadow curves).
  - Peel-neighborhood detections (`fromPeelNeighborhood === true`): $\hat{\alpha}_k \in [0.08, 0.65]$.

### 4.2 Local Paired `S_changed` & White-Lift Chroma (`S_chroma`)
- **Chromatic White-Lift Alignment ($S_{\text{chroma}}$)**: Cosine similarity between $\Delta \vec{C} = \vec{I}_{\text{in}} - \vec{I}_{\text{out}}$ and the additive white vector $\vec{w} = 255 - \vec{I}_{\text{out}}$.
- **Local Paired $S_{\text{changed}}$** (handles split-tone backgrounds like dark door + bright wall):
  $$L_{\text{trial,in}, i} = \text{clamp}_{[0, 255]}\left(\frac{L_{\text{in}, i} - \hat{\alpha}_k \cdot 255}{1 - \hat{\alpha}_k}\right)$$
  $$S_{\text{changed}} = \frac{1}{M} \sum_{i=1}^{M} \mathbb{I}\Big(|L_{\text{trial,in}, i} - L_{\text{out}, i}| < |L_{\text{in}, i} - L_{\text{out}, i}|\Big)$$
- **Veto Condition (`DARKENS_BACKGROUND`)**: Rejected only if `S_changed < 0.45 && S_chroma < 0.75`.

### 4.3 Pre-Gate Sub-Pixel Alignment Snap (`quickAlignBeforeGate`)
If `S_chroma >= 0.65 && S_changed >= 0.65`, `quickAlignBeforeGate` runs a `5×5` integer snap (`dx, dy ∈ {-2..+2}`) followed by a `±0.5 px` half-pixel snap using bilinear luminance sampling to maximize contour inlier alignment **before** scoring `S_stepDrop`.

### 4.4 4-Arm Concave Symmetry Gate (Primary Detections)
Contour points are partitioned into 4 quadrants relative to `(w/2, h/2)`. Each arm's inlier ratio `armHits[q] / armTotal[q]` must reach `>= 0.40` on **at least 3 of 4 arms**, otherwise rejected with `ARM_SYMMETRY_FAIL`.

### 4.5 Trimmed `S_stepDrop` & Composite Similarity Score (`Sim_total >= 0.45`)
Contour points are sorted by pointwise step reduction `(gBefore - gAfter) / gBefore`, and `S_stepDrop` is computed over the **top 65% cleanest trimmed inliers** ($I_{65\%}$):
$$S_{\text{stepDrop}} = \text{clamp}_{[0, 1]}\left(\frac{\sum_{i \in I_{65\%}} g_{\text{before}}(i) - \sum_{i \in I_{65\%}} g_{\text{after}}(i)}{\sum_{i \in I_{65\%}} g_{\text{before}}(i) + \epsilon}\right)$$
$$\text{Sim}_{\text{total}} = 0.40 \cdot S_{\text{inlier}} + 0.35 \cdot S_{\text{stepDrop}} + 0.15 \cdot S_{\text{chroma}} + 0.10 \cdot S_{\text{changed}} \ge 0.45$$
Accepted matches then undergo **6-DOF coordinate descent** (`refineCandidate6DOF`) over `(x, y, w, h, sigma)`.

---

## 5. Iterative Peel-and-Rescan & Cluster Recalibration

1. **Buffer Peeling (`peelMatchFromBuffer`)**: Verified matches are reverse-blended out of a temporary working buffer `workRgba`.
2. **Tier-3 Full-Polygon + Micro-Offset Rescan (`scanLocalNeighborhood`)**: Scans the entire active `regionSpec.bbox` at `stride = 2 px` (`d_min = 4.0 px`) plus a `160 × 160 px` micro-offset zone around the primary match at `stride = 1 px` (`d_min = 3.0 px`), up to `maxPasses = 5`.
3. **Deduplication & Energy Check**: Rejects duplicates with $D_{\text{match}}(A, B) = \sqrt{\Delta x^2 + \Delta y^2 + 0.5(\Delta w^2 + \Delta h^2)} < 3.5\text{ px}$ and requires $E_{\text{after}} < 0.90 \cdot E_{\text{before}}$.
4. **Non-Phantom Overlap Dominance Gate (`passesSecondaryLayerGate`)**: Any candidate within `22 px` of an existing match must satisfy `S_stepDrop >= 0.25`, `α̂ >= 0.12`, and `E_after < 0.85 * E_before`.
5. **Cluster Opacity Recalibration (`recalibrateClusterOpacities`)**: For touching/overlapping detections, $\hat{\alpha}_k$ is re-estimated from `srcRgba` using only contour points where no other detection has $\alpha_{\text{norm}} > 0.10$.

---

## 6. Alpha Stack Logic & Pixel-Restricted Reverse Alpha-Blending (`js/engine.js`)

### 6.1 Multi-Layer Alpha Composition
For all approved detections inside their union bounding box, per-pixel combined opacity is:
$$\alpha_{\text{stack}}(x, y) = 1 - \prod_{k} \big(1 - \hat{\alpha}_k \cdot \alpha_{\text{norm}, k}(x, y)\big)$$
Light perimeter feathering ($\sigma = 0.75\text{ px}$) is applied to smooth the outer boundary.

### 6.2 Bit-for-Bit Isolation & Highlight Guard
- **If $\alpha_{\text{stack}}(x, y) \le 0.005$**: Pixel is **never modified** (100% bit-for-bit identical to original RGBA).
- **If $\alpha_{\text{stack}}(x, y) > 0.005$**:
  - **Clipped Highlight Guard (`RGB >= 253`)**:
    $$M = \max(R_{\text{obs}}, G_{\text{obs}}, B_{\text{obs}})$$
    $$\alpha_{\text{eff}}(x, y) = \begin{cases} \min(0.95, \alpha_{\text{stack}}), & M < 253 \\ \min(0.95, \alpha_{\text{stack}}) \cdot \max\left(0.0,\; \frac{255 - M}{2.0}\right), & M \ge 253 \end{cases}$$
  - **Reverse Alpha-Blend**:
    $$I_{\text{clean}, c}(x, y) = \text{clamp}_{[0, 255]}\left(\frac{I_{\text{obs}, c}(x, y) - \alpha_{\text{eff}}(x, y) \cdot 255}{1 - \alpha_{\text{eff}}(x, y)}\right)$$
  - **Tangential De-Ringing**: Along the perimeter (`0.005 < α_stack < 0.18`), negative JPEG undershoot below `min(I_north, I_south) - 8` is softly blended (`0.5 * I_clean + 0.5 * refMin`) to suppress dark ringing halos.

---

## 7. Diagnostic Heatmaps & Live Visualization (`js/zoom-canvas.js`, `js/telemetry-console.js`)

1. **Split Before/After (`split`)**: Interactive vertical divider comparing immutable original pixels vs. `cleanedImageData`, with dashed cyan search-region boundary and per-layer bounding boxes.
2. **Mask Overlay (`mask`)**: Renders $\alpha_{\text{stack}}(x, y) > 0.005$ in neon green (`RGBA(57, 255, 20, α*320)`) directly over the image.
3. **4× Diff Heatmap (`diff`)**: Computes `min(255, 4 * |I_obs - I_clean|)` per RGB channel. Untouched pixels render as pure black `(0, 0, 0)`, proving zero collateral modification outside the watermark silhouette.
4. **Side-by-Side Loupe (`loupe`)**: Zooms directly onto the active detection's bounding box (`+40 px` padding) for side-by-side `ORIGINAL` vs. `CLEANED` inspection.
5. **Live Pixel Probe (`probePixel`)**: On canvas hover, computes exact `(x, y)` `obsRGB`, per-layer `α_k`, `α_stack`, `α_eff`, `cleanRGB`, `ΔI`, and pixel status (`Untouched`, `Reverse-Blended`, `Highlight-Guarded`, or `De-Ringed`).
