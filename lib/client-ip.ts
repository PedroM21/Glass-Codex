import { isIP } from "node:net";

type HostingEnvironment = { NODE_ENV?: string; VERCEL?: string };

// Trust this header only behind standard Vercel-managed ingress. Do not
// use this resolver unchanged on a self-hosted or custom proxy deployment.
export function getTrustedClientIp(
  req: Request,
  environment: HostingEnvironment = { NODE_ENV: process.env.NODE_ENV, VERCEL: process.env.VERCEL },
): string {
  // Local development deliberately shares a single bucket and ignores headers.
  // Never expose the development server publicly.
  if (environment.NODE_ENV === "development") return "127.0.0.1";

  if (environment.VERCEL !== "1") {
    throw new Error("Trusted client IP source is not configured");
  }

  const ip = req.headers.get("x-forwarded-for")?.trim();
  if (!ip || ip.includes("%") || isIP(ip) === 0) {
    throw new Error("Trusted client IP is missing or invalid");
  }
  return ip;
}
