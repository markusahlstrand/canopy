import { LitElement, css, html } from 'lit';
import type { HTMLAttributes } from 'react';
import { ShellModel } from './shell-model';

class AppShell extends LitElement {
  static override properties = { labels: { attribute: false } };
  declare labels: { menu: string };
  private model = new ShellModel();
  constructor() {
    super();
    this.labels = { menu: 'More' };
    this.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.model.expanded) {
        this.model.collapse();
        this.requestUpdate();
        this.shadowRoot?.querySelector('wa-button')?.focus();
      }
    });
  }
  static override styles = css`
    :host {
      display: grid;
      grid-template-columns: 15rem minmax(0, 1fr);
      grid-template-rows: auto 1fr;
      min-height: 100dvh;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: var(--wa-space-m) var(--wa-space-xl);
      grid-column: 1/-1;
      border-bottom: 1px solid var(--wa-color-surface-border);
      background: var(--wa-color-surface-default);
    }
    nav {
      padding: var(--wa-space-xl) var(--wa-space-m);
      background: var(--wa-color-surface-default);
      border-right: 1px solid var(--wa-color-surface-border);
    }
    wa-button {
      display: none;
    }
    main {
      min-width: 0;
    }
    @media (max-width: 48rem) {
      :host {
        display: block;
      }
      header {
        padding: var(--wa-space-s) var(--wa-space-m);
      }
      main {
        padding-bottom: calc(5rem + env(safe-area-inset-bottom));
      }
      nav {
        position: fixed;
        inset: auto 0 0;
        z-index: 10;
        padding: var(--wa-space-xs) var(--wa-space-xs) calc(var(--wa-space-xs) + env(safe-area-inset-bottom));
        border-top: 1px solid var(--wa-color-surface-border);
        display: flex;
        align-items: stretch;
      }
      wa-button {
        display: flex;
        flex: 1;
      }
      wa-button::part(base) {
        width: 100%;
        height: 100%;
        padding: 0;
      }
      wa-button::part(label) {
        display: grid;
        justify-items: center;
        gap: var(--wa-space-2xs);
        font-size: var(--wa-font-size-xs);
      }
      .extra {
        display: none;
      }
      nav.open .extra {
        display: block;
        position: absolute;
        bottom: 100%;
        right: var(--wa-space-s);
        padding: var(--wa-space-s);
        background: var(--wa-color-surface-default);
        border: 1px solid var(--wa-color-surface-border);
        border-radius: var(--wa-border-radius-m);
        box-shadow: var(--wa-shadow-m);
      }
    }
  `;
  private collapse() {
    this.model.collapse();
    this.requestUpdate();
  }
  override render() {
    return html`<header>
        <slot name="brand"></slot>
        <slot name="account"></slot>
      </header>
      <nav class=${this.model.expanded ? 'open' : ''}>
        <slot name="navigation" @click=${this.collapse}></slot>
        <wa-button
          appearance="plain"
          aria-controls="extra"
          aria-expanded=${this.model.expanded}
          @click=${() => {
            this.model.toggle();
            this.requestUpdate();
          }}
        >
          <slot name="more-icon"></slot>${this.labels.menu}
        </wa-button>
        <div class="extra" id="extra" @click=${this.collapse}><slot name="extra"></slot></div>
      </nav>
      <main @click=${this.collapse}><slot></slot></main>`;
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
