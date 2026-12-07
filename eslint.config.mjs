import tseslint from "typescript-eslint";
import sonarjs from "eslint-plugin-sonarjs";
import unusedImports from "eslint-plugin-unused-imports";

/** AI-assisted-code rules: explicit control flow and small, shallow units. */
const architectureRules = {
  complexity: ["warn", 10],
  "max-depth": ["warn", 3],
  "max-lines-per-function": ["warn", { max: 80, skipBlankLines: true, skipComments: true }],
  "max-nested-callbacks": ["warn", 3],
  "max-params": ["warn", 4],
  "max-statements": ["warn", 20],
  "no-else-return": ["error", { allowElseIf: false }],
  "no-lonely-if": "error",
  "no-nested-ternary": "warn",
  "no-unneeded-ternary": "error",
  "object-shorthand": "error",
  "prefer-const": "error",
  "prefer-exponentiation-operator": "error",
  "no-useless-backreference": "error",
  "no-useless-call": "error",
  "no-useless-computed-key": "error",
  "no-useless-rename": "error",
  "prefer-numeric-literals": "error",
  "prefer-object-spread": "error",
  "prefer-rest-params": "error",
  "prefer-spread": "error",
  "sonarjs/cognitive-complexity": ["warn", 12],
  "sonarjs/no-identical-conditions": "error",
  "sonarjs/no-identical-expressions": "error",
  "sonarjs/no-redundant-boolean": "error",
  "sonarjs/no-redundant-jump": "error",
  "sonarjs/no-useless-catch": "error",
  "sonarjs/prefer-single-boolean-return": "error",
};

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.local/**",
      "coverage/**",
      "native/**",
      "packages/sim/lab/**",
      "examples/**",
    ],
  },
  {
    files: ["packages/**/*.ts", "scripts/**/*.ts"],
    extends: [tseslint.configs.strict],
    plugins: { sonarjs, "unused-imports": unusedImports },
    rules: {
      ...architectureRules,
      "unused-imports/no-unused-imports": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
        },
      ],
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/no-unnecessary-condition": "off",
      "@typescript-eslint/restrict-template-expressions": "off",
      "@typescript-eslint/no-confusing-void-expression": "off",
      "@typescript-eslint/prefer-nullish-coalescing": "off",
      "@typescript-eslint/no-unnecessary-type-parameters": "off",
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-dynamic-delete": "off",
      "@typescript-eslint/no-invalid-void-type": "off",
      "@typescript-eslint/no-this-alias": "off",
    },
  },
  {
    files: [
      "**/*.test.ts",
      "**/*.fuzz.ts",
      "**/*.bench.ts",
      "packages/sim/src/lab/**/*.ts",
      "packages/primitives/bench/**/*.ts",
      "packages/sources/bench/**/*.ts",
    ],
    rules: {
      "max-lines-per-function": "off",
      "max-statements": "off",
      "sonarjs/cognitive-complexity": "off",
      complexity: "off",
      "max-depth": "off",
      "@typescript-eslint/no-unused-vars": "off",
      "@typescript-eslint/no-unused-expressions": "off",
      "@typescript-eslint/no-require-imports": "off",
      "no-var": "off",
    },
  },
);
