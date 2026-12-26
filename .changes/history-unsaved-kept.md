---
section: Fixed
bump: patch
---

- **History recorded while your disk is full isn't lost.** What couldn't be saved is kept in memory and saved once there's room, for as long as the app is open (up to a limit: hours of a few containers' readings). It used to be forgotten at the first save that failed, leaving a gap in every chart.
- **Charts can be read when nothing can be saved.** They needed to save the latest readings first, so on a full disk, or with the history locked by another program, they failed to load though all of it was there.
