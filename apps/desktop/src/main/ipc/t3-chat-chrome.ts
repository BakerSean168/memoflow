// The pinned T3 sidebar keeps its search and actions mounted even in a narrow sheet.
export const chatCss = `
  [data-app-sidebar] div:has(> [data-slot="sidebar-trigger"]) + div,
  [data-app-sidebar] [data-slot="sidebar-footer"] [data-slot="sidebar-menu-item"]:has(> button[data-size="icon"]) {
    display: none !important;
  }
  [data-app-sidebar] div:has(> div > [data-slot="sidebar-trigger"]) {
    position: absolute;
    z-index: 2;
    height: var(--workspace-topbar-height);
    padding: 0;
  }
  [data-app-sidebar] [data-slot="sidebar-group"]:has(input[type="search"]) {
    padding-left: calc(var(--workspace-controls-left) + var(--workspace-titlebar-control-size) + 2px);
    padding-block: 0;
    display: grid;
    align-items: center;
    grid-template-columns: minmax(0, 1fr);
    height: var(--workspace-topbar-height);
  }
  [data-mf-new-thread] { display: none !important; }
  [data-slot="sidebar-wrapper"]:has([data-sidebar-control] [aria-pressed="false"]) {
    --workspace-titlebar-content-left: calc(var(--workspace-controls-left) + 2 * var(--workspace-titlebar-control-size) + var(--workspace-titlebar-control-gap)) !important;
  }
  [data-sidebar-control]:has([aria-pressed="false"]) [data-mf-new-thread] {
    display: inline-flex !important;
    pointer-events: auto;
    width: var(--workspace-titlebar-control-size);
    height: var(--workspace-titlebar-control-size);
  }
`;

// The real button is inert off canvas. Forward clicks to its React handler so
// project scope, keyboard modifiers and disabled states follow the upstream UI.
export const installChatControls = `
  const action = '[data-app-sidebar] [data-slot="sidebar-group"]:has(input[type="search"]) button[data-slot="sidebar-menu-button"]';
  let source, controls;
  function syncControls() {
    if (!controls?.isConnected) controls = document.querySelector('[data-sidebar-control]');
    if (!source?.isConnected) source = document.querySelector(action);
    if (!controls || !source) return;
    let button = controls.querySelector('[data-mf-new-thread]');
    if (!button) {
      button = source.cloneNode(true);
      button.removeAttribute('id');
      button.setAttribute('data-mf-new-thread', '');
      button.addEventListener('click', event => {
        const current = document.querySelector(action);
        if (current && !current.disabled) current.dispatchEvent(new MouseEvent('click', {
          bubbles: true, cancelable: true, shiftKey: event.shiftKey
        }));
      });
      controls.append(button);
    }
    if (button.disabled !== source.disabled) button.disabled = source.disabled;
    const label = source.getAttribute('aria-label');
    if (label && button.title !== label) {
      button.title = label;
      button.setAttribute('aria-label', label);
    }
  }
  syncControls();
  new MutationObserver(syncControls).observe(document.body, {
    childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'aria-label']
  });
`;
