import js from '@eslint/js';
import globals from 'globals';

export default [
  {
    files: ['src/**/*.{js,mjs}', 'scripts/*.js', 'test/*.js'],
    rules: {
      ...js.configs.recommended.rules,
      'no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-control-regex': 'off', // File names and annotation fields intentionally reject control characters.
    },
  },
  {
    files: ['src/main/**/*.js', 'scripts/*.js', 'test/*.js'],
    languageOptions: { sourceType: 'commonjs', globals: globals.node },
  },
  {
    // These callbacks run in a page even though their files are loaded by Node.
    files: ['src/main/ai/composer.js', 'test/electron-review.js', 'test/electron-session.js'],
    languageOptions: {
      globals: {
        document: 'readonly',
        window: 'readonly',
        getComputedStyle: 'readonly',
        MouseEvent: 'readonly',
      },
    },
  },
  {
    files: ['src/renderer/**/*.{mjs,js}', 'src/shared/*.mjs'],
    languageOptions: {
      sourceType: 'module',
      globals: { ...globals.browser, DOMPurify: 'readonly', marked: 'readonly' },
    },
  },
];
