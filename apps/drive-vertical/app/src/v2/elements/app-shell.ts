import { LitElement, css, html } from 'lit';
import type { HTMLAttributes } from 'react';
import { ShellModel } from './shell-model';

class AppShell extends LitElement {
  static override properties = { labels: { attribute: false } };
  declare labels: { menu: string };
  private model = new ShellModel();
  constructor() {
    super();
    this.labels = { menu: 'Menu' };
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
      wa-button {
        display: inline-block;
      }
      nav {
        display: none;
        padding: var(--wa-space-s);
      }
      nav.open {
        display: block;
      }
    }
  `;
  override render() {
    return html`<header>
        <slot name="brand"></slot>
        <wa-button
          size="small"
          aria-controls="nav"
          aria-expanded=${this.model.expanded}
          @click=${() => {
            this.model.toggle();
            this.requestUpdate();
          }}
          >${this.labels.menu}</wa-button
        >
        <slot name="account"></slot>
      </header>
      <nav
        id="nav"
        class=${this.model.expanded ? 'open' : ''}
        @click=${() => {
          this.model.collapse();
          this.requestUpdate();
        }}
      >
        <slot name="navigation"></slot>
      </nav>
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
