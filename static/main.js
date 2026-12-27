/* VOP Module:     main.js
Description:    Frontend logic.
*/

/*
#
###########################################################################
#
#                                   VOP
#                       Copyright (C) 2025  jmalmsten
#
#     This program is free software: you can redistribute it and/or modify 
#     it under the terms of the GNU Affero General Public License as 
#     published by the Free Software Foundation, either version 3 of the 
#     License, or (at your option) any later version.
#
#     This program is distributed in the hope that it will be useful, but 
#     WITHOUT ANY WARRANTY; without even the implied warranty of 
#     MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU 
#     Affero General Public License for more details.
#
#     You should have received a copy of the GNU Affero General Public 
#     License along with this program.  If not, see 
#     <http://www.gnu.org/licenses/>.
#
#     Source code for this application can be found at 
#     https://github.com/jmalmsten/VOP
#
###########################################################################

*/

let local_sync_ts = 0; 
let mdsMasterCount = 0;
let sssMasterCount = 0;
let dreMasterCount = 0;
// BRK keyframe counter. Same role as dreMasterCount / sssMasterCount:
// incremented on add, used as the suffix in input IDs (brk_f1, brk_f2...).
// Not decremented on delete - if a user deletes row 3 of 5, the
// remaining rows keep IDs 1,2,4,5 and the next add becomes 6. That's
// fine because IDs only need uniqueness, not contiguity. Rehydration
// from saved jobs scans for highest-numbered ID and rebuilds enough
// rows to cover it.
let brkMasterCount = 0;
let isFirstLoad = true;
let isEngineRunning = false;
// Tracks the last heartbeat frame we refreshed the live preview
// so we reload probe_live.jpg only when the engine advances to a new
// frame rather than on every 1s poll. -1 = "no job seen yet / reset".
let _lastLivePreviewFrame = -1;
let currentMode = 'SSS'; // <-- tracks the current active mode and sets the initial default.

// Initialize the dropdown listener when the DOM loads
document.addEventListener('DOMContentLoaded', () => {
    // Repaint the luma waveform whenever a new preview JPEG
    // decodes. Every probe/preview/live-frame path swaps #probe_img.src,
    // and they all fire this one 'load' event - so this single listener
    // covers all of them.
    const _wfImg = document.getElementById('probe_img');
    if (_wfImg) _wfImg.addEventListener('load', drawWaveforms);

    const modeSelect = document.getElementById('smear_mode');
    if (modeSelect) {
        currentMode = modeSelect.value;
        toggleSheetVisibility();
        
        // MODE SWITCH HANDLER
        //
        // Non-destructive: switching modes only updates which sheet is
        // visible and which mode the engine will dispatch on. The other
        // modes' keyframe rows stay in the DOM (hidden via wrapper
        // display:none) and their values stay in current_job.json
        // keyed by their mode prefix (mds_*, sss_*, dre_*, brk_*).
        // So switching SSS -> MDS -> SSS is round-trip-safe: your SSS
        // keyframes are still there when you come back.
        //
        // The earlier version of this handler popped a confirm() and
        // wiped sheet bodies on OK. Browsers suppress repeated confirms
        // on the same page after the first one, which made the dropdown
        // un-switchable (the suppressed confirm returns false, the
        // cancel branch fired, and 'this.value = currentMode' snapped
        // the dropdown back). The destructive model was also wrong on
        // its own terms - there's no reason mode switching needs to be
        // a one-way operation. Nuke Job already exists for the
        // "I want a clean slate" use case.
        modeSelect.addEventListener('change', function(e) {
            kfExitMove(); // a keyframe in move mode belongs to the sheet we are
            currentMode = this.value;
            toggleSheetVisibility();
            saveJob();
        });
    }
});


// FULL SCREEN TOGGLE
// Checks if a full-screen element already exists. If not, it requests it; if one does exist, it exits.
function toggleFullscreen(element) {
    if (!element) return;
    
    if (!document.fullscreenElement) {
        element.requestFullscreen().catch(err => {
            console.error(`Error attempting to enable fullscreen: ${err.message}`);
        });
    } else {
        document.exitFullscreen();
    }
}

function toggleSheetVisibility() {
    const mdsWrap = document.getElementById('mds_wrapper');
    const sssWrap = document.getElementById('sss_wrapper');
    const dreWrap = document.getElementById('dre_wrapper');
    const brkWrap = document.getElementById('brk_wrapper');
    // BRK MODE BODY CLASS
    //
    // Drives the visibility of any element with the
    // .brk-constants class (currently bracket_count and
    // bracket_stops in the Hardware Constants column). See
    // static/style.css for the matching rule. Done via a body
    // class rather than per-element classList toggles so that
    // future BRK-only controls added anywhere in the DOM are
    // covered automatically - just add .brk-constants to them
    // and they're picked up for free.
    // Body classes drive CSS-only visibility for mode-scoped controls
    // that live in the DOM unconditionally (so collectParams() always
    // captures their values) but should only be VISIBLE in their mode.
    // Currently: .brk-constants and .brk-probe-controls key off
    // body.brk-mode; .dre-probe-controls keys off body.dre-mode.
    // See static/style.css for the matching rules.
    document.body.classList.toggle('brk-mode', currentMode === 'BRK');
    document.body.classList.toggle('dre-mode', currentMode === 'DRE');
    if (mdsWrap) mdsWrap.style.display = (currentMode === 'MDS') ? 'block' : 'none';
    if (sssWrap) sssWrap.style.display = (currentMode === 'SSS') ? 'block' : 'none';
    if (dreWrap) dreWrap.style.display = (currentMode === 'DRE') ? 'block' : 'none';
    if (brkWrap) brkWrap.style.display = (currentMode === 'BRK') ? 'block' : 'none';
}

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.avi', '.mkv', '.webm']);

async function uploadFile(inputId, textId, endpoint) {
    const file = document.getElementById(inputId).files[0];
    if(!file) return;

    const ext = '.' + file.name.split('.').pop().toLowerCase();
    const isVideo = VIDEO_EXTS.has(ext);
    const textEl = document.getElementById(textId);

    if (isVideo) {
        textEl.value = 'EXTRACTING FRAMES - PLEASE WAIT...';
    }

    const formData = new FormData();
    formData.append('file', file);

    try {
        const resp = await fetch(endpoint, { method: 'POST', body: formData });
        const data = await resp.json();
        // Show the original filename so the user knows what was loaded
        textEl.value = data.filename;
        
        // If the response carries a PAR recommendation (Cam Mag does
        // this; PM / BP don't), render it as a clickable readout
        // below the filename. Same UX pattern as the Noise Crusher's
        // measured-value link: span with .noise-clickable, click
        // copies the values into the target fields.
        //
        // We look the recommendation container up by a fixed ID
        // because there's only one Cam Mag block - if more upload
        // endpoints grow recommendations in the future this can be
        // generalized to a per-target mapping.
        const parEl = document.getElementById('cam_mag_par_recommendation');
        if (parEl) {
            // Clear any prior recommendation first - a fresh upload
            // supersedes whatever was shown for the previous reel.
            parEl.innerHTML = '';
            
            if (data.recommended_par) {
                const px = data.recommended_par.par_x;
                const py = data.recommended_par.par_y;
                // Format with up to 4 decimals, trimming trailing zeros
                // for readability ("1.185" not "1.1850").
                const fmt = (n) => parseFloat(n.toFixed(4)).toString();
                parEl.innerHTML = `Recommended PAR: <span class="noise-clickable" title="Click to apply to Hardware Constants PAR fields">${fmt(px)} : ${fmt(py)}</span>`;
                
                // Wire the click. Listener attached after innerHTML
                // because the span doesn't exist until the parse.
                parEl.querySelector('.noise-clickable').addEventListener('click', () => {
                    const parX = document.getElementById('par_x');
                    const parY = document.getElementById('par_y');
                    if (parX && parY) {
                        parX.value = fmt(px);
                        parY.value = fmt(py);
                        // Fire the existing onchange handler so the
                        // sync pipeline picks up the new PAR values
                        // and re-renders Proj Probe / Comp View etc.
                        // par_x/par_y have onchange="triggerSync()" in
                        // index.html, but assigning .value doesn't
                        // trigger that - we have to dispatch manually.
                        parX.dispatchEvent(new Event('change', { bubbles: true }));
                        parY.dispatchEvent(new Event('change', { bubbles: true }));
                    }
                });
            }
        }
        
        await saveJob();
    } catch(e) {
        console.error("Upload failed", e);
        textEl.value = 'UPLOAD FAILED';
    }
}    
    
/* TARGET AR -> PAR helper
 *
 * Anamorphic convenience calculator. The user types the final aspect
 * ratio they want the PROJECTED image to read as (Target AR, e.g.
 * 2.2 : 1) and presses CALC PAR. We divide that target aspect by the
 * projection monitor's own aspect ratio - read live from the panel's
 * EDID via /display_info, so it's correct whether the panel is 3:2,
 * 16:9, 4:3 or anything else - and write the resulting squeeze into
 * the existing par_x / par_y fields.
 *
 * Why divide (not multiply): PAR is the squeeze the engine applies so
 * that a frame rendered to fill the monitor-aspect panel reads as the
 * target aspect once unsqueezed in post:
 *     PAR = target_aspect / monitor_aspect
 * Example: 2.2:1 target on a 3:2 (1.5) panel -> 2.2 / 1.5 = 1.4667,
 * i.e. par_x = 1.4667, par_y = 1.
 *
 * We reuse the EXACT convention vop.py uses for its Cam Mag
 * "recommended PAR": ratio >= 1 goes in par_x (squeeze X) with par_y
 * = 1; ratio < 1 puts the inverse in par_y (squeeze Y) with par_x = 1,
 * so neither field ever drops below 1.0 - how a cinematographer
 * naturally reads an anamorphic squeeze.
 *
 * The Target AR inputs are NOT persisted: they're scratch values for
 * this one calculation. Only par_x / par_y are saved, and they already
 * carry onchange (saveJob), which the dispatched 'change' events below
 * trigger for us. Engine and job schema stay untouched.
 */
async function applyTargetAR() {
    // 1. Read + validate the two Target AR inputs. The (x > 0) guards turn
    //    blank / NaN / non-positive entries into a clean no-op rather than
    //    poisoning the math with NaN or a divide-by-zero.
    const tx = parseFloat(document.getElementById('target_ar_x')?.value);
    const ty = parseFloat(document.getElementById('target_ar_y')?.value);
    if (!(tx > 0) || !(ty > 0)) {
        console.error('Target AR: both X and Y must be positive numbers.');
        return;
    }

    // 2. Get the projection monitor's size straight from EDID. /display_info
    //    returns the engine's EDID-published panel dimensions (cached
    //    server-side after the first read). We fetch on demand rather than
    //    caching client-side: the call is cheap and it guarantees we never
    //    act on a stale panel size if the monitor was swapped mid-session.
    let monW, monH;
    try {
        const r = await fetch('/display_info');
        const info = await r.json();
        monW = info.monitor_w;
        monH = info.monitor_h;
    } catch (e) {
        console.error('Target AR: could not read /display_info', e);
        alert('Could not read the projection monitor size from the engine. Is the engine running?');
        return;
    }
    if (!(monW > 0) || !(monH > 0)) {
        console.error('Target AR: /display_info returned an unusable size', monW, monH);
        return;
    }

    // 3. The squeeze math: target_aspect / monitor_aspect, then split into
    //    the >=1 / <1 convention described in the header comment.
    const targetAspect = tx / ty;
    const monAspect     = monW / monH;
    const ratio         = targetAspect / monAspect;

    let parX, parY;
    if (ratio >= 1.0) {
        parX = ratio;   // squeeze X
        parY = 1.0;
    } else {
        parX = 1.0;
        parY = 1.0 / ratio;   // squeeze Y, kept >= 1.0
    }

    // 4. Round to 4 dp to match par_x/par_y step="0.0001" and vop.py's
    //    recommended_par formatting. parseFloat(...toFixed) also trims
    //    trailing zeros so "1.5000" reads as "1.5".
    const fmt = (n) => parseFloat(n.toFixed(4)).toString();

    // 5. Write into the real PAR fields and dispatch 'change' so the existing
    //    save/sync pipeline picks up the new squeeze (writes current_job.json,
    //    re-renders Proj Probe / Comp View). Assigning .value alone does NOT
    //    fire the field's onchange - same manual-dispatch trick the Cam Mag
    //    recommended-PAR click handler uses.
    const parXEl = document.getElementById('par_x');
    const parYEl = document.getElementById('par_y');
    if (parXEl && parYEl) {
        parXEl.value = fmt(parX);
        parYEl.value = fmt(parY);
        parXEl.dispatchEvent(new Event('change', { bubbles: true }));
        parYEl.dispatchEvent(new Event('change', { bubbles: true }));
    }
}

/* Silent state save. POSTs the current DOM state to /save_job, which
 * writes current_job.json to disk WITHOUT dispatching the engine.
 *
 * This is what every "input changed" handler now calls. Previously
 * those handlers called triggerSync(), which fired /preview - the
 * engine then queued a Proj Probe render every time the user typed
 * a number, picked a dropdown, etc. That was the source of the
 * "I pressed CAM VIEW but it ran a probe first" behavior: the probe
 * was already queued from the input change a moment earlier.
 *
 * Auto-save of UI state is still preserved (it's how a phone/laptop/
 * desktop can pick up where the other left off), but the visible
 * preview only refreshes when the user explicitly asks for it via
 * the PROJ PROBE / CAM VIEW / COMP VIEW buttons.
 */

// True only while the first-load rebuild is running. Guards savedJob so the
// rebuild's temporary rows (created with default values, before the saved
// values are filled in) can never be written to the server.
let isHydrating = false;

async function saveJob() {
    if (isHydrating) return; // rebuild in progress: nothing real to save
    local_sync_ts = Date.now();
    await fetch('/save_job', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(collectParams())
    });
}

/* LOOP LUT CHECKBOX AVAILABILITY
 * The "Loop LUT" checkbox in the Execute panel only makes sense once a loop
 * LUT has been built on the Calibration page. This asks the server whether
 * one exists (/calibration_state carries loop_lut_meta after a successful
 * build) and greys the checkbox out when it does not.
 * 
 * If there is no LUT but the box was ticked (a saved job on another machine,
 * or the LUT file was removed), it is unticked and the job re-saved, so the
 * saved job never claims a correction that will not be applied.
 * 
 * Called after the first-load hydration (the saved tick has just been
 * restored by then) and after every LUT build finishes.
 */
async function refreshLoopLutControl(){
    const box = document.getElementById('loop_lut_on');
    if (!box) return;

    let haveLut = false;
    try {
        const r  = await fetch('/calibration_state');
        const st = await r.json();
        haveLut  = !!(st && st.loop_lut_meta);
    } catch (e) {
        // Server unreachable: leave the box as it is. The next call
        // (or the engine's own check) sorts it out.
        return;
    }

    box.disabled = !haveLut;
    if (!haveLut && box.checked){
        box.checked = false;
        saveJob();
    }
}

/* Back-compat alias for triggerSync(). The codebase used to wire every
 * input's onchange to this name, and some dynamically-added inputs
 * (BRK / MDS keyframe rows, eventually anything still referencing it)
 * may still call it. Rather than chase every call site at once, we
 * point it at saveJob so anything we missed silently does the safe
 * thing - save state, don't dispatch the engine.
 *
 * Marked for removal in a future cleanup pass once every reference
 * in the tree is verifiably gone.
 */
async function triggerSync() {
    return saveJob();
}

function collectParams() {
    const p = { last_sync: local_sync_ts };
    document.querySelectorAll('input, select').forEach(el => {
        // Guard: fields marked data-no-job are machine settings, not job
        // data (the Projection Res dropdown). Saving them into
        // current_job.json would make a job file carry one screen's
        // resolution to another, and the server owns that value anyway.
        if (el.hasAttribute('data-no-job')) return;

        // Guard: Do not collect data from file inputs
        if (el.id && el.type !== 'file') {
            let val = el.type === 'checkbox' ? el.checked : el.value;
            
            // Cast string booleans back to native JavaScript booleans for the Python backend
            if (val === 'true') val = true;
            if (val === 'false') val = false;
            
            p[el.id] = val;
        }
    });

    // ADM (Animation Desk Mode) on/off state. Injected here rather than
    // read from a field because the state lives on <body> as a class, not
    // in a form element (same reasoning as the adm_hold flag in runTask).
    // Riding EVERY collect means every save path - explicit saveJob, a
    // field's triggerSync, any engine dispatch - keeps current_job.json's
    // copy fresh, and the first-load hydration restores the toggle from
    // it after a browser refresh. Native boolean, matching how checkbox
    // values collect.
    //
    // NOT to be confused with adm_hold: adm_enabled is persistent job
    // state ("the mode is on"), adm_hold is a per-dispatch command
    // ("cache and hold this one render"). Distinct names on purpose.
    p.adm_enabled = document.body.classList.contains('adm-mode');

    return p;
}

/* ============================================================
   PROJECTION RESOLUTION DROPDOWN
   ------------------------------------------------------------
   The list comes from /display_modes, which reads the panel's mode
   list (its EDID as probed by the kernel) and says which entry is
   live. Picking one POSTs to /display_mode, which saves the choice
   and restarts the engine so it opens the screen at that size.

   Everything downstream that does aspect math (Target AR, Fit/Fill
   FOV, the framing overlay, Cam Mag ingest) asks the server for the
   monitor size on demand, so they follow the new size by
   themselves once the engine is back up.
   ============================================================ */

/* Fill the dropdown from the server and select the mode that is
   actually running. Also the "re-sync with reality" step after every
   change: if the engine refused or substituted a mode, the dropdown
   ends up showing what the screen is really doing. */
async function loadDisplayModes() {
    const sel = document.getElementById('display_mode');
    if (!sel) return;

    let info;
    try {
        const r = await fetch('/display_modes');
        info = await r.json();
    } catch (e) {
        console.error('Projection Res: could not read /display_modes', e);
        return;                     // leave the dropdown as it was
    }

    sel.innerHTML = '';
    if (!info.modes || info.modes.length === 0) {
        // Nothing connected, or sysfs unreadable. Say so instead of
        // showing an empty box that looks broken.
        const none = document.createElement('option');
        none.value='';
        none.textContent = 'No modes found';
        sel.appendChild(none);
        sel.disabled = true;
        return;
    }

    for (const m of info.modes) {
        const opt = document.createElement('option');
        opt.value = m.name;                 // e.g. "1920x1080" or "1920x1080i"
        // Naive on purpose: every mode is listed. The labels make it
        // easy to see which entries to cull later.
        opt.textContent = m.name + (m.native ? ' - native' : '') + (m.interlaced ? ' - interlaced' : '');
        sel.appendChild(opt);
    }

    // Fill the SSC controls from the same payload so one fetch keeps the
    // whole "Projection" block in sync with the server.
    syncSSCControls(info.ssc);
    
    sel.value = info.selected;
    // Remembered so a failed change can snap back, and so the change
    // handler can ignore a "change" to the value that is already live.
    sel.dataset.current = sel.value;
    sel.disabled = false;
}

/* SCREEN STRETCH CORRECTION (SSC) ---------------------------------
   Reveal the dropdown / custom boxes through body classes (the same
   mechanism as brk-mode /dre-mode), so the CSS owns what is visible. */
function applySSCVisibility() {
    const on = document.getElementById('ssc_enabled')?.checked;
    const custom = document.getElementById('ssc_source')?.value === 'custom';
    document.body.classList.toggle('ssc-on', !!on);
    document.body.classList.toggle('ssc-custom', !!(on && custom))
}

/* Pushes server state into the controls. Called from loadDisplayModes(),
   so the controls always show what the server actually has stored. */
function syncSSCControls(ssc) {
    if (!ssc) return;
    document.getElementById('ssc_enabled').checked = !!ssc.enabled;
    document.getElementById('ssc_source').value = ssc.source;
    document.getElementById('ssc_x').value = ssc.x;
    document.getElementById('ssc_y').value = ssc.y;
    applySSCVisibility();
}

/* Shared handler for all four SSC controls. No engine restart is needed:
   the engine re-reads the setting on its next task / idle frame. */
