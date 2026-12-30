import type { PickierOptions } from 'pickier'

/** Hand-written migrations that ran in production before the rule against them existed. */
const migrationsAlreadyRun = [
  '0000000077-alter-password_resets-columns.sql',
  '0000000207-alter-deployments-columns.sql',
  '0000000300-alter-repository-cascades.sql',
  '0000000352-alter-repositories-malware_scan_policy.sql',
  '0000000149-alter-repositories-malware_scan_policy.sql',
]

const config: PickierOptions = {
  format: {
    extensions: ['ts', 'js', 'stx', 'json', 'yaml', 'md'],
    indent: 2,
    quotes: 'single',
    semi: false,
  },

  rules: {
    // TypeScript rules
    noDebugger: 'off',
    noConsole: 'off',
  },

  pluginRules: {
    // Schema changes come from the models.
    'pickier/no-handrolled-migrations': ['error', { allow: migrationsAlreadyRun }],
    // Disable regexp rules that cause false positives on route definitions
    'regexp/no-unused-capturing-group': 'off',
    'regexp/no-super-linear-backtracking': 'off',
    'regexp/optimal-quantifier-concatenation': 'off',
    // Disable style rules that conflict with common patterns or generated code
    'style/brace-style': 'off',
    'style/max-statements-per-line': 'off',
    'style/quotes': 'off',
    'indent': 'off',
    'quotes': 'off',
    // TypeScript rules
    'ts/no-top-level-await': 'off',
    // Console is intentional in this codebase
    'no-console': 'off',
    // Markdown rules — docs are authored prose, not code
    'markdown/heading-increment': 'off',
    'markdown/no-empty-links': 'off',
    'markdown/link-image-style': 'off',
    'markdown/single-title': 'off',
    'markdown/no-multiple-blanks': 'off',
    'markdown/no-reversed-links': 'off',
    'markdown/no-emphasis-as-heading': 'off',
    'markdown/fenced-code-language': 'off',
    'markdown/descriptive-link-text': 'off',
    'markdown/table-column-count': 'off',
    'markdown/no-duplicate-heading': 'off',
    'markdown/heading-style': 'off',
    'markdown/blanks-around-headings': 'off',
    'markdown/no-bare-urls': 'off',
    'markdown/reference-links-images': 'off',
    'markdown/link-image-reference-definitions': 'off',
    'markdown/code-fence-style': 'off',
    'markdown/blanks-around-fences': 'off',
    'markdown/blanks-around-lists': 'off',
    'markdown/blanks-around-tables': 'off',
    'markdown/ul-style': 'off',
    'markdown/ul-indent': 'off',
    'markdown/ol-prefix': 'off',
    'markdown/list-indent': 'off',
    // publint rules — workspace packages build dist/ on demand, so these
    // checks generate noise on a fresh checkout. Re-enable when shipping.
    'publint/file-does-not-exist': 'off',
    'publint/exports-types-should-be-first': 'off',
    'publint/use-type': 'off',
    'publint/has-module-but-no-exports': 'off',
    'publint/exports-missing-root-entrypoint': 'off',
    'publint/file-invalid-format': 'off',
    'publint/bin-file-not-executable': 'off',
    'publint/module-should-be-esm': 'off',
    // We use string concat readably in some places — preserve dev intent.
    'general/prefer-template': 'off',
    'pickier/prefer-template': 'off',
    // The buddy plugin shell deliberately uses `eval "$cmd"` to pass arbitrary
    // user-typed sub-commands through to bun. Block it project-wide rather
    // than scattering per-file disables.
    'shell/no-eval': 'off',
  },

  ignores: [
    // An exact upstream profile snapshot, including its author's Markdown
    // punctuation. Formatting it would change the content being migrated.
    '**/profile/chris/README.md',
    '**/fixtures/**',
    '**/coverage/**',
    '**/temp/**',
    // Build caches and vendored deps — never user-editable source
    '**/cache/**',
    // Stacks' own files. An upgrade replaces them, so a fix here would not last.
    '**/storage/framework/defaults/**',
    '**/storage/framework/cache/**',
    '**/storage/framework/auto-imports/**',
    // The generated auto-import declarations, which are the same category as
    // the directory above and were simply in a different path. `buddy generate`
    // writes them, so an unused import in one is the generator's to fix and
    // editing it here lasts until the next regeneration. Three of them were
    // failing the lint job, which is most of the reason CI was red.
    '**/storage/framework/types/auto-imports.d.ts',
    '**/storage/framework/types/*-auto-imports.d.ts',
    '**/storage/framework/frontend-dist/**',
    '**/storage/framework/server/storage/**',
    '**/.bunpress/**',
    '**/docs/deps/**',
    // Generated scaffolds copied into pantry — out of project control
    '**/pantry/**',
    // Vendored browser bundles. `public/js/mermaid.js` is three megabytes of
    // minified third-party output written by `scripts/vendor-mermaid.ts`, and
    // linting it reports hundreds of problems in code nobody here can edit —
    // and prints a line of it per problem.
    '**/public/js/**',
  ],
}

export default config
