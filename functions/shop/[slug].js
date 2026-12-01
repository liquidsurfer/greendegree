import { publicBySlug } from '../../lib/shop-store.js';

const RESERVED = new Set(['view', 'order']);

/** Serve the shared product shell for /shop/:slug and set the title from D1. */
export async function onRequest(context) {
  const slug = context.params.slug;
  if (RESERVED.has(slug)) return context.next();

  const url = new URL(context.request.url);
  url.pathname = '/shop/view/';
  const asset = await context.env.ASSETS.fetch(new Request(url.toString(), { headers: { Accept: 'text/html' } }));
  const loaded = await publicBySlug(context.env, slug).catch(() => ({ ok: false }));
  const product = loaded.ok ? loaded.product : null;
  if (!product) {
    const missing = new HTMLRewriter().on('title', {
      element(el) { el.setInnerContent('not found — green°'); },
    }).transform(asset);
    return new Response(missing.body, { status: 404, headers: missing.headers });
  }

  const title = `${product.title} — green°`;
  const description = (product.description || title).slice(0, 180);
  const pageUrl = new URL(context.request.url).toString();
  return new HTMLRewriter()
    .on('title', { element(el) { el.setInnerContent(title); } })
    .on('meta', {
      element(el) {
        const key = el.getAttribute('property') || el.getAttribute('name') || '';
        if (key === 'description' || key === 'og:description' || key === 'twitter:description') {
          el.setAttribute('content', description);
        }
        if (key === 'og:title' || key === 'twitter:title') el.setAttribute('content', title);
        if (key === 'og:url') el.setAttribute('content', pageUrl);
      },
    })
    .on('link', {
      element(el) {
        if (el.getAttribute('rel') === 'canonical') el.setAttribute('href', pageUrl);
      },
    })
    .transform(asset);
}
