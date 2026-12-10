import { defineConfig } from "oxlint";

// Same baseline as notom-platform: correctness and suspicious as errors, `style`
// left to oxfmt, and type-aware rules picked one by one from stricter categories.
export default defineConfig({
	plugins: ["typescript", "unicorn", "oxc", "import", "promise"],
	jsPlugins: ["oxlint-plugin-code-rules"],
	categories: {
		correctness: "error",
		suspicious: "error",
		perf: "warn",
		pedantic: "off",
		style: "off",
		restriction: "off",
		nursery: "off",
	},
	env: {
		browser: true,
		es2024: true,
		builtin: true,
	},
	rules: {
		"code-rules/declarative-entry": "error",
		"code-rules/no-enum": "error",
		"code-rules/test-colocation": "error",
		"code-rules/module-ownership": "error",
		"code-rules/no-deep-import": "error",
		"code-rules/no-catch-all-module": "error",
		"import/no-default-export": "error",
		"func-style": ["error", "declaration", { allowArrowFunctions: true }],
		"typescript/switch-exhaustiveness-check": "error",
		"typescript/no-explicit-any": ["error", { fixToUnknown: true }],
		"typescript/no-non-null-assertion": "error",
		"typescript/consistent-type-imports": "error",
		"import/consistent-type-specifier-style": [
			"error",
			"prefer-top-level-if-only-type-imports",
		],
		"typescript/no-floating-promises": "error",
		"typescript/no-misused-promises": "error",
		"typescript/no-unsafe-type-assertion": "error",
		"typescript/no-deprecated": "error",
		"typescript/no-confusing-void-expression": [
			"error",
			{ ignoreArrowShorthand: true, ignoreVoidOperator: true },
		],
		"typescript/only-throw-error": "error",
		"typescript/no-unsafe-call": "error",
		"typescript/no-unsafe-member-access": "error",
		"typescript/no-unsafe-assignment": "error",
		"typescript/no-unsafe-return": "error",
		"typescript/no-unsafe-argument": "error",
		"typescript/consistent-type-assertions": [
			"error",
			{ assertionStyle: "never" },
		],
		"typescript/no-unnecessary-condition": "error",
		"import/no-cycle": "error",
		"no-console": "error",
		"max-lines": [
			"error",
			{ max: 350, skipBlankLines: true, skipComments: true },
		],
		complexity: ["error", { max: 20 }],
		"require-unicode-regexp": "error",
		eqeqeq: "error",
		radix: "error",
		"no-promise-executor-return": "error",
		"no-useless-return": "error",
		"unicorn/escape-case": "error",
		"unicorn/no-hex-escape": "error",
		"unicorn/no-lonely-if": "error",
		"unicorn/prefer-at": "error",
		"unicorn/prefer-string-replace-all": "error",
		"import/no-unassigned-import": ["error", { allow: ["**/*.css"] }],
	},
	overrides: [
		{
			files: ["**/*.test.ts", "**/*.test.tsx", "**/*.spec.ts", "**/*.spec.tsx"],
			plugins: ["vitest"],
			rules: {
				// Tests run in node without a DOM (AGENTS.md § Testing).
				"vitest/consistent-test-filename": [
					"error",
					{ pattern: ".*\\.test\\.ts$" },
				],
				// Effect UI stories and scenes assert through their own cursor, not vitest's `expect`.
				"vitest/expect-expect": [
					"error",
					{
						assertFunctionNames: ["expect", "**.expect*"],
						additionalTestBlockFunctions: ["it.effect"],
					},
				],
				"vitest/no-standalone-expect": [
					"error",
					{
						additionalTestBlockFunctions: ["it.effect"],
					},
				],
				"typescript/no-non-null-assertion": "off",
				"typescript/no-unsafe-type-assertion": "off",
				"typescript/consistent-type-assertions": "off",
				"max-lines": "off",
			},
		},
		{
			// These tool configs must default-export.
			files: ["*.config.ts"],
			rules: {
				"import/no-default-export": "off",
			},
		},
		{
			// Generated from Rust types; keep type-safety rules active while allowing growth.
			files: ["src/ipc/bindings.ts"],
			rules: {
				"max-lines": "off",
			},
		},
	],
});
