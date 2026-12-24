<script lang="ts">
  // The tooltip, drawn once for the whole app. The browser's own `title` tooltip takes a second or
  // more to appear; this one shows after a short rest (tips.ts). Any element's `title` becomes its
  // text: on first pointing at it the attribute moves to `data-tip`, so the browser's never shows,
  // and to `aria-description`, so a screen reader still has it, as it had the `title` (an element's
  // description where something else names it), unless it only says the label again. A `title` set
  // again later (the text changed) is taken over the same way next time. One whose text comes and
  // goes (why a button can't be used) is given with `use:textTip` (textTip.ts), not a `title`: one
  // taken over here isn't taken back as the `title` goes.
  // An element given a card (richTip.svelte.ts) shows it in place of its text.
  // It shows for the keyboard too: under what Tab or an arrow key moved the focus to, until Escape
  // or the focus moves on. Not for focus a click or the app itself put somewhere: nobody asked.
  import { OWN_TIP, tooltip } from './tipState.svelte';
  import { placeTip } from './tips';
  import { richOf } from './richTip.svelte';
  import Bar from './Bar.svelte';
  import TipRows from './TipRows.svelte';

  function source(el: Element | null): HTMLElement | SVGElement | null {
    const found = el?.closest(`[${OWN_TIP}], [title], [data-tip]`) as HTMLElement | SVGElement | null;
    return found?.hasAttribute(OWN_TIP) ? null : found;
  }

  /** What names an element: the text of the elements its `aria-labelledby` lists, as a screen reader
   * says it (each run of spaces and line breaks one space), else its `aria-label`. */
  function labelOf(el: Element): string | null {
    const ids = el.getAttribute('aria-labelledby');
    if (ids == null) return el.getAttribute('aria-label');
    const text = ids.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
    return text.replace(/\s+/g, ' ').trim();
  }

  function textOf(el: HTMLElement | SVGElement): string {
    const title = el.getAttribute('title');
    if (title != null) {
      el.removeAttribute('title');
      el.dataset.tip = title;
      if (title !== labelOf(el)) el.setAttribute('aria-description', title);
    }
    return el.dataset.tip ?? '';
  }

  function move(e: PointerEvent) {
    const target = e.target as Element | null;
    // It says what it says itself, with the card for what's under the pointer where it has one
    // (a chart's column); what the pointer was over before (a bar's card) is left behind.
    if (target?.closest(`[${OWN_TIP}]`)) return;
    const el = source(target);
    tooltip.point(el, el ? textOf(el) : null, e.clientX, e.clientY);
  }

  const MOVES = new Set(['Tab', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);
  // Whether a key that moves the focus is down, and hasn't moved it yet: the app may move it on from
  // there itself later (handOver.ts).
  let moving = false;

  const isCut = (el: Element) => el.scrollWidth > el.clientWidth;
  /** Whether it only repeats what can be read in full on what it's for, as a name's does. */
  const repeats = (el: Element, text: string) => !isCut(el) && el.textContent?.replace(/\s+/g, ' ').trim() === text;

  // What the focus is on says its tooltip; with none, whole what's cut short in it (a line's name).
  function show(target: Element) {
    const own = source(target);
    const el = own ?? target;
    const text = own
      ? textOf(own)
      : [...target.querySelectorAll<HTMLElement>('[title], [data-tip]')].filter(isCut).map(textOf).join('\n');
    if (!text || repeats(el, text)) return tooltip.blur();
    const r = el.getBoundingClientRect();
    tooltip.focus(el, text, { x: r.left, y: r.bottom, above: r.top });
  }

  // Before anything on the page hears it, as Escape is the tooltip's while the focus has one open:
  // the log's full window would close with it.
  function key(e: KeyboardEvent) {
    moving = MOVES.has(e.key);
    const target = e.target as Element;
    // A button that can't be used goes on saying why as it's pressed.
    if ((e.key === 'Enter' || e.key === ' ') && target.matches('button[aria-disabled="true"]')) return show(target);
    if (e.key === 'Escape' && tooltip.shown && tooltip.focused) {
      e.preventDefault();
      e.stopPropagation();
    }
    tooltip.hide();
  }

  // The focus's tooltip goes where its element does, says what it says now, and goes with it: an
  // element taken away with the focus says nothing in WebKit.
  function follow() {
    const el = tooltip.focused;
    if (!el) return;
    const at = document.activeElement;
    if (at && at !== document.body && el.contains(at)) show(at);
    else tooltip.blur();
  }
  const byFocus = $derived(tooltip.shown?.above != null);
  $effect(() => {
    if (!byFocus) return;
    const t = setInterval(follow, 250);
    return () => clearInterval(t);
  });

  // The card of what it's for, read reactively, so an open one follows its reading as it changes.
  const card = $derived(tooltip.shown ? (richOf(tooltip.shown.target as Element) ?? null) : null);

  // Drawn in the top layer, or the log's full window (a modal dialog) would cover it.
  const onTop = (el: HTMLElement) => el.showPopover?.();

  let width = $state(0);
  let height = $state(0);
  const place = $derived(
    tooltip.shown && placeTip(tooltip.shown, { width, height }, { width: window.innerWidth, height: window.innerHeight }),
  );
</script>

<svelte:document
  onpointermove={move}
  onpointerout={(e) => { if (!e.relatedTarget && !tooltip.focused) tooltip.hide(); }}
  onpointerdown={() => { moving = false; tooltip.hide(); }}
  onkeydowncapture={key}
  onkeyup={() => (moving = false)}
  onfocusin={(e) => { if (moving) show(e.target as Element); moving = false; }}
  onfocusout={() => tooltip.blur()} />
<!-- Any box's scroll moves what the focus is on; the page's own takes the pointer's off what it was over. -->
<svelte:window onscrollcapture={(e) => { if (tooltip.focused) follow(); else if (e.target === document) tooltip.hide(); }}
  onblur={() => { moving = false; tooltip.hide(); }} />

{#if tooltip.shown && place && card}
  <div class="tip card num" role="tooltip" popover="manual" use:onTop bind:offsetWidth={width} bind:offsetHeight={height}
    style:left={`${place.left}px`} style:top={`${place.top}px`}>
    <div class="head"><span class="title">{card.title}</span>{#if card.figure}<span class="figure">{card.figure}</span>{/if}</div>
    {#if card.bar}<Bar {...card.bar} />{/if}
    <TipRows rows={card.rows} />
    {#if card.foot}<p class="foot">{card.foot}</p>{/if}
  </div>
{:else if tooltip.shown && place}
  <div class="tip num" role="tooltip" popover="manual" use:onTop bind:offsetWidth={width} bind:offsetHeight={height}
    style:left={`${place.left}px`} style:top={`${place.top}px`}>{tooltip.shown.text}</div>
{/if}

<style>
  .tip {
    position: fixed; z-index: 100; pointer-events: none; max-width: 24rem; white-space: pre-line;
    inset: auto; margin: 0; border: 0; overflow: visible; /* a popover's own, undone */
    width: max-content; /* its own, not what's left of the page beside it: where it goes depends on it */
    background: var(--fg); color: var(--bg); font-size: 0.75rem; line-height: 1.4; padding: 0.35rem 0.55rem; border-radius: 4px;
  }
  /* A card: on the page's own ground (its bar and swatches drawn as on the page), set off by a
     border and a shadow, its parts in rows. */
  .card {
    display: grid; gap: 0.5rem; width: 21rem; max-width: calc(100vw - 16px); white-space: normal;
    background: var(--bg); color: var(--fg); border: 1px solid color-mix(in srgb, var(--soft) 60%, var(--bg)); border-radius: 6px;
    box-shadow: 0 6px 20px rgb(0 0 0 / 0.16); padding: 0.65rem 0.75rem 0.6rem; font-size: 0.78rem; line-height: 1.35;
    --bar-height: 7px;
  }
  .head { display: flex; justify-content: space-between; align-items: baseline; gap: 0.8rem; flex-wrap: wrap; }
  .title { font-family: var(--serif); font-size: 1rem; font-weight: 600; }
  .figure { color: var(--muted); white-space: nowrap; }
  .foot { margin: 0; color: var(--muted); border-top: 1px solid var(--border); padding-top: 0.4rem; }
</style>
