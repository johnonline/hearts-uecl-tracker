import { DurableObject } from 'cloudflare:workers';

// One global Durable Object tracks every connected viewer and broadcasts the
// count. The hibernation API lets the object sleep between events, so idle
// connections are cheap.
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
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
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
