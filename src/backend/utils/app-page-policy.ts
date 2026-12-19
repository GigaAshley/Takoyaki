/**
 * The browser-level backstop for the app's main page: pictures, video, sound
 * and fonts load only from the app itself or from data the page already
 * holds (data:, blob:). Formatted text already turns outside pictures into
 * placeholders; this makes any place that forgets fail safe instead of
 * handing an outside site whatever a tricked agent packed into an address.
 *
 * Only these kinds are restricted — scripts, styles, frames and connections
 * are untouched. Kept identical to the header in docker/nginx*.conf
 * (`location /`), which covers /index.html served straight from disk.
 */
export const APP_PAGE_CSP =
  "img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data: blob:";

/**
 * Outside links stay real links until confirmed; stop the browser looking up
 * their sites ahead of a click, which would already reach whoever runs them.
 */
export const APP_PAGE_DNS_PREFETCH = "off";
