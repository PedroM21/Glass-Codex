import { getTrustedClientIp } from "./client-ip";
import { createRateLimitKeyFactory } from "./rate-limit-key";
import type { RateLimitPolicy, RateLimitStore } from "./rate-limit-store";

const LOGIN_IP: RateLimitPolicy = Object.freeze({ capacity: 30, refillIntervalMs: 30_000 });
const LOGIN_USERNAME: RateLimitPolicy = Object.freeze({ capacity: 5, refillIntervalMs: 180_000 });
const REGISTER_IP: RateLimitPolicy = Object.freeze({ capacity: 5, refillIntervalMs: 720_000 });

export type AuthRateLimiter = {
  loginIp(req: Request): Promise<Response | null>;
  loginUsername(username: string): Promise<Response | null>;
  registrationIp(req: Request): Promise<Response | null>;
};

export function createAuthRateLimiter(
  store: RateLimitStore,
  options: {
    getIp?: (req: Request) => string;
    createKeys?: typeof createRateLimitKeyFactory;
    now?: () => Date;
  } = {},
): AuthRateLimiter {
  const getIp = options.getIp ?? getTrustedClientIp;
  const createKeys = options.createKeys ?? createRateLimitKeyFactory;
  const now = options.now ?? (() => new Date());

  async function check(
    deriveKey: (keys: ReturnType<typeof createRateLimitKeyFactory>) => string,
    policy: RateLimitPolicy,
    retryFloor: number,
  ): Promise<Response | null> {
    try {
      // Resolve secrets lazily; builds and existing authenticated requests
      // need not initialize the limiter. Missing configuration fails closed.
      const key = deriveKey(createKeys());
      const decision = await store.consume(key, policy, now());
      if (decision.allowed) return null;

      return Response.json(
        { success: false, message: "Too many requests. Please try again later." },
        { status: 429, headers: {
          "Retry-After": String(Math.max(retryFloor, decision.retryAfterSeconds)),
          "Cache-Control": "no-store",
        } },
      );
    } catch {
      // Never log identifiers, secrets or raw database errors.
      console.error("Authentication rate limiter unavailable");
      return Response.json(
        { success: false, message: "Authentication temporarily unavailable. Please try again later." },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    }
  }

  return {
    loginIp: (req) => check((keys) => keys.loginIp(getIp(req)), LOGIN_IP, 180),
    loginUsername: (username) => check((keys) => keys.loginUsername(username), LOGIN_USERNAME, 180),
    registrationIp: (req) => check((keys) => keys.registrationIp(getIp(req)), REGISTER_IP, 720),
  };
}
