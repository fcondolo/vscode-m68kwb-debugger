import {
  LoggingDebugSession, InitializedEvent, StoppedEvent, TerminatedEvent, ContinuedEvent, BreakpointEvent, InvalidatedEvent,
  Thread, Source, Scope, Handles, OutputEvent, Event
} from '@vscode/debugadapter';
import { DebugProtocol } from '@vscode/debugprotocol';
import { EmulatorServer, Registers } from './emulatorServer';
import * as path from 'path';
import * as fs from 'fs';

interface LaunchArgs extends DebugProtocol.LaunchRequestArguments {
  program: string;
  port?: number;
  stopOnEntry?: boolean;
  trace?: boolean;
}

interface Breakpoint {
  id: number;
  line?: number;
  name?: string;
  address?: number;
  register?: string;
  size?: number;
  access?: string;
  condition?: string;
  hitCondition?: string;
  logMessage?: string;
}

/** Memory protected by the user: kept when the program is restarted */
interface Zone { id: number; expression: string; size?: number; read: boolean; write: boolean; reason?: string }

/** Checks of M68KWB that can be disabled in the Breakpoints view */
const CHECKS: DebugProtocol.ExceptionBreakpointsFilter[] = [
  { filter: 'locks', label: 'Locked registers', description: 'Stops when a register locked with lock(), or in the registers panel, is changed', default: true },
  { filter: 'ranges', label: 'Address registers out of their buffer', description: 'Stops when an address register accesses the memory outside of the buffer where it must stay', default: true },
  { filter: 'zones', label: 'Protected memory', description: 'Stops when the program or the blitter writes in a protected zone of the memory', default: true },
  { filter: 'limits', label: 'Limits of the memory', description: 'Error when the program reads or writes outside of the data that it declares, or of limitRead() and limitWrite()', default: true }
];

interface Placed { id: number; verified: boolean; file?: string; line?: number; message?: string }
/** js: number of a JavaScript function in the page, for its variables */
interface Frame { name: string; file: string; line: number; pc: number; label?: boolean; branch?: boolean; js?: number }

const FLAGS: Array<[string, string]> = [['x', 'Extend'], ['n', 'Negative'], ['z', 'Zero'], ['v', 'Overflow'], ['c', 'Carry']];
// For the right click menu of the Variables view
const READ_ONLY = { presentationHint: { attributes: ['readOnly'] } };
const REGISTER = { __vscodeVariableMenuContext: 'register' }, MEMORY = { __vscodeVariableMenuContext: 'memory' };
const REGISTER_NAME = /^(d[0-7]|a[0-7]|sp|sr|pc|ccr)(\.[bwl])?$/i;
const hex32 = (n: number) => '$' + (n >>> 0).toString(16).padStart(8, '0');
const toAddress = (ref: string) => /^\$/.test(ref) ? parseInt(ref.substring(1), 16) : parseInt(ref); // "0x..." or decimal

/** M68KWB gives the names of the files in lower case: finds the real ones, which matters on Linux and in the titles of the tabs */
const realPaths = new Map<string, string>();
function realPath(file: string): string {
  const known = realPaths.get(file);
  if (known) { return known; }
  const parent = path.dirname(file), name = path.basename(file);
  if (parent === file || !name) { return file; }
  const folder = realPath(parent);
  let real = path.join(folder, name);
  if (!fs.existsSync(real) || process.platform !== 'linux') {
    try { real = path.join(folder, fs.readdirSync(folder).find(n => n.toLowerCase() === name.toLowerCase()) ?? name); }
    catch { return real; } // not readable
  }
  if (fs.existsSync(real)) { realPaths.set(file, real); }
  return real;
}
const toSource = (file: string) => { const real = realPath(path.normalize(file)); return new Source(path.basename(real), real); };

/**
 * Debug adapter: translates the requests of VS Code into commands for the M68KWB page.
 * All the expressions are evaluated by the page: see src/core/DebugTools.js in M68KWB for their syntax.
 */
export class M68kDebugSession extends LoggingDebugSession {
  private static THREAD_ID = 1;
  private configurationDone: Promise<void>;
  private configurationDoneResolve!: () => void;
  private client = new EmulatorServer();
  private handles = new Handles<string>();
  private args?: LaunchArgs;
  private restarting = false;
  private ended = false;
  private isNewPage = false; // false: older version of M68KWB, without the requests

  // Latest state of the emulator, updated each time it stops
  private regs: Registers = { d: new Array(8).fill(0), a: new Array(8).fill(0), pc: 0, sr: 0, x: 0, n: 0, z: 0, v: 0, c: 0 };
  private stack: Frame[] = [];
  private currentFile = '';
  private currentLine = 1;
  private variables: Array<{ name: string; value: number; text?: string; type?: string; address?: number }> = [];

