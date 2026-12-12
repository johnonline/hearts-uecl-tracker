import { DurableObject } from 'cloudflare:workers';

// One global Durable Object tracks every connected viewer and broadcasts the
// count. The hibernation API lets the object sleep between events, so idle
// connections are cheap.
const ALLOWED_ORIGINS = new Set([
  'https://johnonline.github.io',
  'http://localhost:8000',
  'http://127.0.0.1:8000',
  'http://localhost:3000',
]);
const MAX_CONN_PER_IP = 10;
const MAX_CONN_TOTAL = 10_000;

export class ViewerCounter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Answer 'ping' with 'pong' even while hibernating (keeps connections alive).
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected websocket', { status: 426 });
    }
    const origin = request.headers.get('Origin');
    if (!origin || !ALLOWED_ORIGINS.has(origin)) {
      return new Response('Forbidden origin', { status: 403 });
    }
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const sockets = this.ctx.getWebSockets();
    if (sockets.length >= MAX_CONN_TOTAL) {
      return new Response('Full', { status: 503 });
    }
    const perIp = sockets.filter(s => {
      const a = s.deserializeAttachment();
      return a && a.ip === ip;
    }).length;
    if (perIp >= MAX_CONN_PER_IP) {
      return new Response('Too many connections', { status: 429 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.serializeAttachment({ ip });
    this.ctx.acceptWebSocket(server);
    this.broadcast();
    return new Response(null, { status: 101, webSocket: client });
  }

  broadcast() {
    const msg = JSON.stringify({ viewers: this.ctx.getWebSockets().length });
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(msg); } catch (_) { /* socket already closing */ }
    }
  }

  webSocketClose() { this.broadcast(); }
  webSocketError() { this.broadcast(); }
}

export default {
  async fetch(request, env) {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('hearts-viewers — connect with a WebSocket\n', {
        status: 400,
        headers: { 'content-type': 'text/plain' },
      });
    }
    const stub = env.VIEWERS.getByName('global');
    return stub.fetch(request);
  },
};
