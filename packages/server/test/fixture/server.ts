import { Effect } from "effect"
import { HttpServer } from "effect/http"
import { connect } from "node:net"
import { ServerProcess } from "../../src/process"

export const startServer = Effect.fnUntraced(function* (directory: string) {
  const server = yield* ServerProcess.start<never, never>({
    hostname: "127.0.0.1",
    port: 0,
    password: "secret",
    app: { version: "test-version" },
    database: { path: ":memory:" },
    config: { directory },
    fs: { filewatcher: false },
    models: { fetch: false },
  })
  return {
    base: HttpServer.formatAddress(server.address),
    headers: { authorization: `Basic ${btoa("opencode:secret")}` },
  }
})

// Check the handshake itself, independently of WS error events or what the endpoint sends after a 101.
export const upgradeStatus = (url: URL, headers: Record<string, string> = {}) =>
  Effect.promise(async () => {
    const socket = connect(Number(url.port), url.hostname)
    try {
      socket.write(
        [
          `GET ${url.pathname}${url.search} HTTP/1.1`,
          `Host: ${url.host}`,
          "Connection: Upgrade",
          "Upgrade: websocket",
          "Sec-WebSocket-Version: 13",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`),
          "",
          "",
        ].join("\r\n"),
      )
      let response = ""
      for await (const chunk of socket) {
        response += chunk.toString("latin1")
        if (response.includes("\r\n")) return Number(response.split(" ", 2)[1])
      }
      throw new Error("Upgrade ended without an HTTP response")
    } finally {
      socket.destroy()
    }
  })
