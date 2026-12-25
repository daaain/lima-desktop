---
section: Fixed
bump: patch
---

- **A click on a VM, a container, an image or a volume isn't lost when the list changes under it.** In a list ordered by what each uses now, a new measurement could move the line, link or button away while the mouse button was down, or it was still gliding to its new place, and nothing happened. On Images and Volumes, a line that came or went above it did the same. The list now holds still for the length of a click.
