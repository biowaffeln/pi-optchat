// Light or dark, shared by the board and the memory browser (which inlines it). The page follows the system scheme until the
// toggle picks the other one; picking the system's own scheme again clears the choice, so it follows the system once more.
(() => {
  const KEY = 'optchat-theme', root = document.documentElement, system = matchMedia('(prefers-color-scheme: dark)');
  const stored = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
  const store = value => { try { if (value) localStorage.setItem(KEY, value); else localStorage.removeItem(KEY); } catch { /* private window */ } };
  const apply = () => {
    const chosen = stored(), scheme = chosen === 'light' || chosen === 'dark' ? chosen : system.matches ? 'dark' : 'light';
    if (chosen === 'light' || chosen === 'dark') root.dataset.theme = chosen; else delete root.dataset.theme;
    root.dataset.scheme = scheme;
    for (const b of document.querySelectorAll('.theme-toggle')) b.setAttribute('aria-label', scheme === 'dark' ? 'Switch to light' : 'Switch to dark');
  };
  // Every colour changes at once on a switch; without pausing transitions (shell.css .theme-swap) they smear it. A class, not an
  // injected <style>, since the board's CSP allows no inline styles.
  const swap = () => {
    root.classList.add('theme-swap');
    const next = root.dataset.scheme === 'dark' ? 'light' : 'dark';
    store(next === (system.matches ? 'dark' : 'light') ? null : next);
    apply();
    void document.body.offsetHeight;
    requestAnimationFrame(() => root.classList.remove('theme-swap'));
  };
  apply();
  system.addEventListener('change', apply);
  addEventListener('storage', event => { if (event.key === KEY) apply(); });
  document.addEventListener('click', event => { if (event.target.closest?.('.theme-toggle')) swap(); });
  document.addEventListener('DOMContentLoaded', apply);
})();