async function changeSSC() {
    applySSCVisibility();
    const x = parseFloat(document.getElementById('ssc_x').value);
    const y = parseFloat(document.getElementById('ssc_y').value);
    // A half-typed custom ratio must not be sent (the server would reject
    // it): wait until both boxes hold positive numbers.
    if (!(x > 0) || !(y > 0)) return;
    try {
        const r = await fetch('/display_ssc', {
            method: 'POST',
            headers: {'content-type': 'application/json'},
            body: JSON.stringify({
                enabled: document.getElementById('ssc_enabled').checked,
                source:  document.getElementById('ssc_source').value,
                x: x, y: y
            })
        });
        if (!r.ok) {
            const data = await r.json();
            alert(data.message || 'Could not save the Screen Stretch Correction settings.');
        }
    } catch (e) {
        console.error('SSC: request failed', e);
    }

    // Re-sync: shows what the server really stored, and the framing overlay
    // (drawn for the old glass shape) is redrawn. Target AR / Fit F_OV_ are
    // buttons the user re-presses on purpose, so we leave their output alone.
    await loadDisplayModes();
    if (typeof framing !== 'undefined') framing.refreshOverlay();
}

/* onchange handler. The engine restart takes several seconds and
   blanks the projection monitor, so the dropdown is locked until the
   server reports back. */
async function changeDisplayMode(sel) {
    const wanted = sel.value;
    if (!wanted || wanted === sel.dataset.current) return;

    sel.disabled = true;
    try {
        const r = await fetch('/display_mode', {
            method: 'POST',
            headers: {'content-type': 'application/json'},
            body: JSON.stringify({mode: wanted})
        });
        const data = await r.json();

        if (!r.ok) {
            // 400 = mode not offered, 409 = engine busy with a job,
            // 504 = the new engine did not report back in time.
            alert(data.message || 'Could not change the projection resolution.');
        } else {
            // The panel (or SDL) may have given a different size than we
            // asked for. That is exactly what the trial-and-error here is
            // meant to uncover, so say it out loud.
            const asked = wanted.match(/^(\d+)x(\d+)/);
            if (asked && (parseInt(asked[1], 10) !== data.width || parseInt(asked[2], 10) !== data.height)) {
                alert('The engine could not open ' + wanted + ' and is running ' +
                      data.width + 'x' + data.height + ' instead.');
            }
        }
    } catch (e) {
        console.error('Projection Res: request failed', e);
        alert('Lost contact with the VOP server while changing the resolution.');
    }

    // Success or not, re-sync from the server so the dropdown can't
    //claim a mode that isn't live.
    await loadDisplayModes();

    // The calibration page's framing overlay was drawn for the old
    // panel aspect. refreshOverlay() fetches on demand and returns
    // quietly if the calibration page isn't in the DOM. typeof guard:
    // framing is declared further down this file.
    if (typeof framing !== 'undefined') framing.refreshOverlay();
}

// Same ready-state pattern as the calibration init near the bottom of
// this file: works whether or not DOMContentLoaded has already fired.
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', loadDisplayModes);
} else {
    loadDisplayModes();
}

async function runTask(type) {
    const params = collectParams();

    // ADM projection hold: when ADM is on, a Proj Probe doubles as "light
    // this frame's composite on the panel and KEEP it there" - the engine
    // caches what it just rendered and holds it through idle. Injected
    // here (not in collectParams) because ADM state lives on <body> as a
    // class, not in a form field. Deliberately 'preview' only: Cam Probe /
    // Comp Probe inspect latents in the browser and must not touch what's
    // on the projection panel.
    if (type === 'preview' && document.body.classList.contains('adm-mode')) {
        params.adm_hold = true;
    }

    await fetch(`/${type}`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(params)});
    // comp_preview writes to the same /static/probe_live.jpg as the
    // other two preview types, so it gets the same image-reload treatment.
    if (type === 'preview' || type === 'cam_preview' || type === 'comp_preview') {
        document.getElementById('probe_img').src = '/static/probe_live.jpg?t=' + Date.now();

        // Update the per-gate readouts to the frame these actions previewed.
        // Unlike Cam Probe, these dispatch the engine asynchronously and return
        // {"status":"started"} with no gate data, so we resolve the gates via
        // the dedicated /gate_readout route using the SAME params we just sent.
        // Without this the readout falls back to the idle /status value (frame
        // 1) on the next poll - the "snaps to 0001" bug. Fire-and-forget; a
        // failure just leaves the last-known numbers rather than throwing.
        try {
            const gr = await fetch('/gate_readout', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(params)
            });
            const gd = await gr.json();
            if (gd && gd.gates) { setGateTotals(gd.gates); setGateCurrents(gd.gates); }
        } catch (e) {
            console.error("Gate readout update failed for " + type + ":", e);
        }
    }
}

/* Cam Probe: read the existing latent TIFF for the current probe frame
 * from CamMag, convert to JPG, and show it in the preview window.
 *
 * If no latent exists for this frame, the backend writes a clearly-marked
 * placeholder JPG to probe_live.jpg instead - so from the frontend's
 * perspective Cam Probe always succeeds and always produces a fresh JPG.
 * That keeps this handler trivially shaped: post, then cache-bust.
 *
 * Cam Probe runs as a plain Flask request (no engine dispatch) so it's
 * fast and works even while the engine is busy with a long Execute job.
 */
async function runCamProbe() {
    const resp = await fetch('/cam_probe', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(collectParams())
    });
    // Cache-bust the preview image so the browser fetches the freshly
    // written JPG instead of serving the stale one.
    document.getElementById('probe_img').src = '/static/probe_live.jpg?t=' + Date.now();

    // Update the per-gate readouts to the frame we just probed. The response
    // carries where each gate's playhead lands for this frame; totals come
    // through here too but the poll loop keeps those fresh regardless.
    try {
        const data = await resp.json();
        if (data && data.gates) {
            setGateTotals(data.gates);
            setGateCurrents(data.gates);
        }
    } catch (e) {
        // A probe with no JSON body (shouldn't happen) just leaves the
        // readouts as-is rather than throwing in the click handler.
        console.error("Cam Probe gate readout update failed:", e);
    }
}

// ============================================================
//  WAVEFORM SCOPES
// ------------------------------------------------------------
//  Two stacked scopes, both DISPLAY-REFERRED (they read the 8-bit
//  preview JPEG, not the linear 16-bit latent):
//
//    TOP  (#luma_wf) - luma waveform. Rec.709 brightness only,
//                      monochrome glow (alpha carries intensity).
//    BOT  (#rgb_wf)  - RGB OVERLAY. The three channels are plotted
//                      additively into ONE space, so the trace
//                      shows column brightness AND colour: where
//                      all three stack -> white; where one channel
//                      dominates -> its hue. (Overlay, not a
//                      side-by-side parade - the panel's too narrow
//                      for three lanes.) Here brightness lives in
//                      the COLOUR components (that's what makes the
//                      additive mix work); alpha is just an on/off
//                      mask so empty cells stay transparent.
//
//  Both rasters are built from a SINGLE downscale + read.
// ============================================================

const WF_COLS = 256;   // horizontal: image columns resolved (image resampled to this)
const WF_VALS = 256;   // vertical: intensity bins. JPEG is 8-bit so 256 is exact.
const WF_ROWS = 256;   // image rows sampled per column (more = denser trace)

// Per-hit brightness. Higher = sparse near-clip pixels show sooner, but dense
// areas bloom to solid faster (losing density detail). Tune to taste.
const WF_GAIN = 16;

// Luma trace tint - alpha carries the brightness, panel shows through.
const WF_R = 120, WF_G = 255, WF_B = 140;

let _wfScratch = null;

function drawWaveforms() {
    const img   = document.getElementById('probe_img');
    const lumaC = document.getElementById('luma_wf');
    const rgbC  = document.getElementById('rgb_wf');
    // naturalWidth is 0 until the first real decode - bail until then.
    if (!img || !lumaC || !rgbC || !img.naturalWidth) return;

    // ---- shared downscale + single read ------------------------------
    if (!_wfScratch) {
        _wfScratch = document.createElement('canvas');
        _wfScratch.width  = WF_COLS;
        _wfScratch.height = WF_ROWS;
    }
    const sctx = _wfScratch.getContext('2d', { willReadFrequently: true });
    // Native downscale of the WHOLE preview in one call. drawImage reads the
    // decoded source bitmap, NOT the CSS object-fit letterboxing, so the black
    // display bars never enter the data.
    sctx.drawImage(img, 0, 0, WF_COLS, WF_ROWS);
    const src = sctx.getImageData(0, 0, WF_COLS, WF_ROWS).data;  // same-origin, no taint

    // ---- two fresh rasters (all transparent) -------------------------
    const lctx = lumaC.getContext('2d');
    const rctx = rgbC.getContext('2d');
    const lras = lctx.createImageData(WF_COLS, WF_VALS);
    const rras = rctx.createImageData(WF_COLS, WF_VALS);
    const lp = lras.data;   // luma raster
    const rp = rras.data;   // rgb-overlay raster

    for (let y = 0; y < WF_ROWS; y++) {
        const rowBase = y * WF_COLS * 4;
        for (let x = 0; x < WF_COLS; x++) {
            const s = rowBase + x * 4;
            const R = src[s], G = src[s + 1], B = src[s + 2];

            // -- LUMA scope: one point, alpha-glow in a fixed tint --------
            const v = (0.2126 * R + 0.7152 * G + 0.0722 * B + 0.5) | 0;
            const ld = ((WF_VALS - 1 - v) * WF_COLS + x) * 4;   // flip: black at bottom
            const la = lp[ld + 3] + WF_GAIN;
            lp[ld]     = WF_R;
            lp[ld + 1] = WF_G;
            lp[ld + 2] = WF_B;
            lp[ld + 3] = la > 255 ? 255 : la;

            // -- RGB OVERLAY: three points, each bumps only its component --
            const dR = ((WF_VALS - 1 - R) * WF_COLS + x) * 4;
            const nr = rp[dR]     + WF_GAIN; rp[dR]     = nr > 255 ? 255 : nr; rp[dR + 3] = 255;

            const dG = ((WF_VALS - 1 - G) * WF_COLS + x) * 4;
            const ng = rp[dG + 1] + WF_GAIN; rp[dG + 1] = ng > 255 ? 255 : ng; rp[dG + 3] = 255;

            const dB = ((WF_VALS - 1 - B) * WF_COLS + x) * 4;
            const nb = rp[dB + 2] + WF_GAIN; rp[dB + 2] = nb > 255 ? 255 : nb; rp[dB + 3] = 255;
        }
    }

    // ---- size backing stores once, then blit -------------------------
    if (lumaC.width  !== WF_COLS) lumaC.width  = WF_COLS;
    if (lumaC.height !== WF_VALS) lumaC.height = WF_VALS;
    if (rgbC.width   !== WF_COLS) rgbC.width   = WF_COLS;
    if (rgbC.height  !== WF_VALS) rgbC.height  = WF_VALS;
    lctx.putImageData(lras, 0, 0);
    rctx.putImageData(rras, 0, 0);
}

function panic() { 
    if (confirm("This stops whatever job is running. Are you sure?")) {
        fetch('/panic', {method: 'POST'}); 
    }
}

function nukeMag() { 
    // Wording updated for v0.12 - the Cam Mag now holds either
    // exposed latents (from Execute) OR an ingested video reel
    // (from the new Cam Mag UPLOAD), so the confirm text shouldn't
    // imply one or the other.
    if (confirm("This deletes everything in the Cam Mag (loaded reels or exposed latents). Are you sure? This cannot be undone.")){
        // Also clear the on-screen reel name immediately so the UI
        // doesn't show a phantom filename until the next /status poll.
        // The /nuke_mag route clears the server-side label too, so the
        // next poll won't repopulate it.
        const el = document.getElementById('cam_mag_filename');
        if (el) el.value = '';
        fetch('/nuke_mag', {method: 'POST'}); 
    }
}

function nukeProjMag() {
    if (confirm("This deletes whatever is in the Projector Magazine. Are you sure? This cannot be undone.")) {
        fetch('/nuke_proj_mag', {method: 'POST'});
        document.getElementById('image').value = '';
        saveJob();
    }
}

function nukeProjBiPack1() {
    if (confirm("This deletes whatever is in Projector BiPack 1. Are you sure? This cannot be undone.")) {
        fetch('/nuke_proj_bipack1', {method: 'POST'});
        document.getElementById('bipack1_image').value = '';
        saveJob();
    }
}

function nukeProjBiPack2() {
    if (confirm("This deletes whatever is in Projector BiPack 2. Are you sure? This cannot be undone.")) {
        fetch('/nuke_proj_bipack2', {method: 'POST'});
        document.getElementById('bipack2_image').value = '';
        saveJob();
    }
}

async function nukeJob() {
    if (confirm("Reset current session to default_job.json? This cannot be undone.")) {
        await fetch('/nuke_job', {method: 'POST'});
        window.location.reload(); // Triggers the fresh /status check
    }
}

/* Darkroom Processing: LAB/INVERT
 * Dispatches a background task to invert the mag of the latent image buffer.
 * Highly destructive: Overwrites the original files in CamMag.
 */
async function triggerLabInvert() {
    if (confirm("WARNING: LAB/INVERT\n\nThis will mathematically invert all exposedframes in the CamMag(acting as a negative). This overwrites the original files and is highly destructive. Are you sure you want to proceed?")){
        await fetch('/lab_invert', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(collectParams())
        });
    }
}

async function calcFitScale(scaleId, fitZId, magType, mode = "fit") {
    // mode: "fit"  = entire image visible inside frustum (letterbox/pillarbox)
    //       "fill" = frustum entirely covered by image (image overflows on short axis)
    const fov = parseFloat(document.getElementById('fov').value);
    const zDist = Math.abs(parseFloat(document.getElementById(fitZId).value)) || 1.0;

    // 1. Get the aspect ratio of the loaded image
    const aspectReq = await fetch(`/get_img_aspect?mag=${magType}`);
    const aspectData = await aspectReq.json();
    const imgAspect = aspectData.aspect || 1.777;

    // 2. Read the current PAR values from the GUI. We pull these at click time
    //    rather than relying on a cached job state so the FIT/FILL FOV buttons
    //    always reflect what the user is *currently* about to render with.
    //    If a user types 1.6 into par_x and immediately hits FIT FOV, the math
    //    needs to know about that 1.6 without a triggerSync round-trip first.
    //    Defaults to 1.0 mirror the Python-side defaults so any element-missing
    //    edge case (e.g. a future GUI variant without the PAR fields) still
    //    cleanly reproduces unsqueezed behavior.
    const parX = parseFloat(document.getElementById('par_x')?.value) || 1.0;
    const parY = parseFloat(document.getElementById('par_y')?.value) || 1.0;

    // 3. Ping the Python backend to calculate the exact static scale
    try {
        const fitReq = await fetch('/calculate_fit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                fov: fov,
                ref_z: zDist,
                aspect_ratio: imgAspect,
                mode: mode,
                par_x: parX,
                par_y: parY
            })
        });
        const fitData = await fitReq.json();

        if (fitData.status === 'ok') {
            document.getElementById(scaleId).value = fitData.scale.toFixed(4);
            console.log(`[VOP UI] ${magType.toUpperCase()} Scale ${mode.toUpperCase()} to: ${fitData.scale.toFixed(4)} (PAR ${parX}:${parY})`);
            await saveJob();
        } else {
            console.error("Fit Calc Error:", fitData.message);
        }
    } catch (e) {
        console.error("Failed to calculate fit", e);
    }
}

