// The application owns input semantics; the hashing adapter owns crypto.
export type PasswordHasher = {
  hash(password: string): Promise<string>;
  verify(password: string, encodedHash: string): Promise<boolean>;
};

// Foundation only: verifyModern is NOT the mixed bcrypt/Argon2 login path.
export type PasswordService = {
  hashNew(password: string): Promise<string>;
  verifyModern(password: string, storedHash: string): Promise<boolean>;
};

export const MODERN_PASSWORD_PREFIX = "gc-nfc-v1:";
const MAX_STORED_HASH_LENGTH = 255;
const MAX_PASSWORD_CODE_UNITS = 4096; // Matches the existing login input bound.

// Reject lone UTF-16 surrogates rather than silently replacing them in UTF-8.
// Length/composition/blocklist policy belongs to the registration boundary.
function preparePassword(password: string): string | undefined {
  if (!password || password.length > MAX_PASSWORD_CODE_UNITS || !password.isWellFormed()) {
    return undefined;
  }
  const normalized = password.normalize("NFC");
  return normalized.length <= MAX_PASSWORD_CODE_UNITS ? normalized : undefined;
}

export function createPasswordService(hasher: PasswordHasher): PasswordService {
  return {
    async hashNew(password) {
      const normalized = preparePassword(password);
      if (normalized === undefined) throw new Error("Invalid password input");

      const encodedHash = await hasher.hash(normalized);
      if (!encodedHash) throw new Error("Empty encoded password hash");

      const storedHash = MODERN_PASSWORD_PREFIX + encodedHash;
      if (storedHash.length > MAX_STORED_HASH_LENGTH) {
        throw new Error("Encoded password hash exceeds storage limit");
      }
      return storedHash;
    },

    async verifyModern(password, storedHash) {
      const normalized = preparePassword(password);
      if (normalized === undefined ||
          storedHash.length > MAX_STORED_HASH_LENGTH ||
          !storedHash.startsWith(MODERN_PASSWORD_PREFIX)) {
        return false;
      }

      const encodedHash = storedHash.slice(MODERN_PASSWORD_PREFIX.length);
      if (!encodedHash) return false;

      return hasher.verify(normalized, encodedHash);
    },
  };
}
