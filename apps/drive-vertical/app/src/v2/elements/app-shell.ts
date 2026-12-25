import { LitElement, css, html } from 'lit';
import type { HTMLAttributes } from 'react';
import { ShellModel } from './shell-model';

/** When a shell last went from the page with its drawer open. */
let leftOpen = -Infinity;

/**
 * Canopy's frame: a top bar over the page, and the sidebar (brand, New, sections, spaces, footer).
 * From 941px the sidebar is beside both. At 940px and below it is a drawer that the top bar opens,
 * and the daily sections are tabs at the bottom of the screen.
 *
 * Slots: `brand`, `new`, `navigation`, `spaces` and `footer` in the sidebar; `topbar` (the compact
 * brand, for the narrow one), `heading`, `search` and `topbar-end` in the top bar; `tabs` and `add` at
 * the bottom of a narrow screen; and the page as the default slot. A click on a link or on an element marked
 * `data-closes-menu` inside the drawer closes it. Escape and the veil close it too. While
 * the drawer is open the top bar and the page are inert, so focus stays in the drawer. When
 * it closes, focus returns to the menu button unless the selection moved it elsewhere.
 */
class AppShell extends LitElement {
  static override properties = { labels: { attribute: false }, covered: { type: Boolean }, collapsed: { type: Boolean, reflect: true } };
  /** From 941px the sidebar is a narrow rail of icons. Below that the drawer is used as ever, whatever this says. */
  declare collapsed: boolean;
  /** Something covers the page (a document panel on a narrow screen): the shell's own controls are out of reach too. */
  declare covered: boolean;
  declare labels: { menu: string; close: string; sections: string };
  private model = new ShellModel();
  private wide = matchMedia('(min-width: 941px)');
  private onWide = () => {
    if (this.wide.matches) this.close(false);
  };
  // On the document, so Escape still works when focus has left the drawer for the page body.
  private onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && this.model.expanded) this.close(true);
  };
  // Going somewhere by other means than the drawer, such as a search result, closes it too. Drawn at
  // once, because the page is inert until then and whoever navigated may be about to focus it.
  private onRoute = () => {
    this.close(false);
    this.performUpdate();
  };
  constructor() {
    super();
    this.covered = false;
    this.collapsed = false;
    this.labels = { menu: 'Open navigation', close: 'Close navigation', sections: 'Sections' };
  }
  static override styles = css`
    :host {
      display: grid;
      grid-template-columns: var(--canopy-sidebar, 15rem) minmax(0, 1fr);
      grid-template-rows: auto 1fr;
      min-height: 100dvh;
      /* The tint and hairline continue below the sticky sidebar on long pages. */
      background: linear-gradient(
        90deg,
        var(--wa-color-surface-lowered) calc(var(--canopy-sidebar, 15rem) - 1px),
        var(--wa-color-surface-border) 0 var(--canopy-sidebar, 15rem),
        transparent 0
      );
    }
    aside {
      grid-row: 1 / span 2;
      position: sticky;
      top: 0;
      height: 100dvh;
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      overflow: auto;
      padding: 0 15px;
      background: var(--wa-color-surface-lowered);
      border-right: 1px solid var(--wa-color-surface-border);
    }
    .head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      min-height: var(--canopy-top, 4rem);
      box-sizing: border-box;
      margin-bottom: 10px;
      padding: var(--canopy-safe-top, 0px) 10px 0;
    }
    nav {
      display: grid;
      gap: 3px;
    }
    .spacer {
      flex: 1;
      min-height: 24px;
    }
    .footer {
      padding-bottom: calc(16px + var(--canopy-safe-bottom, 0px));
    }
    main {
      min-width: 0;
    }
    .frame {
      display: contents;
    }
    /* The heading has what the rest leaves: a path needs the room. Search stands with the buttons at the end. */
    .topbar {
      grid-column: 2;
      position: sticky;
      top: 0;
      z-index: 9;
      display: grid;
      grid-template-columns: minmax(0, 1fr) clamp(10rem, 22vw, 19rem) max-content;
      align-items: center;
      gap: 14px;
      box-sizing: border-box;
      height: var(--canopy-top, 4rem);
      padding: var(--canopy-safe-top, 0px) 16px 0 28px;
      background: var(--wa-color-surface-default);
      border-bottom: 1px solid var(--wa-color-surface-border);
    }
    .end {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 14px;
    }
    main {
      grid-column: 2;
    }
    .menu,
    slot[name='topbar'],
    .tabs,
    .veil,
    .close {
      display: none;
    }
    button {
      display: inline-grid;
      place-items: center;
      width: var(--canopy-touch, 2.25rem);
      height: var(--canopy-touch, 2.25rem);
      padding: 0;
      border: 0;
      border-radius: var(--wa-border-radius-m);
      background: none;
      color: var(--wa-color-text-quiet);
      cursor: pointer;
    }
    button:hover {
      background: var(--wa-color-neutral-fill-normal);
      color: var(--wa-color-text-normal);
    }
    button:focus-visible,
    aside:focus-visible {
      outline: 2px solid var(--wa-color-focus);
      outline-offset: 2px;
    }
    svg {
      width: 20px;
      height: 20px;
    }
    @media (max-width: 1110px) {
      aside {
        padding: 0 10px;
      }
    }
    @media (min-width: 941px) {
      :host([collapsed]) {
        --canopy-sidebar: 4.25rem;
      }
      :host([collapsed]) aside {
        padding: 0 10px;
      }
      :host([collapsed]) .head {
        justify-content: center;
        padding: var(--canopy-safe-top, 0px) 0 0;
      }
    }
    @media (min-width: 941px) and (max-width: 1240px) {
      .topbar {
        grid-template-columns: minmax(0, 1fr) minmax(9rem, 14rem) max-content;
        padding-left: 4%;
      }
    }
    @media (max-width: 940px) {
      :host {
        display: block;
        padding: 0 var(--canopy-safe-right, 0px) 0 var(--canopy-safe-left, 0px);
      }
      .topbar {
        grid-template-columns: var(--canopy-touch, 2.25rem) 1fr auto;
        gap: 8px;
        padding: var(--canopy-safe-top, 0px) 4% 0;
      }
      .menu {
        display: inline-grid;
      }
      slot[name='topbar'] {
        display: contents;
      }
      slot[name='heading'],
      slot[name='search'] {
        display: none;
      }
      .end {
        gap: 2px;
      }
      .tabs {
        display: block;
        position: fixed;
        inset: auto 0 0;
        z-index: 9;
        box-sizing: border-box;
        height: var(--canopy-bottom, 4rem);
        padding: 0 var(--canopy-safe-right, 0px) var(--canopy-safe-bottom, 0px) var(--canopy-safe-left, 0px);
        background: var(--wa-color-surface-default);
        border-top: 1px solid var(--wa-color-surface-border);
      }
      .open ~ .tabs,
      .open ~ slot[name='add'] {
        visibility: hidden;
      }
      aside {
        position: fixed;
        inset: 0 auto 0 0;
        z-index: 11;
        width: min(calc(280px + var(--canopy-safe-left, 0px)), 86vw);
        padding-left: calc(10px + var(--canopy-safe-left, 0px));
        transform: translateX(-101%);
        visibility: hidden;
        transition:
          transform 0.2s,
          visibility 0s 0.2s;
      }
      .open aside {
        transform: none;
        visibility: visible;
        transition: transform 0.2s;
        box-shadow: var(--wa-shadow-l);
      }
      .open .veil {
        display: block;
        position: fixed;
        inset: 0;
        z-index: 10;
        background: var(--canopy-veil, #112c2550);
      }
      .close {
        display: inline-grid;
      }
      .head {
        margin-bottom: 4px;
        padding: var(--canopy-safe-top, 0px) 4px 0 10px;
      }
    }
    @media (prefers-reduced-motion: reduce) {
      aside,
      .open aside {
        transition: none;
      }
    }
  `;
  override connectedCallback() {
    super.connectedCallback();
    // The frame shown while Canopy opens gives way to the real one: a drawer opened in it stays open.
    if (performance.now() - leftOpen < 100) this.model.toggle();
    leftOpen = -Infinity;
    this.wide.addEventListener('change', this.onWide);
    document.addEventListener('keydown', this.onKey);
    window.addEventListener('canopy-route', this.onRoute);
  }
  override disconnectedCallback() {
    super.disconnectedCallback();
    if (this.model.expanded) leftOpen = performance.now();
    this.wide.removeEventListener('change', this.onWide);
    document.removeEventListener('keydown', this.onKey);
    window.removeEventListener('canopy-route', this.onRoute);
  }
  private open() {
    this.model.toggle();
    this.requestUpdate();
    void this.updateComplete.then(() => this.renderRoot.querySelector<HTMLElement>('aside')?.focus());
  }
  private close(restoreFocus: boolean) {
    if (!this.model.expanded) return;
    this.model.collapse();
    this.requestUpdate();
    if (!restoreFocus) return;
    // Wait until the menu button is no longer inert. A selection that moved focus on purpose,
    // such as opening a panel, keeps it.
    void this.updateComplete.then(() => {
      if (this.focusIsLost()) this.renderRoot.querySelector<HTMLElement>('.menu')?.focus();
    });
  }
  private focusIsLost() {
    const active = document.activeElement;
    if (!active || active === document.body) return true;
    if (active === this) return !!this.shadowRoot?.activeElement?.closest('aside');
    let child: Element | null = active;
    while (child && child.parentElement !== this) child = child.parentElement;
    return ['brand', 'new', 'navigation', 'spaces', 'footer'].includes(child?.slot ?? '');
  }
  private onAsideClick(e: Event) {
    const closes = e
      .composedPath()
      .some((n) => n instanceof Element && (n.localName === 'a' || n.hasAttribute('data-closes-menu')));
    if (closes) this.close(true);
  }
  override render() {
    const open = this.model.expanded;
    const icon = (d: string) =>
      html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d=${d} /></svg>`;
    return html`<div class=${open ? 'frame open' : 'frame'}>
        <div class="veil" @click=${() => this.close(true)}></div>
        <aside id="sidebar" tabindex="-1" ?inert=${this.covered} @click=${this.onAsideClick}>
          <div class="head">
            <slot name="brand"></slot>
            <button type="button" class="close" aria-label=${this.labels.close} @click=${() => this.close(true)}>
              ${icon('M6 6l12 12M18 6L6 18')}
            </button>
          </div>
          <slot name="new"></slot>
          <nav aria-label=${this.labels.sections}><slot name="navigation"></slot></nav>
          <slot name="spaces"></slot>
          <div class="spacer"></div>
          <div class="footer"><slot name="footer"></slot></div>
        </aside>
        <header class="topbar" ?inert=${open || this.covered}>
          <button type="button" class="menu" aria-label=${this.labels.menu} aria-expanded=${open} aria-controls="sidebar" @click=${this.open}>
            ${icon('M4 7h16M4 12h16M4 17h16')}
          </button>
          <slot name="topbar"></slot>
          <slot name="heading"></slot>
          <slot name="search"></slot>
          <div class="end"><slot name="topbar-end"></slot></div>
        </header>
      </div>
      <main ?inert=${open}><slot></slot></main>
      <div class="tabs" ?inert=${this.covered}><slot name="tabs"></slot></div>
      <slot name="add"></slot>`;
  }
}
customElements.define('canopy-app-shell', AppShell);
declare module 'react' {
  namespace JSX {
    interface IntrinsicElements {
      'canopy-app-shell': HTMLAttributes<AppShell> & { labels?: AppShell['labels']; collapsed?: boolean };
    }
  }
}
