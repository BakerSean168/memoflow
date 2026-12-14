// Two sets of fine lines converge and separate like the strands in the MemoFlow mark.
const ink = document.querySelector('.confluence .ink');
const gold = document.querySelector('.confluence .gold');
for (let index = 1; index <= 32; index++) {
  const t = index / 32;
  for (const group of [ink, gold]) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    const d =
      group === ink
        ? `M0 ${354 - 124 * t} C128 ${354 - 24 * t} ${160 - 50 * t} ${48 + 104 * t} ${273 - 32 * t} ${77 + 162 * t} S${395 + 30 * t} ${456 + 130 * t} ${519 - 100 * t} ${394 - 65 * t} S602 ${205 - 116 * t} 700 ${185 + 40 * t}`
        : `M0 ${180 + 120 * t} C152 ${170 + 38 * t} ${177 + 62 * t} ${475 - 145 * t} ${295 + 25 * t} ${431 - 168 * t} S${420 + 40 * t} ${60 - 75 * t} ${540 - 41 * t} ${117 + 86 * t} S612 ${321 + 125 * t} 700 ${342 - 78 * t}`;
    path.setAttribute('d', d);
    path.setAttribute('stroke-opacity', 0.36 + 0.34 * t);
    group.append(path);
  }
}

const root = document.documentElement;
const themeToggle = document.getElementById('theme-toggle');
const systemTheme = matchMedia('(prefers-color-scheme: dark)');
function updateTheme() {
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : systemTheme.matches;
  themeToggle.setAttribute('aria-pressed', String(dark));
  for (const figure of document.querySelectorAll('#product figure')) {
    const source = figure.querySelector('source');
    source.media = dark ? 'all' : 'not all';
    const url = dark ? source.srcset : figure.querySelector('img').getAttribute('src');
    for (const link of figure.querySelectorAll('a')) link.href = url;
  }
}
themeToggle.hidden = false;
themeToggle.addEventListener('click', () => {
  const theme = themeToggle.getAttribute('aria-pressed') === 'true' ? 'light' : 'dark';
  root.dataset.theme = theme;
  try {
    localStorage.setItem('memoflow-showcase-theme', theme);
  } catch {
    /* Keep the choice for this page if storage is unavailable. */
  }
  updateTheme();
});
systemTheme.addEventListener('change', updateTheme);
updateTheme();

// Without JavaScript the navigation remains a list of anchors to five visible figures.
const views = document.querySelector('.views');
const tabs = [...views.querySelectorAll('a')];
const panels = tabs.map((tab) => document.getElementById(tab.hash.slice(1)));
function select(index) {
  tabs.forEach((tab, i) => {
    const selected = i === index;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    panels[i].hidden = !selected;
  });
}
views.setAttribute('role', 'tablist');
tabs.forEach((tab, index) => {
  tab.setAttribute('role', 'tab');
  tab.setAttribute('aria-controls', panels[index].id);
  panels[index].setAttribute('role', 'tabpanel');
  panels[index].setAttribute('aria-labelledby', tab.id);
  tab.addEventListener('click', (event) => {
    event.preventDefault();
    select(index);
  });
  tab.addEventListener('keydown', (event) => {
    const next = {
      ArrowRight: (index + 1) % tabs.length,
      ArrowLeft: (index + tabs.length - 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
      ' ': index,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    select(next);
    tabs[next].focus();
  });
});
function selectFromHash() {
  const index = tabs.findIndex(
    (tab) => tab.hash === location.hash || '#' + tab.id === location.hash,
  );
  if (index !== -1) select(index);
}
select(0);
selectFromHash();
window.addEventListener('hashchange', selectFromHash);
