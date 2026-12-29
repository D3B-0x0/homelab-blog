// @ts-check
import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';

// Shiki dual-theme token colors are Catppuccin-only and a few fail AA on
// some site palettes (latte comments, greens, blues). This transformer tags
// each token span with a class naming the *site* token it should use
// (tok-var-accent, tok-var-muted, ...); global.css colors those classes
// with palette variables audited for AA on --code-bg in all 12 combos.
const TOKEN_PAIR_VARS = {
  '#179299|#94e2d5': 'tok-var-strong',
  '#1e66f5|#89b4fa': 'tok-var-accent',
  '#1e66f5|#94e2d5': 'tok-var-accent',
  '#40a02b|#a6e3a1': 'tok-var-accent3',
  '#40a02b|#f5c2e7': 'tok-var-accent3',
  '#4c4f69|#89b4fa': 'tok-var-text',
  '#4c4f69|#9399b2': 'tok-var-muted',
  '#4c4f69|#cdd6f4': 'tok-var-text',
  '#4c4f69|#f38ba8': 'tok-var-accent2',
  '#7c7f93|#9399b2': 'tok-var-muted',
  '#ea76cb|#f5c2e7': 'tok-var-accent2',
  '#fe640b|#fab387': 'tok-var-accent3',
};

// Fallback for token colors not seen yet (future posts/languages),
// keyed by the light-theme hex alone.
const TOKEN_LIGHT_VARS = {
  '#179299': 'tok-var-strong',
  '#1e66f5': 'tok-var-accent',
  '#04a5e5': 'tok-var-accent',
  '#209fb5': 'tok-var-accent',
  '#40a02b': 'tok-var-accent3',
  '#7287fd': 'tok-var-accent2',
  '#8839ef': 'tok-var-accent2',
  '#d20f39': 'tok-var-accent2',
  '#dd7878': 'tok-var-accent3',
  '#dc8a78': 'tok-var-accent3',
  '#df8e1d': 'tok-var-accent3',
  '#fe640b': 'tok-var-accent3',
  '#ea76cb': 'tok-var-accent2',
  '#7c7f93': 'tok-var-muted',
  '#4c4f69': 'tok-var-text',
};

function paletteTokenTransformer() {
  const visit = (node) => {
    if (node.type === 'element' && node.tagName === 'span') {
      const style = typeof node.properties?.style === 'string' ? node.properties.style : '';
      const light = style.match(/--shiki-light:(#[0-9a-fA-F]{6})/i)?.[1].toLowerCase();
      const dark = style.match(/--shiki-dark:(#[0-9a-fA-F]{6})/i)?.[1].toLowerCase();
      const cls =
        (light && dark && TOKEN_PAIR_VARS[`${light}|${dark}`]) ||
        (light && TOKEN_LIGHT_VARS[light]);
      if (cls) {
        const existing = node.properties.className;
        node.properties.className = [
          ...(Array.isArray(existing) ? existing : existing ? [existing] : []),
          cls,
        ];
      }
    }
    for (const child of node.children ?? []) visit(child);
  };
  return {
    name: 'palette-token-vars',
    root(node) {
      visit(node);
    },
  };
}

export default defineConfig({
  site: 'https://blog.debsec.top',
  // No floating dev toolbar overlay in local previews.
  devToolbar: { enabled: false },
  integrations: [sitemap()],
  markdown: {
    // Dual Shiki themes: token colors come from CSS variables
    // (--shiki-light / --shiki-dark) instead of a fixed dark palette,
    // so global.css can flip code colors with our data-variant
    // attribute (all 6 site palettes x light/dark) instead of the OS.
    // The transformer above then re-homes each token onto a site token.
    syntaxHighlight: 'shiki',
    shikiConfig: {
      themes: {
        light: 'catppuccin-latte',
        dark: 'catppuccin-mocha',
      },
      defaultColor: false,
      transformers: [paletteTokenTransformer()],
    },
  },
});
