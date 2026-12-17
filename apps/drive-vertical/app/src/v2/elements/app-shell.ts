import { LitElement, css, html } from 'lit';
import type { HTMLAttributes } from 'react';
import { ShellModel } from './shell-model';

/**
 * Canopy's frame. From 941px a fixed sidebar (brand, scope switch, sections, footer) sits
 * beside the page. At 940px and below a top bar opens the same sidebar as a drawer.
 *
 * Slots: `brand` and `topbar` (the compact brand in the top bar), `scope`, `navigation`,
 * `footer`, and the page as the default slot. A click on a link or on an element marked
 * `data-closes-menu` inside the drawer closes it. Escape and the veil close it too, and
 * focus returns to the menu button.
 */
class AppShell extends LitElement {
  static override properties = { labels: { attribute: false } };
  declare labels: { menu: string; close: string; sections: string };
  private model = new ShellModel();
  constructor() {
    super();
    this.labels = { menu: 'Open navigation', close: 'Close navigation', sections: 'Sections' };
    this.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.model.expanded) this.close(true);
    });
  }
  static override styles = css`
    :host {
      display: grid;
      grid-template-columns: var(--canopy-sidebar, 15rem) minmax(0, 1fr);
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
      padding: 26px 10px 14px;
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
      padding-bottom: 16px;
    }
    main {
      min-width: 0;
    }
    .frame {
      display: contents;
    }
    .topbar,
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
    @media (min-width: 941px) and (max-height: 780px) {
      .head {
        padding-top: 18px;
      }
    }
    @media (max-width: 940px) {
      :host {
        display: block;
      }
      .topbar {
        position: sticky;
        top: 0;
        z-index: 9;
        display: grid;
        grid-template-columns: var(--canopy-touch, 2.25rem) 1fr var(--canopy-touch, 2.25rem);
        align-items: center;
        gap: 8px;
        padding: 7px 4%;
        background: var(--wa-color-surface-default);
        border-bottom: 1px solid var(--wa-color-surface-border);
      }
      .topbar ::slotted(*) {
        justify-self: center;
      }
      aside {
        position: fixed;
        inset: 0 auto 0 0;
        z-index: 11;
        width: min(280px, 86vw);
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
        padding: 16px 4px 12px 10px;
      }
    }
    @media (prefers-reduced-motion: reduce) {
      aside,
      .open aside {
        transition: none;
      }
    }
  `;
  private open() {
    this.model.toggle();
    this.requestUpdate();
    void this.updateComplete.then(() => this.renderRoot.querySelector<HTMLElement>('aside')?.focus());
  }
  private close(restoreFocus: boolean) {
    if (!this.model.expanded) return;
    this.model.collapse();
    this.requestUpdate();
    if (restoreFocus) this.renderRoot.querySelector<HTMLElement>('.topbar button')?.focus();
  }
  private onAsideClick(e: Event) {
    const closes = e
      .composedPath()
      .some((n) => n instanceof Element && (n.localName === 'a' || n.hasAttribute('data-closes-menu')));
    if (closes) this.close(false);
  }
  override render() {
    const open = this.model.expanded;
    const icon = (d: string) =>
      html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d=${d} /></svg>`;
    return html`<div class=${open ? 'frame open' : 'frame'}>
        <header class="topbar">
          <button type="button" aria-label=${this.labels.menu} aria-expanded=${open} aria-controls="sidebar" @click=${this.open}>
            ${icon('M4 7h16M4 12h16M4 17h16')}
          </button>
          <slot name="topbar"></slot>
        </header>
        <div class="veil" @click=${() => this.close(true)}></div>
        <aside id="sidebar" tabindex="-1" @click=${this.onAsideClick}>
          <div class="head">
            <slot name="brand"></slot>
            <button type="button" class="close" aria-label=${this.labels.close} @click=${() => this.close(true)}>
              ${icon('M6 6l12 12M18 6L6 18')}
            </button>
          </div>
          <slot name="scope"></slot>
          <nav aria-label=${this.labels.sections}><slot name="navigation"></slot></nav>
          <div class="spacer"></div>
          <div class="footer"><slot name="footer"></slot></div>
        </aside>
      </div>
      <main><slot></slot></main>`;
  }
}
customElements.define('canopy-app-shell', AppShell);
declare module 'react' {
  namespace JSX {
    interface IntrinsicElements {
      'canopy-app-shell': HTMLAttributes<AppShell> & { labels?: AppShell['labels'] };
    }
  }
}
