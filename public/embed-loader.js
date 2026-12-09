(() => {
  'use strict';
  const script = document.currentScript;
  if (!script) return;
  const origin = new URL(script.src).origin;
  const chat = new URL(script.src).pathname.endsWith('/concierge.js');
  const bridge = window.TravelBookingEmbed ??= { frames: [], sessions: new Map() };
  const link = new URL(chat ? '/embed/concierge' : '/embed/booking', origin);
  if (script.dataset.tourId) link.searchParams.set('tour_id', script.dataset.tourId);
  if (script.dataset.theme === 'dark') link.searchParams.set('theme', 'dark');
  const frame = document.createElement('iframe');
  frame.src = link.href;
  frame.title = chat ? 'Travel concierge' : 'Book a tour';
  frame.style.cssText = 'border:0;width:100%;height:720px;';
  frame.referrerPolicy = 'strict-origin-when-cross-origin';
  const fallback = document.createElement('a');
  fallback.href = new URL(chat ? '/concierge' : '/book', origin);
  if (script.dataset.tourId) fallback.href += '?tour_id=' + encodeURIComponent(script.dataset.tourId);
  fallback.textContent = chat ? 'Open travel concierge' : 'Open booking page';
  const container = chat ? document.createElement('div')
    : document.getElementById(script.dataset.container || 'travel-booking');
  if (!container) return;
  if (chat) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.textContent = 'Travel concierge';
    toggle.setAttribute('aria-expanded', 'false');
    container.style.cssText = 'position:fixed;bottom:1rem;max-width:calc(100vw - 2rem);z-index:1000;text-align:right;';
    container.style[script.dataset.position === 'bottom-left' ? 'left' : 'right'] = '1rem';
    const panel = document.createElement('div');
    panel.style.cssText = 'width:min(26rem,calc(100vw - 2rem));background:#fff;border:1px solid #c8d3cb;border-radius:1rem;overflow:hidden;';
    panel.hidden = true;
    panel.append(frame, fallback);
    toggle.addEventListener('click', () => {
      panel.hidden = !panel.hidden;
      toggle.setAttribute('aria-expanded', String(!panel.hidden));
    });
    container.append(panel, toggle);
    document.body.append(container);
  } else {
    container.append(frame, fallback);
  }
  function show() {
    if (chat && frame.parentElement.hidden) container.querySelector('button').click();
    frame.scrollIntoView({ block: 'nearest' });
    frame.focus();
  }
  bridge.frames.push({ frame, origin, chat, show });
  window.addEventListener('message', event => {
    if (event.origin !== origin || event.source !== frame.contentWindow) return;
    const message = event.data;
    if (!message || message.namespace !== 'travel-booking') return;
    if (message.type === 'resize' && Number.isFinite(message.height)) {
      frame.style.height = Math.min(chat ? 580 : 1250, Math.max(180, Math.ceil(message.height))) + 'px';
    } else if (message.type === 'session' && /^[A-Za-z0-9_-]{32}$/.test(message.id)) {
      const current = bridge.sessions.get(origin);
      if (!current || message.replaces === current) bridge.sessions.set(origin, message.id);
      const id = bridge.sessions.get(origin);
      bridge.frames.filter(item => item.origin === origin).forEach(item =>
        item.frame.contentWindow.postMessage({ namespace: 'travel-booking', type: 'session', id }, origin));
    } else if (message.type === 'open') {
      bridge.frames.find(item => item.origin === origin && item.chat !== chat)?.show();
      bridge.frames.filter(item => item.origin === origin && item.chat !== chat).forEach(item =>
        item.frame.contentWindow.postMessage({ namespace: 'travel-booking', type: 'refresh' }, origin));
    }
  });
})();
