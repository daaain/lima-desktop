---
section: Fixed
bump: patch
---

- **What appears while the history can't be saved is recorded too.** A container or VM first seen while the disk was full had no readings kept until there was room, and with another program holding the history locked, neither had those already known. All of it is now kept in memory and saved once it can be.
