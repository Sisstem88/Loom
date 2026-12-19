// Receives rendered artifact HTML from the parent Loom window and writes it
// inside a sandbox="allow-scripts allow-modals" frame (no allow-same-origin).
window.addEventListener('message', (event) => {
  if (event.source !== window.parent) return;
  if (!event.data || event.data.type !== 'loom:render-artifact') return;
  const html = typeof event.data.html === 'string' ? event.data.html : '';
  document.open();
  document.write(html);
  document.close();
});
