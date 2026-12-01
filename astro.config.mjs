// @ts-check
import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';
import sitemap from '@astrojs/sitemap';

// https://astro.build/config
export default defineConfig({
  site: 'https://greendegree.org',
  integrations: [
    sitemap({
      filter: (page) => {
        const path = new URL(page).pathname;
        if (path.startsWith('/admin')) return false;
        if (path.startsWith('/shop/view')) return false;
        if (path.startsWith('/shop/order')) return false;
        return true;
      },
    }),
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