function addMDSKeyframe() {
    mdsMasterCount++; 
    const idx = mdsMasterCount;

    const existingRows = document.querySelectorAll('.mds-keyframe-group');
    const lastRow = existingRows.length > 0 ? existingRows[existingRows.length - 1] : null;
    // Default baseline. One block per layer for clarity. PM keeps its original
    // unsuffixed key names ('p', 'r', 'sp', 'sr', 'ep', 'er', 'pm_gate' etc.)
    // because PM was never asymmetric; only BP got numbered. BP1 inherits the
    // shape of the old single-BP defaults but with 'bp1_' / 'sbp1_' / 'ebp1_'
    // prefixes; BP2 is new and parallel.
    let vals = {
        m: "S", crn: false,
        // Master row spatial defaults
        p: "0,0,-1.0", r: "0,0,0",
        bp1_p: "0,0,-1.0", bp1_r: "0,0,0",
        bp2_p: "0,0,-1.0", bp2_r: "0,0,0",
        // Light + exposure
        c: "#ffffff", cg: "#ffffff", exp: "1.0", f: 1,
        // JK Printer defaults: empty gate (no anchor, just continue), 1:1 playback rate
        pm_gate: "",  pm_cam: "1",  pm_stp: "1",
        bp1_gate: "", bp1_cam: "1", bp1_stp: "1",
        bp2_gate: "", bp2_cam: "1", bp2_stp: "1",
        // Smear START row offsets (one set per layer)
        sp: "0,0,0", sr: "0,0,0",
        sbp1_p: "0,0,0", sbp1_r: "0,0,0",
        sbp2_p: "0,0,0", sbp2_r: "0,0,0",
        sc: "#ffffff", scg: "#ffffff",
        // Smear STOP row offsets (one set per layer)
        ep: "0,0,0", er: "0,0,0",
        ebp1_p: "0,0,0", ebp1_r: "0,0,0",
        ebp2_p: "0,0,0", ebp2_r: "0,0,0",
        ec: "#ffffff", ecg: "#ffffff"
    };

    if (lastRow) {
        // Scraper helpers: look up by selector inside the previous row's DOM
        const getV = (sel) => { const el = lastRow.querySelector(sel); return el ? el.value : ""; };
        const getC = (sel) => { const el = lastRow.querySelector(sel); return el ? el.checked : false; };
        
        // The previous-row scrape now uses explicit per-layer class hooks 
        // (.bp1-input, .bp2-input) rather than the old :not([id*="bp"]) trick.
        // The class-hook approach is clearer and also future-proof - adding a 
        // BP3 wouldn't break PM scrapes the way an [id*="bp"] filter eventually 
        // would once we run out of letters to negate on.
        vals = {
            m: getV('.mds-master-row select'),
            crn: getC('.mds-master-row input[type="checkbox"]'),
            // PM spatial - master row. The :not([id^="mds_pm_"]) excludes 
            // mds_pm_gate / mds_pm_cam / mds_pm_stp from accidentally being 
            // picked up by [id^="mds_p"] (which would otherwise match the 
            // 'pm_' prefix because "mds_p" is a prefix of "mds_pm_").
            p: getV('.mds-master-row input[id^="mds_p"]:not([id^="mds_pm_"]):not([id^="mds_bp1_"]):not([id^="mds_bp2_"])'),
            r: getV('.mds-master-row input[id^="mds_r"]:not([id^="mds_bp1_"]):not([id^="mds_bp2_"])'),
            // BP1/BP2 spatial - master row
            bp1_p: getV('.mds-master-row .bp1-input[id*="_p"]'),
            bp1_r: getV('.mds-master-row .bp1-input[id*="_r"]'),
            bp2_p: getV('.mds-master-row .bp2-input[id*="_p"]'),
            bp2_r: getV('.mds-master-row .bp2-input[id*="_r"]'),
            // Color selectors: Targets hidden hex fields within specific row types
            c: getV('.mds-master-row input[id^="mds_c"]:not([id*="cg"])[id$="_hex"]'),
            cg: getV('.mds-master-row input[id^="mds_cg"][id$="_hex"]'),
            exp: getV('.mds-master-row input[id*="mds_s"]'),
            f: parseInt(getV('.mds-master-row input[id*="_f"]')) + 1,
            
            // Smear START scrapes (one block per layer)
            sp: getV('.mds-smear-row:nth-child(2) input[id^="mds_start_p"]:not(.bp1-input):not(.bp2-input)'),
            sr: getV('.mds-smear-row:nth-child(2) input[id^="mds_start_r"]:not(.bp1-input):not(.bp2-input)'),
            sbp1_p: getV('.mds-smear-row:nth-child(2) .bp1-input[id*="_p"]'),
            sbp1_r: getV('.mds-smear-row:nth-child(2) .bp1-input[id*="_r"]'),
            sbp2_p: getV('.mds-smear-row:nth-child(2) .bp2-input[id*="_p"]'),
            sbp2_r: getV('.mds-smear-row:nth-child(2) .bp2-input[id*="_r"]'),
            sc: getV('.mds-smear-row:nth-child(2) input[id*="_c"][id$="_hex"]:not([id*="cg"])'),
            scg: getV('.mds-smear-row:nth-child(2) input[id*="_cg"][id$="_hex"]'),

            // Smear STOP scrapes (one block per layer)
            ep: getV('.mds-smear-row:nth-child(3) input[id^="mds_stop_p"]:not(.bp1-input):not(.bp2-input)'),
            er: getV('.mds-smear-row:nth-child(3) input[id^="mds_stop_r"]:not(.bp1-input):not(.bp2-input)'),
            ebp1_p: getV('.mds-smear-row:nth-child(3) .bp1-input[id*="_p"]'),
            ebp1_r: getV('.mds-smear-row:nth-child(3) .bp1-input[id*="_r"]'),
            ebp2_p: getV('.mds-smear-row:nth-child(3) .bp2-input[id*="_p"]'),
            ebp2_r: getV('.mds-smear-row:nth-child(3) .bp2-input[id*="_r"]'),
            ec: getV('.mds-smear-row:nth-child(3) input[id*="_c"][id$="_hex"]:not([id*="cg"])'),
            ecg: getV('.mds-smear-row:nth-child(3) input[id*="_cg"][id$="_hex"]'),
            // JK Printer scrape from previous row.
            // GATE: always blank on a NEW keyframe, even if the previous row anchored.
            //       Anchoring on every keyframe would prevent the playhead from
            //       accumulating the user's intended CAM:STP advancement between them.
            // CAM/STP: copy from the previous row so the chosen rate continues by default.
            pm_gate: "",
            pm_cam: getV('.mds-master-row input[id^="mds_pm_cam"]') || "1",
            pm_stp: getV('.mds-master-row input[id^="mds_pm_stp"]') || "1",
            bp1_gate: "",
            bp1_cam: getV('.mds-master-row input[id^="mds_bp1_cam"]') || "1",
            bp1_stp: getV('.mds-master-row input[id^="mds_bp1_stp"]') || "1",
            bp2_gate: "",
            bp2_cam: getV('.mds-master-row input[id^="mds_bp2_cam"]') || "1",
            bp2_stp: getV('.mds-master-row input[id^="mds_bp2_stp"]') || "1"
        };
    }

    const body = document.getElementById('mds_sheet_body');
    const row = document.createElement('div');
    row.className = 'mds-keyframe-group';
    row.innerHTML = `
        <div class="sheet-row mds-master-row">
            <div class="row-num">?</div>
            <input type="number" id="mds_f${idx}" value="${vals.f}">
            <select id="mds_m${idx}"><option value="S" ${vals.m==='S'?'selected':''}>S</option><option value="L" ${vals.m==='L'?'selected':''}>L</option></select>
            <input type="checkbox" id="mds_crn${idx}" ${vals.crn?'checked':''}>
            <div class="node-tag master">MST</div>
            <!-- JK printer inputs per layer. Each block of three (gate, cam, stp) is gated 
                 by its layer's pm-jk-cell / bp1-jk-cell / bp2-jk-cell class so CSS can 
                 collapse it when the corresponding layer is absent or disabled. -->
            <input type="number" step="1"           id="mds_pm_gate${idx}"  value="${vals.pm_gate}"  class="pm-jk-cell jk-input" placeholder="—">
            <input type="number" step="1" min="1"   id="mds_pm_cam${idx}"   value="${vals.pm_cam}"   class="pm-jk-cell jk-input">
            <input type="number" step="1"           id="mds_pm_stp${idx}"   value="${vals.pm_stp}"   class="pm-jk-cell jk-input">
            <input type="number" step="1"           id="mds_bp1_gate${idx}" value="${vals.bp1_gate}" class="bp1-jk-cell jk-input bp1-input" placeholder="—">
            <input type="number" step="1" min="1"   id="mds_bp1_cam${idx}"  value="${vals.bp1_cam}"  class="bp1-jk-cell jk-input bp1-input">
            <input type="number" step="1"           id="mds_bp1_stp${idx}"  value="${vals.bp1_stp}"  class="bp1-jk-cell jk-input bp1-input">
            <input type="number" step="1"           id="mds_bp2_gate${idx}" value="${vals.bp2_gate}" class="bp2-jk-cell jk-input bp2-input" placeholder="—">
            <input type="number" step="1" min="1"   id="mds_bp2_cam${idx}"  value="${vals.bp2_cam}"  class="bp2-jk-cell jk-input bp2-input">
            <input type="number" step="1"           id="mds_bp2_stp${idx}"  value="${vals.bp2_stp}"  class="bp2-jk-cell jk-input bp2-input">
            <input id="mds_p${idx}"     value="${vals.p}"     class="pm-spatial-cell">
            <input id="mds_r${idx}"     value="${vals.r}"     class="pm-spatial-cell">
            <input id="mds_bp1_p${idx}" value="${vals.bp1_p}" class="bp1-spatial-cell bp1-input">
            <input id="mds_bp1_r${idx}" value="${vals.bp1_r}" class="bp1-spatial-cell bp1-input">
            <input id="mds_bp2_p${idx}" value="${vals.bp2_p}" class="bp2-spatial-cell bp2-input">
            <input id="mds_bp2_r${idx}" value="${vals.bp2_r}" class="bp2-spatial-cell bp2-input">
            <input type="color" id="mds_c${idx}" value="${vals.c}" onchange="updateHex(this, 'mds_c${idx}_hex')">
            <input type="hidden" id="mds_c${idx}_hex" value="${vals.c}">
            <input type="color" id="mds_cg${idx}" value="${vals.cg}" onchange="updateHex(this, 'mds_cg${idx}_hex')">
            <input type="hidden" id="mds_cg${idx}_hex" value="${vals.cg}">
            <input type="number" step="0.1" id="mds_s${idx}" value="${vals.exp}">
            <button class="del-btn" onclick="this.parentElement.parentElement.remove(); reindexMDS(); saveJob();">X</button>
        </div>
        <div class="sheet-row mds-smear-row">
            <div></div><div></div><div></div><div></div>
            <div class="node-tag smear">STRT</div>
            <div class="pm-jk-cell"></div>
            <div class="pm-jk-cell"></div>
            <div class="pm-jk-cell"></div>
            <div class="bp1-jk-cell"></div>
            <div class="bp1-jk-cell"></div>
            <div class="bp1-jk-cell"></div>
            <div class="bp2-jk-cell"></div>
            <div class="bp2-jk-cell"></div>
            <div class="bp2-jk-cell"></div>
            <input id="mds_start_p${idx}"     value="${vals.sp}"     class="pm-spatial-cell">
            <input id="mds_start_r${idx}"     value="${vals.sr}"     class="pm-spatial-cell">
            <input id="mds_start_bp1_p${idx}" value="${vals.sbp1_p}" class="bp1-spatial-cell bp1-input">
            <input id="mds_start_bp1_r${idx}" value="${vals.sbp1_r}" class="bp1-spatial-cell bp1-input">
            <input id="mds_start_bp2_p${idx}" value="${vals.sbp2_p}" class="bp2-spatial-cell bp2-input">
            <input id="mds_start_bp2_r${idx}" value="${vals.sbp2_r}" class="bp2-spatial-cell bp2-input">
            <input type="color" id="mds_start_c${idx}" value="${vals.sc}" onchange="updateHex(this, 'mds_start_c${idx}_hex')">
            <input type="hidden" id="mds_start_c${idx}_hex" value="${vals.sc}">
            <div></div>
            <div></div>
            <div></div>
        </div>
        <div class="sheet-row mds-smear-row">
            <div></div><div></div><div></div><div></div>
            <div class="node-tag smear">STOP</div>
            <div class="pm-jk-cell"></div>
            <div class="pm-jk-cell"></div>
            <div class="pm-jk-cell"></div>
            <div class="bp1-jk-cell"></div>
            <div class="bp1-jk-cell"></div>
            <div class="bp1-jk-cell"></div>
            <div class="bp2-jk-cell"></div>
            <div class="bp2-jk-cell"></div>
            <div class="bp2-jk-cell"></div>
            <input id="mds_stop_p${idx}"     value="${vals.ep}"     class="pm-spatial-cell">
            <input id="mds_stop_r${idx}"     value="${vals.er}"     class="pm-spatial-cell">
            <input id="mds_stop_bp1_p${idx}" value="${vals.ebp1_p}" class="bp1-spatial-cell bp1-input">
            <input id="mds_stop_bp1_r${idx}" value="${vals.ebp1_r}" class="bp1-spatial-cell bp1-input">
            <input id="mds_stop_bp2_p${idx}" value="${vals.ebp2_p}" class="bp2-spatial-cell bp2-input">
            <input id="mds_stop_bp2_r${idx}" value="${vals.ebp2_r}" class="bp2-spatial-cell bp2-input">
            <input type="color" id="mds_stop_c${idx}" value="${vals.ec}" onchange="updateHex(this, 'mds_stop_c${idx}_hex')">
            <input type="hidden" id="mds_stop_c${idx}_hex" value="${vals.ec}">
            <div></div>
            <div></div>
            <div></div>
        </div>
        <hr class="section-divider">`;
    body.appendChild(row);
    kfDecorateRow(row); // btn +  "+" button in the left gutter
    reindexMDS();
}

function reindexMDS() {
    document.querySelectorAll('.mds-keyframe-group').forEach((group, i) => {
        group.querySelector('.row-num').innerText = i + 1;
    });
}

// addBRKKeyframe adds one row to the BRK exposure sheet.
//
// Field naming convention mirrors SSS/MDS where the column maps to
// an existing concept (POS, ROT, GATE, CAM, STP, gels) so the
// engine's spatial-transform and JK-printer parsing can reuse the
// existing code paths once the engine-side BRK mode branch is in
// place. The fields that DON'T map to existing concepts
// (per-job bracket_count and bracket_stops) are not per-keyframe;
// those land in the Hardware Constants section in.
//
// Fields per keyframe:
//   brk_f<n>                   frame number
//   brk_pm_gate<n>             PM JK gate frame number
//   brk_pm_cam<n>              PM JK camera index
//   brk_pm_stp<n>              PM JK step
//   brk_bp1_gate<n>            BP1 JK gate frame
//   brk_bp1_cam<n>             BP1 JK camera index
//   brk_bp1_stp<n>             BP1 JK step
//   brk_bp2_gate<n>            BP2 JK gate frame
//   brk_bp2_cam<n>             BP2 JK camera index
//   brk_bp2_stp<n>             BP2 JK step
//   brk_p<n>                   PM position (X,Y,Z as "x,y,z" string)
//                              (Naming matches SSS/MDS/DRE: PM is
//                              the implicit default layer, so its
//                              spatial fields drop the pm_ prefix.
//                              Bipack layers get explicit bp1_ /
//                              bp2_ prefixes below.)
//   brk_r<n>                   PM rotation (Pitch,Roll,Yaw)
//   brk_bp1_pos<n>             BP1 position
//   brk_bp1_rot<n>             BP1 rotation
//   brk_bp2_pos<n>             BP2 position
//   brk_bp2_rot<n>             BP2 rotation
//   brk_c<n>_hex               projector gel color
//   brk_cg<n>_hex              camera gel color
//
// The universal collectParams() walks all <input>/<select> elements
// and uses their IDs as JSON keys, so any new BRK field added here
// is automatically included in the saved job state - no separate
// serializer to maintain.
function addBRKKeyframe() {
    brkMasterCount++;
    const idx = brkMasterCount;

    // Suggest a frame number one ahead of the last keyframe. Matches
    // the SSS/MDS/DRE adders' affordance - users almost always want
    // sequential frames.
    const existingRows = document.querySelectorAll('.brk-keyframe-row');
    let suggestedFrame = 1;
    if (existingRows.length > 0) {
        const lastFrameInput = existingRows[existingRows.length - 1]
            .querySelector('input[id^="brk_f"]');
        if (lastFrameInput) {
            suggestedFrame = (parseInt(lastFrameInput.value) || 0) + 1;
        }
    }

    const row = document.createElement('div');
    row.className = 'sheet-row brk-keyframe-row';
    row.innerHTML = `
        <div>${idx}</div>
        <div><input type="number" id="brk_f${idx}" value="${suggestedFrame}" min="1"></div>

        <div class="pm-jk-cell"><input type="number" class="jk-input" id="brk_pm_gate${idx}" value="1" min="1"></div>
        <div class="pm-jk-cell"><input type="number" class="jk-input" id="brk_pm_cam${idx}" value="1" min="1"></div>
        <div class="pm-jk-cell"><input type="number" class="jk-input" id="brk_pm_stp${idx}" value="1" min="1"></div>

        <div class="bp1-jk-cell"><input type="number" class="jk-input bp1-input" id="brk_bp1_gate${idx}" value="1" min="1"></div>
        <div class="bp1-jk-cell"><input type="number" class="jk-input bp1-input" id="brk_bp1_cam${idx}" value="1" min="1"></div>
        <div class="bp1-jk-cell"><input type="number" class="jk-input bp1-input" id="brk_bp1_stp${idx}" value="1" min="1"></div>

        <div class="bp2-jk-cell"><input type="number" class="jk-input bp2-input" id="brk_bp2_gate${idx}" value="1" min="1"></div>
        <div class="bp2-jk-cell"><input type="number" class="jk-input bp2-input" id="brk_bp2_cam${idx}" value="1" min="1"></div>
        <div class="bp2-jk-cell"><input type="number" class="jk-input bp2-input" id="brk_bp2_stp${idx}" value="1" min="1"></div>

        <div class="pm-spatial-cell"><input type="text" id="brk_p${idx}" value="0,0,-1.0" placeholder="x,y,z"></div>
        <div class="pm-spatial-cell"><input type="text" id="brk_r${idx}" value="0,0,0" placeholder="p,r,y"></div>

        <div class="bp1-spatial-cell"><input type="text" class="bp1-input" id="brk_bp1_pos${idx}" value="0,0,-1.0" placeholder="x,y,z"></div>
        <div class="bp1-spatial-cell"><input type="text" class="bp1-input" id="brk_bp1_rot${idx}" value="0,0,0" placeholder="p,r,y"></div>

        <div class="bp2-spatial-cell"><input type="text" class="bp2-input" id="brk_bp2_pos${idx}" value="0,0,-1.0" placeholder="x,y,z"></div>
        <div class="bp2-spatial-cell"><input type="text" class="bp2-input" id="brk_bp2_rot${idx}" value="0,0,0" placeholder="p,r,y"></div>

        <div><input type="color" id="brk_c${idx}_hex" value="#ffffff" class="sheet-color-input"></div>
        <div><input type="color" id="brk_cg${idx}_hex" value="#ffffff" class="sheet-color-input"></div>

        <div><button onclick="this.closest('.brk-keyframe-row').remove(); saveJob();">×</button></div>
    `;

    // Wire every input/select in the new row to triggerSync on change,
    // matching the other adders' behavior so editing feels uniform
    // across modes.
    row.querySelectorAll('input, select').forEach(el => {
        el.addEventListener('change', triggerSync);
    });

    document.getElementById('brk_sheet_body').appendChild(row);
    kfDecorateRow(row); // btn + "+" button in the left gutter.
    triggerSync();
}

// addDREKeyframe adds one row to the DRE exposure sheet.
// 
// Field naming convention mirrors SSS (so the interpolator parser 
// can reuse the existing 'exp' track without special-casing): 
//     dre_f<n>        frame number
//     dre_m<n>        interpolation mode (S/L, matches SSS values)
//     dre_exp<n>      exposure seconds
//     dre_steps<n>    DRE step count (DRE-only)
//     dre_c<n>_hex    projector gel color
//     dre_cg<n>_hex   camera gel color
//
// The universal collectParams() walks all <input> and <select> 
// elements and uses their IDs as JSON keys, so there's no separate 
// serializer to update - any new DRE field added here is 
// automatically included in the saved job state.
function addDREKeyframe() {
    dreMasterCount++;
    const idx = dreMasterCount;
    
    // Suggest a frame number one ahead of the last keyframe. This 
    // matches the affordance the SSS adder has - users almost always 
    // want sequential frames and shouldn't have to type them.
    const existingRows = document.querySelectorAll('.dre-keyframe-row');
    let suggestedFrame = 1;
    if (existingRows.length > 0) {
        const lastFrameInput = existingRows[existingRows.length - 1]
            .querySelector('input[id^="dre_f"]');
        if (lastFrameInput) {
            suggestedFrame = (parseInt(lastFrameInput.value) || 0) + 1;
        }
    }
    
    const row = document.createElement('div');
    row.className = 'sheet-row dre-keyframe-row';
    row.innerHTML = `
        <div>${idx}</div>
        <div><input type="number" id="dre_f${idx}" value="${suggestedFrame}" min="1"></div>
        <div>
            <select id="dre_m${idx}">
                <option value="S" selected>S</option>
                <option value="L">L</option>
            </select>
        </div>
        <div><input type="number" id="dre_exp${idx}" value="1.0" step="0.1" min="0.1"></div>        <div><input type="number" id="dre_steps${idx}" value="256" step="1" min="2" max="1024"></div>
        <div><input type="color" id="dre_c${idx}_hex" value="#ffffff"></div>
        <div><input type="color" id="dre_cg${idx}_hex" value="#ffffff"></div>
        <div><button onclick="this.closest('.dre-keyframe-row').remove(); triggerSync();">×</button></div>
    `;
    
    // Wire every input in the new row to trigger a save after edit.
    // Matches the SSS adder's behavior so DRE feels identical to use.
    row.querySelectorAll('input, select').forEach(el => {
        el.addEventListener('change', triggerSync);
    });
    
    document.getElementById('dre_sheet_body').appendChild(row);
    kfDecorateRow(row);    // btn + "+" button in the left gutter
    triggerSync();
}

