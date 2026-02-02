# Change Log

All notable changes to the "cursor-thread-atlas" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [Unreleased]

## [0.0.17] - 2026-02-02

### Fixed
- Status indicator: use plain ASCII in the status bar (Cursor may strip codicons/non-ASCII).
- Setup: show last-event age and refresh quickly when events arrive.
- Hooks config I/O: use Node fs for more reliable reads/writes across WSL setups.

### Changed
- Safer cleanup of redundant Thread Atlas hook installs (keep only the active hooks.json).
