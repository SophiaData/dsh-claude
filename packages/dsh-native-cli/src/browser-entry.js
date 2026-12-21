/** Staging transport probe. No panel registration or production Desktop mount yet. */
// This accepts only a disposable loopback preview. It never reads a browser
// credential or copies a login token into a new profile. The preview transport
// has no Host authentication and must not be exposed as a product entry.
export default function createTerminalPreviewTransport(baseUrl) {
  const endpoint = new URL(baseUrl)
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1') throw new Error('仅允许本机HTTP测试预览')
  const streamBaseUrl = endpoint.href
  return {
    streamBaseUrl,
    async fetch(path, init) {
      return fetch(new URL(path, endpoint), init)
    },
    async createWebSocket(path) {
      const url = new URL(path, endpoint)
      url.protocol = 'ws:'
      return new WebSocket(url.href)
    },
  }
}

// Specialized request-envelope adapters were retired from this transport
// probe. Compose Connection's exported createWebConnectionRpc instead.
