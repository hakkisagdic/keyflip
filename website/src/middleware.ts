import { defineMiddleware } from 'astro:middleware';

// The site is served under a base path (astro.config.mjs). Astro adds it to its own assets but not to links written
// in the pages, so every root-relative link in the built HTML gets it here.
const base = import.meta.env.BASE_URL.replace(/\/$/, '');
const ROOT_LINK = new RegExp(`(\\s(?:href|src)=")(?=/(?!/))(?!${base}(?:[/"#?]))`, 'g');

export const onRequest = defineMiddleware(async (_context, next) => {
  const response = await next();
  if (!base || !(response.headers.get('content-type') || '').includes('text/html')) return response;
  const html = await response.text();
  return new Response(html.replace(ROOT_LINK, `$1${base}`), { status: response.status, headers: response.headers });
});
