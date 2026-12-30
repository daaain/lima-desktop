# Accessibility

The audit for [#28](https://github.com/daaain/lima-desktop/issues/28), the starting point for its fixes: each one updates this page as it lands. How it was done: every page walked by keyboard in headless Chromium (the browser tests that keep its fixes run in WebKit, the app's own engine) against the fake backend (overview, Containers with a line opened, a VM page, Images, Volumes, Settings, the popover's three tabs), recording each Tab stop's role, name and focus ring, plus an aria snapshot per page; a read of every component for pointer-only behaviour, ARIA use and `svelte-ignore a11y_*`; and the contrast of every chart and bar mark from the two palettes in `+layout.svelte`, light and dark. Not yet done: VoiceOver in the app's own WKWebView (checklist at the end). Run against the code as of #30; #31–#37 changed little UI apart from the log view.

## Already good

- A focus ring on every stop on every page, light and dark; nothing resets `outline`.
- No unnamed or off-screen stops. Range buttons, sort heads, folds and Settings' groups are labelled and state their state (`aria-pressed`, `aria-expanded`).
- Container, image and volume lines open with Enter and Space; focus stays.
- The full-window log is a native modal dialog: focus starts in its search, stays inside, Escape closes it.
- Reduced motion honoured by `motion.ts` everywhere it's used.
- The capacity bars' `aria-label` lists every VM's block.

## Findings, by theme

### 1. Rows are buttons with buttons inside (major, maybe blocker under VoiceOver)

**Fixed:** a line is no longer a button. Its left side (the name, and the image or what it is under it) is a real `<button aria-expanded aria-controls>`, wide and tall to click; the whole line still opens its detail for a pointer, and its actions sit beside the button, not in it.

`ContainerLine.svelte:34` and `ItemLine.svelte:40` are `role=button` divs that hold Stop/Restart/Remove buttons, bars and charts. A button's children are presentational, so the line's name is all of its text run together (300+ characters, ending "Stop Restart"), the bars' card text is lost inside it, and VoiceOver may not reach the inner buttons as buttons. **Fixed:** each action is named for what it acts on after its own word ("Stop harbor"), and a line has `aria-controls` while its detail is open.

This bears on the chart question: if a row opens into its detail, the opener should be a real `<button aria-expanded aria-controls>` (the name, as `ProjectHead` does), and the row a plain container around it.

### 2. Focus lost to `<body>` (major)

**Fixed** for each case below, by focus events alone, nothing watching the page: a button busy with what it was pressed for is `aria-disabled` and ignores presses, not disabled, so it keeps the focus; Stop and Start (and a container's Restart and Remove) are one button each whose word follows the state, so nothing is swapped from under the focus; Settings saves choices one after another instead of disabling every control while one is saved; a VM's buttons drawn afresh in the overview's other list take the focus over (`handOver.ts`); Containers' lines and the overview's running VMs keep their order while the keyboard is in them (`heldOrder.ts`: where the focus is, is looked at every poll and as it moves, as WebKit says nothing when a control is taken out with it; not on its way from one control in the list to another, when for an instant it's nowhere), as a keyed list moves a line by taking it out, focus and all; `opener.ts` gives the focus back to the line that opened what was closed; and Files puts it on what each step opened. An image's, volume's or container's line that goes with the focus on it (its Remove has removed it, or a filter no longer lets it through) hands it to the next line, else the one before, else its VM's fold button, and one that only moves keeps it (`keepPlace.ts`).

- Pressing a control that disables itself while it works: VM and container Stop/Start (`VmActions`, `ContainerActions`), every Settings control (`disabled={saving}`), Images/Volumes Refresh and Measure.
- Closing something: a container's detail ✕ (`ContainerDetail.svelte:66`), an image's layers ✕ (`ImageLayers.svelte:58`), the full-window log (`LogView.svelte:83-103`, its opener was unmounted).
- Every step in Files (`Files.svelte:76-122`): after a folder opens, Tab jumps past the new list.

### 3. Hover-only readouts (the issue's own list), confirmed

| What | Where | Keyboard | Screen reader |
| --- | --- | --- | --- |
| Column card of charts above a bar | `Sketch.svelte:70`, `MemoryShare.svelte:53`; 15 on the overview, 46 on Containers | no Tab stops, on purpose: their figures are in words and in the detail or page behind them | **fixed:** the label gives the range in figures ("CPU, the last hour: 0.42 on average, 2.1 at its highest, of 4 cores"), without what's said beside it; the card is still for the pointer only |
| uPlot cursor and legend | `Chart.svelte`; VM page, container detail | **fixed:** one Tab stop, stepped through with the arrow keys, Page Up and Down, Home and End, the legend and the page's other charts following | **fixed:** a slider whose value is the moment stepped to; a summary before it. Still open: the legend's click-to-hide series is pointer-only |
| Capacity block → VM named above | `Capacity.svelte` | **fixed**: each bar is one Tab stop, ← and → move from block to block, Home and End go to the ends, and the line above reads out as for the pointer | **fixed**: a listbox named for the totals, an option per VM (it was one image with them all in its label) |
| Popover row ↔ band highlight | `menubar/+page.svelte` | **fixed**: the chart is one Tab stop, ↓ and ↑ go down and up the legend's rows, each with its band | **fixed**: a listbox, an option per band with its figure now; the rows are still readable text |
| Every `title` and rich card | `Tooltip.svelte` | **fixed** for what takes the focus: shown under what Tab or an arrow key comes to, until Escape or the focus moves on | mostly via `aria-description` |

### 4. Tooltip text that's lost or out of reach

- **Fixed:** an element with both `aria-label` and `title` loses the title for screen readers once hovered: `textOf` moves it to `data-tip` and only copies it to `aria-description` when there's no label (`Tooltip.svelte:23`, now in `titles.ts`). Hit: the log search's syntax help and icon buttons (`LogView.svelte:113-140`), `UpdateNotice.svelte:27`, the range picker's explanation (`Masthead.svelte:46`).
- **Fixed:** disabled buttons said why only in `title`, and a disabled button can't take focus. They are `aria-disabled` and ignore presses now, each still a Tab stop, its reason (`whyNot.ts` for a VM's) its tooltip and its description from the start (`use:textTip`). Resize's three figures stay `disabled`, as the note under them says why. It was: "Stop it first" (`VmActions`), "Stop the VM to resize it" (`Sizing.svelte:122`), "In use — remove its containers first" (20× on Images), prune buttons.
- **Fixed:** a `title` whose text changed or went once its tooltip had shown (an image's "Used by …") left the old one behind, for its description and in its tooltip: `titles.ts` hears it change now.
- Hover-only text on things that can't take focus. A Tab stop each would be dozens a page, for little; instead what's worth knowing is where the keyboard already goes. **Fixed**, in the detail a line opens, which says only what the line can't, as a screen reader would read out the rest twice: a container's full name, where a volume is and when it was created, when an image was built, what uses it where that's several containers, what removing it frees where that's more than the line's "frees all of it", and the whole of a long build step once its layer is open. When a container started, to the minute, is in its detail's inspect tab; the line and the detail say how long ago. In plain text elsewhere: status dots' names and states (the lines they stand for), Pressure and what a VM costs this computer (a VM's page). **Left:** the popover's asides and Activity Monitor's figure there, how long the history keeps its readings (in the masthead), a log line's date and stream, a build step's or a file's exact date.
- WCAG 1.4.13: dismissable (Escape; in the log's full window it puts the focus's tooltip away before it closes the window) and persistent pass; _hoverable_ fails (the tip has `pointer-events: none` and follows the pointer), which matters under a magnifier for a 21rem card.

