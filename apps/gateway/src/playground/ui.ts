import fs from 'node:fs';

const HTML_CONTENT = fs.readFileSync(new URL('./index.html', import.meta.url), 'utf8');

export function renderPlaygroundHtml(): string {
  return HTML_CONTENT;
}
