// Better Auth exposes test helpers via an optional peer. Resolving it against
// the root test runner otherwise pulls Vitest, Vite and happy-dom into --prod.
exports.hooks = {
  readPackage(pkg) {
    if (pkg.name === "better-auth" && pkg.peerDependenciesMeta?.vitest?.optional) {
      delete pkg.peerDependencies.vitest;
      delete pkg.peerDependenciesMeta.vitest;
    }
    return pkg;
  },
};
