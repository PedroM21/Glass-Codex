import bcrypt from "bcryptjs";

// Glass Codex originally wrote bcrypt cost 10. Bound work for corrupt rows.
export const BCRYPT_COST = 10;
export const DUMMY_PASSWORD_HASH = "$2b$10$HNQW30tkKP8eDmGJ8.wwNOx7OaxtszeOS3mzZzB2prC5N7KTTjsy.";
export type ComparePassword = (password: string, hash: string) => Promise<boolean>;

export function isLegacyHash(hash: string): boolean {
  return hash.length === 60 && /^\$2[aby]\$(0[4-9]|1[0-4])\$[./A-Za-z0-9]{53}$/.test(hash);
}

// Preserve the exact input that bcryptjs received at registration.
export const verifyLegacy: ComparePassword = (password, hash) => bcrypt.compare(password, hash);