### 5. Widgets that don't behave as their role says

- **Fixed:** container detail's Metrics/Logs/Inspect showed the selected one by a class only; the popover's tablist had no arrow keys or roving tabindex, no `aria-controls`, and its panel wasn't labelled by its tab. Both are tablists now (`tabKeys.ts`).
- **Fixed:** the VM page's OOM table rows were `<tr onclick>` with no keyboard route; the container's name is a button now.
- **Fixed:** scroll boxes without `tabindex` can't be scrolled by keyboard in WebKit: the log, inspect output and Files' viewer are named regions in the Tab order now.
- **Fixed**, all minor: "Show 3 config steps" had no expanded state; no skip link past 12 masthead stops; sticky heads covered a focused row on Shift+Tab (16 of 86 on Containers at 600 px; `scroll-padding` keeps it clear of them now); Escape didn't close a container's detail (it closes any line's now, from inside it or its line, after what else it means: a tooltip, the log's full window, a field's own); VM `<article>`s unnamed.
- Minor: single-choice groups use `aria-pressed` (radio would fit); SortHead's `aria-pressed` reverses rather than releases; searches labelled only by placeholder (**fixed**).
- **Fixed:** `svelte-ignore a11y_no_noninteractive_element_interactions` in the popover (7×) hid exactly this issue's problem. None is left: the chart is a control, and the legend's rows have no handlers of their own. The rest are justified.

### 6. Non-text contrast (WCAG 1.4.11, 3:1), where nothing else carries it

**Fixed**, where telling two marks apart was the only way to know something; **left** where words beside it say it, as making every mark 3:1 would make the charts heavy.

| Mark | Light | Dark |  |
| --- | --- | --- | --- |
| Popover legend swatches vs page: the only key from row to band by eye (also 1.4.1) | 1.2–2.0 | 1.4–2.0 | **fixed:** each shade is at least 3:1 (a browser test holds them to it); what's free has an outline |
| Popover: adjacent VM shades; wired vs everything else; last VM vs hatch | 1.2–1.8; 1.14; 1.16 | 1.3–1.7; 1.19; 1.15 | **fixed:** dark and pale by turns, so at least 1.7 from one to the next, with a line of the page between them, which each is 3:1 against: six shades 3:1 from each other don't fit between black and white. The hatches are 3:1 on their ground, and one is crossed |
| uPlot series told apart by hue alone (VM page) | 1.1–1.3 | 1.1 | **fixed:** solid, dashed and dotted, in the legend too |
| uPlot min–max band vs page (min/max shown nowhere else) | 1.3 | 1.4 | **fixed** in words: the legend says the highest each average is of. The band is a little stronger; its lowest is still only drawn |
| Bar hot `.others` vs hot `.inside` | 2.65 | 2.89 | **fixed:** a notch in the page's colour between them |
| Sketch ground (the range's peak) vs page | 1.12 | 1.17 | left: the peak is in its card and its label |
| Bar track (the scale) vs page; notches on empty track | 1.24 | 1.39 | left: the figure and its scale are above it |
| Bar `.behind` (peak) and `.quiet` fill vs track | 1.65 | 2.25 | left: in the bar's card and label |
| MemoryShare VM area vs page; hot container vs VM area | 2.04; 2.96 | 3.13 ✓; 2.81 | left: in its card |
| Capacity block vs track/gaps; stopped VM's fill vs block | 1.34; 1.24 | 1.63; 1.39 | left: the line above names each block and its figures, by pointer and keyboard |

Passing: every line, fill and dashed full-scale line against its ground; text throughout.

## Proposed order of work

1. **Small, independent fixes** (**done**, but for the focus cases still open under 2): the `aria-description` bug; focus kept or returned (disabled-while-working → `aria-disabled` or keep focus; close → back to the opener; Files steps); detail tabs' selected state; popover tabs' arrow keys; OOM rows reachable; scroll boxes focusable; searches labelled; action buttons name their target.
2. **Rows as disclosures** (**done**): the line's opener a real button, actions outside it. On a VM's page, where the line under a container's name is what it's doing now (pids and traffic, new each sample), the button is named by the name alone and described by that, so its name doesn't change under a screen reader. Unblocks the chart decision below.
3. **Tooltips for the keyboard** (**done**): anchored to the element, Escape to dismiss; disabled reasons said where a keyboard reaches them. After Tab and the arrow keys rather than on every `:focus-visible`, which a text field matches when clicked too, and which would open one wherever the app itself puts the focus. A line's opener says what's cut short in it, and nothing where it can all be read, as a tooltip under every line would tire; what's worth knowing of the rest is in the detail a line opens (4, above).
4. **Charts** (**done**, but for hiding a series from the legend, which would add a Tab stop per line of every chart): the full charts, on a VM's page and in a container's detail, are stepped through by keyboard; the small ones above the bars (46 on Containers alone) are no Tab stops anywhere, a project's heading included, and say their range in their label instead: its average, its highest and its scale, less what's in words beside them. A full chart is a `role="slider"`, not a focusable picture with a polite live region: a screen reader says a slider's new value at each key without a queue of announcements building up as a key is held, passes it the arrow keys rather than keeping them for itself, and says that it can be moved. Its `aria-valuetext` is the moment, each line's value and a kill or stall marked there; only a key, the focus arriving or another range landing changes it, never a poll (but to take back "No readings"), and a moment stepped to stays put in time as new data comes in. The up and down arrows, which a slider may take, are left to scroll the page. Before it, and as its description, a sentence a line: latest, average, and highest with when (no time where it reads the same as the average: there's nothing to go and see); then the allocation and what's marked. Facts only: "rising" would be a judgement, often of noise.
5. **Hover-linked highlights** (**done**): capacity blocks and popover rows ↔ bands get a focus equivalent, one Tab stop for each bar and one for the popover's chart (`arrowStop.svelte.ts`). A listbox rather than a slider, as VMs are separate things with names, not points on a scale. The place is kept by the VM's name as the order changes, and what a screen reader is given at the focus is held as it was on arriving, so nothing is read out at each poll; an arrow key reads the figures afresh. No tooltip for it: the line above the bar, or the row that lights, says as much. Not tried in VoiceOver yet.
6. **Contrast** (**done**): the marks nothing else spoke for, light and dark; the others are listed above with what does.
7. **Keyboard browser tests** with each step, beside the pointer ones in `e2e-ui/ui.test.mjs`.

## VoiceOver checklist (on the Mac, in the app itself)

First turn on System Settings → Keyboard → Keyboard navigation: in WKWebView, Tab skips buttons and links without it. Try each with it off too, and note what Tab still reaches.

1. **Containers:** VO+Right through a line. Is it one long button? Can you reach Stop/Restart as buttons on their own? What does it say for the memory bar (is the card read)?
2. Open a line with VO+Space. Is "expanded" announced? Close it with ✕: where does VoiceOver land?
3. **Overview:** a VM's Memory chart. Is the label read? Anything about the columns? The capacity bar: is every VM read?
4. Hover-only text: on the Pressure line and a status dot, does VoiceOver read the `aria-description` (WebKit's support for it is the question)? Then hover the log search with the mouse and ask again: is its help gone?
5. Press Stop on a VM: is "Stopping…" announced, and where's the VO cursor after?
6. **VM page:** the uPlot charts. Is the legend read as a table? Is there anything for the chart itself?
7. **Images:** a Remove that can't be used. Does Tab stop on it, is it said to be dimmed, and is the reason ("In use…") read?
8. **Popover** (from the menu bar): tabs announced as tabs, "1 of 3"? Are the rows read with their figures? The chart?
9. **Settings:** toggle a checkbox. Does focus stay?
10. **Log view:** Full window, then Escape. Where are you?