  // Breakpoints asked by VS Code
  private nextBreakpointId = 1;
  private files: { [file: string]: Breakpoint[] } = {};
  private functions: Breakpoint[] = [];
  private instructions: Breakpoint[] = [];
  private data: Breakpoint[] = [];
  private zones: Zone[] = [];
  private disabledChecks: { [check: string]: boolean } = {};
  private isStopped = false;
  private lastError = '';

  public constructor() {
    super('m68k-debug.log');
    this.setDebuggerLinesStartAt1(true);
    this.setDebuggerColumnsStartAt1(true);
    this.configurationDone = new Promise((resolve) => { this.configurationDoneResolve = resolve; });
  }

  private trace(text: string) {
    if (this.args?.trace) { this.sendEvent(new OutputEvent(`[adapter] ${text}\n`, 'console')); }
  }

  // ------------------------------------------------------------ start and stop

  protected initializeRequest(response: DebugProtocol.InitializeResponse): void {
    response.body = {
      supportsConfigurationDoneRequest: true,
      supportsStepBack: true,
      supportsRestartRequest: true,
      supportsEvaluateForHovers: true,
      supportsSetVariable: true,
      supportsSetExpression: true,
      supportsReadMemoryRequest: true,
      supportsWriteMemoryRequest: true,
      supportsConditionalBreakpoints: true,
      supportsHitConditionalBreakpoints: true,
      supportsLogPoints: true,
      supportsFunctionBreakpoints: true,
      supportsDataBreakpoints: true,
      supportsExceptionInfoRequest: true,
      exceptionBreakpointFilters: CHECKS,
      supportsInstructionBreakpoints: true,
      supportsDisassembleRequest: true,
      supportsSteppingGranularity: true,
      supportsGotoTargetsRequest: true,
      supportsCompletionsRequest: true,
      completionTriggerCharacters: ['.', '#', '(', ' '],
    };
    this.sendResponse(response);
    this.sendEvent(new InitializedEvent()); // ready to receive the breakpoints
  }

  protected configurationDoneRequest(response: DebugProtocol.ConfigurationDoneResponse, args: DebugProtocol.ConfigurationDoneArguments): void {
    super.configurationDoneRequest(response, args);
    this.configurationDoneResolve();
  }

  protected async attachRequest(response: DebugProtocol.AttachResponse, args: any): Promise<void> {
    return this.launchRequest(response, args);
  }

  protected async launchRequest(response: DebugProtocol.LaunchResponse, args: LaunchArgs): Promise<void> {
    this.args = args;
    if (!args.program?.match(/\.(s|asm|x68|i|js)$/i)) {
      this.sendErrorResponse(response, 1002,
        `'${args.program}' is not an M68K source file. Open a .js, .s, .asm, .x68, or .i file before pressing F5.`);
      return;
    }
    const port = args.port ?? 9229;
    this.listenToEmulator();
    try {
      await this.client.listen(port);
    } catch (err: any) {
      this.sendErrorResponse(response, 1001, `Cannot listen on port ${port}: ${err.message}. Is another debug session running?`);
      return;
    }
    this.sendResponse(response);
    try {
      await this.client.waitForEmulator(30_000);
    } catch (err: any) {
      if (this.ended) { return; }
      this.sendEvent(new OutputEvent(
        `${err.message}. Open index.html of M68KWB in Live Preview (Ctrl+Shift+P, "Live Preview: Show Preview"), with VSCODE_CONFIG.AUTO_CONNECT set to true in config.js.\n`, 'stderr'));
      this.sendEvent(new TerminatedEvent());
      return;
    }
    await this.configurationDone;
    this.load();
  }

  /** fx: started by the AI assistant, instead of the FX of the program */
  private load(fx?: string) {
    this.trace('load ' + (fx ?? this.args!.program));
    // an older page only knows this command. The new one also gets everything with the request below
    if (!this.isNewPage) {
      for (const file in this.files) { this.client.send({ cmd: 'setBreakpoints', file, lines: this.files[file].map(b => b.line) }); }
    }
    this.sendBreakpoints().catch(() => { /* older page */ });
    const stopOnEntry = this.args!.stopOnEntry === true && !fx;
    this.client.send({ cmd: 'load', program: this.args!.program, fx, stopOnEntry });
    if (!stopOnEntry) { this.client.send({ cmd: 'continue' }); }
  }

