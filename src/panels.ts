import * as vscode from 'vscode';

/** Sends a request to the M68KWB page, through the debug adapter */
export async function ask(name: string, args?: any): Promise<any> {
  const session = vscode.debug.activeDebugSession;
  if (!session || session.type !== 'm68k') { throw new Error('No debug session'); }
  const res = await session.customRequest('m68k', { name, args });
  return res?.result;
}

/** Locks, protects... then the panels are refreshed */
export async function check(action: string, args: any): Promise<any> {
  const session = vscode.debug.activeDebugSession;
  if (!session || session.type !== 'm68k') { throw new Error('No debug session'); }
  return (await session.customRequest('m68kCheck', { action, args }))?.result;
}

export const STYLE = `
  button { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; border-radius: 2px; font: inherit; padding: 0 5px; cursor: pointer; }
  button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  body { padding: 0 8px; font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); color: var(--vscode-foreground); }
  .running { opacity: .5; }
  .changed { color: var(--vscode-debugTokenExpression-error, #f48771); font-weight: bold; }
  .dim { opacity: .65; }
  .click { cursor: pointer; }
  .click:hover { background: var(--vscode-list-hoverBackground); }
  input, select { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); font: inherit; }
  input:focus { outline: 1px solid var(--vscode-focusBorder); }
  #error { color: var(--vscode-errorForeground); white-space: pre-wrap; }
`;

