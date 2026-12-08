import type { KnipConfig } from "knip";

const config: KnipConfig = {
	// Moon is installed through proto, so Knip cannot enable this plugin on its own.
	moonrepo: true,
	// Installed through proto or rustup, not npm.
	ignoreBinaries: ["moon", "rustc"],
	// The tsconfig plugin name that @effect/tsgo implements, not a package to install.
	ignoreDependencies: ["@effect/language-service"],
};

export default config;
