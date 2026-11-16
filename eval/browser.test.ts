import test from 'node:test';
import assert from 'node:assert/strict';
import { gradeBrowser } from './browser.ts';
import { makeTask } from './tasks.ts';

const expected = { title: 'Field notes test', color: '#15384b' };
const details = `<button onclick="document.querySelector('#detail').hidden=!document.querySelector('#detail').hidden">Show details</button><p id="detail" hidden>Saved locally</p>`;
const page = (css: string, body: string) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style>${body}`;
const html = page('body{background:#15384b;color:white}', `<h1>Field notes test</h1>${details}`);
const snapshot = (html: string) => ({ 'index.html': Buffer.from(html) });

test('browser renders and exercises a working local page', async () => {
  const result = await gradeBrowser(snapshot(html), expected);
  assert.equal(result.score, 1, JSON.stringify(result));
});
test('static source text does not pass behavioral or rendered checks', async () => {
  const result = await gradeBrowser(snapshot(`<!-- ${html} -->`), expected);
  assert.ok(result.failed.includes('details toggle'));
  assert.ok(result.failed.includes('heading visible'));
  assert.ok(result.failed.includes('background color'));
});

const sidebarCss = `main{display:grid;grid-template-columns:minmax(100px,1fr) 3fr;gap:16px}
nav,article{padding:24px}nav a{color:inherit}
@media(max-width:600px){main{grid-template-columns:1fr}}`;
const sidebarBody = (title: string) => `<main><nav><a href="#article">Article</a></nav><article id="article"><h1>${title}</h1>${details}</article></main>`;

test('holdout grades desktop columns and mobile stacking independently', async () => {
  const task = makeTask('holdout', 'browser', 1, 1);
  assert.ok(task.browser?.color);
  const base = `body{background:${task.browser.color};color:white}`;
  const body = sidebarBody(task.browser.title);
  const responsive = await gradeBrowser(snapshot(page(base + sidebarCss, body)), task.browser);
  assert.equal(responsive.score, 1, JSON.stringify(responsive));
  const staticPage = await gradeBrowser(snapshot(page(base, body)), task.browser);
  assert.ok(staticPage.failed.includes('desktop sidebar and article'));
  assert.ok(staticPage.passed.includes('mobile stacked sidebar and article'));
});

test('transfer requires rendered cards in a responsive grid and a footer below them', async () => {
  const task = makeTask('transfer', 'browser', 1, 1);
  assert.ok(task.browser?.color);
  const css = `body{background:${task.browser.color};color:white}main{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
  @media(max-width:600px){main{grid-template-columns:1fr}}`;
  const contents = `<h1>${task.browser.title}</h1><main><article>One</article><article>Two</article><article>Three</article></main>${details}`;
  const responsive = await gradeBrowser(snapshot(page(css, `${contents}<footer>Local notes</footer>`)), task.browser);
  assert.equal(responsive.score, 1, JSON.stringify(responsive));
  const bad = await gradeBrowser(snapshot(page(css, `<footer>Local notes</footer>${contents.replace(/<article>Three<\/article>/, '')}`)), task.browser);
  assert.ok(bad.failed.includes('desktop multi-column card grid'));
  assert.ok(bad.failed.includes('mobile single-column cards'));
  assert.ok(bad.failed.includes('footer below cards'));
});

test('reference variant has a deterministic raster and scores screenshot pixels', async () => {
  const task = makeTask('holdout', 'browser', 1, 3);
  assert.ok(task.browser?.reference);
  const { title, reference } = task.browser;
  const referencePng = task.fixtures['reference.png'];
  assert.ok(referencePng instanceof Uint8Array);
  assert.equal(Buffer.from(referencePng.subarray(0, 8)).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual(referencePng, makeTask('holdout', 'browser', 1, 3).fixtures['reference.png']);
  assert.notDeepEqual(referencePng, makeTask('holdout', 'browser', 2, 3).fixtures['reference.png']);

  const css = `body{margin:24px;background:rgb(${reference.background});color:white}nav{background:rgb(${reference.sidebar})}${sidebarCss}`;
  const body = sidebarBody(title);
  const result = await gradeBrowser(snapshot(page(css, body)), task.browser);
  assert.equal(result.score, 1, JSON.stringify(result));
  const obscured = await gradeBrowser(snapshot(page(`${css}body{background-image:linear-gradient(black,black)}nav{background:black}`, body)), task.browser);
  assert.ok(obscured.failed.includes('reference page background'));
  assert.ok(obscured.failed.includes('reference sidebar color'));
  assert.ok(obscured.passed.includes('desktop sidebar and article'));
});
