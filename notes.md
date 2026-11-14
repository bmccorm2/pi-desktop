# Notes

- Terminal (`src/terminal.ts`): `show()` picks a shell via `near(cwd)`: exact folder, else the deepest open shell whose folder contains it (home `""` shell excluded, since `"" + "/"` prefixes every path). Tab-follow compares against `near()` so subfolder tabs (md preview, nested repo) keep the project shell.
- No test suite in this repo; `bun run build` (tsc + vite) is the check.
