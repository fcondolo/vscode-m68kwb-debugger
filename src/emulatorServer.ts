import { WebSocketServer, WebSocket } from 'ws';
import { EventEmitter } from 'events';

export interface Registers {
  d: number[];
  a: number[];
  pc: number;
  sr?: number;
  x: number | boolean;
  n: number | boolean;
  z: number | boolean;
  v: number | boolean;
  c: number | boolean;
  /** nearest label of each address register */
  symbols?: string[];
  /** what is locked and protected: see DebugChecks.state() in M68KWB */
  checks?: { locks: any[]; ranges: any[]; zones: any[]; limits: any; off: any };
}

/**
 * WebSocket server the M68KWB page connects to.
 * Commands are sent as {cmd, ...}. Requests are {cmd:'request', requestId, name, args}, and the page replies
 * {event:'reply', requestId, result} or {event:'reply', requestId, error}.
 */
export class EmulatorServer extends EventEmitter {
  private wss?: WebSocketServer;
  private ws?: WebSocket;
  private pendingMessages: any[] = [];
  private nextRequestId = 1;
  private pendingRequests = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void; timer: NodeJS.Timeout }>();

  get connected(): boolean { return !!this.ws && this.ws.readyState === WebSocket.OPEN; }

  /** Start listening. Resolves when the server is bound to the port. */
  listen(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      this.wss = new WebSocketServer({ port, host: 'localhost' });
      this.wss.once('listening', () => resolve());
      this.wss.once('error', reject);
      this.wss.on('connection', (ws) => {
        // Only one emulator at a time. If a second connects, drop the old one.
        const old = this.ws;
        this.ws = ws;
        if (old) { old.close(); }
        for (const obj of this.pendingMessages) { ws.send(JSON.stringify(obj)); }
        this.pendingMessages = [];
        this.emit('connected');

        ws.on('message', (data) => {
          if (this.ws !== ws) { return; }
          let msg: any;
          try { msg = JSON.parse(data.toString()); } catch (_) { return; }
          if (msg.event === 'reply' && typeof msg.requestId === 'number') {
            const pending = this.pendingRequests.get(msg.requestId);
            if (pending) {
              this.pendingRequests.delete(msg.requestId);
              clearTimeout(pending.timer);
              if (msg.error !== undefined) { pending.reject(new Error(msg.error)); }
              else { pending.resolve(msg.result); }
            }
            return;
          }
          this.emit(msg.event, msg);
        });

        ws.on('close', () => {
          if (this.ws !== ws) { return; }
          this.ws = undefined;
          this.pendingMessages = [];   // don't replay across reconnects
          this.failRequests('The M68KWB page is disconnected');
          this.emit('emulator-disconnected');
        });
      });
    });
  }

  /** Wait until an emulator connects, or reject after `timeoutMs`. */
  waitForEmulator(timeoutMs: number): Promise<void> {
    if (this.ws) { return Promise.resolve(); }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.removeListener('connected', onConnect);
        reject(new Error(`No emulator connected within ${timeoutMs / 1000} seconds`));
      }, timeoutMs);
      const onConnect = () => { clearTimeout(timer); resolve(); };
      this.once('connected', onConnect);
    });
  }

  send(obj: any): void {
    if (this.connected) { this.ws!.send(JSON.stringify(obj)); }
    else { this.pendingMessages.push(obj); }
  }

  request(name: string, args: any = {}, timeoutMs = 5000): Promise<any> {
    if (!this.connected) { return Promise.reject(new Error('The M68KWB page is not connected yet. Open index.html with Live Preview')); }
    const requestId = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new Error('The M68KWB page does not answer'));
      }, timeoutMs);
      this.pendingRequests.set(requestId, { resolve, reject, timer });
      this.send({ cmd: 'request', requestId, name, args });
    });
  }

  private failRequests(message: string) {
    for (const p of this.pendingRequests.values()) { clearTimeout(p.timer); p.reject(new Error(message)); }
    this.pendingRequests.clear();
  }

  disconnect(): void {
    // Tell the emulator to stop before we tear down the socket.
    if (this.connected) {
      try { this.ws!.send(JSON.stringify({ cmd: 'stop' })); } catch (_) { /* ignore */ }
    }
    this.failRequests('The debug session is over');
    this.removeAllListeners();
    this.ws?.close();
    this.ws = undefined;
    this.wss?.close();
    this.wss = undefined;
    this.pendingMessages = [];
  }
}
