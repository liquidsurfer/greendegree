// @ts-check
import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';
import sitemap from '@astrojs/sitemap';

// https://astro.build/config
export default defineConfig({
  site: 'https://greendegree.org',
  integrations: [
    // The shop pages are currently hidden: renamed to _shop* so they are not
    // built, and old /shop links redirect via public/_redirects. The sitemap
    // filter is kept for when the shop reopens.
    sitemap({ filter: (page) => !new URL(page).pathname.startsWith('/shop') }),
  ],
  // Astro 7 changed the default to 'jsx', which deletes the newlines between
  // inline elements instead of collapsing them to a space. The homepage hero
  // sentence (.hp-diagram-sentence / .hp-mob-sentence-text) is written one word
  // per line and relies on those newlines rendering as spaces.
  compressHTML: true,
  devToolbar: { enabled: false },
  vite: {
    plugins: [tailwindcss()],
  },
});
