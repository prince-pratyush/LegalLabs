// The composer lives in another page; this hands it text across one navigation.
const KEY = "legallabs.composer.prefill";

/** Opens a new thread with `text` in the composer, unsent. */
export function sendToComposer(text: string) {
  try {
    sessionStorage.setItem(KEY, text);
  } catch {
    // Storage can be off; the user can still paste the prompt.
  }
  window.location.hash = "#/";
}

/** The text waiting for the composer, read once. */
export function takeComposerPrefill(): string | null {
  try {
    const text = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    return text;
  } catch {
    return null;
  }
}

const VAULT_KEY = "legallabs.composer.vault";

export interface ComposerVault {
  vaultId: string;
  /** The vault's matter; a thread in any other is not given its files. */
  matterId: string | null;
}

/** Opens a new thread with the vault picked. */
export function sendVaultToComposer(vaultId: string, matterId: string | null) {
  try {
    sessionStorage.setItem(VAULT_KEY, JSON.stringify({ vaultId, matterId }));
  } catch {
    // Storage can be off; the vault can still be picked in the composer.
  }
  window.location.hash = "#/";
}

/** The vault waiting for the composer, read once. */
export function takeComposerVault(): ComposerVault | null {
  try {
    const raw = sessionStorage.getItem(VAULT_KEY);
    sessionStorage.removeItem(VAULT_KEY);
    return raw ? (JSON.parse(raw) as ComposerVault) : null;
  } catch {
    return null;
  }
}