const REGISTERS_HTML = `
<style>${STYLE}
  #grid { display: grid; grid-template-columns: max-content max-content max-content minmax(0, 1fr); column-gap: 8px; row-gap: 0; line-height: 1.15; white-space: nowrap; }
  #grid > div { overflow: hidden; text-overflow: ellipsis; }
  #grid input { width: 9em; }
  #line { margin-top: 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .flag { display: inline-block; width: 1.4em; text-align: center; border-radius: 3px; }
  .on { background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
  .locked { background: var(--vscode-inputValidation-warningBackground, #6b5a1c); outline: 1px solid var(--vscode-inputValidation-warningBorder, #b89500); outline-offset: -1px; opacity: 1; }
  #grid > .menu { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 3px; padding: 3px 0; white-space: normal; }
  .menu input { flex: 1; min-width: 5em; width: 5em !important; }
</style>
<div id="all"><div class="dim">Start debugging to see the registers.</div></div><div id="error"></div>
<script>
  const vscode = acquireVsCodeApi();
  const all = document.getElementById('all'), error = document.getElementById('error');
  let previous = null, last = null, editing = false, menu = '';
  const hex = v => (v >>> 0).toString(16).padStart(8, '0');
  const signed = (v, bits) => bits == 8 ? (v << 24) >> 24 : bits == 16 ? (v << 16) >> 16 : v | 0;
  const add = (parent, text, cls, title) => { const e = document.createElement(parent.id == 'grid' ? 'div' : 'span'); e.textContent = text; e.className = cls || ''; if (title) e.title = title; parent.appendChild(e); return e; };

  function edit(cell, name, value) {
    editing = true;
    const input = document.createElement('input');
    input.value = '$' + hex(value).replace(/^0+(?=.)/, '');
    cell.textContent = '';
    cell.appendChild(input);
    input.focus(); input.select();
    const end = save => { if (!editing) return; editing = false; if (save) vscode.postMessage({ assign: name, value: input.value }); show(last); };
    input.onkeydown = e => { if (e.key == 'Enter') end(true); if (e.key == 'Escape') end(false); };
    input.onblur = () => end(false);
  }

  // what can be done with a register: displayed under it
  function showMenu(grid, name, checks) {
    const box = add(grid, '', 'menu');
    const button = (text, title, action, args) => {
      const b = document.createElement('button'); b.textContent = text; b.title = title;
      b.onclick = () => { menu = ''; vscode.postMessage({ check: action, args: args() }); show(last); };
      box.appendChild(b);
    };
    const input = title => { const e = document.createElement('input'); e.placeholder = title; e.title = title; e.spellcheck = false; box.appendChild(e); return e; };
    if (checks.locks.some(l => l.register == name)) button('Unlock ' + name, '', 'remove', () => ({ lock: name }));
    else {
      add(box, 'Lock');
      let reason;
      for (const part of ['l', 'w', 'b', 'h']) button('.' + part, { l: 'The whole register', w: 'The low word', b: 'The low byte', h: 'The high word' }[part], 'lock', () => ({ register: name + '.' + part, reason: reason.value }));
      button('until return', 'The whole register, until the end of the current routine', 'lock', () => ({ register: name, reason: reason.value, untilReturn: true }));
      reason = input('reason');
    }
    button('Last change', 'Goes back to the last instruction that changed ' + name, 'back', () => ({ expression: name }));
    if (name[0] == 'a') {
      if (checks.ranges.some(g => g.register == name)) button('Free ' + name, 'It can go anywhere', 'remove', () => ({ range: name }));
      else {
        const buffer = input('buffer: label');
        const keep = () => { menu = ''; vscode.postMessage({ check: 'range', args: { register: name, expression: buffer.value } }); show(last); };
        buffer.onkeydown = e => { if (e.key == 'Enter' && buffer.value) keep(); };
        button('Keep in buffer', 'Stops when ' + name + ' accesses the memory outside of this buffer', 'range', () => ({ register: name, expression: buffer.value }));
      }
    }
  }

  function show(state) {
    if (!state || editing) return;
    const focused = document.activeElement;
    if (menu && state === last && focused && focused.tagName == 'INPUT' && focused.value) return; // something is being typed
    if (!state.stopped) menu = '';
    const r = state.registers, p = previous || r;
    all.textContent = '';
    all.className = state.stopped ? '' : 'running';
    const grid = document.createElement('div');
    grid.id = 'grid';
    all.appendChild(grid);
    const cell = (tab, i) => {
      const v = r[tab][i], name = tab + i, symbol = tab == 'a' && r.symbols ? r.symbols[i] : '';
      const checks = r.checks || { locks: [], ranges: [] }, lock = checks.locks.find(l => l.register == name), range = checks.ranges.find(g => g.register == name);
      const n = add(grid, name, 'click ' + (lock || range ? 'locked' : 'dim'), (lock ? name + lock.part + ' is locked' + (lock.reason ? ': ' + lock.reason : '') + (lock.untilReturn ? ' (until the end of the routine)' : '') + '\\n' : '') +
        (range ? 'Must stay in $' + range.start.toString(16) + ' .. $' + range.end.toString(16) + (range.symbol ? ' (' + range.symbol + ')' : '') + '\\n' : '') + (r.checks ? 'Click to lock ' + name + (tab == 'a' ? ', or to keep it in a buffer' : '') : ''));
      n.onclick = () => { if (r.checks && state.stopped) { menu = menu == name ? '' : name; show(last); } };
      const c = add(grid, hex(v), 'click' + (v !== p[tab][i] ? ' changed' : ''),
        name + '.l  ' + signed(v, 32) + '\\n' + name + '.w  ' + signed(v, 16) + '  (' + (v & 65535) + ')\\n' + name + '.b  ' + signed(v, 8) + '  (' + (v & 255) + ')' + (symbol ? '\\n' + symbol : '') + '\\nwas $' + hex(p[tab][i]) + '\\nClick to change it');
      c.onclick = () => { if (state.stopped && !c.firstElementChild) edit(c, name, v); };
      return symbol;
    };
    const symbols = [];
    for (let i = 0; i < 8; i++) {
      cell('d', i); symbols[i] = cell('a', i);
      if (menu && menu[1] == i && r.checks) showMenu(grid, menu, r.checks);
    }
    const line = document.createElement('div');
    line.id = 'line';
    all.appendChild(line);
    for (const f of 'xnzvc') {
      const e = add(line, f.toUpperCase(), 'flag click' + (r[f] ? ' on' : '') + (!!r[f] !== !!p[f] ? ' changed' : ''), 'Click to change it');
      e.onclick = () => { if (state.stopped) vscode.postMessage({ assign: f, value: r[f] ? '0' : '1' }); };
    }
    add(line, '  pc ', 'dim'); add(line, hex(r.pc).replace(/^0+(?=.)/, ''));
    if (state.stopped && state.cycles !== undefined) add(line, '  +' + state.cycles + ' cycles', 'dim', 'CPU cycles since the previous stop');
    if (state.stopped && state.instruction) {
      const next = document.createElement('div');
      all.appendChild(next);
      add(next, state.instruction);
      if (state.instructionCycles) add(next, '  ' + state.instructionCycles + ' cycles', 'dim');
    }
    const names = symbols.map((s, i) => s ? 'a' + i + ' ' + s : '').filter(s => s);
    if (names.length) { const e = document.createElement('div'); e.className = 'dim'; e.textContent = names.join('   '); all.appendChild(e); }
  }

  window.addEventListener('message', e => {
    const m = e.data;
    error.textContent = m.error || '';
    if (!m.state) return;
    if (m.state.instruction === undefined && last && m.state.stopped) // only the registers changed
      m.state = Object.assign({}, last, { registers: m.state.registers, stopped: true });
    else if (last && last.stopped && !m.state.stopped) previous = last.registers; // compared with the next stop
    last = m.state;
    show(last);
  });
  vscode.postMessage({ ready: true });
</script>`;

