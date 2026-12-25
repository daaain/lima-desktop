---
section: Fixed
bump: patch
---

- **Sizes are right after removing something while they're being measured.** Images and Volumes measure a VM again after a removal in it, but not if its first measurement was still under way, and a slow measurement from before the removal could replace the newer one.
