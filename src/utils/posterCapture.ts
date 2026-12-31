/**
 * D4.3 — Poster Capture Bridge for interactive HTML widgets.
 *
 * Host injects a small bridge `<script>` into the widget's `srcdoc` that listens
 * for `{ type: 'capture-poster', requestId, width, height }` messages and responds
 * with `{ type: 'capture-poster-result', requestId, pngBuffer }`.
 *
 * Capture priority inside the iframe:
 *  1. Main `<canvas>` → `canvas.toBlob('image/png')`
 *  2. Main `<svg>` → `XMLSerializer` → offscreen canvas → PNG
 *  3. DOM fallback → SVG `foreignObject` snapshot
 */

export interface PosterCaptureRequest {
  requestId: string;
  width: number;
  height: number;
}

export interface PosterCaptureResult {
  requestId: string;
  pngBytes: Uint8Array;
}

/** Bridge script injected into widget srcdoc — listens for capture commands. */
export const POSTER_BRIDGE_SCRIPT = `
<script>
(function() {
  var PENDING = {};
  window.addEventListener('message', function(event) {
    var msg = event.data;
    if (!msg || msg.type !== 'capture-poster') return;
    var requestId = msg.requestId;
    var width = msg.width || 300;
    var height = msg.height || 200;
    capturePoster(requestId, width, height);
  });

  function capturePoster(requestId, width, height) {
    // 1. Try main <canvas>
    var canvas = document.querySelector('canvas');
    if (canvas && canvas.toBlob) {
      canvas.toBlob(function(blob) {
        if (!blob) { fallbackCapture(requestId, width, height); return; }
        blob.arrayBuffer().then(function(buf) {
          parent.postMessage({ type: 'capture-poster-result', requestId: requestId, pngBuffer: new Uint8Array(buf) }, '*');
        });
      }, 'image/png');
      return;
    }
    // 2. Try main <svg>
    var svg = document.querySelector('svg');
    if (svg) {
      var serializer = new XMLSerializer();
      var svgStr = serializer.serializeToString(svg);
      var img = new Image();
      img.onload = function() {
        var off = document.createElement('canvas');
        off.width = width; off.height = height;
        var ctx = off.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        off.toBlob(function(blob) {
          if (!blob) { fallbackCapture(requestId, width, height); return; }
          blob.arrayBuffer().then(function(buf) {
            parent.postMessage({ type: 'capture-poster-result', requestId: requestId, pngBuffer: new Uint8Array(buf) }, '*');
          });
        }, 'image/png');
      };
      img.src = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svgStr)));
      return;
    }
    // 3. DOM fallback: foreignObject snapshot
    fallbackCapture(requestId, width, height);
  }

  function fallbackCapture(requestId, width, height) {
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '">' +
      '<foreignObject width="100%" height="100%">' +
      '<div xmlns="http://www.w3.org/1999/xhtml">' + document.body.innerHTML + '</div>' +
      '</foreignObject></svg>';
    var img = new Image();
    img.onload = function() {
      var off = document.createElement('canvas');
      off.width = width; off.height = height;
      var ctx = off.getContext('2d');
      ctx.drawImage(img, 0, 0);
      off.toBlob(function(blob) {
        if (!blob) return;
        blob.arrayBuffer().then(function(buf) {
          parent.postMessage({ type: 'capture-poster-result', requestId: requestId, pngBuffer: new Uint8Array(buf) }, '*');
        });
      }, 'image/png');
    };
    img.src = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svg)));
  }
})();
</script>
`;

/** Injects the bridge script into an HTML document string. */
export function injectPosterBridge(html: string): string {
  const bodyIdx = html.toLowerCase().lastIndexOf('</body>');
  if (bodyIdx >= 0) {
    return html.slice(0, bodyIdx) + POSTER_BRIDGE_SCRIPT + html.slice(bodyIdx);
  }
  return html + POSTER_BRIDGE_SCRIPT;
}

/** Host-side: sends a capture request to an iframe and resolves with the PNG bytes. */
export function requestPosterCapture(
  iframeWindow: Window,
  width: number,
  height: number,
  timeoutMs = 5000,
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const requestId = `poster-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const timer = setTimeout(() => {
      window.removeEventListener('message', handler);
      reject(new Error(`Poster capture timed out (${timeoutMs}ms)`));
    }, timeoutMs);

    function handler(event: MessageEvent) {
      const msg = event.data;
      if (!msg || msg.type !== 'capture-poster-result' || msg.requestId !== requestId) return;
      clearTimeout(timer);
      window.removeEventListener('message', handler);
      resolve(new Uint8Array(msg.pngBuffer));
    }

    window.addEventListener('message', handler);
    iframeWindow.postMessage({ type: 'capture-poster', requestId, width, height }, '*');
  });
}
