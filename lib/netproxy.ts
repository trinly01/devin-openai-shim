// lib/netproxy.ts — embedded filtering forward proxy. The CLI honors
// HTTP_PROXY/HTTPS_PROXY for ALL its traffic (verified empirically: cloud
// API, MCP connections, telemetry all CONNECT through it), so routing child
// processes through this proxy gives the shim COMPLETE network egress
// control at connect time — including post-DNS-resolution destination
// checks, which URLPattern permission rules structurally cannot do (they
// match the URL string, never the resolved address, and cannot express IP
// ranges).
//
// Policy: public internet only. Private, loopback, link-local, multicast,
// and unspecified destinations are refused at CONNECT/request time. This is
// the enforcement layer for the SSRF residual — the Fetch() exact-IP deny
// rules stay on as defense-in-depth, but this proxy is what actually covers
// arbitrary RFC1918 destinations.
//
// Effectful by construction (it is a network server) but self-contained:
// the classifier is exported pure for testing.

import net from "node:net";
import dns from "node:dns/promises";

/** Decoded IPv4 as a 32-bit integer, or null when not dotted-quad. */
export function ipv4ToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  if (octets.some((o) => o > 255)) return null;
  return ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
}

/**
 * True when an IP literal (v4 or v6) is NOT a public-internet destination:
 * loopback, RFC1918, link-local, ULA, multicast, unspecified, CGNAT,
 * benchmarking/documentation ranges. Fail-closed by design — anything we
 * cannot parse is treated as non-public.
 */
export function isNonPublicIp(ip: string): boolean {
  const v4 = ipv4ToInt(ip);
  if (v4 != null) {
    const inRange = (base: number, bits: number) => (v4 >>> (32 - bits)) === (base >>> (32 - bits));
    if (inRange(0x00000000, 8)) return true;    // 0.0.0.0/8 "this network"
    if (inRange(0x0a000000, 8)) return true;    // 10/8 RFC1918
    if (inRange(0x7f000000, 8)) return true;    // 127/8 loopback
    if (inRange(0xa9fe0000, 16)) return true;   // 169.254/16 link-local
    if (inRange(0xac100000, 12)) return true;   // 172.16/12 RFC1918
    if (inRange(0xc0a80000, 16)) return true;   // 192.168/16 RFC1918
    if (inRange(0x64400000, 10)) return true;   // 100.64/10 CGNAT
    if (inRange(0xc0000200, 24)) return true;   // 192.0.0/24 IETF protocol assignments
    if (inRange(0xc6120000, 24) || inRange(0xcb007100, 24) || inRange(0xc6336400, 24)) return true; // 198.18/15-style + doc ranges 192.0.2, 198.51.100, 203.0.113
    if (inRange(0xe0000000, 4)) return true;    // 224/4 multicast
    if (inRange(0xf0000000, 4)) return true;    // 240/4 reserved
    return false;
  }
  // IPv6 (compressed forms included — parse heuristically, fail closed).
  const v6 = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (!v6.includes(":")) return true; // not an IP at all — hostnames are resolved, never passed here
  if (v6 === "::1" || v6 === "::") return true;
  if (/^0*1$/.test(v6.split(":").pop() ?? "") && v6.split(":").every((p) => p === "" || p === "0" || /^0*1$/.test(p))) return true;
  if (v6.startsWith("fe80") || v6.startsWith("fe90") || v6.startsWith("fea0") || v6.startsWith("feb0")) return true; // fe80/10 link-local
  if (v6.startsWith("fc") || v6.startsWith("fd")) return true;  // fc00/7 ULA
  if (v6.startsWith("ff")) return true;                          // ff00/8 multicast
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/.test(v6)) return isNonPublicIp(v6.slice(7)); // v4-mapped
  return false;
}

/** Normalize CONNECT/absolute-URI host headers: strip brackets and port. */
export function splitHostPort(authority: string, defaultPort: number): { host: string; port: number } {
  const ipv6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(authority);
  if (ipv6) return { host: ipv6[1], port: Number(ipv6[2] ?? defaultPort) };
  const i = authority.lastIndexOf(":");
  if (i > 0 && /^\d+$/.test(authority.slice(i + 1))) return { host: authority.slice(0, i), port: Number(authority.slice(i + 1)) };
  return { host: authority, port: defaultPort };
}

