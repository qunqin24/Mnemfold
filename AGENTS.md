# Repository Guidelines

## Project Structure & Module Organization

Mnemfold is an OpenCode v2 plugin that stores global and project memory in local Markdown files. Start with `README.md` for installation and `DESIGN.md` for architecture.

- `src/index.ts` registers the plugin. `session.ts` manages session identity and instruction snapshots.
- `paths.ts`, `store.ts`, and `lock.ts` handle project isolation, file operations, and concurrent writes.
- `prompt.ts` and `text.ts` manage index budgets and Unicode pagination. `tools.ts` exposes the memory tools, and `status.ts` checks index health.
- `test/` contains Bun tests and an OpenCode smoke test. The build generates `dist/`. Edit source files in `src/`.

## Build, Test, and Development Commands

Use Bun and Node.js 22 or newer. Run commands from the repository root.

- `bun install` installs dependencies using `bun.lock`.
- `bun run typecheck` checks source and TypeScript tests without emitting files.
- `bun test` runs the Bun suite. Use `bun test test/store.test.ts` for storage changes.
- `bun run build` emits JavaScript, declarations, and source maps. Rebuild after editing a locally linked plugin.
- `bun run test:opencode` builds and tests against an installed OpenCode v2 CLI in a temporary workspace without starting a model.
- `bun run release:pack` checks the tarball and writes it to `release/` with a SHA-256 checksum.

## Coding Style & Naming Conventions

Use strict TypeScript, ES modules, two-space indentation, double quotes, and no trailing semicolons. Keep `.js` extensions on relative imports. Use camelCase for functions and variables, PascalCase for types and classes, and UPPER_SNAKE_CASE for constants. No formatter or linter is configured.

## Testing Guidelines

Use `bun:test` and name files `test/<module>.test.ts`. Describe observable behavior in test names. Add regression tests for bug fixes. No coverage threshold is configured.

Use temporary memory directories and clean them up after each test. Never use personal memory files or real credentials as fixtures. Run the OpenCode smoke test when changing session hooks or plugin registration.

## Commit & Pull Request Guidelines

Use short, imperative commit subjects such as `Fix stale snapshots after project moves`. In pull requests, explain the behavior change, link relevant issues, and list the checks you ran. Flag changes to permissions, stored data, or tool arguments.

Record user-facing changes under `[Unreleased]` in `CHANGELOG.md`. Pushing a new version tag triggers publication and updates the manifest and changelog. See `RELEASING.md` for previews and recovery.
