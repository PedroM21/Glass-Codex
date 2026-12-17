import { passwordService, type PasswordService } from "./password-service";
import type { AuthRateLimiter } from "./auth-rate-limit";
import { rejectCrossOriginMutation } from "./csrf";
import { handleApiError } from "./api-error";
import {
  parseLoginInput,
  parseRegistrationInput,
  readJsonBody,
} from "./auth-input";
import { isUniqueViolation } from "./db-errors";
import { ConflictError } from "./http-errors";
import { createSession } from "./session-service";
import type { SessionStore } from "./session-store";
import { setSessionCookie } from "./session";

export type StoredAccount = {
  id: number;
  username: string;
  passwordHash: string;
};

export type NewAccount = {
  username: string;
  email: string;
  passwordHash: string;
};

export type AccountStore = {
  findByUsername(username: string): Promise<StoredAccount | undefined>;
  replacePasswordHash(id: number, expected: string, replacement: string): Promise<boolean>;
  create(account: NewAccount): Promise<{ id: number; username: string }>;
};

// The controller knows what operations it needs, but not how accounts are
// stored. Production provides PostgreSQL; tests provide an in-memory store.
export function createAuthHandlers(
  store: AccountStore,
  sessions: Pick<SessionStore, "create">,
  limiter: AuthRateLimiter,
  passwords: PasswordService = passwordService,
) {
  const register = async (req: Request): Promise<Response> => {
    try {
      const blocked = rejectCrossOriginMutation(req);
      if (blocked) return blocked;
      const limited = await limiter.registrationIp(req);
      if (limited) return limited;

      const { username, password, email } =
        parseRegistrationInput(await readJsonBody(req));

      const passwordHash = await passwords.hashNew(password);
      // Only account insertion conflicts should be reported as duplicate accounts.
      const newUser = await store.create({ username, passwordHash, email }).catch((error: unknown) => {
        if (isUniqueViolation(error)) throw new ConflictError();
        throw error;
      });

      const { token } = await createSession(sessions, newUser.id);
      return setSessionCookie(
        Response.json(
          {
            success: true,
            message: "User registered successfully",
            data: { user: newUser },
          },
          { status: 201, headers: { "Cache-Control": "no-store" } },
        ),
        token,
      );
    } catch (error) {
      return handleApiError(error, "register");
    }
  };

  const login = async (req: Request): Promise<Response> => {
    try {
      const blocked = rejectCrossOriginMutation(req);
      if (blocked) return blocked;
      const ipLimited = await limiter.loginIp(req);
      if (ipLimited) return ipLimited;

      const { username, password } = parseLoginInput(await readJsonBody(req));
      const usernameLimited = await limiter.loginUsername(username);
      if (usernameLimited) return usernameLimited;

      const user = await store.findByUsername(username);
      const original = user?.passwordHash;
      const result = await passwords.verifyLogin(password, original);
      let verified = result === "verified";

      if (user && original && result === "upgrade") {
        const replacement = await passwords.hashNew(password);
        verified = await store.replacePasswordHash(user.id, original, replacement);
        if (!verified) {
          // Another login may have migrated first. Never trust a stale password.
          const current = await store.findByUsername(username);
          verified = current?.id === user.id &&
            await passwords.verifyLogin(password, current.passwordHash) !== "invalid";
        }
      }

      if (!user || !verified) {
        return Response.json(
          { success: false, message: "Invalid username or password" },
          { status: 401, headers: { "Cache-Control": "no-store" } },
        );
      }

      const { token } = await createSession(sessions, user.id);
      return setSessionCookie(
        Response.json(
          {
            success: true,
            message: "Login successful",
            data: {
              user: { id: user.id, username: user.username },
            },
          },
          { status: 200, headers: { "Cache-Control": "no-store" } },
        ),
        token,
      );
    } catch (error) {
      return handleApiError(error, "login");
    }
  };

  return { register, login };
}