function addSSSKeyframe() {
    sssMasterCount++; 
    const idx = sssMasterCount;

    const existingRows = document.querySelectorAll('.sss-master-row');
    const lastRow = existingRows.length > 0 ? existingRows[existingRows.length - 1] : null;

    // SSS Base Defaults (Includes SD and PH; the smear-by-shutter knobs SSS
    // adds on top of the shared spatial/light/JK parameters).
    let vals = {
        m: "S", crn: false,
        p: "0,0,-1.0", r: "0,0,0",
        bp1_p: "0,0,-1.0", bp1_r: "0,0,0",
        bp2_p: "0,0,-1.0", bp2_r: "0,0,0",
        c: "#ffffff", cg: "#ffffff", exp: "1.0", sd: "1.0", ph: "0.5", f: 1,
        // JK Printer defaults: empty gate (no anchor, just continue), 1:1 playback rate
        pm_gate: "",  pm_cam: "1",  pm_stp: "1",
        bp1_gate: "", bp1_cam: "1", bp1_stp: "1",
        bp2_gate: "", bp2_cam: "1", bp2_stp: "1"
    };

    if (lastRow) {
        const getV = (sel) => { const el = lastRow.querySelector(sel); return el ? el.value : ""; };
        const getC = (sel) => { const el = lastRow.querySelector(sel); return el ? el.checked : false; };
        
        // Class-hook scrapes (.bp1-input / .bp2-input) for the same reasons as 
        // the MDS scraper above: clearer intent and future-proof against an 
        // eventual BP3 layer.
        // 
        // The :not([id^="sss_pm_"]):not([id^="sss_bp1_"]):not([id^="sss_bp2_"]) 
        // chain on the PM p/r scrapes is necessary because input[id^="sss_p"] 
        // would otherwise match sss_pm_gate / sss_pm_cam / sss_pm_stp - "sss_p" 
        // is also a prefix of "sss_pm". (This was a latent bug in the original 
        // single-BP code that was fixed in passing during the rename.)
        vals = {
            m: getV('select[id^="sss_m"]'),
            crn: getC('input[type="checkbox"]'),
            p: getV('input[id^="sss_p"]:not([id^="sss_pm_"]):not([id^="sss_bp1_"]):not([id^="sss_bp2_"])'),
            r: getV('input[id^="sss_r"]:not([id^="sss_bp1_"]):not([id^="sss_bp2_"])'),
            bp1_p: getV('.bp1-input[id^="sss_bp1_p"]'),
            bp1_r: getV('.bp1-input[id^="sss_bp1_r"]'),
            bp2_p: getV('.bp2-input[id^="sss_bp2_p"]'),
            bp2_r: getV('.bp2-input[id^="sss_bp2_r"]'),
            c: getV('input[id^="sss_c"][id$="_hex"]:not([id*="cg"])'),
            cg: getV('input[id^="sss_cg"][id$="_hex"]'),
            exp: getV('input[id^="sss_exp"]'),
            sd: getV('input[id^="sss_sd"]'),
            ph: getV('input[id^="sss_ph"]'),
            f: parseInt(getV('input[id^="sss_f"]')) + 1,
            // JK Printer scrape from previous row.
            // GATE: always blank on a NEW keyframe, even if the previous row anchored.
            //       Anchoring on every keyframe would prevent the playhead from
            //       accumulating the user's intended CAM:STP advancement between them.
            // CAM/STP: copy from the previous row so the chosen rate continues by default.
            pm_gate: "",
            pm_cam: getV('input[id^="sss_pm_cam"]') || "1",
            pm_stp: getV('input[id^="sss_pm_stp"]') || "1",
            bp1_gate: "",
            bp1_cam: getV('input[id^="sss_bp1_cam"]') || "1",
            bp1_stp: getV('input[id^="sss_bp1_stp"]') || "1",
            bp2_gate: "",
            bp2_cam: getV('input[id^="sss_bp2_cam"]') || "1",
            bp2_stp: getV('input[id^="sss_bp2_stp"]') || "1"
        };
    }

    const body = document.getElementById('sss_sheet_body');
    const row = document.createElement('div');
    row.className = 'sheet-row sss-master-row';
    
   
    row.innerHTML = `
        <div class="row-num">?</div>
        <input type="number" id="sss_f${idx}" value="${vals.f}">
        <select id="sss_m${idx}"><option value="S" ${vals.m==='S'?'selected':''}>S</option><option value="L" ${vals.m==='L'?'selected':''}>L</option></select>
        <input type="checkbox" id="sss_crn${idx}" ${vals.crn?'checked':''}>
        <input type="number" step="1"           id="sss_pm_gate${idx}"  value="${vals.pm_gate}"  class="pm-jk-cell jk-input" placeholder="—">
        <input type="number" step="1" min="1"   id="sss_pm_cam${idx}"   value="${vals.pm_cam}"   class="pm-jk-cell jk-input">
        <input type="number" step="1"           id="sss_pm_stp${idx}"   value="${vals.pm_stp}"   class="pm-jk-cell jk-input">
        <input type="number" step="1"           id="sss_bp1_gate${idx}" value="${vals.bp1_gate}" class="bp1-jk-cell jk-input bp1-input" placeholder="—">
        <input type="number" step="1" min="1"   id="sss_bp1_cam${idx}"  value="${vals.bp1_cam}"  class="bp1-jk-cell jk-input bp1-input">
        <input type="number" step="1"           id="sss_bp1_stp${idx}"  value="${vals.bp1_stp}"  class="bp1-jk-cell jk-input bp1-input">
        <input type="number" step="1"           id="sss_bp2_gate${idx}" value="${vals.bp2_gate}" class="bp2-jk-cell jk-input bp2-input" placeholder="—">
        <input type="number" step="1" min="1"   id="sss_bp2_cam${idx}"  value="${vals.bp2_cam}"  class="bp2-jk-cell jk-input bp2-input">
        <input type="number" step="1"           id="sss_bp2_stp${idx}"  value="${vals.bp2_stp}"  class="bp2-jk-cell jk-input bp2-input">
        <input id="sss_p${idx}"     value="${vals.p}"     class="pm-spatial-cell">
        <input id="sss_r${idx}"     value="${vals.r}"     class="pm-spatial-cell">
        <input id="sss_bp1_p${idx}" value="${vals.bp1_p}" class="bp1-spatial-cell bp1-input">
        <input id="sss_bp1_r${idx}" value="${vals.bp1_r}" class="bp1-spatial-cell bp1-input">
        <input id="sss_bp2_p${idx}" value="${vals.bp2_p}" class="bp2-spatial-cell bp2-input">
        <input id="sss_bp2_r${idx}" value="${vals.bp2_r}" class="bp2-spatial-cell bp2-input">
        <input type="color" id="sss_c${idx}" value="${vals.c}" onchange="updateHex(this, 'sss_c${idx}_hex')">
        <input type="hidden" id="sss_c${idx}_hex" value="${vals.c}">
        <input type="color" id="sss_cg${idx}" value="${vals.cg}" onchange="updateHex(this, 'sss_cg${idx}_hex')">
        <input type="hidden" id="sss_cg${idx}_hex" value="${vals.cg}">
        <input type="number" step="0.1" id="sss_exp${idx}" value="${vals.exp}">
        <input type="number" step="0.1" id="sss_sd${idx}" value="${vals.sd}">
        <input type="number" step="0.1" id="sss_ph${idx}" value="${vals.ph}">
        <button class="del-btn" onclick="this.parentElement.remove(); reindexSSS(); saveJob();">X</button>
    `;
    body.appendChild(row);
    kfDecorateRow(row);         // buttons + "+" button in the left gutter
    reindexSSS();
}

// Toggle column-visibility classes on the SSS and MDS sheet wrappers.
//
// Each layer (PM, BP1, BP2) has two independent reasons its columns might be
// hidden, so the CSS expands the grid template based on TWO orthogonal classes
// per layer:
//
//   .has-{layer}-video    - The layer holds a video sequence (>1 source frame),
//                           so the JK printer GATE/CAM/STP columns are useful.
//                           A single-frame still doesn't benefit from these knobs.
//
//   .layer-disabled-{layer} - The layer's eye toggle is closed. Both the JK 
//                             columns AND the POS/ROT columns collapse because
//                             a disabled layer can't be animated either.
//
// The two classes interact in CSS via :has() selectors - see style.css.
//
// Called from:
//   1. The 1Hz /status poll loop (so server-side frame-count changes are 
//      reflected within a second of an upload finishing).
//   2. Each eye-toggle's onchange handler (so the columns react immediately, 
//      not on the next poll tick - DOMContentLoaded wires these up below).
function applyLayerVisibility(pmFrames, bp1Frames, bp2Frames,
                              pmVisible, bp1Visible, bp2Visible) {
    const sheets = document.querySelectorAll('.sss-sheet, .mds-sheet');
    sheets.forEach(sheet => {
        // Video presence drives the JK column visibility. >1 because a single 
        // TIFF (still image) doesn't benefit from JK printer controls since 
        // GATE clamps to frame 0 anyway.
        sheet.classList.toggle('has-pm-video',  pmFrames  > 1);
        sheet.classList.toggle('has-bp1-video', bp1Frames > 1);
        sheet.classList.toggle('has-bp2-video', bp2Frames > 1);
        // Eye-toggle state drives the full per-layer column hiding (JK 
        // columns + POS/ROT columns for that layer).
        sheet.classList.toggle('layer-disabled-pm',  !pmVisible);
        sheet.classList.toggle('layer-disabled-bp1', !bp1Visible);
        sheet.classList.toggle('layer-disabled-bp2', !bp2Visible);
    });
}

// Reads current eye-toggle states from the three layer-visibility checkboxes
// and re-applies the visibility classes. Cached frame counts come from the 
// last /status response so we don't need to re-fetch just to update on a 
// toggle change.
//
// _layerVisibilityFrames: last-known frame counts from /status. Updated by 
// the poll loop. Defaults to all-zero so a toggle event that fires before 
// the first poll doesn't crash.
let _layerVisibilityFrames = { pm: 0, bp1: 0, bp2: 0 };
function refreshLayerVisibility() {
    const pmEye  = document.getElementById('pm_visible');
    const bp1Eye = document.getElementById('bp1_visible');
    const bp2Eye = document.getElementById('bp2_visible');
    applyLayerVisibility(
        _layerVisibilityFrames.pm,
        _layerVisibilityFrames.bp1,
        _layerVisibilityFrames.bp2,
        pmEye  ? pmEye.checked  : true,
        bp1Eye ? bp1Eye.checked : true,
        bp2Eye ? bp2Eye.checked : true
    );
}

function reindexSSS() {
    document.querySelectorAll('.sss-master-row').forEach((row, i) => {
        row.querySelector('.row-num').innerText = i + 1;
    });
}

function updateHex(el, targetId) { document.getElementById(targetId).value = el.value; triggerSync(); }

/* ============================================================
   KEYFRAME MOVE MODE  +  "+" INSERT BUTTONS   (all four sheets)
   ------------------------------------------------------------
   HOW A MOVE WORKS - the one idea everything below hangs on:

   We NEVER move DOM rows around. We SWAP THE VALUES between
   two neighbouring rows and leave the rows themselves where 
   they are. Reasons:
     1. On page load the sheet is rebuilt from current_job.json
        in ascending ID order (SSS_f1, SSS_f2, ...). Row order
        is not saved anywhere, so physically moved rows would
        snap back to ID order on the next refresh. Swapped
        VALUES are saved (collectParams reads them by ID), so
        the new order survives a refresh for free.
     2. The # column, the delete buttons and every ID stay
        exactly where they were, so the sheet still reads
        1, 2, 3 top to bottom after any number of moves.
    The engine sorts keyframes by their FR number, never by row
    position (Timeline.__init__ in interpolator.py), which is why
    KF_FRAME_TRAVELS below matters.

    BUTTONS + MOVE MODE
      - Each keyframe gets a button button in the left gutter.
      - clicking it highlights that keyframe and shows the fixed
        control bar (Up / Down / Done) at the bottom of the screen.
      - Only one keyframe can be in move mode at a time.
      - Up / Down arrow keys also move it. Enter (or Esc) ends it.
      - Un-ticking the move button ends it too.
    ============================================================= */
    
// FALSE (default): the FR (frame number) stays with its ROW. Moving a
//   keyframe re-times your poses - pose C moves up to where pose B was,
//   and FR still reads 10, 20, 30 top to bottom.
// TRUE: FR travels with the keyframe. Rows are then just re-listed, the
//   render does not change at all (the engine sorts by FR anyway) and the
//   FR column can end up out of order.
const KF_FRAME_TRAVELS = false;

// Per-sheet lookup. rowSel finds one keyframe (MDS: the whole group of
// master + START + STOP sub-rows); frameId recognises that row's FR input;
// add is that sheet's own "append a keyframe" function.
const KF_SHEETS = {
    SSS: { rowSel: '.sss-master-row',     frameId: /^sss_f\d+$/, add: () => addSSSKeyframe() },
    MDS: { rowSel: '.mds-keyframe-group', frameId: /^mds_f\d+$/, add: () => addMDSKeyframe() },
    BRK: { rowSel: '.brk-keyframe-row',   frameId: /^brk_f\d+$/, add: () => addBRKKeyframe() },
    DRE: { rowSel: '.dre-keyframe-row',   frameId: /^dre_f\d+$/, add: () => addDREKeyframe() }
};

let kfMoveRow = null;   // the keyframe row currently in the move mode (null = off)

//Keyframe rows of the sheet that is showing, top to bottom.
function kfRows() {
    return Array.from(document.querySelectorAll(KF_SHEETS[currentMode].rowSel));
}

// Every data field of one keyframe, in DOM order. The same template builds
// every row, so field N of one row is the same kind of field as field N of
// any other row. Our own radio/button carry .kf-ui and are skipped.
function kfFields(row) {
    return Array.from(row.querySelectorAll('input, select'))
                .filter(el => !el.classList.contains('kf-ui'));
}

// The FR (frame number) input of one keyframe row.
function kfFrameField(row) {
    return kfFields(row).find(el => KF_SHEETS[currentMode].frameId.test(el.id));
}

// Snapshot of a row's values (checkboxes give true/false, the rest text).
function kfRead(row) {
    return kfFields(row).map(el => (el.type === 'checkbox') ? el.checked : el.value);
}

// Write a snapshot back into a row. includeFrame=false leaves the row's own
// FR untouched. Returns false (and writes nothing) if the shapes differ.
function kfWrite(row, vals, includeFrame) {
    const fields = kfFields(row);
    if (fields.length !== vals.length) {
        console.error('[VOP UI] keyframe rows differ in shape, refusing to copy');
        return false;
    }
    const frame = kfFrameField(row);
    fields.forEach((el, n) => {
        if (el === frame && !includeFrame) return;
        if (el.type === 'checkbox') el.checked = vals[n];
        else                        el.value = vals[n];
    });
    return true;
}

// The keyframe in move mode, or null. Also quietly ends move mode if the row
// was deleted (X button) or hidden (mode switch) behind our back.
function kfActive() {
    if (!kfMoveRow) return null;
    if (!kfMoveRow.isConnected || kfMoveRow.offsetParent === null) {
        kfExitMove();
        return null;
    }
    return kfMoveRow;
}

// Start (or switch) move mode on one row.
function kfSelect(row) {
    if (kfMoveRow && kfMoveRow !== row) {
        kfMoveRow.classList.remove('kf-moving');
        const old = kfMoveRow.querySelector(':scope > .kf-move-btn');
        if (old) old.classList.remove('kf-on');
    }
    kfMoveRow = row;
    row.classList.add('kf-moving');
    row.querySelector(':scope > .kf-move-btn').classList.add('kf-on');
    document.body.classList.add('kf-move-active');   // shows the control bar
    kfUpdateBar();
    // Keep the moving row on screen as it travels (scroll-margin in the CSS
    //keeps it clear of the control bar).
    row.scrollIntoView({ block: 'nearest' });
}

// End move mode. This is also the "commit": every step was already saved.
function kfExitMove() {
    if (kfMoveRow) {
        kfMoveRow.classList.remove('kf-moving');
        const btn = kfMoveRow.querySelector(':scope > .kf-move-btn');
        if (btn) btn.classList.remove('kf-on');
    }
    kfMoveRow = null;
    document.body.classList.remove('kf-move-active');
}

// Refresh the "KEYFRAME 3 / 5" label and grey out Up/Down at the ends.
function kfUpdateBar() {
    const rows  = kfRows();
    const i     = rows.indexOf(kfMoveRow);
    const label = document.getElementById('kf_move_label');
    const up    = document.getElementById('kf_move_up');
    const down  = document.getElementById('kf_move_down');
    if (label) label.textContent = 'Keyframe ' + (i + 1) +  ' / ' + rows.length;
    if(up)     up.disabled       = (i <= 0);
    if(down)   down.disabled     = (i <  0 || i >= rows.length -1);
}

// Move the selected keyframe one step. dir = -1 (up) or +1 (down)
function kfMoveSelected(dir) {
    const row = kfActive();
    if (!row) return;
    const rows = kfRows();
    const i    = rows.indexOf(row);
    const j    = i + dir;
    if (i < 0 || j < 0 || j >= rows.length) return;   // already at the end

    // Swap the values of the two rows (see the banner above).
    const a = kfRead(rows[i]);
    const b = kfRead(rows[j]);
    kfWrite(rows[i], b, KF_FRAME_TRAVELS);
    kfWrite(rows[j], a, KF_FRAME_TRAVELS);

    // The keyframe now lives one slot over, so the highlight follows it.
    kfSelect(rows[j]);
    saveJob();
}

// "+" button: insert a new keyframe directly BELOW 'row'.
//   - The new keyframe is a copy of the one above it (as the ADD button does).
//   - Its FR is the FR above + 1. rows below keep their own FR; only
//     if the new FR would collide with (or pass) the next row does that row,
//     and any after it, get bumped by the least amount needed.
//   - SSS/MDS: GATE is left blank, same as their ADD buttons, so a copied
//     anchor can't reset the playhead.
function kfInsertAfter(row) {
    kfExitMove();   //selection is by slot; the shifting below would confuse it
    if (kfRows().indexOf(row) < 0) return;   //not a row of the visible sheet

    // 1. Make room. The sheet's own ADD function appends one row at the END
    //    with the next free ID, so row order and ID order stay in step.
    KF_SHEETS[currentMode].add();
    const rows = kfRows();
    const k    = rows.indexOf(row);

    // 2. Shift every row below k down one slot, bottom first so nothing is
    //    overwritten before it has been copied. FR travels here: the existing
    //    keyframes must keep their own timing.
    for (let j = rows.length - 1; j > k + 1; j--) {
        kfWrite(rows[j], kfRead(rows[j - 1]), true);
    }

    // 3. The freed slot below k becomes a copy of row k.
    kfWrite(rows[k + 1], kfRead(rows[k]), true);

    // 4. FR for the new row, then ripple down only where needed.
    let prev = (parseInt(kfFrameField(rows[k]).value, 10) || 0) + 1;
    kfFrameField(rows[k + 1]).value = prev;
    for (let j = k + 2; j < rows.length; j++) {
        const ff  = kfFrameField(rows[j]);
        const cur = parseInt(ff.value, 10);
        if (!isNaN(cur) && cur > prev) break;   // clear of it: stop here
        prev = prev + 1;
        ff.value = prev;
    }

    // 5. SSS/MDS: blank GATE on the new row (BRK keeps its own default of 1).
    if (currentMode === 'SSS' || currentMode === 'MDS') {
        kfFields(rows[k + 1]).forEach(el => { if (/_gate\d+$/.test(el.id)) el.value = ''; });
    }

    saveJob();
}

// Give a freshly built keyframe row its "M" (move) toggle and its "+" button,
// and restyle its existing delete button. Called at the end of each
// add*Keyframe() function. All three sit in the sheet's left gutter and are
// positioned by CSS only (see style.css), so no grid column changes.
// tabindex -1 keeps ours out of the Tab order: Tab still walks the data fields.
function kfDecorateRow(row) {
    if (row.querySelector(':scope > .kf-ui')) return;   // already done
    row.classList.add('kf-row');

    // The row's existing X button (its HTML and onclick stay exactly as they
    // were; only this class moves it into the gutter). All four sheets' delete
    // handlers contain "remove()", which is how we recognise it.
    const del = row.querySelector('button[onclick*="remove()"]');
    if (del) del.classList.add('kf-del');

    // "M" toggle. Deliberately a <button>, not an input: it has no id, so
    // collectParams skips it, and it can be styled to match the dark GUI.
    const mv = document.createElement('button');
    mv.type        = 'button';
    mv.className   = 'kf-ui kf-move-btn';
    mv.tabIndex    = -1;
    mv.textContent = 'M';
    mv.title       = 'Move this keyframe (Up/Down arrows, Enter to finish)';
    mv.addEventListener('click', () => {
        // Clicking the one that is already active turns move mode off.
        if (kfMoveRow === row) kfExitMove();
        else                   kfSelect(row);
        mv.blur();   // a focused button would re-fire on Enter
    });

    const plus = document.createElement('button');
    plus.type           = 'button';
    plus.className      = 'kf-ui kf-insert-btn';
    plus.tabIndex       = -1;
    plus.textContent    = '+';
    plus.title          = 'Insert a keyframe below this one (copy of this one)';
    plus.addEventListener('click', () => kfInsertAfter(row));

    row.appendChild(mv);
    row.appendChild(plus);
}

// Keyboard, only while a keyframe is in move mode. Registered in the CAPTURE
// phase on window so it runs BEFORE the Up/Down field-navigation handler
// further down this file (which would otherwise hop focus between fields).
window.addEventListener('keydown', function (e) {
    if (!kfActive()) return;
    // Leave Ctrl/Alt/Meta/Shift combos alone (Ctrl+Up/Down steps number fields).
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;

    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        kfMoveSelected(e.key === 'ArrowUp' ? -1 : 1);
    } else if (e.key === 'Enter' || e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        kfExitMove();
    }
}, true);

