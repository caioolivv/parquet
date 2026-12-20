// SPDX-License-Identifier: GPL-3.0-or-later

import js from '@eslint/js';
import tsParser from '@typescript-eslint/parser';
import tsPlugin from '@typescript-eslint/eslint-plugin';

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
    },
    rules: {
      ...js.configs.recommended.rules,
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
  {
    // Logger is the one place meant to write to the console.
    files: ['src/model/Logger.ts'],
    rules: {
      'no-console': 'off',
    },
  },
];
