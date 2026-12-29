/**
 * Fork add-on(removable-providers): default slots that run before they are configured stay listed
 * and reset on remove. Every other built-in leaves the list once its explicit instance is removed
 * and returns through Add provider, reusing its free default slot id.
 *
 * @module removableProviders
 */
const ALWAYS_LISTED_DEFAULT_DRIVERS: ReadonlySet<string> = new Set(["codex"]);

export function resetsOnProviderRemove(isDefault: boolean, driver: string): boolean {
  return isDefault && ALWAYS_LISTED_DEFAULT_DRIVERS.has(driver);
}