// ---------------------------------------------------------------------------
// Per-gate frame readouts (####/#### current/total in each mag box title).
//
// Two independent halves, updated from different sources so an idle /status
// poll never clobbers a number you just probed:
//   - TOTAL ("/####"): just a file count, refreshed every /status tick.
//   - CURRENT ("####/"): the playhead. Moves only on a render heartbeat (live,
//     1Hz) or a Cam Probe (when you scrub). Idle polls leave it alone.
// We keep both in _gateState and re-render from it, rather than reading the
// DOM back, so the two halves can be set at different times cleanly.
// ---------------------------------------------------------------------------
const _gateState = {
    cam: { cur: 1, total: 0, kind: 'image' },
    pm:  { cur: 1, total: 0, kind: 'image' },
    bp1: { cur: 1, total: 0, kind: 'image' },
    bp2: { cur: 1, total: 0, kind: 'image' },
};

// total 0 -> ----/---- (empty gate). A .obj mesh -> OBJ (it is one "frame" in
// the count, but SINGLE_FR would suggest a still image). total 1 -> SINGLE_FR
// (a lone still: the 0000 sentinel means "no sequence here"). total >= 2 ->
// the live counts, so any digit in 0001-9999 tells you a TIFF sequence is
// loaded.
function formatGateCount(cur, total, kind) {
    const pad = n => String(Math.max(0, n | 0)).padStart(4, '0');
    if (!total || total <= 0) return '----/----';
    if (kind === 'obj')       return '___OBJ___';
    if (total === 1)          return 'SINGLE_FR';
    return `${pad(cur)}/${pad(total)}`;
}

// Swap a layer's Sweep controls for the mesh controls when it holds a .obj.
// The group box is found from the gate readout inside its title, so the HTML
// needs no extra ids. The actual show/hide is pure CSS (.has-obj in style.css).
function applyLayerKinds(st) {
    [['pm', st.pm_kind], ['bp1', st.bp1_kind], ['bp2', st.bp2_kind]].forEach(([key, kind]) => {
        const gate = document.getElementById('gate_' + key);
        const box  = gate ? gate.closest('.group-box') : null;
        if (box) box.classList.toggle('has-obj', kind === 'obj');
    });
}

function renderGate(key) {
    // The readout span now holds two layers: a static .gf-ghost (the dim
    // all-segments backdrop) and .gf-live (the lit value). Write only to the
    // live layer - setting textContent on the span itself would delete the
    // ghost child and break the LED look.
    const el = document.getElementById('gate_' + key);
    if (!el) return;
    const live = el.querySelector('.gf-live');
    if (live) live.textContent = formatGateCount(_gateState[key].cur, _gateState[key].total, _gateState[key].kind);
}

// Totals only - safe to call on every poll, idle or rendering.
function setGateTotals(gates) {
    if (!gates) return;
    ['cam', 'pm', 'bp1', 'bp2'].forEach(k => {
        if (gates[k] && typeof gates[k].total === 'number') {
            _gateState[k].total = gates[k].total;
            // 'kind' only exists for the three source gates, not 'cam'.
            _gateState[k].kind  = gates[k].kind || 'image';
            renderGate(k);
        }
    });
}

// Currents - call only from a render heartbeat or a probe response.
function setGateCurrents(gates) {
    if (!gates) return;
    ['cam', 'pm', 'bp1', 'bp2'].forEach(k => {
        if (gates[k] && typeof gates[k].cur === 'number') {
            _gateState[k].cur = gates[k].cur;
            renderGate(k);
        }
    });
}

setInterval(async () => {
    try {
        const r = await fetch('/status');
        // fetch() does NOT reject on HTTP 4xx/5xx - only on network failure.
        // Force a non-OK response into the catch so a Flask error also
        // reads OFFLINE, not a false ONLINE.
        if (!r.ok) throw new Error('status ' + r.status);
        const st = await r.json();
        
        if (isFirstLoad && st.params && Object.keys(st.params).length > 0) {

            // --- Auto-reconstruct keyframe rows from saved data ---
            let maxMDS = 0;
            let maxSSS = 0;

            // Collect the exact keyframe IDs present in the saved job, per sheet.
            // A regex (not startsWith) so fields like 'sss_fade3' can't count as rows.
            const savedIds = { mds: new Set(), sss: new Set(), brk: new Set(), dre: new Set() };
            for (const key of Object.keys(st.params)) {
                const m = /^(mds|sss|brk|dre)_f(\d+)$/.exec(key);
                if (m) savedIds[m[1]].add(parseInt(m[2], 10));
            }
            let maxDRE = savedIds.dre.size ? Math.max(...savedIds.dre) : 0;
            isHydrating = true; // block saves until the end of step 4.

            // 1. Scan the imported parameters to find the highest keyframe index.
            //
            // NOTE: DRE is missing from this scan - pre-existing bug,
            // filed for the niggles cleanup pass. Adding BRK in
            // parallel with MDS/SSS here matches the convention but
            // doesn't fix the DRE gap.
            let maxBRK = 0;
            for (const key of Object.keys(st.params)) {
                if (key.startsWith('mds_f')) {
                    const idx = parseInt(key.replace('mds_f', ''));
                    if (idx > maxMDS) maxMDS = idx;
                }
                if (key.startsWith('sss_f')) {
                    const idx = parseInt(key.replace('sss_f', ''));
                    if (idx > maxSSS) maxSSS = idx;
                }
                // Match brk_f<n> but NOT other brk_* fields. The leading
                // 'brk_f' followed by a digit distinguishes the frame-
                // number field from siblings like brk_pm_pos1.
                if (/^brk_f\d/.test(key)) {
                    const idx = parseInt(key.replace('brk_f', ''));
                    if (idx > maxBRK) maxBRK = idx;
                }
            }

            // 2. Clear out any existing rows to prevent duplicates
            document.getElementById('mds_sheet_body').innerHTML = '';
            document.getElementById('sss_sheet_body').innerHTML = '';
            const brkBody = document.getElementById('brk_sheet_body');
            if (brkBody) brkBody.innerHTML = '';
            mdsMasterCount = 0;
            sssMasterCount = 0;
            brkMasterCount = 0;

            brkMasterCount = 0;
            // DRE rows get the same treatment as the other sheets: clear the old
            // rows, then rebuild below. Without this dreBody is undefined, the
            // rebuild throws, and the page keeps resetting itself every second)
            const dreBody = document.getElementById('dre_sheet_body');
            if (dreBody) dreBody.innerHTML = '';
            dreMasterCount = 0;

            // 3. Dynamically build the exact number of empty HTML rows needed
            for (let i = 0; i < maxMDS; i++) addMDSKeyframe();
            for (let i = 0; i < maxSSS; i++) addSSSKeyframe();
            if (brkBody) {
                for (let i = 0; i < maxBRK; i++) addBRKKeyframe();
            }
            if (dreBody) {
                for (let i = 0; i < maxDRE; i++) addDREKeyframe();
            }

            // Remove the filler rows the 1..max loops created for IDs that were
            //deleted earlier. This is what stops the phantom keyframes.
            const dropFillers = (rowSel, idPrefix, wanted) => {
                document.querySelectorAll(rowSel).forEach(row => {
                    const inp = row.querySelector(`input[id^="${idPrefix}"]`);
                    const n = inp ? parseInt(inp.id.replace(idPrefix, ''), 10) : NaN;
                    if (!wanted.has(n)) (row.closest('.mds-keyframe-group') || row).remove();
                });
            };
            dropFillers('.mds-master-row',   'mds_f', savedIds.mds);
            dropFillers('.sss-master-row',   'sss_f', savedIds.sss);
            dropFillers('.brk-keyframe-row', 'brk_f', savedIds.brk);
            dropFillers('.dre-keyframe-row', 'dre_f', savedIds.dre);
            reindexMDS(); reindexSSS(); // fix the visible row numbers.

            // 4. Now that the input fields exist, hydrate them with the saved values
            for (const [k, v] of Object.entries(st.params)) {
                const el = document.getElementById(k);
                // Guard: Do not attempt to write values to file inputs
                if (el && el.type !== 'file') {
                    if (el.type === 'checkbox') el.checked = (v === true || v === 'true');
                    else el.value = v;

                    // SELECT safety net. Setting a <select> to a value
                    // that matches no <option> (e.g. a legacy non-native cam_res
                    // saved before this dropdown existed) silently leaves
                    // selectedIndex at -1 and the control renders blank. Snap to
                    // the first option so the control always shows a valid choice.
                    // Generic, but in practice only cam_res can hit this - smear_mode
                    // and tiff_compression only ever save values that are real options.
                    if (el.tagName === 'SELECT' && el.selectedIndex === -1 && el.options.length > 0) {
                        el.selectedIndex = 0;
                    }
                }
            }
            
            isHydrating = false; // rebuild finished, saves are allowed again.

            // Read the mode that was just injected from the server parameters
            const loadedMode = document.getElementById('smear_mode');
            if (loadedMode) {
                // Update the global JS state to match the server state
                currentMode = loadedMode.value; 
                // Force the DOM to display the correct sheet corresponding to the state
                toggleSheetVisibility();
            }

            // Restore the ADM toggle from the saved job - same pattern as
            // the smear-mode restore just above: the generic loop hydrated
            // the FIELDS, structural UI state gets re-applied explicitly.
            // Tolerant of boolean or string truth, mirroring the checkbox
            // convention in the hydration loop; a MISSING key resolves to
            // false, so a freshly nuked session (default_job.json carries
            // no adm_enabled) always boots with ADM off - the everyday
            // fully-automated default. setADM is idempotent and does NOT
            // save or touch the projection hold, so restoring "on" here
            // leaves a server-side hold (which survived the refresh in
            // /tmp) exactly as it was: panel plate, toggle, and steppers
            // all agree again. typeof guard: setADM lives in the inline
            // nav script which parses after this file - always done by
            // the time the first poll tick fires, but cheap to be sure.
            if (typeof setADM === 'function') {
                setADM(st.params.adm_enabled === true || st.params.adm_enabled === 'true');
            }

            refreshLoopLutControl();

            document.getElementById('probe_img').src = '/static/probe_live.jpg?t=' + Date.now();
            isFirstLoad = false;
        }

        // Reaching this line means fetch() resolved and r.json() parsed,
        // so the Pi's web server answered - it IS reachable. ONLINE is
        // therefore unconditional here. The OFFLINE state is set in the
        // catch block below, which is the ONLY place a failed poll lands.
        // Colour comes from the .sync-online / .sync-offline classes in
        // style.css (no inline style), which we toggle rather than rewrite.
        // Three states now, not two: reachable-and-awake, reachable-but-
        // asleep, and unreachable (the OFFLINE case, set in the catch
        // block below). Asleep still means ONLINE in the sense that the
        // Pi answered - it's a distinct colour/class, not a replacement
        // for the offline check.
        const _sync = document.getElementById('sync_indicator');
        _sync.classList.remove('sync-offline', 'sync-online', 'sync-asleep');
        if (st.is_asleep) {
            _sync.textContent = '● SUSPENDED';
            _sync.classList.add('sync-asleep');
        } else {
            _sync.textContent = '● ONLINE';
            _sync.classList.add('sync-online');
        }
        const msgEl = document.getElementById('st_msg');
        const bar = document.getElementById('st_bar');
        const etaEl = document.getElementById('st_eta');
        
        if (st.status === 'rendering' && st.heartbeat) {
            isEngineRunning = true;
            // FIXED: Use st.heartbeat.msg instead of st.msg
            msgEl.innerText = `${st.heartbeat.msg} [${st.heartbeat.current}/${st.heartbeat.total}]`;
            bar.style.width = (st.heartbeat.current/st.heartbeat.total*100) + "%";

            // LIVE PREVIEW. If the operator ticked "Live preview"
            // by Execute Sequence, refresh the preview window when the engine
            // moves to a new frame. The engine writes probe_live.jpg right
            // AFTER each frame commits, so the natural reading is: when the
            // status reads "EXPOSING N", the preview shows frame N-1 - the one
            // that just finished. We reload only on a frame change (not every
            // poll) to avoid re-fetching an unchanged JPG. When the box is OFF
            // we never touch probe_img here, so a manual Cam View / Cam Probe
            // the operator ran mid-job stays put.
            const livePreviewEl = document.getElementById('exec_live_preview');
            if (livePreviewEl && livePreviewEl.checked &&
                st.heartbeat.current !== _lastLivePreviewFrame) {
                _lastLivePreviewFrame = st.heartbeat.current;
                document.getElementById('probe_img').src =
                    '/static/probe_live.jpg?t=' + Date.now();
            }
            
            // Format ETA (HH:MM:SS) - Only if eta exists
            if (st.heartbeat.eta !== undefined) {
                const h = Math.floor(st.heartbeat.eta / 3600).toString().padStart(2, '0');
                const m = Math.floor((st.heartbeat.eta % 3600) / 60).toString().padStart(2, '0');
                const s = (st.heartbeat.eta % 60).toString().padStart(2, '0');
                const mb = st.heartbeat.est_mb;
                const sizeStr = mb > 1024 ? (mb / 1024).toFixed(2) + " GB" : mb + " MB";
                if (etaEl) etaEl.innerText = `ETA: ${h}:${m}:${s} | TOTAL PROJ: ${sizeStr}`;
            }
       } else {
            if (isEngineRunning) {
                document.getElementById('probe_img').src = '/static/probe_live.jpg?t=' + Date.now();
                isEngineRunning = false;
                _lastLivePreviewFrame = -1;   // reset for the next job
                // Calibration page may have a task in flight that
                // just completed. Let its controller refresh its
                // readouts and re-enable its buttons. Safe to call
                // every time - it no-ops when no calibration task
                // was in flight.
                if (typeof calibration !== 'undefined' && calibration.onEngineComplete) {
                    calibration.onEngineComplete();
                }
            }
            msgEl.innerHTML = st.workprint ? `IDLE | <a href="${st.workprint}" target="_blank" style="color:#0cf">VIEW WORKPRINT</a>` : "Ready...";
            bar.style.width = "0%";
            if (etaEl) etaEl.innerText = ""; 
        }
        // Drive layer column visibility from server-reported source frame counts
        // and the current eye-toggle states. Cache the frame counts so eye-toggle 
        // change events can also call refreshLayerVisibility() without needing to 
        // re-fetch /status.
        _layerVisibilityFrames.pm  = st.pm_frames  || 0;
        _layerVisibilityFrames.bp1 = st.bp1_frames || 0;
        _layerVisibilityFrames.bp2 = st.bp2_frames || 0;
        refreshLayerVisibility();

        applyLayerKinds(st);

        // Gate readouts: totals every tick; currents only mid-render (when the
        // heartbeat is driving them). At idle the currents are owned by the
        // last Cam Probe, so we deliberately don't apply st.gates currents here.
        setGateTotals(st.gates);
        if (st.status === 'rendering') {
            setGateCurrents(st.gates);
        }
    } catch(e) {
        console.error("Poll Error:", e);
        isHydrating = false;
        // fetch() (or the JSON parse) threw, meaning the Pi's web server
        // did not answer this tick - so mark the indicator OFFLINE. This
        // is the fix for the "always ONLINE" bug: previously the catch
        // only logged, so the last successful poll left the indicator
        // reading ONLINE and nothing ever flipped it back when the Pi died.
        const _sync = document.getElementById('sync_indicator');
        _sync.textContent = '○ OFFLINE';
        _sync.classList.remove('sync-online', 'sync-asleep');
        _sync.classList.add('sync-offline');
    }
}, 1000);

// --- HTML5 Drag and Drop Fallback ---
document.addEventListener('DOMContentLoaded', () => {
    const setupDropZone = (elementId, inputId, textId, endpoint) => {
        const dropZone = document.getElementById(elementId);
        if (!dropZone) return;

        dropZone.addEventListener('dragover', (e) => {
            e.preventDefault();
            // Add the drag-hover class instead of writing style.border
            // inline - keeps styling in style.css (zero-inline-styles rule).
            dropZone.classList.add('drag-hover');
        });

        dropZone.addEventListener('dragleave', (e) => {
            e.preventDefault();
            dropZone.classList.remove('drag-hover');
        });

        dropZone.addEventListener('drop', async (e) => {
            e.preventDefault();
            dropZone.classList.remove('drag-hover');
            dropZone.style.border = "";
            
            if (e.dataTransfer.files.length > 0) {
                const file = e.dataTransfer.files[0];
                const formData = new FormData();
                formData.append('file', file);
                
                try {
                    const resp = await fetch(endpoint, {method: 'POST', body: formData});
                    const data = await resp.json();
                    document.getElementById(textId).value = data.filename;
                    await triggerSync(); 
                } catch(err) { console.error("Drag-Drop Upload failed", err); }
            }
        });
    };

    // Bind drop zones to the text input fields showing the active image
    setupDropZone('image',            'file_input',          'image',            '/upload_target');
    setupDropZone('bipack1_image',    'bp1_file_input',      'bipack1_image',    '/upload_proj_bipack1');
    setupDropZone('bipack2_image',    'bp2_file_input',      'bipack2_image',    '/upload_proj_bipack2');
    setupDropZone('cam_mag_filename', 'cam_mag_file_input',  'cam_mag_filename', '/upload_cam_mag');
    
    // Wire eye-toggle change events so column visibility reacts immediately. 
    // Without this, toggling a layer's eye would only update the columns on 
    // the next /status poll (up to 1s lag), which feels broken.
    // refreshLayerVisibility() reads the current eye states and reuses the 
    // cached frame counts from the last poll.
    ['pm_visible', 'bp1_visible', 'bp2_visible'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.addEventListener('change', refreshLayerVisibility);
    });
});

/* * Dispatches the dark frame measurement task to the engine and polls the
 * server status. Once the engine stops, it retrieves the generated preview
 * image and the measured noise value.
 */
async function triggerMeasurement() {
    const resTxt = document.getElementById('noise_result_txt');
    resTxt.innerText = "WAIT...";

    // 1. Dispatch the job to the engine using the existing parameter collector
    await fetch('/measure_noise', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(collectParams())

    });

    // 2. Poll the server status endpoint every 1000ms
    let attempts = 0;
    const pollInterval = setInterval(async () => {
        attempts++;
        try {
            const r = await fetch('/status');
            const st = await r.json();

            // Check if engine_running has flipped back to false
            if (st.status !== 'rendering' && attempts > 2) {
                clearInterval(pollInterval);
                
                // Add a 500ms delay to allow the OS file buffer to write to disk
                setTimeout(async () => {
                    // Force the preview image to refresh
                    document.getElementById('probe_img').src = '/static/probe_live.jpg?t=' + Date.now();
                    
                    // Fetch the generated JSON file
                    const nRes = await fetch('/static/noise_data.json?t=' + Date.now());
                    if (nRes.ok) {
                        const data = await nRes.json();
                        const measured = data.measured_noise.toFixed(6);

                        // Render as a clickable element. We use a span with a class
                        // rather than a <a> tag so it stays inline with the rest of 
                        // the result text and doesn't get default link styling that
                        // would clash with the rest of the UI
                        resTxt.innerHTML = `<span class="noise-clickable" title="Click to copy into Noise Crusher">${measured}</span>`;

                        // Wire up the click. We attach the listener AFTER setting innerHTML
                        // because the span doesn't exist until innerHTML has been parsed.
                        resTxt.querySelector('.noise-clickable').addEventListener('click', () => {
                            const target = document.getElementById('black_clip');
                            target.value = measured;
                            // Dispatch a change event so any sync logic listening to the
                            // input (like the auto-save / job-state tracker) picks it up
                            target.dispatchEvent(new Event('change', { bubbles: true}));
                        });
                    } else {
                        resTxt.innerText = "ERR";
                    }
                }, 500);
            }           
        } catch (e) {
            console.error("Polling error:", e);
        }
    }, 1000);
}

/* Polls the server for any validation warnings the engine emitted during 
 * the last exposure. If found, displays it in red next to the offending 
 * input and force-updates the input value to match what the engine actually 
 * used. The server consumes the warning on read, so this only fires once 
 * per actual problem.
 */
async function checkValidationWarnings() {
    try {
        const r = await fetch('/check_validation_warning');
        const data = await r.json();
        if (data.warning) {
            const w = data.warning;
            const warnEl = document.getElementById(`${w.field}_warning`);
            const inputEl = document.getElementById(w.field);
            
            if (warnEl) {
                warnEl.innerText = `⚠ ${w.message}`;
                // Auto-clear after 15s so it doesn't linger forever
                setTimeout(() => { warnEl.innerText = ''; }, 15000);
            }
            
            if (inputEl && w.forced_value !== undefined) {
                inputEl.value = w.forced_value;
                inputEl.dispatchEvent(new Event('change', { bubbles: true }));
            }
        }
    } catch (e) {
        console.error("Validation check failed:", e);
    }
}