const MEMORY_HTML = `
<style>${STYLE}
  #bar { display: flex; gap: 4px; margin-bottom: 4px; }
  #address { flex: 1; min-width: 4em; }
  table { border-spacing: 0; }
  td { padding: 0 3px; white-space: pre; }
  .protected { background: var(--vscode-inputValidation-warningBackground, #6b5a1c); }
</style>
<div id="bar"><input id="address" title="Address: a0, 4(a0), label, label+16, $dff180, [d0*2+#table]. Press Enter to validate" spellcheck="false">
<select id="size" title="Size of the values"><option value="1">.b</option><option value="2" selected>.w</option><option value="4">.l</option></select></div>
<div id="symbol" class="dim"></div><table id="dump"></table><div id="error"></div>
<script>
  const vscode = acquireVsCodeApi();
  const el = id => document.getElementById(id);
  const saved = vscode.getState() || { expression: 'a0', size: 2 };
  let previous = null, last = null, editing = false;
  el('address').value = saved.expression; el('size').value = saved.size;
  const query = () => { vscode.setState({ expression: el('address').value, size: +el('size').value }); vscode.postMessage({ expression: el('address').value, rows: Math.max(4, Math.min(64, Math.floor((window.innerHeight - 60) / 18))), columns: window.innerWidth < 330 ? 8 : 16 }); };
  el('address').onkeydown = e => { if (e.key == 'Enter') { previous = null; query(); } };
  el('size').onchange = () => { show(); query(); };
  window.onresize = () => { clearTimeout(window.timer); window.timer = setTimeout(query, 200); };

  function show() {
    if (!last || editing) return;
    const size = +el('size').value, dump = el('dump'), b = last.bytes;
    dump.textContent = '';
    el('symbol').textContent = '$' + last.address.toString(16) + (last.symbol ? '  ' + last.symbol : '');
    for (let r = 0; r < b.length; r += last.columns) {
      const row = dump.insertRow();
      const a = row.insertCell(); a.className = 'dim'; a.textContent = (last.address + r).toString(16);
      let text = '';
      for (let i = r; i < r + last.columns && i < b.length; i += size) {
        const c = row.insertCell();
        const v = b.slice(i, i + size);
        c.textContent = v.map(x => x.toString(16).padStart(2, '0')).join('');
        const was = previous && previous.address === last.address ? previous.bytes.slice(i, i + size) : v;
        c.className = 'click' + (v.some((x, k) => x !== was[k]) ? ' changed' : '');
        const zone = (last.zones || []).find(z => last.address + i < z.start + z.size && last.address + i + size > z.start);
        if (zone) c.className += ' protected';
        const n = v.reduce((t, x) => t * 256 + x, 0), top = Math.pow(256, size);
        c.title = '$' + (last.address + i).toString(16) + (last.symbol ? '\\n' : '') + '\\n' + n + (n >= top / 2 ? '  ' + (n - top) : '') + (zone ? '\\nProtected' + (zone.reason ? ' for: ' + zone.reason : '') : '') + '\\nClick to change it';
        c.onclick = () => { if (!c.firstElementChild) edit(c, last.address + i, size); };
      }
      for (let i = r; i < r + last.columns && i < b.length; i++) text += b[i] >= 32 && b[i] < 127 ? String.fromCharCode(b[i]) : '.';
      const t = row.insertCell(); t.className = 'dim'; t.textContent = text;
    }
  }

  function edit(cell, address, size) {
    editing = true;
    const input = document.createElement('input');
    input.value = '$' + cell.textContent; input.style.width = '6em';
    cell.textContent = ''; cell.appendChild(input); input.focus(); input.select();
    const end = save => { if (!editing) return; editing = false; if (save) vscode.postMessage({ write: address, size, value: input.value }); show(); };
    input.onkeydown = e => { if (e.key == 'Enter') end(true); if (e.key == 'Escape') end(false); };
    input.onblur = () => end(false);
  }

  window.addEventListener('message', e => {
    const m = e.data;
    if (m.refresh) return query();
    if (m.setExpression) { el('address').value = m.setExpression; previous = null; return query(); }
    el('error').textContent = m.error || '';
    if (!m.memory) return;
    if (m.stop) previous = window.atStop, window.atStop = m.memory;
    last = m.memory;
    show();
  });
  query();
</script>`;

