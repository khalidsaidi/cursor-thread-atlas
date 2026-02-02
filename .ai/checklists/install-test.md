# Install Test Checklist (Cursor)

## Setup
- [ ] Install extension in dev mode (Run Extension) or VSIX
- [ ] Open Command Palette → ensure Thread Atlas commands appear
- [ ] Open Thread Atlas view (Activity Bar)

## Diagnostics + Hooks
- [ ] Run **Thread Atlas: Diagnostic Report** and paste it into notes
  - Expected: hooks path + runner path + data dir displayed
- [ ] Run **Thread Atlas: Install Hooks (Global)**
- [ ] Restart Cursor
- [ ] Run **Thread Atlas: Diagnostic Report** again
  - Expected: hooks.json points to runner command, hook-chains shows any preserved hooks

## Cross-Repo Threading (Same Topic)
- [ ] Open 3 repos with same topic (auth reliability)
- [ ] Run 1 agent interaction per repo
- [ ] Expected: ONE thread spans all three repos
- [ ] Open thread detail → **Resume** text mentions all repos/files

## Cross-Repo Threading (Unrelated Topics)
- [ ] Use 3 repos with unrelated topics (auth vs UI vs infra)
- [ ] Run 1 agent interaction per repo
- [ ] Expected: THREE separate threads

## Manual Corrections
- [ ] Move a session to another thread
- [ ] Refresh/reload
- [ ] Expected: assignment persists
- [ ] Merge two threads
- [ ] Expected: sessions + metadata retained

## Learning Gate (GP)
- [ ] Run **Thread Atlas: Improve Threading (Learn)** with insufficient data
  - Expected: friendly “need more corrections” message
- [ ] Generate enough MOVE_SESSION actions (>=25) and pairwise examples (>=200)
- [ ] Run **Improve Threading (Learn)** again
  - Expected: learned model only enabled if it beats baseline on holdout
- [ ] Run **Thread Atlas: Revert to Baseline**
  - Expected: deterministic baseline assignment restored

## Confidence Debug
- [ ] If any session shows “Multiple possible threads”
  - Expected: debug log includes top candidates + scores