// Poll every 2 seconds — cheap, and only acts when there's actually a warning.
setInterval(checkValidationWarnings, 2000);

async function triggerHotPixelMap() {
    // 1. The reality check prompt!
    if (!confirm("IMPORTANT: Please put the lens cap on the camera!\n\nThis will take a dark frame matching your current Probe Frame's exposuresetting to map defective pixels.\n\nClick OK when the lens cap is fully seated.")){
        return;
    }

    const resTxt = document.getElementById('hp_result_txt');
    resTxt.innerText = "MAPPING...";

    // 2. Dispatch to the engine
    await fetch ('/map_hot_pixels', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(collectParams())
    });

    // 3. Poll for completion
    let attempts = 0;
    const pollInterval = setInterval(async () => {
        attempts++;
        try {
            const r = await fetch('/status');
            const st = await r.json();
            
            if (st.status !== 'rendering' && attempts > 2) {
                clearInterval(pollInterval);
                
                // Allow OS disk buffer flush
                setTimeout(async () => {
                    const nRes = await fetch('/static/hot_pixels.json?t=' + Date.now());
                    if (nRes.ok) {
                        const data = await nRes.json();
                        if (data.error) {
                            resTxt.innerText = "ERR: CAP OFF";
                            resTxt.style.color = "#f44";
                        } else {
                            resTxt.innerText = data.pixels.length + " FIXED";
                            resTxt.style.color = "#0cf";
                        }
                    } else {
                        resTxt.innerText = "FAILED";
                    }
                }, 500);
            }
        } catch (e) {
            console.error("Polling error:", e);
        }
    }, 1000);
}

async function nukeHotPixels() {
    if (confirm("Delete the hot pixel map? Defective pixels will no longer be suppressed in future exposures.")) {
        await fetch('/nuke_hot_pixels', {method: 'POST'});
        document.getElementById('hp_result_txt').innerText = "CLEARED";
        document.getElementById('hp_result_txt').style.color = "#f44"; // Turn red to show it's disabled
    }
}

/* Job Management: Export
Triggers a browser download of the current_job.json file.
*/
async function exportJob() {
    // 1. Push the current DOM state to the server first
    await fetch('/save_job', {
        method: 'post',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(collectParams())
    });

    // 2. Trigger the browser download of the newly updated file
    window.location.href = '/export_job';
}

/**
 * Kicks off a background ffmpeg ProRes 4444 encode from the current CamMag,
 * polls until complete, then triggers a browser download of the .mov file.
 */
async function renderProRes() {
    const btn = document.querySelector('.prores-btn');
    if (btn) { btn.innerText = 'RENDERING...'; btn.disabled = true; }

    try {
        // 1. Start the background render, passing current fps + PAR from the UI.
        // PAR fields are read from the new anamorphic section and forwarded so
        // ffmpeg can write the 'pasp' atom into the MOV. Without these, the
        // editor would have to manually punch the PAR in on import.
        const cp = collectParams();
        const startResp = await fetch('/render_prores', {
            method: 'POST', 
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ 
                fps: cp.fps || 24,
                par_x: cp.par_x || 1.0,
                par_y: cp.par_y || 1.0
            })
        });
        const startData = await startResp.json();

        if (!startResp.ok) {
            alert(`ProRes render failed to start: ${startData.error || startData.status}`);
            if (btn) { btn.innerText = 'RENDER PRORES'; btn.disabled = false; }
            return;
        }

        // 2. Poll /prores_status until ffmpeg finishes
        const pollInterval = setInterval(async () => {
            try {
                const r = await fetch('/prores_status');
                const st = await r.json();

                if (st.status === 'done') {
                    clearInterval(pollInterval);
                    if (btn) { btn.innerText = 'RENDER PRORES'; btn.disabled = false; }
                    // 3. Trigger download
                    window.location.href = `/prores/${st.filename}`; 

                } else if (st.status === 'error') {
                    clearInterval(pollInterval);
                    if(btn) { btn.innerText = 'RENDER PRORES'; btn.disabled = false; }
                    alert(`ProRes render Failed (ffmpeg exit code: ${st.code})`);
                }
                // 'rendering' -> keep polling
            } catch (e) {
                console.error("ProRes poll error:", e);
            }
        }, 2000); // Poll every 2s - no need to hammer it

    } catch (e) {
        console.error("ProRes render error:", e);
        if (btn) { btn.innerText = 'RENDER PRORES'; btn.disabled = false; }
        alert("A network error occurred starting the ProRes render.");
    }
}

/**
 * Kicks off a background ffmpeg H.264 workprint (.mp4) render from the
 * current CamMag, polls until complete, then opens the proof in a new
 * tab for viewing. Mirrors renderProRes() with two differences:
 *   - it forwards the Preview-unsqueeze checkbox as 'unsqueeze', so the
 *     proof is rendered with PAR applied (or left squeezed) to match;
 *   - on completion it OPENS the mp4 for viewing rather than forcing a
 *     download, since a workprint is a proof, not a final deliverable.
 */
async function renderWorkprint() {
    const btn = document.querySelector('.workprint-btn');
    if (btn) { btn.innerText = 'RENDERING...'; btn.disabled = true; }

    try {
        // Pull current GUI state. par_x / par_y are the anamorphic fields;
        // preview_unsqueeze is the checkbox that, when ticked, tells the
        // backend to stamp the SAR so the proof plays back unsqueezed.
        // collectParams() returns the checkbox as a real boolean and the
        // number fields as strings - the backend floats the latter, so we
        // forward them verbatim exactly like renderProRes() does.
        const cp = collectParams();
        const startResp = await fetch('/render_workprint', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                fps: cp.fps || 24,
                par_x: cp.par_x || 1.0,
                par_y: cp.par_y || 1.0,
                unsqueeze: cp.preview_unsqueeze === true
            })
        });
        const startData = await startResp.json();

        if (!startResp.ok) {
            // e.g. 404 "No frames found in CamMag", or 409 already_running.
            alert(`Workprint render failed to start: ${startData.error || startData.status}`);
            if (btn) { btn.innerText = 'RENDER WORKPRINT'; btn.disabled = false; }
            return;
        }

        // Poll /workprint_status until ffmpeg finishes.
        const pollInterval = setInterval(async () => {
            try {
                const r = await fetch('/workprint_status');
                const st = await r.json();

                if (st.status === 'done') {
                    clearInterval(pollInterval);
                    if (btn) { btn.innerText = 'RENDER WORKPRINT'; btn.disabled = false; }
                    // Open the freshly-muxed proof for viewing. serve_workprint
                    // sends it inline, so it plays straight in the browser tab.
                    // The idle /status poll also refreshes the "VIEW WORKPRINT"
                    // link to this same file, so it stays reachable afterwards.
                    if (st.filename) {
                        window.open(`/workprints/${st.filename}`, '_blank');
                    }

                } else if (st.status === 'error') {
                    clearInterval(pollInterval);
                    if (btn) { btn.innerText = 'RENDER WORKPRINT'; btn.disabled = false; }
                    alert(`Workprint render failed (ffmpeg exit code: ${st.code})`);
                }
                // 'rendering' -> keep polling
            } catch (e) {
                console.error("Workprint poll error:", e);
            }
        }, 2000); // Match the ProRes poll cadence - 2s is plenty.

    } catch (e) {
        console.error("Workprint render error:", e);
        if (btn) { btn.innerText = 'RENDER WORKPRINT'; btn.disabled = false; }
        alert("A network error occurred starting the workprint render.");
    }
}

/* Job Management: Import
Uploads a JSON file, replaces current_job.json, and handles version warnings.
*/
async function importJob(input) {
    if (!input.files || input.files.length === 0) return;

    const file = input.files[0];
    const formData = new FormData();
    formData.append('file', file);

    try {
        const resp = await fetch('/import_job', { method: 'POST', body: formData});
        const data = await resp.json();

        if (data.status === 'ok') {
            if (data.warning) {
                alert(`COMPATIBILITY WARNING\n\n${data.warning}\n\nSome variables may have changed names or been removed. Verify your keyframes before executing.`);
            }

            // Clear the input so the same file can be selected again if needed
            input.value = "";

            // Force a full page reload to hydrate the DOM with the new JSON data
            window.location.reload();
        } else {
            alert(`Import failed: ${data.error}`);
            input.value = "";
        }
    } catch (err) {
        console.error("Job import error:", err);
        alert("A network error occurred during import.");
        input.value = "";
    }
}
// ====================================================================
// CALIBRATION PAGE CONTROLLER
// ====================================================================
//
// Hooks into the existing /status polling loop rather
// than running its own timer - see the calibration_store.py module
// docstring for the IPC busy-state convention this relies on.
//
// State machine for a calibration task lifecycle:
//
//   1. User clicks a button (Single Measurement / ACB).
//   2. handler POSTs to the appropriate Flask route, sets
//      calibration.taskInFlight, disables buttons, sets status "Measuring".
//   3. /status polling (in the existing setInterval at line ~678) sees
//      isEngineRunning flip from true to false when the engine deletes
//      COMMAND_FILE.
//   4. The existing polling code calls calibration.onEngineComplete() at
//      that moment (see the integration edit below).
//   5. onEngineComplete() refreshes the preview image, fetches
//      /calibration_state, updates the readouts, re-enables buttons,
//      sets status "Ready". If the just-completed task was ACB and the
//      user checked Include Black Level, it kicks off the follow-up
//      black-floor task by recursing through step 2.
//
// All DOM ids match the IDs declared in templates/sections/calibration.html.
// Buttons are wired by id, not by inline onclick, so the HTML stays free
// of JS coupling and can be re-styled or restructured
// without breaking the JS bindings here.

// ====================================================================
// FRAMING & FOCUS controller
//
// Drives the live camera feed on the Calibration page. Starting the
// feed POSTs /calibration_feed/start (which refuses if the engine is
// busy), then points the feed <img> at the streaming route. Stopping
// clears the <img> src (so the browser closes the MJPEG connection)
// and POSTs /calibration_feed/stop to release the camera.
//
// The feed and any camera capture are mutually exclusive on the sensor,
// so we stop the feed whenever the user leaves the page or starts a
// calibration measurement. The backend also stops it defensively in
// dispatch_engine, but stopping here too keeps the UI honest (no broken
// <img> left pointing at a dead stream).
// ====================================================================
const framing = {
    active: false,

    init() {
        const startBtn = document.getElementById('cal_feed_start_btn');
        const stopBtn  = document.getElementById('cal_feed_stop_btn');
        if (startBtn) startBtn.addEventListener('click', () => this.startFeed());
        if (stopBtn)  stopBtn.addEventListener('click',  () => this.stopFeed());

        // 1:1 focus zoom: the toggle button + the click-drag pan.
        const zoomBtn = document.getElementById('cal_feed_zoom_btn');
        if (zoomBtn) zoomBtn.addEventListener('click', () => this.toggleZoom());
        this.initZoomPan();
    },

    setStatus(text) {
        const el = document.getElementById('cal_feed_status');
        if (el) el.innerText = text;
    },

    async startFeed() {
        // Ask the backend to claim the camera first. 409 = engine busy.
        const resp = await fetch('/calibration_feed/start', { method: 'POST' });
        if (!resp.ok) {
            this.setStatus('Busy (engine running)');
            return;
        }
        // Point the <img> at the stream. The cache-buster guarantees a
        // fresh connection even if the feed was started before in this
        // session (browsers will otherwise reuse a closed stream URL).
        const img = document.getElementById('cal_feed_img');
        if (img) img.src = '/calibration_feed?t=' + Date.now();
        const stack = document.getElementById('cal_preview_stack');
        if (stack) stack.classList.add('feed-active');
        // Draw/refresh the aspect-aware corner boxes for the current panel.
        // Fire-and-forget: the overlay appears a beat after the feed, which
        // is fine - the feed is what the operator looks at first anyway.
        this.refreshOverlay();
        this.active = true;
        this.setStatus('Live');
        // Turn on the on-screen alignment/focus targets so they appear on
        // the projection monitor - visible through the feed you just
        // started. Independent of the camera (display-only), so this rides
        // alongside the live feed rather than competing for the sensor.
        fetch('/calibration_targets/on', { method: 'POST' });
    },

    async stopFeed() {
        if (!this.active) return;   // nothing to do; keeps page-leave cheap
        // Drop the <img> src FIRST so the browser tears down the MJPEG
        // connection, then tell the backend to kill rpicam-vid.
        const img = document.getElementById('cal_feed_img');
        if (img) img.src = '';
        const stack = document.getElementById('cal_preview_stack');
        if (stack) {
            stack.classList.remove('feed-active');
            // Also drop 1:1 zoom: a stopped feed left in zoom mode would hide
            // BOTH the feed (no feed-active) and the still (zoom-1x hides it),
            // leaving a blank box. Returning to FIT keeps the next START clean.
            stack.classList.remove('zoom-1x');
        }
        const zoomBtn = document.getElementById('cal_feed_zoom_btn');
        if (zoomBtn) zoomBtn.innerText = '1:1 FOCUS';
        this.active = false;
        this.setStatus('Stopped');
        // Drop the on-screen targets too; the idle loop returns to the logo.
        fetch('/calibration_targets/off', { method: 'POST' });
        await fetch('/calibration_feed/stop', { method: 'POST' });
    },

    // Draw the aspect-aware corner boxes onto the SVG overlay. Fetches the
    // panel + sensor dimensions, works out where the projection monitor sits
    // inside the 4:3 sensor frame (the "content rect" - same geometry vop.py
    // uses for Cam Mag ingest), and places a target box at each 10%-inset
    // corner: exactly where the on-screen crosshairs land when the camera is
    // squared up. We only ever work in sensor-pixel units; the SVG's
    // preserveAspectRatio handles every bit of letterbox scaling for us.
    async refreshOverlay() {
        const svg = document.getElementById('cal_feed_overlay');
        if (!svg) return;

        let info;
        try {
            const r = await fetch('/display_info');
            info = await r.json();
        } catch (e) {
            return;   // show no overlay rather than a wrong one
        }

        const camW = info.cam_w, camH = info.cam_h;
        const monW = info.monitor_w, monH = info.monitor_h;
        const camAspect = camW / camH;     // ~1.333 (the sensor / the feed)
        const monAspect = monW / monH;     // e.g. 1.5 for the 3:2 panel

        // viewBox = the actual sensor, so our pixel-unit geometry below maps
        // 1:1 onto the feed image.
        svg.setAttribute('viewBox', `0 0 ${camW} ${camH}`);

        // Content rect = largest monitor-aspect rectangle that fits the
        // sensor, matched to sensor WIDTH and centred (the framing
        // convention). fw/fh = its size as fractions of the sensor; cx0/cy0
        // = its top-left, also fractional.
        let fw, fh, cx0, cy0;
        if (monAspect >= camAspect) {
            // Panel wider than the sensor (16:9, 3:2): spans full width,
            // centred vertical band with black bars top/bottom.
            fw = 1.0;
            fh = camAspect / monAspect;
            cx0 = 0.0;
            cy0 = (1.0 - fh) / 2.0;
        } else {
            // Panel narrower than the sensor: spans full height, pillarboxed.
            fh = 1.0;
            fw = monAspect / camAspect;
            cy0 = 0.0;
            cx0 = (1.0 - fw) / 2.0;
        }

        const inset = 0.10;   // must match the 10% inset baked into the shader
        const xs = [cx0 + inset * fw, cx0 + (1.0 - inset) * fw];
        const ys = [cy0 + inset * fh, cy0 + (1.0 - inset) * fh];

        const box  = 0.05 * camW;   // box side: 5% of sensor width (square, px)
        const half = box / 2.0;
        const tick = box * 0.25;    // centre-cross arm length

        // Rebuild from scratch each call (idempotent). createElementNS is
        // mandatory for SVG - createElement makes inert HTML nodes that never
        // render inside an <svg>.
        const NS = 'http://www.w3.org/2000/svg';
        svg.replaceChildren();

        // Faint outline of the whole content rect (expected panel edges).
        const outline = document.createElementNS(NS, 'rect');
        outline.setAttribute('class', 'cal-content-outline');
        outline.setAttribute('x', cx0 * camW);
        outline.setAttribute('y', cy0 * camH);
        outline.setAttribute('width', fw * camW);
        outline.setAttribute('height', fh * camH);
        svg.appendChild(outline);

        // Four corner boxes, each with a small centre cross.
        for (const nx of xs) {
            for (const ny of ys) {
                const px = nx * camW, py = ny * camH;

                const rect = document.createElementNS(NS, 'rect');
                rect.setAttribute('class', 'cal-target-box');
                rect.setAttribute('x', px - half);
                rect.setAttribute('y', py - half);
                rect.setAttribute('width', box);
                rect.setAttribute('height', box);
                svg.appendChild(rect);

                const hLine = document.createElementNS(NS, 'line');
                hLine.setAttribute('class', 'cal-target-tick');
                hLine.setAttribute('x1', px - tick); hLine.setAttribute('y1', py);
                hLine.setAttribute('x2', px + tick); hLine.setAttribute('y2', py);
                svg.appendChild(hLine);

                const vLine = document.createElementNS(NS, 'line');
                vLine.setAttribute('class', 'cal-target-tick');
                vLine.setAttribute('x1', px); vLine.setAttribute('y1', py - tick);
                vLine.setAttribute('x2', px); vLine.setAttribute('y2', py + tick);
                svg.appendChild(vLine);
            }
        }
    },

    // Toggle between FIT (whole sensor scaled to the box, for alignment) and
    // 1:1 (native sensor pixels, for focus). The CSS class does all the
    // layout switching; here we just flip it, update the label, and recentre.
    toggleZoom() {
        if (!this.active) return;   // nothing to zoom without a live feed
        const stack = document.getElementById('cal_preview_stack');
        const btn = document.getElementById('cal_feed_zoom_btn');
        if (!stack) return;

        const goingTo1x = !stack.classList.contains('zoom-1x');
        stack.classList.toggle('zoom-1x', goingTo1x);
        if (btn) btn.innerText = goingTo1x ? 'FIT VIEW' : '1:1 FOCUS';

        // On entering 1:1, jump to the centre of the sensor where the moire
        // focus target lives, so the operator starts looking at the right spot.
        if (goingTo1x) this.centerZoom();
    },

    // Centre the scroll position on the middle of the oversized feed image.
    // Reading scrollWidth/clientWidth right after the class flip forces a
    // synchronous reflow, so these already reflect the native-size layout.
    centerZoom() {
        const stack = document.getElementById('cal_preview_stack');
        if (!stack) return;
        stack.scrollLeft = (stack.scrollWidth  - stack.clientWidth)  / 2;
        stack.scrollTop  = (stack.scrollHeight - stack.clientHeight) / 2;
    },

    // Click-drag panning, active only in 1:1 mode. We move the crop opposite
    // to the drag (grab-and-pull). Panning is pure scrollLeft/scrollTop, so
    // nothing here writes an inline style. mousemove/up are on window so a
    // drag keeps tracking even if the cursor leaves the box mid-pull.
    initZoomPan() {
        const stack = document.getElementById('cal_preview_stack');
        if (!stack) return;
        let dragging = false, startX = 0, startY = 0, startL = 0, startT = 0;

        stack.addEventListener('mousedown', (e) => {
            if (!stack.classList.contains('zoom-1x')) return;
            dragging = true;
            stack.classList.add('dragging');   // CSS swaps cursor to grabbing
            startX = e.clientX; startY = e.clientY;
            startL = stack.scrollLeft; startT = stack.scrollTop;
            e.preventDefault();   // suppress the browser's native image drag-ghost
        });
        window.addEventListener('mousemove', (e) => {
            if (!dragging) return;
            stack.scrollLeft = startL - (e.clientX - startX);
            stack.scrollTop  = startT - (e.clientY - startY);
        });
        window.addEventListener('mouseup', () => {
            if (!dragging) return;
            dragging = false;
            stack.classList.remove('dragging');
        });
    },
};

