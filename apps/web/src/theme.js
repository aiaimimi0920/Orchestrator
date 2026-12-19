// Synchronous head script: set the preset before either the shell or controls paint.
const themeKey = 'orch_console_theme';
function applyTheme(value) {
  document.documentElement.dataset.neuroMode = value === 'light' ? 'light' : 'dark';
}
function restoreTheme() {
  let value;
  try { value = localStorage.getItem(themeKey); } catch { /* Storage may be blocked. */ }
  applyTheme(value);
}
function chooseTheme(value) {
  applyTheme(value);
  try { localStorage.setItem(themeKey, document.documentElement.dataset.neuroMode); } catch {
    // Keep the user's selection for this page when persistence is unavailable.
  }
}
function bindThemePicker() {
  const mode=document.getElementById('theme-mode');
  mode.value=document.documentElement.dataset.neuroMode;
  mode.addEventListener('change',()=>chooseTheme(mode.value));
}
restoreTheme();
