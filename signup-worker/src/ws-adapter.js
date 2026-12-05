// Stands in for the 'ws' package inside the Worker, so the Mac's gemini-live-agent.js runs unchanged here:
// new WS(url) opens an outgoing websocket (Workers open one with fetch + Upgrade), with .on(), .send(), .close(), .readyState.
class WS {
  constructor(url) {
    this.readyState = 0; this.handlers = {}; this.socket = null;
    fetch(url.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:'), { headers: { Upgrade: 'websocket' } }).then((r) => {
      const socket = r.webSocket;
      if (!socket) throw new Error(`could not open the voice connection (${r.status})`);
      socket.accept(); this.socket = socket; this.readyState = 1;
      socket.addEventListener('message', async (e) => {   // text, or JSON sent as binary (an ArrayBuffer or a Blob)
        const d = e.data, text = typeof d === 'string' ? d : d instanceof ArrayBuffer || ArrayBuffer.isView(d) ? new TextDecoder().decode(d) : typeof d?.text === 'function' ? await d.text() : String(d);
        this.emit('message', text);
      });
      socket.addEventListener('close', (e) => { this.readyState = 3; this.emit('close', e.code, e.reason || ''); });
      socket.addEventListener('error', (e) => this.emit('error', new Error(e.message || 'voice connection error')));
      this.emit('open');
    }).catch((e) => { this.readyState = 3; this.emit('error', e); });
  }
  on(type, fn) { (this.handlers[type] ||= []).push(fn); return this; }
  emit(type, ...args) { for (const fn of this.handlers[type] || []) { try { fn(...args); } catch {} } }
  send(data) { if (this.readyState === 1) this.socket.send(data); }
  close() { try { this.socket?.close(); } catch {} this.readyState = 3; }
  removeAllListeners() { this.handlers = {}; }
}
module.exports = WS;
