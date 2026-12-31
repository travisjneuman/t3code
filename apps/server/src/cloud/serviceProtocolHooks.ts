/**
 * Fork add-on(host-releases): another fork build of the same nightly (`<version>+<build>`)
 * counts as a valid service update target alongside strictly newer versions.
 */
export const makeIsServiceUpdateTarget =
  (compareExactServiceVersions: (left: string, right: string) => number) =>
  (target: string, from: string): boolean => {
    const order = compareExactServiceVersions(target, from);
    return order > 0 || (order === 0 && target !== from);
  };
