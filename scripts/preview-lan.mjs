import http from "node:http";
import { networkInterfaces } from "node:os";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  host: { type: "string" },
  port: { type: "string", default: "8089" },
  upstream: { type: "string", default: "8088" },
} });
const localAddresses = Object.values(networkInterfaces()).flat().filter((address) => address && address.family === "IPv4" && !address.internal);
const privateAddress = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/;
if (!privateAddress.test(values.host ?? "") || !localAddresses.some((address) => address.address === values.host)) {
  throw new Error("Pass --host with the computer's private Wi-Fi or Ethernet IPv4 address.");
}

function parsePort(value) {
  const port = Number(value);
  if (!/^[0-9]+$/.test(value) || port < 1024 || port > 65535) throw new Error("Ports must be between 1024 and 65535.");
  return port;
}

const port = parsePort(values.port);
const upstream = parsePort(values.upstream);
const publicPage = /^\/(?:en|ar)(?:\/about|\/courses(?:\/[123])?)?\/?$/;
const staticAsset = /^\/_next\/static\/[a-z\d_./~-]+$/i;
const publicImages = new Set(["/teacher-salem.jpg"]);
const hopByHop = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "set-cookie"]);

const server = http.createServer((request, response) => {
  if (!request.url?.startsWith("/") || request.url.startsWith("//")) {
    response.writeHead(400).end();
    return;
  }
  const path = new URL(`http://preview.local${request.url}`);
  const allowedMethod = request.method === "GET" || request.method === "HEAD";
  const allowedImage = path.pathname === "/_next/image" && publicImages.has(path.searchParams.get("url"));
  if (allowedMethod && path.pathname === "/") {
    response.writeHead(302, { Location: "/en", "Cache-Control": "no-store" }).end();
    return;
  }
  if (!allowedMethod || !(publicPage.test(path.pathname) || staticAsset.test(path.pathname) || publicImages.has(path.pathname) || allowedImage)) {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    response.end("Open /en or /ar to preview the public site.");
    return;
  }
  const proxy = http.request({
    hostname: "127.0.0.1", port: upstream, path: `${path.pathname}${path.search}`, method: request.method,
    headers: { accept: request.headers.accept ?? "*/*" }, timeout: 12000,
  }, (result) => {
    const headers = Object.fromEntries(Object.entries(result.headers).filter(([name]) => !hopByHop.has(name)));
    response.writeHead(result.statusCode ?? 502, headers);
    result.on("error", () => response.destroy());
    result.pipe(response);
  });
  proxy.on("timeout", () => proxy.destroy(new Error("Upstream timeout")));
  proxy.on("error", () => {
    if (response.headersSent) response.destroy();
    else response.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" }).end("Start the local ZIAD stack and try again.");
  });
  response.once("close", () => proxy.destroy());
  proxy.end();
});

server.listen(port, values.host, () => {
  console.log(`Open http://${values.host}:${port}/en or /ar on a phone connected to the same network.`);
});