const calibration = {
    // Tracks whether *this* page's UI has initiated a task.
    // Different from the global isEngineRunning (which fires for ANY
    // engine task, including Main page jobs) - we only want to react
    // to completions of tasks we initiated.
    taskInFlight: null,  // null | 'single' | 'acb' | 'acb_black_followup' | 'wb' | 'lut'

    // When the user clicks ACB with "Include black level" checked, we
    // need to remember to fire the follow-up task. Captured at task
    // start so a mid-run uncheck doesn't cancel it.
    pendingBlackFollowup: false,

    // The exposure time ACB just converged on. Captured from the
    // calibration_state response and passed to the black-floor task.
    lastTPeak: null,

    init() {
        // Attach button handlers. Done via addEventListener rather than
        // inline onclick to keep the HTML JS-free and to make it easy
        // to add additional handlers later (e.g. keyboard shortcuts)
        // without conflict.
        const singleBtn = document.getElementById('cal_single_btn');
        const acbBtn = document.getElementById('cal_acb_btn');
        if (singleBtn) singleBtn.addEventListener('click', () => this.runSingle());
        if (acbBtn) acbBtn.addEventListener('click', () => this.runAcb());

        // Auto White Balance button. Same addEventListener pattern as the
        // others so the HTML stays JS-free.
        const wbBtn = document.getElementById('cal_wb_btn')
        if (wbBtn) wbBtn.addEventListener('click', () => this.runWhiteBalance());
        
        // Loop Linearisation LUT: build button + .cube download. The download
        // is a plain navigation; the route answers with Content-Disposition:
        // attachment so the browser saves the file instead of leaving the page.
        const lutBtn = document.getElementById('cal_lut_btn');
        const lutDlBtn = document.getElementById('cal_lut_download_btn');
        if (lutBtn) lutBtn.addEventListener('click', () => this.runLoopLut());
        if (lutDlBtn) lutDlBtn.addEventListener('click', () => { window.location.href = '/loop_lut.cube';});

        // Initial population of the Current Calibration readout panel.
        // If the engine has been running and writing to calibration.json,
        // this populates the page on load so the user sees real state
        // instead of "--" placeholders.
        this.refreshState();
    },

    // ----------------------------------------------------------------
    // Helpers used by both task handlers
    // ----------------------------------------------------------------

    setStatus(text) {
        const el = document.getElementById('cal_status_text');
        if (el) el.innerText = text;
    },

    // Gate all calibration buttons (including WB) while anytask runs.
    setButtonsEnabled(enabled) {
        // A measurement is starting whenever we disable the buttons. It uses
        // the camera, so release the framing feed first (single-owner sensor).
        if (!enabled && typeof framing !== 'undefined') framing.stopFeed();
               ['cal_single_btn', 'cal_acb_btn', 'cal_wb_btn', 'cal_lut_btn'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.disabled = !enabled;
        })
    },

    // Pull the WB and gain values from Main page's Hardware Constants.
    // Calibration tasks need these for accurate captures - they reflect
    // the user's current camera setup. If the user hasn't filled them
    // in (fresh page load) we fall back to identity defaults that won't
    // produce sensible results but also won't crash.
    getCurrentHardwareParams() {
        const num = (id, fallback) => {
            const el = document.getElementById(id);
            const v = el ? parseFloat(el.value) : NaN;
            return isNaN(v) ? fallback : v;
        };
        const str = (id, fallback) => {
            const el = document.getElementById(id);
            return (el && el.value) ? el.value : fallback;
        };
        return {
            gain:    num('gain', 1.0),
            awb_r:   num('awb_r', 1.0),
            awb_b:   num('awb_b', 1.0),
            cam_res: str('cam_res', '2028x1520'),
        };
    },

    // ----------------------------------------------------------------
    // Task triggers
    // ----------------------------------------------------------------

    async runSingle() {
        // Single Measurement: capture once at the exposure time the
        // user typed in the cal_exposure_s field. Used for sanity-
        // checking specific exposures by hand without invoking the
        // ACB search.
        const exposure = parseFloat(document.getElementById('cal_exposure_s').value);
        if (isNaN(exposure) || exposure <= 0) {
            this.setStatus('Bad exposure value');
            return;
        }

        this.taskInFlight = 'single';
        this.setButtonsEnabled(false);
        this.setStatus('Measuring...');

        const payload = {
            exposure_s: exposure,
            ...this.getCurrentHardwareParams(),
        };

        try {
            await fetch('/single_peak_measurement', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(payload),
            });
            // No await on response body needed - the route returns
            // immediately with {"status": "started"}, and the actual
            // completion is detected via the existing /status polling
            // hook. See onEngineComplete() below.
        } catch (e) {
            // Network errors are rare on a local-network Pi setup but
            // shouldn't strand the UI in a "Measuring" state if they
            // happen. Reset to Ready and the user can retry.
            this.setStatus('Network error');
            this.taskInFlight = null;
            this.setButtonsEnabled(true);
        }
    },

    // WB has its own status line on the page, so route its messages there.
    setWbStatus(text) {
        const el = document.getElementById('cal_wb_status_text');
        if (el) el.innerText = text;
    },

    async runWhiteBalance() {
        // Kick off the semi-auto WB routine. Params come from the cal_wb_*
        // fields: gain/awb/res come from Main page hardware constants. The
        // current Main-page awb_r/awb_b are the loop's STARTING gains - leave
        // them near your working values (e.g. 3.3/1.4) so it refines rather
        // than climbing red out of the floor from scratch.
        const grey      = parseFloat(document.getElementById('cal_wb_grey').value);
        const initial   = parseFloat(document.getElementById('cal_wb_initial').value);
        const elow      = parseFloat(document.getElementById('cal_wb_expo_low').value);
        const ehigh     = parseFloat(document.getElementById('cal_wb_expo_high').value);
        if ([grey, initial, elow, ehigh].some(isNaN)) {
            this.setWbStatus('Bad WB parameters');
            return;
        }

        // 'wb' lets onEngineComplete tell this completion apart from ACB's.
        this.taskInFlight = 'wb';
        this.setButtonsEnabled(false);
        this.setWbStatus('Measuring (WB)...');

        const payload = {
            grey_level: grey,
            initial_exposure_s: initial,
            expo_target_low: elow,
            expo_target_high: ehigh,
            ...this.getCurrentHardwareParams(),
        };

        try {
            await fetch('/measure_white_balance', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(payload),
            });
        } catch (e) {
            this.setWbStatus('Network error');
            this.taskInFlight = null;
            this.setButtonsEnabled(true); 
        }
    },

    async runAcb() {
        // ACB: auto-converge T_peak via bisection-with-doubling-
        // bootstrap. The four ACB parameters come from the
        // cal_acb_* fields on the page. WB and gain come from the
        // Main page's Hardware Constants.
        const initial = parseFloat(document.getElementById('cal_acb_initial').value);
        const tlow = parseFloat(document.getElementById('cal_acb_target_low').value);
        const thigh = parseFloat(document.getElementById('cal_acb_target_high').value);
        const maxIter = parseInt(document.getElementById('cal_acb_max_iter').value);
        if (isNaN(initial) || isNaN(tlow) || isNaN(thigh) || isNaN(maxIter)) {
            this.setStatus('Bad ACB parameters');
            return;
        }

        // Capture whether to follow up with black-floor at task start.
        // If the user toggles the checkbox while ACB is running, we
        // honour the state they had at click-time, not their later
        // state - keeps the operation predictable.
        this.pendingBlackFollowup = document.getElementById('cal_include_black').checked;

        this.taskInFlight = 'acb';
        this.setButtonsEnabled(false);
        this.setStatus('Measuring (ACB)...');

        const payload = {
            initial_exposure_s: initial,
            target_low: tlow,
            target_high: thigh,
            max_iterations: maxIter,
            ...this.getCurrentHardwareParams(),
        };

        try {
            await fetch('/measure_peak_white', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(payload),
            });
        } catch (e) {
            this.setStatus('Network error');
            this.taskInFlight = null;
            this.setButtonsEnabled(true);
        }
    },

    async runAcbBlackFollowup() {
        // Called automatically by onEngineComplete() after ACB
        // converges, IF the user enabled the checkbox at ACB click
        // time. Uses the just-measured T_peak as the exposure for the
        // black capture.
        if (this.lastTPeak == null || this.lastTPeak <= 0) {
            // Defensive: if ACB didn't actually produce a valid T_peak
            // (e.g. didn't converge and metadata is missing), skip the
            // follow-up rather than firing a black-floor capture with
            // a bogus exposure.
            this.setStatus('Skipped black floor (no valid T_peak)');
            this.pendingBlackFollowup = false;
            this.setButtonsEnabled(true);
            return;
        }

        this.taskInFlight = 'acb_black_followup';
        this.setStatus('Measuring (black floor)...');

        const payload = {
            exposure_s: this.lastTPeak,
            ...this.getCurrentHardwareParams(),
        };

        try {
            await fetch('/measure_peak_black', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(payload),
            });
        } catch (e) {
            this.setStatus('Network error');
            this.taskInFlight = null;
            this.setButtonsEnabled(true);
        }
    },

    // The LUT section has its own status line, like WB.
    setLutStatus(text) {
        const el = document.getElementById('cal_lut_status_text');
        if (el) el.innerText = text;
    },

    async runLoopLut() {
        // Kick off the loop-linearisation measurement. Gain / WB /resolution
        // come from the Main page's hardware constants like every other
        // calibration task; T_peak is read by the engine from calibration.json.
        const target    = parseFloat(document.getElementById('cal_lut_target').value);
        const passes    = parseInt(document.getElementById('cal_lut_passes').value);
        const maxExp    = parseFloat(document.getElementById('cal_lut_max_exp').value);
        if (isNaN(target) || isNaN(passes) || isNaN(maxExp) ||
            target <= 0 || passes < 1 || maxExp <= 0) {
            this.setLutStatus('Bad LUT parameters');
            return;
        }
        // The LUT is anchored to T_peak white; without ACB there is nothing to
        // anchor to. The engine checks too, this just saves a round trip.
        if (this.lastTPeak == null || this.lastTPeak <= 0) {
            this.setLutStatus('Run ACB first (no T_peak stored)');
            return;
        }

        this.taskInFlight = 'lut';
        this.setButtonsEnabled(false);
        this.setLutStatus('Measuring (LUT)... progress in the status bar');

        const payload = {
            target_dl: target,
            max_passes: passes,
            max_exposure_s: maxExp,
            ...this.getCurrentHardwareParams(),
        };

        try {
            await fetch('/build_loop_lut', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(payload),
            });
        } catch (e) {
            this.setLutStatus('Network error');
            this.taskInFlight = null;
            this.setButtonsEnabled(true);
        }
    },

    // ----------------------------------------------------------------
    // Completion handler (called from /status polling loop)
    // ----------------------------------------------------------------

    async onEngineComplete() {
        // Called when the existing /status polling sees isEngineRunning
        // flip true->false. This is the moment the engine has finished
        // SOMETHING - it might or might not be one of our tasks. If we
        // don't have a task in flight, this is somebody else's
        // completion (e.g. Main page job) and we should not act.
        if (!this.taskInFlight) return;

        const completedTask = this.taskInFlight;
        this.taskInFlight = null;

        // Refresh the preview image. The engine just wrote a new
        // probe_live.jpg as part of the measurement, so swap our img
        // element's src with a cache-busting query string.
        const img = document.getElementById('cal_probe_img');
        if (img) {
            img.src = '/static/probe_live.jpg?t=' + Date.now();
        }

        // Pull fresh state from calibration.json and update readouts.
        await this.refreshState();

        // Decide what happens next based on which task just completed.
        if (completedTask === 'acb' && this.pendingBlackFollowup) {
            // Fire the follow-up. lastTPeak was populated by
            // refreshState() above.
            this.pendingBlackFollowup = false;
            // setStatus and setButtonsEnabled are managed inside
            // runAcbBlackFollowup; no need to set Ready here.
            await this.runAcbBlackFollowup();
            return;
        }

        // WB just finished: pull the derived gains and write them into the
        // Main page's Hardware Constants so the next dispatched job uses them.
        // This is the "semi-auto" hinge - measure once here, every subsequent
        // job reuses these exact values, so WB stays locked frame-to-frame.
        if (completedTask === 'wb') {
            try {
                const r = await fetch('/calibration_state');
                const s = await r.json();
                const rEl = document.getElementById('awb_r');
                const bEl = document.getElementById('awb_b');
                if (rEl && typeof s.awb_r === 'number') rEl.value = s.awb_r.toFixed(4);
                if (bEl && typeof s.awb_b === 'number') bEl.value = s.awb_b.toFixed(4);
            } catch (e) { console.error('WB write-back failed:', e); }
            this.setWbStatus('Ready');
        }

        // LUT build finished (or was refused): say which. A refusal leaves its
        // reason in loop_lut_status so the user sees WHY nothing changed.
        if (completedTask === 'lut') {
            const ls = this.lastState && this.lastState.loop_lut_status;
            this.setLutStatus(ls && !ls.ok ? ls.message : 'Ready');
            
            // A first successful build is what un-greys the Execute panel's
            // Loop LUT checkbox.
            refreshLoopLutControl();
        }

        // Normal completion (no follow-up pending).
        this.setStatus('Ready');
        this.setButtonsEnabled(true);
    },

    // ----------------------------------------------------------------
    // State sync
    // ----------------------------------------------------------------

    async refreshState() {
        // Fetch /calibration_state and populate the Current Calibration
        // readout panel. Also writes the Single Measurement readout if
        // last_single_measurement is present.
        try {
            const r = await fetch('/calibration_state');
            const state = await r.json();

            this.lastState = state; // onEngineComplete reads loop_lut_status from here

            // Capture T_peak for use by the black-floor follow-up.
            this.lastTPeak = (typeof state.t_peak === 'number') ? state.t_peak : null;

            // Current Calibration readout panel.
            const tpeakEl = document.getElementById('cal_readout_t_peak');
            const floorEl = document.getElementById('cal_readout_black_floor');
            const wbEl = document.getElementById('cal_readout_wb');
            const convergedEl = document.getElementById('cal_readout_converged');

            if (tpeakEl) tpeakEl.innerText = (state.t_peak != null) ?
                state.t_peak.toFixed(4) + ' s' : '--';
            if (floorEl) floorEl.innerText = (state.black_floor_at_t_peak != null) ?
                state.black_floor_at_t_peak.toFixed(6) : '--';

            // WB readout: pull from t_peak_meta which records what WB
            // the calibration was run under. Useful for the user to
            // see at-a-glance whether the current Main page WB matches
            // what T_peak was measured at.
            if (wbEl) {
                if (state.t_peak_meta) {
                    const m = state.t_peak_meta;
                    wbEl.innerText = `R=${m.awb_r}, B=${m.awb_b}`;
                } else {
                    wbEl.innerText = '--';
                }
            }

            // Converged flag: from t_peak_meta.converged. If absent
            // (no ACB has ever run), show "--". If false, show in a
            // way the user notices.
            if (convergedEl) {
                if (state.t_peak_meta && typeof state.t_peak_meta.converged === 'boolean') {
                    convergedEl.innerText = state.t_peak_meta.converged ? 'Yes' : 'No (max iter)';
                } else {
                    convergedEl.innerText = '--';
                }
            }

            // Single Measurement readout. If a single measurement has
            // ever been recorded, show its value colour-coded by
            // brightness range. The colour buckets are the ones we
            // agreed during planning:
            //   < 0.5         info  (blue, "should be brighter")
            //   0.5 .. 0.85   ok    (green, "in range")
            //   0.85 .. 0.95  ok    (green)
            //   0.95 .. 0.99  warn  (yellow, "close to clip")
            //   >= 0.99       danger(red, "clipped")
            const singleEl = document.getElementById('cal_single_result');
            if (singleEl && state.last_single_measurement) {
                const m = state.last_single_measurement;
                const b = m.brightness;
                singleEl.innerText = b.toFixed(4) + ' @ ' + m.exposure_s.toFixed(3) + 's';
                // Clear previous colour classes before applying a new one.
                singleEl.classList.remove('info', 'ok', 'warn', 'danger');
                if (b < 0.5) singleEl.classList.add('info');
                else if (b < 0.95) singleEl.classList.add('ok');
                else if (b < 0.99) singleEl.classList.add('warn');
                else singleEl.classList.add('danger');
            }

            // Auto White Balance readout. These are camera gains (awb_r/awb_b),
            // the same keys jobs consume, written by the WB task.
            const wbREl     = document.getElementById('cal_wb_readout_r');
            const wbBEl     = document.getElementById('cal_wb_readout_b');
            const wbPassEl  = document.getElementById('cal_wb_readout_pass');
            if (wbREl) wbREl.innerText = (typeof state.awb_r === 'number')
                ? state.awb_r.toFixed(4) : '--';
            if (wbBEl) wbBEl.innerText = (typeof state.awb_b === 'number')
                ? state.awb_b.toFixed(4) : '--';
            if (wbPassEl) {
                wbPassEl.classList.remove('cal-wb-readout-pass', 'cal-wb-readout-fail');
                if (state.wb_meta && typeof state.wb_meta.passed === 'boolean') {
                    const p = state.wb_meta.passed;
                    // Show the worst residual so a near-miss is visible.
                    const worst = Math.max(state.wb_meta.confirm_residual_r || 0,
                                           state.wb_meta.confirm_residual_b || 0);
                    wbPassEl.innerText = (p ? 'PASS' : 'FAIL') +
                        ' (' + (worst * 100).toFixed(2) + '%)';
                    wbPassEl.classList.add(p ? 'cal-wb-readout-pass' : 'cal-wb-readout-fail');
                } else {
                    wbPassEl.innerText = '--';
                }
            }
            // Loop LUT readout. loop_lut_meta is the last SUCCESSFUL build (a
            // refused run leaves it alone), so this always describes the LUT
            // the Download button will serve.
            const lm            = state.loop_lut_meta;
            const lutResEl      = document.getElementById('cal_lut_readout_result');
            const lutDevEl      = document.getElementById('cal_lut_readout_dev');
            const lutWhiteEl    = document.getElementById('cal_lut_readout_white');
            const lutChecksEl   = document.getElementById('cal_lut_readout_checks');
            const lutBuiltEl    = document.getElementById('cal_lut_readout_built');
            if (lutResEl) lutResEl.classList.remove('cal-wb-readout-pass', 'cal-wb-readout-fail');
            if (lm && lutResEl) {
                // "Converged" = verified within the target. "stalled" is not a
                // failure so much as the 8-bit limit;  it is shown plainly with
                // the number so the user can judge.
                lutResEl.innerText = lm.converged ? 'CONVERGED' : ('NOT CONVERGED (' + lm.reason + ')');
                lutResEl.classList.add(lm.converged ? 'cal-wb-readout-pass' :  'cal-wb-readout-fail');
                lutDevEl.innerText = lm.raw_deviation.toFixed(2) + ' -> ' + lm.final_deviation.toFixed(2) + 
                    ' (' + lm.passes + ' pass' + (lm.passes === 1 ? '' : 'es') +
                    '; worst: code ' + lm.worst_code + ' ' + lm.worst_channel + ')';
                lutWhiteEl.innerText = lm.white.map(v => v.toFixed(3)).join(' / ');
                lutChecksEl.innerText = 'reciprocity ' + (lm.reciprocity_max * 100).toFixed(1) + '%, drift ' +
                    (lm.drift_max * 100).toFixed(1) + '%, '+ lm.floor_limited_steps + ' dim steps at max exposure';
                lutBuiltEl.innerText = lm.built + ' (T_peak ' + lm.t_peak.toFixed(3) + ' s)';
            } else if (lutResEl) {
                lutResEl.innerText      = '--';
                lutDevEl.innerText      = '--';
                lutWhiteEl.innerText    = '--';
                lutChecksEl.innerText   = '--';
                lutBuiltEl.innerText    = '--';
            }
        } catch (e) {
            // Silent fail - the readout staying at "--" is the
            // visible signal that something is wrong with the fetch.
            // A console.error helps future-me diagnose.
            console.error('Calibration state fetch failed:', e);
        }
    },
};

