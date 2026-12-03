// Evaluated by CDP in a renderer. Keep it independent of the Node launcher.
function placeWindow(expected) {
  if (typeof require !== "function") return null;
  const remote = require("@electron/remote");
  const normalize = (path) => path.toLowerCase().replaceAll("\\", "/");
  if (remote.process.pid !== expected.pid ||
      normalize(remote.app.getPath("userData")) !== normalize(expected.profile)) return null;

  const window = remote.getCurrentWindow();
  if (window.isMaximized()) window.unmaximize();
  window.setBounds({ x: -20000, y: -20000, width: 1280, height: 800 });

  // Electron or the window manager can clamp the requested coordinates.
  const bounds = window.getBounds();
  const offscreen = remote.screen.getAllDisplays().every(({ bounds: screen }) =>
    bounds.x + bounds.width <= screen.x || screen.x + screen.width <= bounds.x ||
    bounds.y + bounds.height <= screen.y || screen.y + screen.height <= bounds.y);
  return offscreen && !window.isMinimized() && !window.isMaximized() ? bounds : null;
}

// Pass the identity recorded when spawning the isolated Desktop. A null result
// in the renderer means the caller must retry before starting its measurements.
export function windowsWindowPlacement({ pid, profile }, env = process.env) {
  if (env.OBSIDIAN_ORACLE_SHOW_WINDOW === "1") return null;
  return `(${placeWindow})(${JSON.stringify({ pid, profile })})`;
}