const CHECKS_HTML = `
<style>${STYLE}
  #list > div { display: flex; gap: 6px; align-items: baseline; }
  #list span.text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  #add { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
  #expression { flex: 2; min-width: 6em; } #size { width: 4em; } #reason { flex: 1; min-width: 4em; }
</style>
<div id="list" class="dim">Start debugging to protect registers and memory.</div>
<form id="add"><input id="expression" placeholder="memory to protect" title="Label, 4(a0), $20000, #table+16..." spellcheck="false">
<input id="size" placeholder="size" title="In bytes. Empty: up to the next label">
<select id="access" title="What stops the program"><option value="write">write</option><option value="read">read</option><option value="all">both</option></select>
<input id="reason" placeholder="reason"><button>Protect</button></form><div id="error"></div>
<script>
  const vscode = acquireVsCodeApi();
  const el = id => document.getElementById(id);
  const hex = v => '$' + v.toString(16);
  function show(checks) {
    const list = el('list');
    list.textContent = ''; list.className = '';
    const row = (text, x, title, remove) => {
      const e = document.createElement('div');
      const s = document.createElement('span'); s.className = 'text'; s.textContent = text; if (title) s.title = title; e.appendChild(s);
      const from = document.createElement('span'); from.className = 'dim'; from.textContent = (x.reason || '') + (x.source == 'program' ? (x.reason ? ' ' : '') + '(program)' : ''); e.appendChild(from);
      const b = document.createElement('button'); b.textContent = '\u00d7'; b.title = 'Remove'; b.onclick = () => vscode.postMessage({ check: 'remove', args: remove }); e.appendChild(b);
      list.appendChild(e);
    };
    for (const l of checks.locks) row(l.register + l.part + ' locked' + (l.untilReturn ? ' until return' : ''), l, '', { lock: l.register });
    for (const g of checks.ranges) row(g.register + ' in ' + (g.symbol || hex(g.start)), g, hex(g.start) + ' .. ' + hex(g.end), { range: g.register });
    for (const z of checks.zones) row((z.read && z.write ? 'no access: ' : z.read ? 'no read: ' : 'no write: ') + (z.name || hex(z.start)) + ', ' + z.size + ' bytes', z, hex(z.start) + ' .. ' + hex(z.start + z.size), { zone: z.number, id: z.id });
    const TEXT = { read: 'read only in ', write: 'write only in ', forbidden: 'no write: ' };
    for (const k in checks.limits) { const l = checks.limits[k]; row(TEXT[k] + (l.symbol || hex(l.start)) + ' .. ' + hex(l.end), { source: 'program' }, hex(l.start) + ' .. ' + hex(l.end), { limit: k }); }
    if (!list.firstChild) { list.className = 'dim'; list.textContent = 'Nothing is locked or protected. Click the name of a register in M68K Registers to lock it.'; }
  }
  el('add').onsubmit = e => {
    e.preventDefault();
    if (!el('expression').value.trim()) return;
    const size = el('size').value.trim(), access = el('access').value;
    vscode.postMessage({ check: 'protect', args: { expression: el('expression').value, size: size ? (size[0] == '$' ? parseInt(size.slice(1), 16) : parseInt(size)) || undefined : undefined, read: access != 'write', write: access != 'read', reason: el('reason').value } });
  };
  window.addEventListener('message', e => {
    el('error').textContent = e.data.error || '';
    if (e.data.checks) { show(e.data.checks); if (e.data.added) for (const id of ['expression', 'size', 'reason']) el(id).value = ''; }
    if (e.data.old) el('list').textContent = 'This version of M68KWB is too old: it does not have src/core/DebugChecks.js.';
  });
  vscode.postMessage({ ready: true });
</script>`;

