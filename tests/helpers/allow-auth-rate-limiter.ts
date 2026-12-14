import type { AuthRateLimiter } from "../../lib/auth-rate-limit";

// Explicit test double for tests focused on account/session behavior.
// Never imported by production code.
export const allowAuthRateLimiter: AuthRateLimiter = {
  async loginIp() { return null; },
  async loginUsername() { return null; },
  async registrationIp() { return null; },
};
