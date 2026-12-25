---
section: Fixed
bump: patch
---

- **Escape closes a container's detail, an image's layers or a volume's files.** From anywhere inside it, or from its line; the focus goes back to the line. In a search field, Escape still only clears the search.
- **Removing something keeps the keyboard's place.** Once an image, a volume or a container has gone, the focus is on the next line, not back at the top of the page. A line that moves as its list re-sorts keeps the focus too.
- **Tab can skip the masthead.** The first Tab on a page shows "Skip to main content", which goes straight past the navigation and the time ranges.
- **Shift+Tab no longer hides the line it comes to.** On Containers, Images and Volumes it could stop under the VM's heading pinned at the top of the window.
- **Screen readers hear more.** Each VM on the overview is named, and an image's "Show config steps" says whether they're shown.
