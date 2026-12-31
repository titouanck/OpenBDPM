import { $, request } from './app.js';
import { showCode } from './code.js';

const path = $('#path');
const examples = $('#endpoint');
const feedback = $('#feedback');
const response = $('#response');
let controller;

function update() {
  controller?.abort();
  response.hidden = true;
  feedback.textContent = '';
  feedback.className = '';
  const input = path.value.trim();
  examples.value = [...examples.options].some(option => option.value === input) ? input : '';
  let url;
  try { url = new URL(input, location.origin); } catch {}
  const valid = url?.origin === location.origin && input.startsWith('/') &&
    (url.pathname.startsWith('/v1/') || url.pathname === '/openapi.json') && !url.hash;
  const download = valid && /^\/v1\/export\/?$/.test(url.pathname);
  const executable = valid && !download;
  showCode(executable ? url.pathname + url.search : '');
  $('#snippet').closest('.code-box').hidden = !executable;
  $('#request button[type=submit]').disabled = !executable;
  if (download) {
    feedback.innerHTML = 'Pour les fichiers volumineux, utilisez les <a href="/#exports">exports complets</a>.';
  } else if (!valid) {
    feedback.textContent = 'Saisissez un chemin commençant par /v1/ ou /openapi.json.';
    feedback.className = 'error';
  }
  return executable ? url.pathname + url.search : null;
}

async function run() {
  const target = update();
  if (!target) return;
  controller = new AbortController();
  const {signal} = controller;
  feedback.textContent = 'Requête en cours…';
  const started = performance.now();
  let payload;
  let status = 200;
  try {
    payload = await request(target, signal);
  } catch (error) {
    if (signal.aborted) return;
    if (!error.payload) {
      feedback.textContent = 'Réponse inaccessible. Réessayez dans un instant.';
      feedback.className = 'error';
      return;
    }
    payload = error.payload;
    status = error.status;
  }
  if (signal.aborted) return;
  feedback.textContent = `HTTP ${status} · ${Math.round(performance.now() - started)} ms`;
  feedback.className = status === 200 ? 'success' : 'error';
  $('#output').textContent = JSON.stringify(payload, null, 2);
  response.hidden = false;
}

examples.onchange = () => {
  path.value = examples.value;
  update();
  path.focus();
};
path.oninput = update;
$('#request').onsubmit = event => {
  event.preventDefault();
  run();
};
path.value = new URLSearchParams(location.search).get('path') ?? examples.value;
run();