  private listenToEmulator() {
    this.client.on('hello', () => { this.isNewPage = true; });
    this.client.on('stopped', (msg: any) => this.onStopped(msg));
    this.client.on('output', (msg: any) => this.sendEvent(new OutputEvent(msg.text + '\n', msg.category ?? 'stdout')));
    this.client.on('breakpoints', (msg: any) => this.reportPlaced(msg.breakpoints));
    this.client.on('terminated', () => { if (!this.restarting) { this.sendEvent(new TerminatedEvent()); } });
    // The page is shared with an AI assistant (MCP server of M68KWB)
    this.client.on('continued', () => {
      this.sendState(false);
      this.sendEvent(new ContinuedEvent(M68kDebugSession.THREAD_ID, true));
    });
    this.client.on('changed', (msg: any) => {
      if (msg.registers) { this.regs = msg.registers; }
      this.sendState(this.isStopped);
      this.sendEvent(new InvalidatedEvent(['variables']));
    });
    this.client.on('restarting', (msg: any) => this.onPageRestarts(msg.fx));
    this.client.on('emulator-disconnected', () => {
      if (this.restarting) { return; }
      this.sendEvent(new OutputEvent('The M68KWB page is disconnected.\n', 'console'));
      this.sendEvent(new TerminatedEvent());
    });
  }

  private onStopped(msg: any) {
    this.trace(`stopped: ${msg.file}:${msg.line} ${msg.reason}`);
    this.handles.reset();
    this.variables = msg.variables ?? [];
    this.currentFile = msg.file;
    this.currentLine = msg.line;
    if (msg.registers) { this.regs = msg.registers; }
    this.stack = msg.stack ?? [];
    const evt = new StoppedEvent(msg.reason ?? 'step', M68kDebugSession.THREAD_ID, msg.reason === 'exception' ? msg.text : undefined) as DebugProtocol.StoppedEvent;
    evt.body.allThreadsStopped = true;
    this.lastError = msg.reason === 'exception' ? msg.text ?? '' : '';
    if (msg.description && msg.description !== msg.reason) { evt.body.description = msg.reason === 'exception' ? 'Error' : msg.description; }
    if (msg.text && msg.text !== msg.reason) { evt.body.text = msg.text; }
    if (msg.reason === 'exception' && msg.text) { this.sendEvent(new OutputEvent(msg.text + '\n', 'stderr')); }
    this.sendEvent(evt);
    this.sendState(true, msg);
  }

  /** For the registers and memory panels */
  private sendState(stopped: boolean, msg?: any) {
    this.isStopped = stopped;
    this.sendEvent(new Event('m68kState', {
      stopped, registers: this.regs, cycles: msg?.cycles, instruction: msg?.instruction, instructionCycles: msg?.instructionCycles
    }));
  }