export abstract class Panel implements vscode.WebviewViewProvider {
  protected view?: vscode.WebviewView;
  constructor(private html: string) { }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.onDidReceiveMessage(m => this.onMessage(m).catch(e => this.post({ error: e.message })));
    view.onDidChangeVisibility(() => { if (view.visible) { this.refresh(); } });
    view.onDidDispose(() => { this.view = undefined; });
    const nonce = Array.from({ length: 24 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
    view.webview.html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';"></head><body>${this.html.replace('<script>', `<script nonce="${nonce}">`)}</body></html>`;
  }

  post(message: any) { this.view?.webview.postMessage(message); }
  abstract onMessage(m: any): Promise<void>;
  abstract refresh(): void;
}

export class RegistersPanel extends Panel {
  private state: any;
  constructor() { super(REGISTERS_HTML); }
  setState(state: any) { this.state = state; this.post({ state }); }
  refresh() { if (this.state) { this.post({ state: this.state }); } }
  async onMessage(m: any) {
    if (m.ready) { this.refresh(); return; }
    if (m.assign) { await vscode.debug.activeDebugSession?.customRequest('m68kAssign', { target: m.assign, value: m.value }); }
    if (m.check) { await check(m.check, m.args); }
  }
}

/** What is locked and protected */
export class ChecksPanel extends Panel {
  private checks: any;
  private added = false;
  private stopped = false;
  constructor() { super(CHECKS_HTML); }
  setState(state: any) {
    if (!state.registers) { return; }
    this.checks = state.registers.checks ?? this.checks;
    this.stopped = state.stopped; // nothing is received before the first stop
    this.refresh();
  }
  refresh() {
    if (this.checks) { this.post({ checks: this.checks, added: this.added }); }
    else if (this.stopped && vscode.debug.activeDebugSession) { this.post({ old: true }); }
    this.added = false;
  }
  async onMessage(m: any) {
    if (m.ready) { if (this.checks) { this.refresh(); } return; }
    if (m.check) {
      this.added = m.check === 'protect';
      try { await check(m.check, m.args); } catch (err) { this.added = false; throw err; }
    }
  }
}

export class MemoryPanel extends Panel {
  private stopped = false;
  private newStop = false;
  private timer?: NodeJS.Timeout;
  private pending?: string;
  private zones: any[] = [];
  constructor() { super(MEMORY_HTML); }

  setState(state: any) {
    this.newStop = state.stopped && !this.stopped;
    this.stopped = state.stopped;
    this.zones = state.registers?.checks?.zones ?? [];
    clearInterval(this.timer);
    this.timer = undefined;
    // while the program is running, the memory is displayed too
    if (!state.stopped && vscode.debug.activeDebugSession) { this.timer = setInterval(() => this.refresh(), 500); }
    this.refresh();
  }
  sessionEnded() { clearInterval(this.timer); this.timer = undefined; this.stopped = false; }
  refresh() { if (this.view?.visible) { this.post({ refresh: true }); } }
  /** The page of the panel may not be loaded yet: it gets the expression when it asks for the memory */
  showAddress(expression: string) { this.pending = expression; this.post({ refresh: true }); }

  async onMessage(m: any) {
    if (this.pending !== undefined && m.write === undefined) {
      this.post({ setExpression: this.pending });
      this.pending = undefined;
      return;
    }
    if (!vscode.debug.activeDebugSession) { return; }
    if (m.write !== undefined) {
      await vscode.debug.activeDebugSession.customRequest('m68kAssign', { target: `$${m.write.toString(16)}.${m.size === 1 ? 'b' : m.size === 2 ? 'w' : 'l'}`, value: m.value });
      this.refresh();
      return;
    }
    const stop = this.newStop;
    this.newStop = false;
    // a register designates the address that it holds, a label its own address
    const { address } = await ask('address', { expression: m.expression });
    const { bytes, symbol } = await ask('readMemory', { address, count: m.rows * m.columns });
    this.post({ memory: { address, symbol, bytes, columns: m.columns, zones: this.zones }, stop });
  }
}
