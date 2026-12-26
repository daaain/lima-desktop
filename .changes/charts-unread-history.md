---
section: Fixed
bump: patch
---

- **A time range that can't be read no longer shows another range's charts under its name.** On a VM's page and in a container's detail, the page says "The history couldn't be read." in their place, and tries again every 10 seconds until it can. Charts already on screen stay when only a refresh of them fails, and the page says they may be behind until one works.
