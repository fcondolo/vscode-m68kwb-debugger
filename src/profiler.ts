/*
 * Frame profiler: timeline of a frame, routines, and cycles beside the source lines.
 * The frames are recorded by src/core/Profiler.js in M68KWB.
 */

import * as vscode from 'vscode';
import { ask, Panel, STYLE } from './panels';

const HTML = `
<style>${STYLE}
  :root { --s0: #257de0; --s1: #f47230; --s2: #00b894; --s3: #f2a600; --s4: #ee7fac; --s5: #008a17; --other: #b4b4b4; }
  .vscode-dark, .vscode-high-contrast { --s0: #338ced; --s1: #e76624; --s2: #00a888; --s3: #d28e05; --s4: #e24d8b; --s5: #0aac23; --other: #6e6e6e; }
  .vscode-high-contrast-light { --s0: #257de0; --s1: #f47230; --s2: #00b894; --s3: #f2a600; --s4: #ee7fac; --s5: #008a17; --other: #b4b4b4; }
  html, body { height: 100%; box-sizing: border-box; margin: 0; }
  body { display: flex; flex-direction: column; padding: 4px 8px; user-select: none; font-family: var(--vscode-font-family); }
  #bar { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; }
  #record { padding: 2px 8px; }
  #frames { height: 26px; flex: 0 1 260px; min-width: 80px; cursor: pointer; }
  #summary { flex: 1 1 200px; }
  #over { color: var(--vscode-errorForeground); font-weight: bold; }
  #timeline { flex: none; width: 100%; margin-top: 4px; }
  #tabs { display: flex; gap: 12px; margin: 4px 0 2px; }
  #tabs span { cursor: pointer; opacity: .7; border-bottom: 1px solid transparent; }
  #tabs .selected { opacity: 1; border-color: var(--vscode-panelTitle-activeBorder, currentColor); }
  #scroll { flex: 1 1 60px; min-height: 60px; overflow: auto; }
  table { border-spacing: 0; width: 100%; }
  th { position: sticky; top: 0; background: var(--vscode-panel-background, var(--vscode-editor-background)); text-align: left; font-weight: normal; opacity: .9; white-space: nowrap; }
  td, th { padding: 1px 10px 1px 0; white-space: nowrap; }
  td:first-child { max-width: 0; width: 45%; overflow: hidden; text-overflow: ellipsis; }
  .n { text-align: right; font-variant-numeric: tabular-nums; }
  .code { font-family: var(--vscode-editor-font-family); }
  .key { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 6px; }
  .meter { display: inline-block; width: 80px; height: 6px; vertical-align: middle; }
  .meter i { display: block; height: 6px; border-radius: 0 3px 3px 0; background: var(--s0); min-width: 1px; }
  tr.picked { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  #tip { position: fixed; display: none; pointer-events: none; white-space: pre; padding: 3px 6px; background: var(--vscode-editorHoverWidget-background); color: var(--vscode-editorHoverWidget-foreground); border: 1px solid var(--vscode-editorHoverWidget-border); }
  .none { display: none !important; }
</style>
<div id="bar">
  <button id="record">Record</button>
  <select id="count" title="Number of frames to record"><option value="1">1 frame</option><option value="50" selected>50 frames</option><option value="200">200 frames</option></select>
  <canvas id="frames" class="none"></canvas>
  <span id="summary" class="dim">Records where the 68000 cycles of each frame go, while the program is running.</span>
  <label class="none" id="showLabel" title="Shows the cycles of this frame at the end of each source line"><input type="checkbox" id="show" checked>Cycles in the sources</label>
</div>
<div id="error"></div>
<div id="result" class="none" style="display:contents">
  <canvas id="timeline"></canvas>
  <div id="tabs"><span data-tab="routines" title="Everything executed between the call of the routine and its return">Routines</span><span data-tab="labels" title="Code between a label and the next one, also when it is not called as a routine">Labels</span><span data-tab="lines">Source lines</span></div>
  <div id="scroll"><table id="table"></table></div>
</div>
<div id="tip"></div>
<script>
  const vscode = acquireVsCodeApi();
  const el = id => document.getElementById(id);
  const css = name => getComputedStyle(document.body).getPropertyValue(name).trim();
  const number = v => Math.round(v).toLocaleString('en-US').replace(/,/g, ' ');
  const ROW = 18, AXIS = 16;
  let data = null, recording = false, tab = 'routines', colors = new Map(), picked = -1, view = [0, 1], drag = null, sort = null;

  const percent = v => { const p = v * 100 / data.available; return (p >= 9.95 ? p.toFixed(0) : p.toFixed(1)) + '%'; };
  const color = r => css('--' + (colors.has(r.name) ? 's' + colors.get(r.name) : 'other'));
  const where = x => x.place[0] < 0 ? '' : data.files[x.place[0]].replace(/^.*[\\\\/]/, '') + ':' + x.place[1];
  const go = x => { if (x.place[0] >= 0) vscode.postMessage({ open: data.files[x.place[0]], line: x.place[1] }); };

  function canvas(e, width, height) { // for the screens that have more pixels
    const k = window.devicePixelRatio || 1, c = e.getContext('2d');
    e.width = Math.round(width * k); e.height = Math.round(height * k);
    c.scale(k, k); c.clearRect(0, 0, width, height);
    c.font = '11px ' + (css('--vscode-font-family') || 'sans-serif');
    c.textBaseline = 'middle';
    return c;
  }

  // one bar per recorded frame, and the limit of what can be executed at 50 Hz
  function drawFrames() {
    const e = el('frames'), w = e.clientWidth, h = e.clientHeight, c = canvas(e, w, h), t = data.totals;
    const top = Math.max(data.available, ...t) * 1.05, step = Math.min(12, w / t.length), gap = step >= 4 ? 1 : 0;
    t.forEach((v, i) => {
      c.fillStyle = css(i == data.frame ? '--vscode-foreground' : '--s0');
      const y = Math.max(1, v * h / top);
      c.fillRect(i * step, h - y, step - gap, y);
    });
    c.fillStyle = css('--vscode-errorForeground');
    c.fillRect(0, h - data.available * h / top, step * t.length, 1);
  }
  const frameAt = e => { const w = el('frames').clientWidth, i = Math.floor(e.offsetX / Math.min(12, w / data.totals.length)); return i < data.totals.length ? i : -1; };

  const end = () => Math.max(data.available, data.total);
  function drawTimeline() {
    const e = el('timeline'), w = e.clientWidth, calls = data.calls;
    let depth = 0;
    for (let i = 3; i < calls.length; i += 4) depth = Math.max(depth, calls[i] + 1);
    const h = AXIS + Math.max(1, Math.min(12, depth)) * ROW + 2;
    e.style.height = h + 'px';
    const c = canvas(e, w, h), scale = w / (view[1] - view[0]), x = v => (v - view[0]) * scale;
    const ink = css('--vscode-foreground'), grid = css('--vscode-editorIndentGuide-background1') || css('--vscode-panel-border') || '#8884';
    // raster lines. When a part is enlarged a lot: cycles
    const inLines = view[1] - view[0] > data.cyclesPerRasterLine * 5, unit = inLines ? data.cyclesPerRasterLine : 1;
    const wanted = 70 / scale / unit, power = Math.pow(10, Math.floor(Math.log10(wanted)));
    const step = Math.max(1, [1, 2, 5, 10].map(k => k * power).find(k => k >= wanted)) * unit;
    for (let v = Math.ceil(view[0] / step) * step; v < view[1]; v += step) {
      c.fillStyle = grid; c.fillRect(x(v), 0, 1, h);
      c.fillStyle = ink; c.globalAlpha = .7; c.fillText((inLines ? 'line ' : 'cycle ') + number(v / unit), x(v) + 3, AXIS / 2); c.globalAlpha = 1;
    }
    let last = []; // the calls smaller than a pixel are merged
    for (let i = 0; i < calls.length; i += 4) {
      const r = calls[i], a = x(calls[i + 1]), b = x(calls[i + 1] + calls[i + 2]), d = calls[i + 3];
      if (b < 0 || a > w || (b - a < 1 && Math.floor(b) === last[d])) continue;
      last[d] = Math.floor(b);
      const from = Math.max(0, a), to = Math.min(w, b), size = Math.max(1, to - from - (b - a > 4 ? 1 : 0));
      const fill = color(data.routines[r]);
      c.globalAlpha = picked >= 0 && picked != r ? .35 : 1;
      c.fillStyle = fill;
      c.fillRect(from, AXIS + d * ROW, size, ROW - 1);
      if (size > 24) {
        const n = parseInt(fill.slice(1), 16), light = ((n >> 16) * 299 + (n >> 8 & 255) * 587 + (n & 255) * 114) / 1000;
        c.fillStyle = light > 125 ? '#111' : '#fff';
        let text = data.routines[r].name;
        while (text.length > 1 && c.measureText(text).width > size - 6) text = text.slice(0, -1);
        if (text.length > 2 || text == data.routines[r].name) c.fillText(text, from + 3, AXIS + d * ROW + ROW / 2);
      }
      c.globalAlpha = 1;
    }
    c.fillStyle = css('--vscode-errorForeground'); // end of the frame at 50 Hz, then at 25 Hz...
    for (let k = 1; k * data.available <= end(); k++) { const at = x(k * data.available); if (at >= 0 && at <= w + 1) c.fillRect(Math.min(w - 2, at - 1), 0, 2, h); }
  }
  function callAt(e) {
    const t = view[0] + e.offsetX * (view[1] - view[0]) / el('timeline').clientWidth, d = Math.floor((e.offsetY - AXIS) / ROW), near = 2 * (view[1] - view[0]) / el('timeline').clientWidth;
    let best = -1, distance = near;
    if (d >= 0) for (let i = 0; i < data.calls.length; i += 4) if (data.calls[i + 3] == d) {
      const a = data.calls[i + 1], away = Math.max(a - t, t - a - data.calls[i + 2], 0);
      if (away < distance) { best = i; distance = away; if (!away) break; }
    }
    return best;
  }
  function move(a, b) {
    const size = Math.min(end(), Math.max(200, b - a));
    a = Math.max(0, Math.min(end() - size, a));
    view = [a, a + size];
    drawTimeline();
  }

  const COLUMNS = { routines: [['Routine', 'name'], ['Source'], ['Calls', 'calls'], ['Own cycles', 'own', 'Without the routines that it calls'], ['', ''], ['Total', 'total', 'With the routines that it calls'], ['', '']], labels: [['Label', 'name'], ['Source'], ['Cycles', 'own'], ['', '']], lines: [['Instruction', 'text'], ['Source'], ['Executed', 'hits'], ['Cycles', 'own'], ['', '']] };
  function drawTable() {
    for (const t of el('tabs').children) t.className = t.dataset.tab == tab ? 'selected' : '';
    const table = el('table'), columns = COLUMNS[tab], by = sort || 'own';
    table.textContent = '';
    const head = table.createTHead().insertRow();
    for (const [title, key, help] of columns) {
      const th = document.createElement('th');
      th.textContent = title + (key && key == by ? ' \u25be' : ''); if (help) th.title = help;
      if (key && key != 'name' && key != 'text') th.className = 'n';
      if (key) { th.classList.add('click'); th.onclick = () => { sort = key; drawTable(); }; }
      head.appendChild(th);
    }
    const all = data[tab].map((x, i) => [x, i]).sort((a, b) => typeof a[0][by] == 'string' ? a[0][by].localeCompare(b[0][by]) : b[0][by] - a[0][by]);
    const top = Math.max(1, ...data[tab].map(x => x.own)), body = table.createTBody();
    for (const [x, i] of all.slice(0, 300)) {
      const tr = body.insertRow();
      const cell = (text, cls) => { const td = tr.insertCell(); td.textContent = text; td.className = cls || ''; return td; };
      const name = cell('', tab == 'lines' ? 'code' : '');
      if (tab == 'routines') { const k = document.createElement('span'); k.className = 'key'; k.style.background = color(x); name.appendChild(k); }
      name.appendChild(document.createTextNode((x.name || x.text) + (x.interrupt ? '  (interrupt)' : '')));
      name.title = x.name || x.text;
      cell(where(x), 'dim');
      if (tab == 'routines') cell(number(x.calls), 'n');
      if (tab == 'lines') cell(number(x.hits), 'n');
      cell(number(x.own), 'n');
      const m = cell(percent(x.own) + ' ', 'dim'), meter = document.createElement('span'), fill = document.createElement('i');
      meter.className = 'meter'; fill.style.width = x.own * 100 / top + '%'; meter.appendChild(fill); m.prepend(meter, ' '); m.title = 'Part of the cycles available in a frame';
      if (tab == 'routines') { cell(number(x.total), 'n'); cell(percent(x.total), 'dim n'); }
      tr.className = 'click' + (tab == 'routines' && picked == i ? ' picked' : '');
      tr.onclick = () => { if (tab == 'routines') { picked = picked == i ? -1 : i; drawTable(); drawTimeline(); } go(x); };
    }
    if (all.length > 300) { const td = body.insertRow().insertCell(); td.className = 'dim'; td.textContent = 'and ' + number(all.length - 300) + ' others'; }
  }

  function show() {
    el('record').textContent = recording ? 'Stop' : 'Record';
    if (!data) return;
    for (const id of ['frames', 'showLabel', 'result']) el(id).classList.remove('none');
    const t = data.totals, average = t.reduce((a, b) => a + b, 0) / t.length, s = el('summary');
    s.className = ''; s.textContent = '';
    const add = (text, id) => { const e = document.createElement('span'); e.textContent = text; if (id) e.id = id; s.appendChild(e); };
    add('Frame ' + (data.frame + 1) + (t.length > 1 && data.total == Math.max(...t) ? ' (longest)' : '') + ': ' + number(data.total) + ' cycles, ' + percent(data.total) + ' of the ' + number(data.available) + ' available');
    if (data.total > data.available) add('  too long for 50 Hz', 'over');
    if (t.length > 1) add('.  Average ' + number(average) + ' (' + percent(average) + ')');
    s.title = 'Only the cycles of the 68000. The time taken by the display' + (data.platform == 'ST' ? '' : ' and the blitter') + ' is not counted, nor the javascript.' + (data.hiddenCalls ? '\\n' + number(data.hiddenCalls) + ' very short calls are not displayed in the timeline.' : '');
    if (!data.total) add('.  No 68000 code was executed in this frame.');
    drawFrames(); drawTimeline(); drawTable();
  }

  function tip(e, text) {
    const t = el('tip');
    t.style.display = text ? 'block' : 'none';
    if (!text) return;
    t.textContent = text;
    t.style.left = Math.max(0, Math.min(e.clientX + 12, window.innerWidth - t.offsetWidth - 4)) + 'px';
    t.style.top = (e.clientY + 16 + t.offsetHeight > window.innerHeight ? Math.max(0, e.clientY - t.offsetHeight - 6) : e.clientY + 16) + 'px';
  }

  el('record').onclick = () => vscode.postMessage(recording ? { stop: true } : { record: +el('count').value });
  el('show').onchange = () => vscode.postMessage({ inSources: el('show').checked });
  for (const t of el('tabs').children) t.onclick = () => { tab = t.dataset.tab; sort = null; drawTable(); };
  el('frames').onclick = e => { const i = frameAt(e); if (i >= 0) vscode.postMessage({ frame: i }); };
  el('frames').onmousemove = e => { const i = frameAt(e); tip(e, i < 0 ? '' : 'Frame ' + (i + 1) + ': ' + number(data.totals[i]) + ' cycles, ' + percent(data.totals[i]) + '\\nClick to see it. The red line is the end of a frame at 50 Hz'); };
  const timeline = el('timeline');
  timeline.addEventListener('wheel', e => {
    e.preventDefault();
    const size = view[1] - view[0], w = timeline.clientWidth;
    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) { const d = (e.deltaX || e.deltaY) * size / w; return move(view[0] + d, view[1] + d); }
    const at = view[0] + e.offsetX * size / w, k = Math.pow(1.002, Math.max(-200, Math.min(200, e.deltaY))), next = Math.min(end(), Math.max(200, size * k));
    move(at - (at - view[0]) * next / size, at + (view[1] - at) * next / size);
  }, { passive: false });
  timeline.onmousedown = e => { drag = { x: e.clientX, view: view.slice(), moved: false }; };
  window.addEventListener('mousemove', e => {
    if (!drag) return;
    if (Math.abs(e.clientX - drag.x) > 3) drag.moved = true;
    const d = (drag.x - e.clientX) * (drag.view[1] - drag.view[0]) / timeline.clientWidth;
    if (drag.moved) { tip(e, ''); move(drag.view[0] + d, drag.view[1] + d); }
  });
  window.addEventListener('mouseup', e => {
    const d = drag; drag = null;
    if (!d || d.moved || e.target != timeline) return;
    const i = callAt(e);
    picked = i < 0 ? -1 : data.calls[i];
    drawTimeline();
    if (tab != 'routines' && i >= 0) { tab = 'routines'; sort = null; }
    drawTable();
    const row = document.querySelector('tr.picked'); if (row) row.scrollIntoView({ block: 'nearest' });
    if (i >= 0) go(data.routines[picked]);
  });
  timeline.ondblclick = () => move(0, end());
  timeline.onmousemove = e => {
    if (drag && drag.moved) return;
    const i = callAt(e);
    if (i < 0) return tip(e, '');
    const r = data.routines[data.calls[i]], start = data.calls[i + 1], time = data.calls[i + 2];
    tip(e, r.name + (r.interrupt ? '  (interrupt)' : '') + '\\n' + number(time) + ' cycles, ' + percent(time) + '\\nfrom raster line ' + (start / data.cyclesPerRasterLine).toFixed(1) + ' to ' + ((start + time) / data.cyclesPerRasterLine).toFixed(1) +
      (r.calls > 1 ? '\\n' + number(r.calls) + ' calls in this frame: ' + number(r.total) + ' cycles' : '') + '\\nWheel: zoom. Drag: move. Double-click: whole frame');
  };
  for (const id of ['timeline', 'frames']) el(id).onmouseleave = e => tip(e, '');
  window.onresize = () => { if (data) { drawFrames(); drawTimeline(); } };
  new MutationObserver(() => { if (data) show(); }).observe(document.body, { attributes: true, attributeFilter: ['class'] }); // other color theme

  window.addEventListener('message', e => {
    const m = e.data;
    if (m.inSources !== undefined) el('show').checked = m.inSources;
    el('error').textContent = m.error || '';
    if (m.recording !== undefined) recording = m.recording;
    if (m.data) {
      if (m.fresh) { colors = new Map(); [...m.data.routines].sort((a, b) => b.own - a.own).slice(0, 6).forEach((r, i) => colors.set(r.name, i)); }
      const same = data && picked >= 0 && !m.fresh ? data.routines[picked].name : '';
      const whole = !data || m.fresh || (view[0] == 0 && view[1] == end());
      data = m.data;
      picked = same ? data.routines.findIndex(r => r.name == same) : -1;
      if (whole) view = [0, end()];
    }
    show();
    if (m.progress && recording) { el('summary').className = ''; el('summary').textContent = m.progress; }
  });
  vscode.postMessage({ ready: true });
</script>`;

