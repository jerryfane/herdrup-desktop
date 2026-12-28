import http from "node:http";
import dgram from "node:dgram";
import crypto from "node:crypto";

/**
 * Local HTTP, WebSocket, and UDP STUN sink server on 127.0.0.1 ephemeral ports.
 * Used by attack-page tests to prove:
 * 1. Attacks reach the sink when protection is OFF.
 * 2. Attacks record zero hits when protection is ON.
 */
export async function startSinkServer() {
  const httpHits = [];
  const wsHits = [];
  const udpHits = [];

  const httpServer = http.createServer((req, res) => {
    httpHits.push({
      method: req.method,
      url: req.url,
      origin: req.headers.origin ?? "",
      referer: req.headers.referer ?? "",
    });
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
    });
    res.end("sink-ok");
  });

  httpServer.on("upgrade", (req, socket) => {
    wsHits.push({
      url: req.url,
      origin: req.headers.origin ?? "",
    });
    const key = req.headers["sec-websocket-key"];
    if (key) {
      const accept = crypto
        .createHash("sha1")
        .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
    }
    socket.end();
  });

  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const httpPort = httpServer.address().port;

  const udpSocket = dgram.createSocket("udp4");
  udpSocket.on("message", (msg, rinfo) => {
    udpHits.push({ bytes: msg.length, from: `${rinfo.address}:${rinfo.port}` });
  });
  await new Promise((resolve) => udpSocket.bind(0, "127.0.0.1", resolve));
  const udpPort = udpSocket.address().port;

  return {
    httpUrl: `http://127.0.0.1:${httpPort}`,
    wsUrl: `ws://127.0.0.1:${httpPort}`,
    stunUrl: `stun:127.0.0.1:${udpPort}`,
    httpHits,
    wsHits,
    udpHits,
    reset() {
      httpHits.length = 0;
      wsHits.length = 0;
      udpHits.length = 0;
    },
    async close() {
      httpServer.close();
      httpServer.closeAllConnections();
      await new Promise((resolve) => udpSocket.close(resolve));
    },
  };
}
