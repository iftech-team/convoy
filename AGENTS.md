# Convoy Workspace Rules

## Build & Versioning

- **Always bump the version for every new Convoy build**, starting from `1.0.0` (increment the patch version `1.0.0` → `1.0.1` → `1.0.2`, or minor/major when requested or appropriate).
- Keep the version in sync across all three files before building:
  - `apps/convoy/src-tauri/tauri.conf.json` (`"version"`)
  - `apps/convoy/package.json` (`"version"`)
  - `apps/convoy/src-tauri/Cargo.toml` (`[package].version`)
- Local macOS build & install workflow:
  1. Build the `.app` bundle: `cd apps/convoy && APPLE_SIGNING_IDENTITY=- npm run tauri build -- --bundles app`
  2. Install to `/Applications/Convoy.app` from `apps/convoy/src-tauri/target/release/bundle/macos/Convoy.app` using `ditto` (after quitting any running `Convoy` instance).
  3. Verify `defaults read /Applications/Convoy.app/Contents/Info.plist CFBundleShortVersionString` matches the bumped version.
