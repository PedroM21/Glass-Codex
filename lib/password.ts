// Keep the dummy hash's work factor aligned with new account registration.
export const BCRYPT_COST = 10;

// Precomputed bcrypt hash of a discarded random value, not an account
// credential or a secret. Never authenticate a missing account, even if
// comparison against this hash returns true. Regenerate if cost changes.
export const DUMMY_PASSWORD_HASH = "$2b$10$HNQW30tkKP8eDmGJ8.wwNOx7OaxtszeOS3mzZzB2prC5N7KTTjsy.";

export type ComparePassword = (password: string, hash: string) => Promise<boolean>;
