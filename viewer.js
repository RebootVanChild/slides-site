import {decodeToken, remainingMs, unlock, unseal} from './format.mjs';

const gate = document.getElementById('share-gate');
const invalid = '链接无效或已过期';
const retry = gate.querySelector('button');
retry.onclick = () => location.reload();
window.addEventListener('hashchange', () => location.reload());

function message(title = invalid, note = '请联系分享者获取新的演示链接', canRetry = false) {
  document.querySelector('main')?.remove();
  document.title = title;
  gate.querySelector('strong').textContent = title;
  gate.querySelector('p').textContent = note;
  retry.hidden = !canRetry;
  gate.dataset.state = 'notice';
  if (!gate.querySelector('ellipse')) drawMark();
}

// Match the opening sphere's 24 latitudes and 26-second orbit without loading the deck.
function drawMark() {
  const globe = gate.querySelector('svg g');
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const {sin, cos, PI, atan2, sqrt} = Math;
  const cone = .14, beta = .398;
  const rings = Array.from({length: 24}, (_, i) => {
    const height = 1 - (i + .5) / 12;
    const radius = 143 * sqrt(1 - height * height);
    const ring = document.createElementNS(globe.namespaceURI, 'ellipse');
    ring.setAttribute('rx', radius);
    globe.append(ring);
    return {ring, height, radius};
  });
  const start = performance.now();
  function paint(time) {
    if (!globe.isConnected) return;
    const phase = (time - start) * 2 * PI / 26000 - .6;
    const x = sin(cone) * cos(phase);
    const y = cos(cone) * cos(beta) - sin(cone) * sin(phase) * sin(beta);
    const z = cos(cone) * sin(beta) + sin(cone) * sin(phase) * cos(beta);
    const span = 143 * Math.hypot(x, y);
    globe.setAttribute('transform', 'rotate(' + (atan2(x, y) - .35) * 180 / PI + ')');
    for (const {ring, height, radius} of rings) {
      ring.setAttribute('cy', -height * span);
      ring.setAttribute('ry', radius * z);
    }
    if (!still.matches) requestAnimationFrame(paint);
  }
  paint(start);
}

async function download(name, options = {}) {
  const response = await fetch(name, {cache: 'no-store', ...options});
  if (!response.ok) throw new Error('无法读取放映文件');
  return response;
}

// Presentation policy for normal viewers, not server-side access control.
// The initial clock comes from this site's response, not the device's clock.
function trackExpiry(expiry, response) {
  const stop = () => {
    document.body.replaceChildren(gate);
    message();
    history.replaceState(null, '', location.pathname);
    location.reload();
  };
  const left = remainingMs(expiry, response.headers);
  if (left <= 0) return false;
  const until = performance.now() + left;
  function check() {
    const ms = until - performance.now();
    if (ms <= 0) stop();
    else setTimeout(check, Math.min(ms, 2147483647));
  }
  check();
  async function resume() {
    if (document.hidden) return;
    if (performance.now() >= until) return stop();
    try {
      const fresh = await download('deck.enc', {method: 'HEAD'});
      if (remainingMs(expiry, fresh.headers) <= 0) stop();
    } catch { /* The original countdown continues during a network outage. */ }
  }
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('pageshow', e => { if (e.persisted) resume(); });
  return true;
}

const blobUrl = (content, type) => URL.createObjectURL(new Blob([content], {type}));

function unpack(body) {
  const stream = new Blob([body]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).json();
}

function replayDocument(replay) {
  return replay.html
    .replace("default-src 'self'", "default-src 'none'; style-src blob:; script-src blob:")
    .replace('href="dashboard.css"', 'href="' + blobUrl(replay.css, 'text/css') + '"')
    .replace('src="replay.js"', 'src="' + blobUrl(replay.js, 'text/javascript') + '"');
}

function resources({seals}, key, owner) {
  let handWorker, volumeWorker, imagingWorker, metadata, replay;
  async function read(name) {
    const bytes = new Uint8Array(await (await download(name)).arrayBuffer());
    return unseal(key, name, bytes);
  }
  return Object.freeze({
    owner, seals,
    async chapter(scene) {
      if (!['uih', 'quant', 'campus'].includes(scene)) throw new Error('未知章节');
      const data = await unpack(await read(scene + '.enc'));
      if (scene === 'uih') imagingWorker = blobUrl(data.scripts['uih-imaging.js'], 'text/javascript');
      if (scene === 'campus') {
        metadata = data.metadata;
        handWorker = blobUrl(data.scripts['campus-hand.js'], 'text/javascript');
        volumeWorker = blobUrl(data.scripts['campus-volume.js'], 'text/javascript');
      }
      if (scene === 'quant') replay = replayDocument(data.replay);
      await Promise.all(Object.values(data.scripts).map(startScript));
    },
    get handWorker() { return handWorker; },
    get volumeWorker() { return volumeWorker; },
    get imagingWorker() { return imagingWorker; },
    replay: theme => replay.replace('<html ', '<html data-theme="' + (theme === 'light' ? 'light' : 'dark') + '" '),
    async registration(file) {
      if (file.split('?')[0] === 'volumes.json') return Response.json(metadata);
      if (!/^(whole|detail)\.rgba8\.gz$/.test(file)) throw new Error('未知配准素材');
      const name = file.split('.')[0] + '.enc';
      return new Response(await read(name));
    }
  });
}

function startScript(source) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.async = false;
    script.src = blobUrl(source, 'text/javascript;charset=utf-8');
    script.onload = () => { URL.revokeObjectURL(script.src); resolve(); };
    script.onerror = reject;
    document.body.append(script);
  });
}

async function show(deck, key, owner) {
  const parsed = new DOMParser().parseFromString(deck.html, 'text/html');
  // Removing nodes mutates document.scripts, so snapshot the collection first.
  const scripts = [...parsed.scripts].map(node => {
    const source = node.textContent;
    node.remove();
    if (node.hasAttribute('src') || !source) throw new Error('缺少放映脚本');
    return source;
  });
  window.deckBundle = resources(deck, key, owner);
  document.title = parsed.title;
  document.head.append(...parsed.head.querySelectorAll('style'));
  // Keep the same composited ring alive through decryption, warm-up and
  // the first frames of the cover. Replacing it can flash on mobile GPUs.
  const stage = parsed.querySelector('main');
  stage.querySelector('#loadingRing').remove();
  document.querySelector('main').append(...stage.childNodes);
  // Preserve classic-script evaluation order and each file's lexical scope.
  let startupError;
  const onError = event => { startupError = event.error || new Error(event.message); };
  window.addEventListener('error', onError);
  try {
    await Promise.all(scripts.map(startScript));
    if (startupError) throw startupError;
  } finally {
    window.removeEventListener('error', onError);
  }
  gate.remove();
}

async function boot() {
  let token;
  try { token = decodeToken(location.hash.slice(1)); }
  catch { return message(); }
  gate.dataset.state = 'busy';
  if (!crypto.subtle || !window.DecompressionStream) {
    return message('当前浏览器无法放映', '请使用新版浏览器，通过本机预览地址或 HTTPS 打开');
  }
  let bytes;
  try {
    const response = await download('deck.enc');
    if (token.expiry && !trackExpiry(token.expiry, response)) return message();
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch {
    return message('暂时无法载入演示', '请检查网络连接后重试', true);
  }
  let opened;
  try { opened = await unlock(token, bytes); }
  catch { return message(); }
  try {
    const deck = await unpack(opened.body);
    await show(deck, opened.key, token.expiry === 0);
  } catch {
    message('暂时无法播放演示', '请重新载入，或联系分享者', true);
  }
}

boot();