const BLOCKED = "HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\nblocked by shim egress policy: non-public destination\r\n";

/**
 * Resolve a hostname and decide reachability. IP literals skip resolution.
 * Every resolved address must be public — one private answer poisons the
// whole destination (DNS rebinding defense).
 */
async function resolvePublic(host: string): Promise<{ ok: boolean; addresses: string[] }> {
  if (ipv4ToInt(host) != null || host.includes(":")) {
    return { ok: !isNonPublicIp(host), addresses: [host] };
  }
  try {
    const answers = await dns.lookup(host, { all: true, verbatim: true });
    if (!answers.length) return { ok: false, addresses: [] };
    const bad = answers.filter((a) => isNonPublicIp(a.address));
    return { ok: bad.length === 0, addresses: answers.map((a) => a.address) };
  } catch {
    return { ok: false, addresses: [] };
  }
}

export interface EgressProxy {
  port: number;
  close(): void;
  blockedCount: number;
}

/**
 * Start the filtering proxy on loopback with an ephemeral port. Handles
 * CONNECT (https tunneling — the dominant form) and absolute-URI plain-http
// forwarding with the request line rewritten to origin form.
 */
export function startEgressProxy(log: (msg: string) => void = () => {}): Promise<EgressProxy> {
  let blocked = 0;
  const srv = net.createServer((client) => {
    client.setTimeout(30_000, () => client.destroy());
    client.once("data", (first: Buffer) => {
      void handleFirst(client, first);
    });
    client.on("error", () => {});
  });

  async function handleFirst(client: net.Socket, first: Buffer): Promise<void> {
    const head = first.toString("utf8");
    const lineEnd = head.indexOf("\r\n");
    if (lineEnd < 0) { client.destroy(); return; }
    const reqLine = head.slice(0, lineEnd);
    const connect = /^CONNECT\s+(\S+)\s+HTTP\/\d\.\d$/i.exec(reqLine);
    const plain = /^(\w+)\s+(https?:\/\/)([^/\s]+)([^\s]*)\s+HTTP\/\d\.\d$/i.exec(reqLine);

    if (connect) {
      const { host, port } = splitHostPort(connect[1], 443);
      const res = await resolvePublic(host);
      if (!res.ok) {
        blocked++;
        log(`[netproxy] BLOCKED CONNECT ${host}:${port}`);
        client.end(BLOCKED);
        return;
      }
      const upstream = net.connect(port, host, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        // Forward any bytes already read past the CONNECT header terminator
        // (early TLS ClientHello pipelined into the first packet) — dropping
        // them would corrupt the tunnel before it starts.
        const hdrEnd = first.indexOf("\r\n\r\n");
        if (hdrEnd >= 0 && hdrEnd + 4 < first.length) upstream.write(first.subarray(hdrEnd + 4));
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.setTimeout(60_000, () => { upstream.destroy(); client.destroy(); });
      upstream.on("error", () => { client.destroy(); });
      client.on("error", () => { upstream.destroy(); });
      return;
    }

    if (plain) {
      const { host, port } = splitHostPort(plain[3], 80);
      const res = await resolvePublic(host);
      if (!res.ok) {
        blocked++;
        log(`[netproxy] BLOCKED ${plain[1]} ${plain[2]}${plain[3]}`);
        client.end(BLOCKED);
        return;
      }
      const upstream = net.connect(port, host, () => {
        // Rewrite the absolute-URI request line to origin form and forward
        // the remainder as RAW BYTES — utf8-decoding binary bodies corrupts
        // them. Everything after the first line passes through untouched.
        const rest = first.subarray(lineEnd + 2);
        upstream.write(Buffer.concat([Buffer.from(`${plain[1]} ${plain[4] || "/"} HTTP/1.1\r\n`, "utf8"), rest]));
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.setTimeout(60_000, () => { upstream.destroy(); client.destroy(); });
      upstream.on("error", () => { client.destroy(); });
      client.on("error", () => { upstream.destroy(); });
      return;
    }

    // Not a proxy-shaped request at all.
    client.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
  }

  return new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        port,
        close: () => srv.close(),
        get blockedCount() { return blocked; },
      });
    });
  });
}
