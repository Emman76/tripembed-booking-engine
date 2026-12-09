# Embed the booking engine

The agency website can load a general booking widget, a tour-specific widget, a floating concierge, or a standalone booking link. Add the exact website origin to `ALLOWED_EMBED_ORIGINS`. Use the engine HTTPS origin for all snippets.

```html
<div id="travel-booking"></div>
<script src="https://book.example.com/widget.js" data-container="travel-booking" defer></script>

<div id="private-tour"></div>
<script src="https://book.example.com/widget.js" data-container="private-tour"
        data-tour-id="T001" data-theme="dark" defer></script>

<script src="https://book.example.com/concierge.js" data-position="bottom-right" defer></script>
```

Use unique container IDs for multiple booking widgets on a page. The loaders send only an opaque preference-session token, resize events and handoff requests across the iframe boundary.

```html
<iframe src="https://book.example.com/embed/booking?tour_id=T001"
        title="Book your tour" style="border:0;width:100%;height:850px" loading="lazy"></iframe>
<a href="https://book.example.com/book?tour_id=T001">Open booking page</a>
```

- **WordPress** supports the snippet in a Custom HTML block when the site allows scripts. A booking link works in a Button block.
- **Wix** can use a hosted booking link or an HTML embed. Some site embeds add another iframe origin. Verify the actual published origins before enabling them.
- **Webflow** can use the snippet in an Embed element or use a button link. Verify the published site as well as the staging domain.
- **Plain HTML** can use the snippets directly. A site-level CSP must permit the engine in `script-src` for loaders and `frame-src` for iframes.

For a local cross-origin demo, serve `docs/embed-demo.html` from a different local port and add that page's full origin to `ALLOWED_EMBED_ORIGINS` before starting the engine. The demo assumes port 3050 for the engine.