  /** The page is going to be loaded again: waits until it is connected again */
  private pageIsBack(): Promise<void> {
    this.restarting = true;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { this.client.removeListener('connected', done); reject(new Error('The M68KWB page did not come back')); }, 15_000);
      const done = () => { clearTimeout(timer); resolve(); };
      this.client.once('connected', done);
    });
  }

  /** The page loads itself again, because an AI assistant starts an FX */
  private async onPageRestarts(fx?: string): Promise<void> {
    try { await this.pageIsBack(); }
    catch (err: any) { this.restarting = false; this.sendEvent(new TerminatedEvent()); return; }
    this.restarting = false;
    this.sendState(false);
    this.sendEvent(new ContinuedEvent(M68kDebugSession.THREAD_ID, true));
    this.load(fx);
  }

  protected async restartRequest(response: DebugProtocol.RestartResponse): Promise<void> {
    const back = this.pageIsBack();
    this.client.send({ cmd: 'stop' }); // reloads the page, so that all the files are read again
    try { await back; }
    catch (err: any) { this.restarting = false; this.sendErrorResponse(response, 1003, err.message); this.sendEvent(new TerminatedEvent()); return; }
    this.restarting = false;
    this.sendResponse(response);
    this.sendEvent(new ContinuedEvent(M68kDebugSession.THREAD_ID, true));
    this.load();
  }

  protected disconnectRequest(response: DebugProtocol.DisconnectResponse): void {
    this.ended = true;
    this.client.disconnect();
    this.sendResponse(response);
  }

  // ------------------------------------------------------------ execution

  private resume(response: DebugProtocol.Response, cmd: string) {
    this.sendResponse(response);
    this.sendState(false);
    this.client.send({ cmd });
  }

  protected continueRequest(response: DebugProtocol.ContinueResponse): void {
    response.body = { allThreadsContinued: true };
    this.resume(response, 'continue');
  }
  protected nextRequest(response: DebugProtocol.NextResponse): void { this.resume(response, 'stepOver'); }
  protected stepInRequest(response: DebugProtocol.StepInResponse): void { this.resume(response, 'stepIn'); }
  protected stepOutRequest(response: DebugProtocol.StepOutResponse): void { this.resume(response, 'stepOut'); }
  protected stepBackRequest(response: DebugProtocol.StepBackResponse): void { this.resume(response, 'stepBack'); }
  protected reverseContinueRequest(response: DebugProtocol.ReverseContinueResponse): void { this.resume(response, 'reverseContinue'); }
  protected pauseRequest(response: DebugProtocol.PauseResponse): void {
    this.sendResponse(response);
    this.client.send({ cmd: 'pause' });
  }

  protected async gotoTargetsRequest(response: DebugProtocol.GotoTargetsResponse, args: DebugProtocol.GotoTargetsArguments): Promise<void> {
    await this.answer(response, async () => {
      const target = await this.client.request('gotoTargets', { file: args.source.path, line: args.line });
      response.body = { targets: target ? [{ id: target.address, label: target.text, line: target.line, instructionPointerReference: '0x' + target.address.toString(16) }] : [] };
    });
  }

  protected async gotoRequest(response: DebugProtocol.GotoResponse, args: DebugProtocol.GotoArguments): Promise<void> {
    await this.answer(response, () => this.client.request('goto', { address: args.targetId }));
  }

  /** Sends the response once the work is done, or its error */
  private async answer(response: DebugProtocol.Response, work: () => Promise<any>): Promise<void> {
    try { await work(); }
    catch (err: any) { this.sendErrorResponse(response, { id: 2000, format: '{_m}', variables: { _m: err.message }, showUser: false }); return; }
    this.sendResponse(response);
  }

  // ------------------------------------------------------------ breakpoints

  /** Sends all the breakpoints. Returns where they are, or nothing while the program is not assembled */
  private async sendBreakpoints(): Promise<Placed[] | null> {
    if (!this.client.connected) { return null; }
    return this.client.request('setBreakpoints', {
      files: this.files, functions: this.functions, instructions: this.instructions, data: this.data, zones: this.zones, off: this.disabledChecks
    });
  }

  private reportPlaced(placed: Placed[]) {
    for (const p of placed ?? []) {
      if (p.id === undefined) { continue; }
      this.sendEvent(new BreakpointEvent('changed', { id: p.id, verified: p.verified, message: p.message, ...(p.line ? { line: p.line } : {}) } as any));
    }
  }

  private async placeBreakpoints(response: DebugProtocol.Response, list: Breakpoint[]): Promise<void> {
    let placed: Placed[] | null = null;
    try { placed = await this.sendBreakpoints(); } catch (_) { /* older page: see load() */ }
    response.body = {
      breakpoints: list.map(b => {
        const p = placed?.find(x => x.id === b.id);
        if (!p) { return { id: b.id, verified: !!this.client.connected && !this.isNewPage, line: b.line, message: 'The program is not assembled yet' }; }
        return { id: b.id, verified: p.verified, line: p.line ?? b.line, message: p.message };
      })
    };
    this.sendResponse(response);
  }

  protected async setBreakPointsRequest(response: DebugProtocol.SetBreakpointsResponse, args: DebugProtocol.SetBreakpointsArguments): Promise<void> {
    const file = args.source.path ?? '';
    const list = (args.breakpoints ?? []).map(b => ({ id: this.nextBreakpointId++, line: b.line, condition: b.condition, hitCondition: b.hitCondition, logMessage: b.logMessage }));
    this.files[file] = list;
    if (this.client.connected && !this.isNewPage) { this.client.send({ cmd: 'setBreakpoints', file, lines: list.map(b => b.line) }); }
    await this.placeBreakpoints(response, list);
  }

  protected async setFunctionBreakPointsRequest(response: DebugProtocol.SetFunctionBreakpointsResponse, args: DebugProtocol.SetFunctionBreakpointsArguments): Promise<void> {
    this.functions = args.breakpoints.map(b => ({ id: this.nextBreakpointId++, name: b.name, condition: b.condition, hitCondition: b.hitCondition }));
    await this.placeBreakpoints(response, this.functions);
  }

  protected async setInstructionBreakpointsRequest(response: DebugProtocol.SetInstructionBreakpointsResponse, args: DebugProtocol.SetInstructionBreakpointsArguments): Promise<void> {
    this.instructions = args.breakpoints.map(b => ({
      id: this.nextBreakpointId++, address: toAddress(b.instructionReference) + (b.offset ?? 0), condition: b.condition, hitCondition: b.hitCondition
    }));
    await this.placeBreakpoints(response, this.instructions);
  }

  /** "Break on value change / read / access" on a variable or on a register */
  protected async dataBreakpointInfoRequest(response: DebugProtocol.DataBreakpointInfoResponse, args: DebugProtocol.DataBreakpointInfoArguments): Promise<void> {
    response.body = { dataId: null, description: 'Only registers and variables in memory can be watched' };
    const kind = args.variablesReference ? this.handles.get(args.variablesReference) : '';
    const register = args.name.trim().toLowerCase().replace(/^sp\b/, 'a7');
    if (/^[ad][0-7](\.[bwlh])?$/.test(register)) {
      response.body = { dataId: 'register,' + register, accessTypes: ['write'], description: register };
    } else if (kind !== 'registers' && kind !== 'flags') {
      try {
        const r = await this.client.request('address', { expression: kind.startsWith('hardware:') ? this.hardwareTargets[args.name] : args.name });
        const size = r.size ?? 2;
        response.body = {
          dataId: r.address + ',' + size, accessTypes: ['write', 'read', 'readWrite'],
          description: `${args.name} ($${r.address.toString(16)}, ${size} byte${size > 1 ? 's' : ''})`
        };
      } catch (_) { /* not a variable */ }
    }
    this.sendResponse(response);
  }

  protected async setDataBreakpointsRequest(response: DebugProtocol.SetDataBreakpointsResponse, args: DebugProtocol.SetDataBreakpointsArguments): Promise<void> {
    this.data = args.breakpoints.map(b => {
      const [first, second] = b.dataId.split(',');
      const where = first === 'register' ? { register: second } : { address: Number(first), size: Number(second) };
      return { id: this.nextBreakpointId++, ...where, access: b.accessType ?? 'write', condition: b.condition, hitCondition: b.hitCondition };
    });
    await this.placeBreakpoints(response, this.data);
  }

  // ------------------------------------------------------------ checks of M68KWB: locks, buffers, protected memory

  protected async setExceptionBreakPointsRequest(response: DebugProtocol.SetExceptionBreakpointsResponse, args: DebugProtocol.SetExceptionBreakpointsArguments): Promise<void> {
    this.disabledChecks = {};
    for (const c of CHECKS) { if (!args.filters.includes(c.filter)) { this.disabledChecks[c.filter] = true; } }
    try { await this.sendBreakpoints(); } catch (_) { /* older page */ }
    this.sendResponse(response);
  }

  protected exceptionInfoRequest(response: DebugProtocol.ExceptionInfoResponse): void {
    const [title, ...details] = this.lastError.split('\n');
    const kind = /is locked/.test(title) ? 'Locked register' : /^Range check/.test(title) ? 'Address register out of its buffer' : /^Protected memory/.test(title) ? 'Protected memory' : 'M68KWB';
    response.body = { exceptionId: kind, description: details.length ? this.lastError : title, breakMode: 'always' };
    this.sendResponse(response);
  }

  /** Displays the registers again, with what is locked and protected */
  private async refresh() {
    this.regs = await this.client.request('registers');
    this.sendState(this.isStopped);
    this.sendEvent(new InvalidatedEvent(['variables']));
  }

  private async protect(zone: Omit<Zone, 'id'>) {
    this.zones = this.zones.filter(z => z.expression.toLowerCase() !== zone.expression.toLowerCase());
    this.zones.push({ id: this.nextBreakpointId++, ...zone });
    await this.sendBreakpoints();
  }

  /** Requests of the panels and of the menus */
  private async check(action: string, args: any): Promise<any> {
    let result: any;
    switch (action) {
      case 'protect': await this.protect(await this.client.request('protect', args)); break;
      case 'remove': // {lock} {range} {zone, id} {limit}
        if (args.id !== undefined) { this.zones = this.zones.filter(z => z.id !== args.id); await this.sendBreakpoints(); }
        else { await this.client.request('removeCheck', args); }
        break;
      case 'back': // the new position is sent by the page
        result = await this.client.request('back', args);
        this.sendEvent(new OutputEvent(result.text + '\n', 'console'));
        return result;
      default: result = await this.client.request(action, args); // lock, range
    }
    await this.refresh();
    return result;
  }

  /** Command typed in the debug console. Returns undefined if it is an expression */
  private async command(text: string): Promise<string | undefined> {
    let r: any;
    try { r = await this.client.request('command', { text }); }
    catch (err: any) { if (/^Unknown request/.test(err.message)) { return undefined; } throw err; } // older page
    if (!r) { return undefined; }
    if (r.protect) { await this.protect(r.protect); }
    if (r.unprotect !== undefined) {
      const zones = (this.regs = await this.client.request('registers')).checks?.zones ?? [];
      const all = r.unprotect === 'all', removed = zones.filter((z: any) => all || z.start === r.unprotect);
      if (!removed.length && !all) { throw new Error('This memory is not protected'); }
      this.zones = this.zones.filter(z => !removed.some((x: any) => x.id === z.id));
      for (const z of removed) { if (z.source === 'program') { await this.client.request('removeCheck', { zone: z.number }); } }
      await this.sendBreakpoints();
    }
    if (!r.moved && (r.changed || r.protect)) { await this.refresh(); }
    return r.text;
  }

  // ------------------------------------------------------------ call stack

  protected threadsRequest(response: DebugProtocol.ThreadsResponse): void {
    response.body = { threads: [new Thread(M68kDebugSession.THREAD_ID, 'M68K CPU')] };
    this.sendResponse(response);
  }

  protected stackTraceRequest(response: DebugProtocol.StackTraceResponse, args: DebugProtocol.StackTraceArguments): void {
    const list: Frame[] = this.stack.length ? this.stack : [{ name: 'program', file: this.currentFile, line: this.currentLine, pc: this.regs.pc }];
    const frames = list.map((f, i) => {
      const frame: DebugProtocol.StackFrame = { id: i + 1, name: f.name || '???', line: f.line || 0, column: f.line ? 1 : 0 };
      if (f.file) { frame.source = toSource(f.file); }
      if (f.pc) { frame.instructionPointerReference = '0x' + f.pc.toString(16); }
      if (f.label) { frame.presentationHint = 'label'; }
      if (f.branch) { frame.presentationHint = 'subtle'; }
      return frame;
    });
    const start = args.startFrame ?? 0;
    response.body = { stackFrames: frames.slice(start, args.levels ? start + args.levels : undefined), totalFrames: frames.length };
    this.sendResponse(response);
  }

  // ------------------------------------------------------------ variables

  protected scopesRequest(response: DebugProtocol.ScopesResponse, args: DebugProtocol.ScopesArguments): void {
    // The first scope is the only one that VS Code opens by itself: it has all the registers
    const scopes = [new Scope('Registers', this.handles.create('registers'), false) as DebugProtocol.Scope];
    scopes[0].presentationHint = 'registers';
    const js = this.jsFrame(args.frameId);
    if (js !== undefined) {
      const local = new Scope('Local', this.handles.create(`js:${js}`), false) as DebugProtocol.Scope;
      local.presentationHint = 'locals';
      scopes.unshift(local);
    }
    if (this.variables.length) { scopes.push(new Scope('Watches and benchmarks', this.handles.create('watches'), false)); }
    scopes.push(new Scope('Variables of the program', this.handles.create('data'), true));
    if (this.regs.checks) { scopes.push(new Scope('Hardware', this.handles.create('hardware'), true)); } // not with an older page
    response.body = { scopes };
    this.sendResponse(response);
  }

  // ------------------------------------------------------------ JavaScript of the FX

  /** Number of the JavaScript function of a frame. undefined for a routine in assembly */
  private jsFrame(frameId?: number): number | undefined { return frameId ? this.stack[frameId - 1]?.js : undefined; }

  /** v: value sent by the page, {name, text, type, ref}. path: expression that gives this value */
  private jsVariable(v: any, js: string | number, path: string): DebugProtocol.Variable {
    return { name: v.name, type: v.type, value: v.text, evaluateName: path, variablesReference: v.ref ? this.handles.create(`jsref:${js}:${v.ref}:${path}`) : 0 };
  }

  /** "js:frame" for the variables of a function, "jsref:frame:object:path" for the content of an object */
  private async jsVariables(kind: string): Promise<DebugProtocol.Variable[]> {
    const [type, js, ref, ...rest] = kind.split(':'), parent = rest.join(':');
    if (type === 'js') { return (await this.client.request('jsVariables', { frame: +js })).map((v: any) => this.jsVariable(v, js, v.name)); }
    return (await this.client.request('jsVariables', { ref: +ref })).map((v: any) => this.jsVariable(v, js, M68kDebugSession.jsPath(parent, v.name)));
  }

  private static jsPath(parent: string, name: string): string {
    return parent + (/^[A-Za-z_$][\w$]*$/.test(name) ? '.' + name : /^\d+$/.test(name) ? `[${name}]` : `[${JSON.stringify(name)}]`);
  }

  /** Value of an expression in a JavaScript function. undefined if it is not JavaScript: then it is an expression for the assembly */
  private async jsEvaluate(frame: number, expression: string): Promise<DebugProtocol.EvaluateResponse['body'] | undefined> {
    const target = expression.match(/^([^=!<>]+)=([^=].*)$/)?.[1].trim();
    if (REGISTER_NAME.test(target ?? expression)) { return undefined; }
    try {
      if (target) { await this.client.request('jsEvaluate', { frame, expression: target }); } // no new global variable by mistake
      const v = this.jsVariable(await this.client.request('jsEvaluate', { frame, expression }), frame, expression);
      return { result: v.value, type: v.type, variablesReference: v.variablesReference };
    } catch (_) { return undefined; }
  }

  private lockOf(register: string): string {
    const lock = this.regs.checks?.locks.find((l: any) => l.register === register);
    return lock ? `  locked${lock.part}${lock.reason ? ': ' + lock.reason : ''}` : '';
  }

  private registerVariables(): DebugProtocol.Variable[] {
    const r = this.regs;
    const list: DebugProtocol.Variable[] = r.d.map((v, i) => ({ name: `d${i}`, evaluateName: `d${i}`, value: `${hex32(v)}  ${v | 0}${this.lockOf('d' + i)}`, variablesReference: 0, ...REGISTER }));
    r.a.forEach((v, i) => list.push({
      name: `a${i}`, evaluateName: `a${i}`, value: hex32(v) + (r.symbols?.[i] ? '  ' + r.symbols[i] : '') + this.lockOf('a' + i), variablesReference: 0, ...REGISTER, memoryReference: '0x' + (v >>> 0).toString(16)
    }));
    list.push({ name: 'pc', evaluateName: 'pc', value: hex32(r.pc), variablesReference: 0, memoryReference: '0x' + r.pc.toString(16) });
    list.push({ name: 'flags', value: FLAGS.map(([f]) => (r as any)[f] ? f.toUpperCase() : '-').join(''), variablesReference: this.handles.create('flags') });
    return list;
  }

  protected async variablesRequest(response: DebugProtocol.VariablesResponse, args: DebugProtocol.VariablesArguments): Promise<void> {
    let variables: DebugProtocol.Variable[] = [];
    const kind = this.handles.get(args.variablesReference) ?? '';
    if (kind.startsWith('js')) {
      try { variables = await this.jsVariables(kind); } catch (_) { /* the program is running again */ }
    }
    if (kind.startsWith('hardware')) {
      try { variables = await this.hardwareVariables(kind); } catch (_) { /* older page */ }
    }
    switch (kind) {
      case 'registers': variables = this.registerVariables(); break;
      case 'flags':
        variables = FLAGS.map(([f, name]) => ({ name: f, type: name, value: (this.regs as any)[f] ? '1' : '0', variablesReference: 0 }));
        break;
      case 'watches':
        variables = this.variables.map(v => ({
          name: v.name, type: v.type, value: v.text ?? hex32(v.value), variablesReference: 0, memoryReference: v.address ? '0x' + v.address.toString(16) : undefined
        }));
        break;
      case 'data':
        try {
          variables = (await this.client.request('data')).map((v: any) => ({
            name: v.name, evaluateName: v.name, value: v.text, variablesReference: 0, ...MEMORY, memoryReference: '0x' + v.address.toString(16)
          }));
        } catch (_) { /* older page */ }
        break;
    }
    response.body = { variables };
    this.sendResponse(response);
  }

  private hardwareTargets: { [name: string]: string } = {};

  /** Custom registers by group, and copper list */
  private async hardwareVariables(kind: string): Promise<DebugProtocol.Variable[]> {
    const ref = (a: number) => '0x' + a.toString(16);
    if (kind === 'hardware:Copper list') {
      return (await this.client.request('copper')).map((c: any) => ({ name: c.name, value: c.text, variablesReference: 0, memoryReference: ref(c.address), ...READ_ONLY }));
    }
    const list: any[] = await this.client.request('hardware');
    if (kind === 'hardware') {
      const groups = [...new Set(list.map(h => h.group))];
      if (list.some(h => /^COP1/.test(h.name))) { groups.unshift('Copper list'); }
      return groups.map(g => ({ name: g, value: '', variablesReference: this.handles.create('hardware:' + g), ...READ_ONLY }));
    }
    return list.filter(h => 'hardware:' + h.group === kind).map(h => {
      if (h.target) { this.hardwareTargets[h.name] = h.target; }
      return { name: h.name, evaluateName: h.target, value: h.text, variablesReference: 0, memoryReference: ref(h.address), ...(h.target ? MEMORY : READ_ONLY) };
    });
  }

  private async assign(target: string, value: string): Promise<string> {
    // "$fffe  -2" is what is displayed: only keep the first value
    const r = await this.client.request('assign', { target, value: value.trim().split(/\s{2,}/)[0] });
    this.regs = await this.client.request('registers');
    this.sendState(this.isStopped);
    return r.text;
  }

  protected async setVariableRequest(response: DebugProtocol.SetVariableResponse, args: DebugProtocol.SetVariableArguments): Promise<void> {
    const kind = this.handles.get(args.variablesReference) ?? '';
    if (kind.startsWith('js')) {
      const [type, js, , ...rest] = kind.split(':');
      await this.answer(response, async () => {
        const name = type === 'js' ? args.name : M68kDebugSession.jsPath(rest.join(':'), args.name);
        // "10  $a" is what is displayed: only keep the first value
        const v = this.jsVariable(await this.client.request('jsAssign', { frame: +js, name, value: args.value.trim().replace(/^(-?\d+)\s+\$[\da-f]+$/i, '$1') }), js, name);
        response.body = { value: v.value, type: v.type, variablesReference: v.variablesReference };
      });
      return;
    }
    await this.answer(response, async () => { response.body = { value: await this.assign((this.handles.get(args.variablesReference) ?? '').startsWith('hardware:') ? this.hardwareTargets[args.name] : args.name, args.value) }; });
  }

  protected async setExpressionRequest(response: DebugProtocol.SetExpressionResponse, args: DebugProtocol.SetExpressionArguments): Promise<void> {
    await this.answer(response, async () => {
      response.body = { value: await this.assign(args.expression, args.value) };
      this.sendEvent(new InvalidatedEvent(['variables']));
    });
  }

  protected async evaluateRequest(response: DebugProtocol.EvaluateResponse, args: DebugProtocol.EvaluateArguments): Promise<void> {
    const expression = args.expression.trim();
    await this.answer(response, async () => {
      // debug console: "lock d3", "protect buffer"...
      const result = args.context === 'repl' ? await this.command(expression) : undefined;
      if (result !== undefined) { response.body = { result, variablesReference: 0 }; return; }
      const js = this.jsFrame(args.frameId);
      const value = js === undefined ? undefined : await this.jsEvaluate(js, expression);
      if (value) {
        response.body = value;
        if (args.context === 'repl') { this.sendEvent(new InvalidatedEvent(['variables'])); } // a call or an assignment
        return;
      }
      // "d0 = 5" changes a value
      const change = args.context === 'repl' && expression.match(/^([^=!<>]+)=([^=].*)$/);
      if (change) {
        response.body = { result: await this.assign(change[1], change[2]), variablesReference: 0 };
        this.sendEvent(new InvalidatedEvent(['variables']));
        return;
      }
      const r = await this.client.request('evaluate', { expression });
      response.body = { result: r.text, variablesReference: 0, memoryReference: r.address !== undefined ? '0x' + r.address.toString(16) : undefined };
    });
  }

  protected async completionsRequest(response: DebugProtocol.CompletionsResponse, args: DebugProtocol.CompletionsArguments): Promise<void> {
    const before = args.text.substring(0, args.column - 1);
    const word = (before.match(/[\w.@]*$/) ?? [''])[0];
    const start = before.length - word.length;
    const targets: DebugProtocol.CompletionItem[] = [];
    if (/^\s*[a-z]*$/i.test(before)) {
      for (const c of ['lock', 'unlock', 'protect', 'unprotect', 'keep', 'free', 'back', 'checks', 'js', 'help']) {
        if (c.startsWith(word.toLowerCase())) { targets.push({ label: c, type: 'keyword', start, length: word.length }); }
      }
    }
    if (word) {
      try {
        for (const n of await this.client.request('names', { text: word })) {
          targets.push({ label: n.name, type: n.type === 'data' ? 'variable' : n.type === 'code' ? 'function' : 'value', start, length: word.length });
        }
      } catch (_) { /* nothing to propose */ }
    }
    response.body = { targets };
    this.sendResponse(response);
  }

  // ------------------------------------------------------------ memory and disassembly

  protected async readMemoryRequest(response: DebugProtocol.ReadMemoryResponse, args: DebugProtocol.ReadMemoryArguments): Promise<void> {
    await this.answer(response, async () => {
      const address = toAddress(args.memoryReference) + (args.offset ?? 0);
      const { bytes } = args.count ? await this.client.request('readMemory', { address, count: args.count }) : { bytes: [] };
      response.body = { address: '0x' + address.toString(16), data: Buffer.from(bytes).toString('base64'), unreadableBytes: args.count - bytes.length };
    });
  }

  protected async writeMemoryRequest(response: DebugProtocol.WriteMemoryResponse, args: DebugProtocol.WriteMemoryArguments): Promise<void> {
    await this.answer(response, async () => {
      const bytes = Buffer.from(args.data, 'base64');
      await this.client.request('writeMemory', { address: toAddress(args.memoryReference) + (args.offset ?? 0), bytes: Array.from(bytes) });
      response.body = { offset: 0, bytesWritten: bytes.length };
      this.sendState(this.isStopped);
    });
  }

  protected async disassembleRequest(response: DebugProtocol.DisassembleResponse, args: DebugProtocol.DisassembleArguments): Promise<void> {
    await this.answer(response, async () => {
      const list = await this.client.request('disassemble', {
        address: toAddress(args.memoryReference) + (args.offset ?? 0), before: -(args.instructionOffset ?? 0), count: args.instructionCount
      });
      response.body = {
        instructions: list.map((i: any) => ({
          address: '0x' + Math.max(0, i.address).toString(16),
          instructionBytes: i.bytes,
          instruction: i.text ? `${i.text}${i.cycles ? `    ; ${i.cycles} cycles` : ''}` : '',
          symbol: i.label,
          location: i.file ? toSource(i.file) : undefined,
          line: i.line,
          presentationHint: i.text ? undefined : 'invalid'
        }))
      };
    });
  }

  // ------------------------------------------------------------ requests of the panels

  protected customRequest(command: string, response: DebugProtocol.Response, args: any): void {
    if (command === 'm68k') { // {name, args}: sent to the page
      this.answer(response, async () => {
        const result = await this.client.request(args.name, args.args);
        if (args.name === 'profile' && result) { result.files = result.files.map((f: string) => toSource(f).path); }
        response.body = { result };
      });
    } else if (command === 'm68kAssign') {
      this.answer(response, async () => {
        await this.assign(args.target, args.value);
        this.sendEvent(new InvalidatedEvent(['variables']));
      });
    } else if (command === 'm68kCheck') { // {action, args}
      this.answer(response, async () => { response.body = { result: await this.check(args.action, args.args) }; });
    } else { super.customRequest(command, response, args); }
  }
}
