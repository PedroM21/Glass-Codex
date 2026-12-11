import { createHmac } from "node:crypto";
import { isIP } from "node:net";

type RateLimitScope = "login:ip" | "login:username" | "register:ip";

// This validates an address, not its provenance. The caller must obtain it
// from trusted hosting infrastructure, never arbitrary forwarding headers.
function normalizeIp(value: string): string {
  const ip = value.trim();
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family !== 6 || ip.includes("%")) {
    throw new Error("Invalid rate-limit IP address");
  }

  // The URL parser canonicalizes IPv6 spelling and compression.
  const canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  // Treat IPv4-mapped IPv6 and ordinary IPv4 as the same address.
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(canonical);
  if (mapped) {
    const high = parseInt(mapped[1], 16);
    const low = parseInt(mapped[2], 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join(".");
  }
  return canonical;
}

// Same normalization as parseLoginInput: usernames remain case-sensitive.
function normalizeUsername(value: string): string {
  const username = value.trim();
  if (!username || username.length > 255) {
    throw new Error("Invalid rate-limit username");
  }
  return username;
}

export function createRateLimitKeyFactory(
  secretHex: string | undefined = process.env.RATE_LIMIT_SECRET,
) {
  // Validate before decoding: Buffer.from(hex) can silently truncate invalid hex.
  if (!secretHex || secretHex.length !== 64 || /[^0-9a-fA-F]/.test(secretHex)) {
    throw new Error("RATE_LIMIT_SECRET must be a 32-byte hexadecimal secret");
  }
  const secret = Buffer.from(secretHex, "hex");

  function derive(scope: RateLimitScope, identifier: string): string {
    const message = JSON.stringify(["glass-codex-rate-limit-v1", scope, identifier]);
    return createHmac("sha256", secret).update(message, "utf8").digest("hex");
  }

  return {
    loginIp: (ip: string) => derive("login:ip", normalizeIp(ip)),
    loginUsername: (username: string) => derive("login:username", normalizeUsername(username)),
    registrationIp: (ip: string) => derive("register:ip", normalizeIp(ip)),
  };
}