// Initialise after the DOM is parsed. The script tag for main.js is
// near the bottom of the body, so DOMContentLoaded has typically
// already fired by the time main.js executes - we handle both cases.
if (document.readyState === 'loading') {
document.addEventListener('DOMContentLoaded', () => { calibration.init(); framing.init(); });
} else {
    calibration.init();
    framing.init();
}

// ─── Spatial Up/Down Field Navigation + Ctrl-Step ────────────────────────────
//
// Goal: spreadsheet-style vertical movement through the xsheet without the
// mouse. Tab/Shift-Tab already handle horizontal movement (DOM order), but
// there was no keyboard way to move straight DOWN a column. This adds it.
//
// Key bindings this installs:
//   Up / Down            -> jump focus to the nearest field directly
//                           above / below the current one (same column pref).
//   Ctrl + Up / Down     -> step a <input type="number"> value up/down by its
//                           own `step` (respecting min/max). This REPLACES the
//                           browser's native plain-arrow stepping, which we had
//                           to vacate so plain Up/Down could navigate.
//
// Deliberately NOT touched (so existing behaviour survives intact):
//   Left / Right         -> never intercepted. Caret movement inside the
//                           comma-string POS/ROT fields (e.g. editing the Y in
//                           "0.34,0.01,-0.7") works exactly as before. This is
//                           the whole reason we only steal the vertical axis.
//   <select> Up/Down     -> left native, so it still cycles options. Use Tab to
//                           leave a select. (If you'd rather Up/Down navigate
//                           OUT of selects too, delete the isSelect guard below.)
//   Shift / Alt / Meta+arrows -> ignored, so text selection (Shift+Up) and any
//                           window-manager chords are never clobbered.

(function () {

    // Everything we're willing to LAND on (and that can be the focused field).
    // We exclude hidden/disabled and the non-data input types (buttons, file
    // pickers, etc.) so navigation never dumps focus onto a button.
    const NAV_TARGETS = [
        'input:not([type="hidden"]):not([type="button"]):not([type="submit"])' +
              ':not([type="reset"]):not([type="file"]):not([type="image"]):not([disabled])',
        'select:not([disabled])'
    ].join(', ');

    // Column "stickiness": how hard to penalise horizontal drift when picking
    // the target above/below. Higher = more insistent on staying in the same
    // column. 4 means a field 10px sideways scores worse than one 40px straight
    // down. Bump to 6-8 if Down ever hops to a neighbouring column on a tight
    // row; lower toward 2 if a column has gaps and you want more vertical reach.
    const CROSS_WEIGHT = 4;

    // Minimum vertical gap (px) before a candidate counts as genuinely
    // "above" or "below" rather than sitting on the same visual row. Guards
    // against floating-point wobble between inputs that share a row.
    const MIN_PX = 4;

    document.addEventListener('keydown', function (e) {

        // We only ever care about the vertical arrows. Left/Right (and every
        // other key) fall straight through to their native behaviour.
        const key = e.key;
        if (key !== 'ArrowUp' && key !== 'ArrowDown') return;

        // Bail out the moment Alt/Meta/Shift are involved — those belong to the
        // browser / window manager / text-selection and are not ours to grab.
        if (e.altKey || e.metaKey || e.shiftKey) return;

        // Must be focused on an actual navigable field.
        const active = document.activeElement;
        if (!active || !active.matches(NAV_TARGETS)) return;

        const isNumber = active.tagName === 'INPUT' && active.type === 'number';
        const isSelect = active.tagName === 'SELECT';

        // ── Ctrl + Up/Down: step a number field ──────────────────────────────
        // Plain arrows no longer trigger native stepping (we use them to
        // navigate), so we re-implement stepping here under Ctrl. Only number
        // inputs have a meaningful "step" — for anything else, Ctrl+arrow is a
        // no-op and we just let it pass.
        if (e.ctrlKey) {
            if (!isNumber) return; // nothing to step; leave native alone
            e.preventDefault();

            // Honour the field's own step/min/max if it declares them.
            const step = parseFloat(active.step) || 1;
            const min  = active.min !== '' ? parseFloat(active.min) : -Infinity;
            const max  = active.max !== '' ? parseFloat(active.max) :  Infinity;
            let   val  = parseFloat(active.value) || 0;

            val = (key === 'ArrowUp')
                ? Math.min(max, val + step)
                : Math.max(min, val - step);

            // Round away binary float dust (e.g. 0.1+0.2) to the step's own
            // decimal precision, so the box shows 0.3 not 0.30000000000000004.
            const decimals = (String(step).split('.')[1] || '').length;
            active.value = val.toFixed(decimals);

            // CRITICAL: the save path is wired to the 'change' event
            // (addEventListener('change', triggerSync) on every generated row).
            // A programmatic value-set fires NO events on its own, so we
            // dispatch them by hand or the stepped value never gets saved.
            // 'input' is included too for any future live-input listeners.
            active.dispatchEvent(new Event('input',  { bubbles: true }));
            active.dispatchEvent(new Event('change', { bubbles: true }));
            return; // handled — do not fall through to navigation
        }

        // ── Plain Up/Down: vertical navigation ───────────────────────────────

        // A focused <select> keeps Up/Down for cycling its options. Tab moves
        // off it. (Remove this guard to make Up/Down navigate out of selects.)
        if (isSelect) return;

        // Collect every visible navigable field. offsetParent === null means
        // the element is hidden via display:none (how the xsheet hides inactive
        // BP1/BP2 columns), so those are correctly skipped as targets.
        const candidates = Array.from(document.querySelectorAll(NAV_TARGETS))
            .filter(el => el.offsetParent !== null);
        if (candidates.length < 2) return;

        // Screen-space centre of the field we're leaving.
        const src   = active.getBoundingClientRect();
        const srcCx = src.left + src.width  / 2;
        const srcCy = src.top  + src.height / 2;

        let best      = null;
        let bestScore = Infinity;

        for (const el of candidates) {
            if (el === active) continue;

            const r  = el.getBoundingClientRect();
            const cx = r.left + r.width  / 2;
            const cy = r.top  + r.height / 2;
            const dx = cx - srcCx;          // sideways offset (column drift)
            const dy = cy - srcCy;          // vertical offset; +ve = below

            // Only consider fields on the correct side (above for Up, below for
            // Down), past the dead-zone that protects same-row neighbours.
            const inDirection = (key === 'ArrowUp') ? (dy < -MIN_PX)
                                                     : (dy >  MIN_PX);
            if (!inDirection) continue;

            // Prefer the closest row, but punish column drift hard so we track
            // straight down the same column rather than veering sideways.
            const score = Math.abs(dy) + Math.abs(dx) * CROSS_WEIGHT;
            if (score < bestScore) {
                bestScore = score;
                best      = el;
            }
        }

        if (best) {
            // Stop the page from scrolling now that we've claimed the keypress.
            e.preventDefault();
            best.focus();
            // NOTE: intentionally NOT calling best.select(). Leaving the caret
            // alone means landing on a POS/ROT triple lets you Left/Right to the
            // component you want and edit in place, instead of an accidental
            // select-all that would overtype the whole "x,y,z" on first keypress.
            // If you'd rather number fields auto-select for quick overtype, add:
            //   if (best.type === 'number') best.select();
        }

    }, false);

}());

/* ============================================================
   ADM  (Animation Desk Mode) - frontend controls
   ------------------------------------------------------------
   ADM turns the VOP into a hand-cranked animation-desk camera:
   park the playhead on a frame, the projection lights up with
   that frame's composite (the background plate), place artwork
   under the lens, expose one frame at a time.

   The playhead is simply #probe_frame - the same Frame field the
   rest of the app already treats as "where the system is". So
   every stepper below is just "set #probe_frame, then fire Proj
   Probe", nothing more exotic.
   ============================================================ */

/* Sorted keyframe frame-numbers for the CURRENT mode. A "keyframe" is any
   row in the active exposure sheet; each row's frame field is id'd
   <mode>_f<n> (sss_f1, mds_f2, ...) - the very ids the /status rehydration
   already scans. We anchor the match to prefix + digits so only genuine
   frame fields count, and we filter on the current mode's prefix, so the
   hidden sheets of other modes are ignored automatically. */
function admKeyframeFrames() {
    const prefix = currentMode.toLowerCase() + '_f';   // sss_f, mds_f, dre_f, brk_f
    const re = new RegExp('^' + prefix + '\\d+$');
    const nums = [];
    document.querySelectorAll('input').forEach(el => {
        if (el.id && re.test(el.id)) {
            const v = parseInt(el.value, 10);
            if (!isNaN(v)) nums.push(v);
        }
    });
    nums.sort((a, b) => a - b);
    return nums;
}

/* Move the playhead by delta (+1 / -1) and re-light the projection.
   Clamped 1..9999: frame 1 is the first latent, 9999 is the ceiling of the
   4-digit latent_%04d filename pattern. We set #probe_frame directly and
   call Proj Probe (runTask('preview')) instead of firing the field's own
   change event: Proj Probe already re-reads the field, updates the gate
   readouts and reloads the preview image, and dispatch_engine persists the
   job as a side effect - so this single call covers save + gates + preview. */
function stepFrame(delta) {
    // No scrubbing mid-exposure: moving the playhead while the camera
    // integrates would desync the Frame field from the frame actually
    // being shot, and the Proj Probe this fires would be swallowed by
    // the busy engine anyway (see _admExposeBusy). Guarding here covers
    // the GUI arrows AND the keyboard bindings in one place, since the
    // key handler funnels through these functions.
    if (_admExposeBusy) return;
    const f = document.getElementById('probe_frame');
    if (!f) return;
    let n = parseInt(f.value, 10);
    if (isNaN(n)) n = 1;
    n = Math.max(1, Math.min(9999, n + delta));
    f.value = n;
    runTask('preview');
}

/* Jump to the previous (dir < 0) or next (dir > 0) keyframe relative to the
   current playhead, then re-light. Strictly-greater / strictly-less so a
   repeated press always moves. At the ends we clamp (hold on the first /
   last keyframe) rather than wrap - wrapping is disorienting when animating.
   No-op if the sheet has no rows yet. */
function stepKeyframe(dir) {
    // No scrubbing mid-exposure: moving the playhead while the camera
    // integrates would desync the Frame field from the frame actually
    // being shot, and the Proj Probe this fires would be swallowed by
    // the busy engine anyway (see _admExposeBusy). Guarding here covers
    // the GUI arrows AND the keyboard bindings in one place, since the
    // key handler funnels through these functions.
    if (_admExposeBusy) return;
    const f = document.getElementById('probe_frame');
    if (!f) return;
    const cur = parseInt(f.value, 10) || 1;
    const frames = admKeyframeFrames();
    if (!frames.length) return;

    let target = null;
    if (dir > 0) {
        for (const n of frames) { if (n > cur) { target = n; break; } }
        if (target === null) target = frames[frames.length - 1];   // clamp: last
    } else {
        for (let i = frames.length - 1; i >= 0; i--) {
            if (frames[i] < cur) { target = frames[i]; break; }
        }
        if (target === null) target = frames[0];                   // clamp: first
    }
    f.value = target;
    runTask('preview');
}

/* C - release the projection hold; the panel returns to the idle
 * animation within a frame. Screen only: no latent, mag or sheet is
 * touched (once expossed, it's exposed). Plain Flask route, no engine
 * dispatch, so it works instantly even while the engine is mid-task.
 * Fire-and-forget: a network hiccup just means pressing C again. */
async function admClear() {
    try {
        await fetch('/adm_clear', { method: 'POST' });
    } catch (e) {
        console.error('[ADM] clear-hold request failed:', e);
    }
}

/* True while an ADM exposure is in flight. One flag guarding three
 * hazards through one funnel: double-tapping an EXPOSE button, scrubbing
 * the playhead mid-shot (confusing at best - the heartbeat would claim
 * EXPOSING frame N while the Frame field reads N+3), and the IPC hazard
 * underneath both: vop.py writes every dispatch to the SAME command
 * file, so a command posted while the engine is busy gets silently
 * deleted - unprocessed - by the running task's cleanup. */
let _admExposeBusy = false;

/* Resolve when the engine returns to idle. /status reports "rendering"
 * exactly as long as the IPC command file exists, so polling it IS the
 * completion signal - the same source of truth the status bar reads.
 * Half-second cadence is plenty against exposures measured in seconds
 * to minutes. The cap is a safety valve for a crashed engine, not a
 * deadline: on expiry we stop waiting and log, and the operator sees
 * the stuck status bar tell the same story. */
async function admWaitForIdle(capMs = 10 * 60 * 1000) {
    const t0 = Date.now();
    while (Date.now() - t0 < capMs) {
        try {
            const r = await fetch('/status');
            const st = await r.json();
            if (st.status !== 'rendering') return true;
        } catch (e) {
            // Transient fetch failure (Wi-Fi blip, Flask restart): keep
            // waiting rather than abandon the choreography mid-shot.
        }
        await new Promise(res => setTimeout(res, 500));
    }
    console.warn('[ADM] gave up waiting for the engine after ' + (capMs / 1000) + 's');
    return false;
}

/* EXPOSE FRAME - commit the playhead's frame to the Cam Mag, stay put. */
async function admExposeFrame() {
    // Refuse while an ADM shot is in flight OR any engine task at all
    // (a running Execute job, a calibration measurement...) is busy -
    // see the busy flag's comment for the command-file swallow this
    // sidesteps. isEngineRunning is the status poll's own view of the
    // engine, so the two flags together cover both "we started it" and
    // "something else did".
    if (_admExposeBusy || isEngineRunning) {
        console.info('[ADM] engine busy - exposure ignored.');
        return;
    }
    _admExposeBusy = true;
    try {
        await runTask('adm_expose');   // dispatch; returns immediately
        await admWaitForIdle();        // parks OUR choreography, not Flask

        // Deterministic preview refresh. The status poll also refreshes
        // on its running->idle transition, but a quick exposure can slip
        // clean between two polls; reloading here guarantees the fresh
        // latent (written when Live preview is ticked) reaches the
        // preview window - and the waveforms repaint on the image's own
        // load event, so they ride along for free.
        const lp = document.getElementById('exec_live_preview');
        if (lp && lp.checked) {
            document.getElementById('probe_img').src =
                '/static/probe_live.jpg?t=' + Date.now();
        }
    } finally {
        _admExposeBusy = false;        // never leave the buttons dead
    }
}

/* EXPOSE + ADVANCE - commit the frame, then step forward and re-light. */
async function admExposeAdvance() {
    if (_admExposeBusy || isEngineRunning) {
        console.info('[ADM] engine busy - exposure ignored.');
        return;
    }
    _admExposeBusy = true;
    try {
        await runTask('adm_expose');
        await admWaitForIdle();
    } finally {
        // Cleared BEFORE the advance on purpose: stepFrame refuses to
        // move while the flag is up (that refusal is the mid-shot
        // scrubbing guard), and the exposure it guarded is now over.
        _admExposeBusy = false;
    }
    // Advance + re-light. stepFrame bumps the Frame field and fires a
    // Proj Probe, which - with ADM on - carries the hold flag, so the
    // panel's background plate moves to the NEW frame. Note the browser
    // preview window therefore ends on the new frame's PLATE, not the
    // just-exposed latent: the plate refresh necessarily overwrites
    // probe_live.jpg. "Where am I now" beats "where was I" right after
    // an advance - and Cam Probe shows any latent on demand.
    stepFrame(1);
}

/* ============================================================
   ADM keyboard shortcuts
   ------------------------------------------------------------
   Live only while ADM is on AND the Main page is showing, so
   these keys are wholly inert in normal operation.

       .          step forward one frame
       ,          step back one frame
       Shift + .  next keyframe
       Shift + ,  previous keyframe
       Escape     blur the focused field (leave the "typing" state)

   The . / , guard: if the caret sits in an editable field we do
   NOTHING and let the character type - essential, because POS/ROT
   fields are comma/period triples like "0.34,0.01,-0.7". Rule of
   thumb: type freely inside fields; step frames from anywhere
   neutral. Escape is the keyboard route to that neutral state (and
   the natural hook for the planned physical cabinet buttons).

   Separate listener from the arrow-key nav IIFE so the two can't
   break each other. Registered in the capture phase to get first
   crack, but it only ever calls preventDefault after all guards pass.
   ============================================================ */
(function () {
    // "Editable" = a place where typing a character is meaningful. Buttons,
    // checkboxes, radios and file inputs are NOT editable in that sense, so
    // shortcuts still fire when one of those happens to hold focus.
    function isEditable(el) {
        if (!el) return false;
        const tag = el.tagName;
        if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
        if (tag === 'INPUT') {
            const t = (el.type || 'text').toLowerCase();
            return !['button', 'submit', 'reset', 'file', 'checkbox', 'radio'].includes(t);
        }
        return el.isContentEditable === true;
    }

    document.addEventListener('keydown', function (e) {
        // Gate 1: ADM must be on. Otherwise these keys are untouched.
        if (!document.body.classList.contains('adm-mode')) return;

        // Escape: drop focus so the step keys go live. Allowed anywhere in
        // ADM (before the Main-page gate) since blurring is harmless and you
        // may want to un-focus a field even from the Calibration page.
        if (e.key === 'Escape') {
            const a = document.activeElement;
            if (a && typeof a.blur === 'function') a.blur();
            return;
        }

        // Identify the physical key by e.code, NOT by the produced character.
        // On a Nordic/Swedish layout the comma key under Shift produces ';'
        // and the period key under Shift produces ':', so e.key is no longer
        // ',' / '.' the instant Shift is held - which is exactly why the
        // Shift+keyframe jumps did nothing. e.code reports the physical key
        // position ('Comma' / 'Period') regardless of keyboard layout AND
        // regardless of Shift, so both the plain step and the shifted
        // keyframe-jump resolve correctly. (This is the same layout trap that
        // ruled out square/curly brackets earlier - AltGr/Shift remap the
        // character but never the e.code.)
        if (e.code !== 'Period' && e.code !== 'Comma') return;

        // Gate 2: step only while Main is actually visible - that's where the
        // stepper buttons are, and moving the playhead blind makes no sense.
        const mainPage = document.getElementById('page_main');
        if (!mainPage || !mainPage.classList.contains('page-active')) return;

        // Gate 3: never steal a keystroke owned by a field. This is what lets
        // "0.34,0.01,-0.7" type into a POS box untouched.
        if (isEditable(document.activeElement)) return;

        // Ctrl/Alt/Meta combos aren't ours (Shift IS: it promotes a single
        // step to a keyframe jump).
        if (e.ctrlKey || e.altKey || e.metaKey) return;

        // Guards cleared - this is a frame step. Claim the key so the page
        // neither scrolls nor types.
        e.preventDefault();

        // Period key steps forward, comma key steps back. Keyed off e.code
        // for the same layout-independence reason as the guard above - the
        // shifted variants (':' and ';') must still map to forward/back.
        // Direction from the PHYSICAL key, matching the e.code guard above.
        // This line is why Shift+keyframe-jump broke: under Shift a Nordic
        // layout emits ':' for the period key and ';' for the comma key, so
        // e.key is never '.' and the old test collapsed every shifted press
        // to dir = -1 (both jumped to the PREVIOUS keyframe). e.code reports
        // the physical position ('Period' / 'Comma') no matter what character
        // Shift produces, so forward/back stays correct shifted or not.
        const dir = (e.code === 'Period') ? 1 : -1;   // period fwd, comma back
        if (e.shiftKey) stepKeyframe(dir);
        else            stepFrame(dir);
    }, true);   // capture phase
}());

// ============================================================
// POWER MANAGEMENT & INACTIVITY TRACKING
// ============================================================
// Sends a lightweight ping to the Flask server when the user
// interacts with the GUI, keeping the system awake or waking
// it from standby. Debounced to prevent spanning the server.

let lastPingTime = 0;

function pingActivity() {
    const now = Date.now();
    // Throttle the ping to trigger at most once every 30 seconds
    if (now - lastPingTime > 30000) {
        lastPingTime = now;
        fetch('/ping', { method: 'POST' }).catch(() => {});
    }
}

// Track general front-end interaction to reset the backend timer
document.addEventListener('mousemove', pingActivity);
document.addEventListener('keydown', pingActivity);
document.addEventListener('click', pingActivity);
document.addEventListener('touchstart', pingActivity);