export class ProfilerPanel extends Panel implements vscode.Disposable {
  private data: any;
  private recording = false;
  private stopped = false;
  private inSources = true;
  private session?: vscode.DebugSession;
  private readonly beside = vscode.window.createTextEditorDecorationType({ rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed });
  private readonly events: vscode.Disposable[];

  constructor() {
    super(HTML);
    this.events = [
      this.beside,
      vscode.window.onDidChangeVisibleTextEditors(() => this.decorate()),
      vscode.workspace.onDidChangeTextDocument(e => { // the numbers of the lines are not the recorded ones any more
        const i = e.contentChanges.length ? this.fileOf(e.document) : -1;
        if (i >= 0) { this.data.edited.add(i); this.decorate(); }
      })
    ];
  }
  dispose() { this.events.forEach(e => e.dispose()); }

  setState(state: any) { this.stopped = state.stopped; }
  sessionEnded() { this.stopped = false; if (this.recording) { this.recording = false; this.post({ recording: false, error: 'The program was stopped before the end of the recording.' }); } }
  refresh() { this.post({ recording: this.recording, data: this.data?.result, fresh: true, inSources: this.inSources }); }

  async onMessage(m: any) {
    if (m.ready) { this.refresh(); }
    if (m.record) { await this.record(m.record); }
    if (m.stop) { await ask('profileStop'); }
    if (m.frame !== undefined) { await this.load(m.frame); }
    if (m.inSources !== undefined) { this.inSources = m.inSources; this.decorate(); }
    if (m.open) {
      const uri = vscode.Uri.file(m.open), position = new vscode.Position(m.line - 1, 0);
      const shown = vscode.window.visibleTextEditors.find(e => samePath(e.document.uri.fsPath, m.open));
      const editor = await vscode.window.showTextDocument(shown?.document ?? await vscode.workspace.openTextDocument(uri), { viewColumn: shown?.viewColumn, preserveFocus: true, preview: true });
      editor.selection = new vscode.Selection(position, position);
      editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
  }

  async record(frames = 50) {
    if (this.recording) { return; }
    const session = vscode.debug.activeDebugSession;
    if (session?.type !== 'm68k') { throw new Error('Start an FX first, then record while it is running.'); }
    try { await ask('profileStart', { frames }); }
    catch (err: any) { throw /Unknown request/.test(err.message) ? new Error('This version of M68KWB is too old: it does not have src/core/Profiler.js.') : err; }
    this.recording = true;
    this.session = session;
    try {
      while (this.recording) {
        const s = await ask('profileState');
        if (!s.recording) { break; }
        this.post({ recording: true, progress: `Recording: ${s.done} / ${s.wanted} frames` + (this.stopped ? '. The program is paused: continue to record.' : '') });
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      if (this.recording) { await this.load(undefined, true); }
    } finally {
      this.recording = false;
      this.post({ recording: false });
    }
  }

  private async load(frame?: number, fresh = false) {
    if (!fresh && vscode.debug.activeDebugSession?.id !== this.session?.id) { throw new Error('This program is not running any more: only the displayed frame is available.'); }
    const result = await ask('profile', { frame });
    if (!result) { throw new Error('No complete frame was recorded.'); }
    this.data = { result, edited: fresh ? new Set<number>() : this.data.edited };
    this.post({ recording: false, data: result, fresh });
    this.decorate();
  }

  private fileOf(document: vscode.TextDocument): number {
    return this.data && document.uri.scheme === 'file' ? this.data.result.files.findIndex((f: string) => samePath(f, document.uri.fsPath)) : -1;
  }

  /** Cycles at the end of the source lines */
  private decorate() {
    for (const editor of vscode.window.visibleTextEditors) {
      const file = this.inSources ? this.fileOf(editor.document) : -1, list: vscode.DecorationOptions[] = [];
      if (file >= 0 && !this.data.edited.has(file)) {
        const { lines, available } = this.data.result;
        for (const l of lines) {
          if (l.place[0] !== file || l.place[1] > editor.document.lineCount) { continue; }
          const part = l.own * 100 / available, cycles = l.own.toLocaleString('en-US').replace(/,/g, ' ');
          list.push({
            range: editor.document.lineAt(l.place[1] - 1).range,
            hoverMessage: `${cycles} cycles in this frame, ${part.toFixed(2)}% of a frame at 50 Hz. Executed ${l.hits} times.`,
            renderOptions: {
              after: {
                contentText: `${cycles} cycles` + (l.hits > 1 ? ` (${l.hits}\u00d7)` : '') + (part >= 0.1 ? `  ${part.toFixed(1)}%` : ''),
                margin: '0 0 0 3em',
                color: new vscode.ThemeColor(part >= 10 ? 'charts.red' : part >= 2 ? 'charts.orange' : 'editorCodeLens.foreground')
              }
            }
          });
        }
      }
      editor.setDecorations(this.beside, list);
    }
  }
}

const samePath = (a: string, b: string) => a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase();
