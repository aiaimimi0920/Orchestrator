// Synchronous head script: set the preset and rail state before paint.
const themeKey = 'orch_console_theme';
const railKey = 'orch_rail_collapsed';
function syncThemeControls(mode) {
  const input = document.getElementById('theme-mode');
  if (input) input.value = mode;
  document.querySelectorAll?.('input[name="theme-mode-radio"]').forEach(el => {
    el.checked = el.value === mode;
  });
  const meta = document.querySelector?.('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', mode === 'light' ? '#eef2f6' : '#0b0e14');
  const toggle = document.getElementById('topbar-theme-btn');
  if (toggle?.setAttribute) {
    const label = mode === 'light' ? '切换到深色外观' : '切换到浅色外观';
    toggle.setAttribute('aria-label', label);
    toggle.setAttribute('title', label);
  }
}
function applyTheme(value) {
  const mode = value === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.neuroMode = mode;
  syncThemeControls(mode);
}
function restoreTheme() {
  let value, rail;
  try {
    value = localStorage.getItem(themeKey);
    rail = localStorage.getItem(railKey);
  } catch { /* Storage may be blocked. */ }
  applyTheme(value);
  if (rail === '1') document.documentElement.dataset.rail = 'collapsed';
}
function chooseTheme(value) {
  applyTheme(value);
  try { localStorage.setItem(themeKey, document.documentElement.dataset.neuroMode); } catch {
    // Keep the user's selection for this page when persistence is unavailable.
  }
}
function toggleRailCollapsed() {
  const collapsed = document.documentElement.dataset.rail !== 'collapsed';
  if (collapsed) document.documentElement.dataset.rail = 'collapsed';
  else delete document.documentElement.dataset.rail;
  try { localStorage.setItem(railKey, collapsed ? '1' : '0'); } catch { /* ignore */ }
  syncRailToggle();
}
function syncRailToggle() {
  const btn = document.querySelector?.('[data-action="toggle-rail"]');
  if (!btn) return;
  const collapsed = document.documentElement.dataset.rail === 'collapsed';
  const label = collapsed ? '展开侧栏' : '收起侧栏';
  btn.setAttribute('aria-expanded', String(!collapsed));
  btn.setAttribute('aria-label', label);
  btn.setAttribute('title', label);
}
function bindThemePicker() {
  const mode = document.getElementById('theme-mode');
  const current = document.documentElement.dataset.neuroMode === 'light' ? 'light' : 'dark';
  if (mode) {
    mode.value = current;
    mode.addEventListener('change', () => chooseTheme(mode.value));
  }
  document.querySelectorAll?.('input[name="theme-mode-radio"]').forEach(el => {
    el.checked = el.value === current;
    el.addEventListener('change', () => { if (el.checked) chooseTheme(el.value); });
  });
  syncThemeControls(current);
  syncRailToggle();
}
restoreTheme();
