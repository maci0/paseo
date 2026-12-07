export function preloadTerminalPane() {
  void import("@/components/terminal-pane").catch(() => {
    // The panel retries the import on first render.
  });
}
