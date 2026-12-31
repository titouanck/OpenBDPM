import { $, copy } from './app.js';

function snippets(url) {
  const quoted = JSON.stringify(url);
  const js = `const response = await fetch(${quoted});
if (!response.ok) throw new Error(\`HTTP \${response.status}\`);`;
  return {
    curl: `curl -fsS --globoff '${url.replaceAll("'", "'\\''")}'`,
    js: `${js}
const result = await response.json();
console.log(result);`,
    ts: `${js}
const result: unknown = await response.json();
console.log(result);`,
    python: `import json
from urllib.request import urlopen

with urlopen(${quoted}) as response:
    result = json.load(response)
print(result)`,
  };
}

let lang = 'curl';
let currentURL;
export function showCode(path) {
  currentURL = path ? new URL(path, location.origin).href : '';
  $('#snippet').textContent = currentURL ? snippets(currentURL)[lang] : '';
  $('#copy-url').disabled = !currentURL;
  $('[data-copy="snippet"]').disabled = !currentURL;
}
$('#copy-url').onclick = () => copy(currentURL);
for (const button of document.querySelectorAll('[data-copy]')) {
  button.onclick = () => copy(document.getElementById(button.dataset.copy).textContent);
}
const languages = document.querySelectorAll('[data-lang]');
for (const button of languages) {
  button.onclick = () => {
    lang = button.dataset.lang;
    for (const other of languages) other.setAttribute('aria-pressed', String(other === button));
    showCode(currentURL);
  };
}
