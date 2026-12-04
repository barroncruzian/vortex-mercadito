// Preferencias visuales y de privacidad. Se guardan solo en este navegador (localStorage).
const KEY = 'vortex_prefs';
const DEFAULTS = { hideCode: false, accent: null, bg: 'default' };

export const ACCENTS = [
  { id: 'azul', name: 'Azul', color: '#4169E1' },
  { id: 'verde', name: 'Verde', color: '#2EA043' },
  { id: 'morado', name: 'Morado', color: '#8B5CF6' },
  { id: 'naranja', name: 'Naranja', color: '#F08C2E' },
  { id: 'rojo', name: 'Rojo', color: '#E5484D' },
  { id: 'turquesa', name: 'Turquesa', color: '#14B8A6' },
];

export const BACKGROUNDS = {
  default: { name: 'Oscuro (predeterminado)', vars: null },
  grafito: { name: 'Grafito', vars: { bg: '#141414', 'bg-panel': '#1B1B1B', 'bg-input': '#242424', 'bg-card': '#202020', border: '#333333', 'bg-note': '#24262D', 'bg-hover': '#2B2B2B', 'bg-workspace': '#1E1E22' } },
  negro: { name: 'Negro', vars: { bg: '#000000', 'bg-panel': '#0B0B0D', 'bg-input': '#151518', 'bg-card': '#101013', border: '#26262B', 'bg-note': '#12141C', 'bg-hover': '#1A1A1F', 'bg-workspace': '#0E0F14' } },
  noche: { name: 'Azul noche', vars: { bg: '#0A1020', 'bg-panel': '#0F1830', 'bg-input': '#162241', 'bg-card': '#121C38', border: '#22305A', 'bg-note': '#16264A', 'bg-hover': '#1B2A52', 'bg-workspace': '#13203F' } },
};

export function loadPrefs() {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; }
  catch { return { ...DEFAULTS }; }
}
export function savePrefs(p) { try { localStorage.setItem(KEY, JSON.stringify(p)); } catch {} }

const clamp = n => Math.max(0, Math.min(255, Math.round(n)));
const toRgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const toHex = ([r, g, b]) => '#' + [r, g, b].map(v => clamp(v).toString(16).padStart(2, '0')).join('').toUpperCase();
const mix = (hex, target, amt) => toHex(toRgb(hex).map((v, i) => v + (target[i] - v) * amt));
const lighten = (hex, amt) => mix(hex, [255, 255, 255], amt);
const darken = (hex, amt) => mix(hex, [0, 0, 0], amt);
const isHex = v => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);

export function applyTheme(prefs = loadPrefs()) {
  const st = document.documentElement.style;
  const names = ['accent', 'accent-2', 'accent-3', 'accent-hover', 'accent-active', 'bg', 'bg-panel', 'bg-input', 'bg-card', 'border', 'bg-note', 'bg-hover', 'bg-workspace'];
  names.forEach(n => st.removeProperty('--' + n));
  if (isHex(prefs.accent)) {
    const c = prefs.accent;
    st.setProperty('--accent', c);
    st.setProperty('--accent-2', lighten(c, 0.28));
    st.setProperty('--accent-3', lighten(c, 0.48));
    st.setProperty('--accent-hover', lighten(c, 0.14));
    st.setProperty('--accent-active', darken(c, 0.2));
  }
  const bg = BACKGROUNDS[prefs.bg]?.vars;
  if (bg) Object.entries(bg).forEach(([k, v]) => st.setProperty('--' + k, v));
}
