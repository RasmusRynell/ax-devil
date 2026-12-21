# Changelog

All notable changes to ax-devil are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Rust, React and Electron replace the Python app. Settings, workspaces, recovery files and caches do not migrate.
  Custom render catalogs require schema v4. Plugins must use the [process protocol](docs/plugins.md).
