// SPDX-License-Identifier: GPL-3.0-or-later

import js from '@eslint/js';
import tsParser from '@typescript-eslint/parser';
import tsPlugin from '@typescript-eslint/eslint-plugin';

// The layers of docs/architecture.md above the model, each with the folders
// it may not import from: nothing above it, and placement, UI and input not
// from each other. The preferences window shares only the model.
const LAYER_BANS = {
  shell: ['placement', 'ui', 'input', 'core'],
  placement: ['ui', 'input', 'core'],
  ui: ['placement', 'input', 'core'],
  input: ['placement', 'ui', 'core'],
  prefs: ['shell', 'placement', 'ui', 'input', 'core'],
};

const layerRules = Object.entries(LAYER_BANS).map(([layer, banned]) => ({
  files: [`src/${layer}/**/*.ts`],
  rules: {
    'no-restricted-imports': [
      'error',
      {
        patterns: [
          { group: banned.map((b) => `../${b}/*`), message: `${layer}/ does not import from ${banned.map((b) => `${b}/`).join(', ')}.` },
        ],
      },
    ],
  },
}));

// Imports read the same in every file: node: built-ins, then gi://, then
// resource://, then local modules, each group sorted by path and set off by a
// blank line. A module is imported once, so a type goes in as `type X` beside
// the values; `sort-imports` below sorts the names inside the braces.
const importGroup = (source) =>
  source.startsWith('node:') ? 0 : source.startsWith('gi://') ? 1 : source.startsWith('resource://') ? 2 : 3;

const importOrder = {
  meta: {
    type: 'layout',
    schema: [],
    messages: {
      order: "Import '{{source}}' is out of order: node:, gi://, resource://, then local modules, each sorted by path.",
      blank: 'Separate import groups (node:, gi://, resource://, local) with a blank line.',
    },
  },
  create(context) {
    let previous = null;
    return {
      ImportDeclaration(node) {
        const source = node.source.value;
        if (previous) {
          const before = previous.source.value;
          const [a, b] = [importGroup(before), importGroup(source)];
          if (b < a || (a === b && before.toLowerCase() > source.toLowerCase())) {
            context.report({ node, messageId: 'order', data: { source } });
          } else if (a !== b && node.loc.start.line - previous.loc.end.line < 2) {
            context.report({ node, messageId: 'blank' });
          }
        }
        previous = node;
      },
    };
  },
};

// docs/style.md: `//` comments only, so every block comment is refused, JSDoc included.
const lineComments = {
  meta: {
    type: 'layout',
    schema: [],
    messages: { block: 'Use // comments, not /* */.' },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (comment.type === 'Block') context.report({ loc: comment.loc, messageId: 'block' });
        }
      },
    };
  },
};

export default [
  {
    ignores: ['node_modules', 'dist', 'build'],
  },
  {
    files: ['**/*.ts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
      },
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
      parquet: { rules: { 'import-order': importOrder, 'line-comments': lineComments } },
    },
    rules: {
      ...js.configs.recommended.rules,
      'parquet/import-order': 'error',
      'no-duplicate-imports': 'error',
      'parquet/line-comments': 'error',
      'sort-imports': ['error', { ignoreDeclarationSort: true, ignoreCase: true }],
      ...tsPlugin.configs.recommended.rules,
      // tsc already reports undefined names, and knows the GJS globals
      // (global, imports, log) declared by @girs/gjs; core no-undef
      // does not, so it only produces false positives on TypeScript.
      'no-undef': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/explicit-function-return-type': 'warn',
      '@typescript-eslint/no-explicit-any': 'warn',
      'no-console': 'warn',
    },
  },
  {
    // The shell's privates are read only in ShellPrivate.ts, so a reviewer
    // finds every one of them there.
    files: ['src/**/*.ts'],
    ignores: ['src/shell/ShellPrivate.ts', 'src/**/*.d.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "MemberExpression[property.name=/^_[A-Za-z]/]:not([object.type='ThisExpression'])",
          message: 'Shell privates go through src/shell/ShellPrivate.ts.',
        },
        {
          selector:
            "MemberExpression[computed=true][property.value=/^_[A-Za-z]/]:not([object.type='ThisExpression'])",
          message: 'Shell privates go through src/shell/ShellPrivate.ts.',
        },
        {
          selector: 'ObjectPattern > Property[key.name=/^_[A-Za-z]/]',
          message: 'Shell privates go through src/shell/ShellPrivate.ts.',
        },
      ],
    },
  },
  {
    // The model is the bottom layer: it runs under Node in the unit tests, so
    // it reaches neither GNOME nor any other layer.
    files: ['src/model/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['gi://*', 'resource://*'], message: 'The model has no GNOME imports.' },
            { group: ['../*'], message: 'The model imports only from src/model/.' },
          ],
        },
      ],
    },
  },
  ...layerRules,
  {
    // Logger is the one place meant to write to the console.
    files: ['src/model/Logger.ts'],
    rules: {
      'no-console': 'off',
    },
  },
];
