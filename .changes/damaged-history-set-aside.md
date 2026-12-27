---
section: Fixed
bump: patch
---

- **A damaged history no longer stops anything being recorded.** The app renames the file (to `metrics-damaged-2026-12-27.db`, say, in the same folder), starts a new one, and says so in a line under the masthead. The old one is never deleted, should you want to try to recover it.
