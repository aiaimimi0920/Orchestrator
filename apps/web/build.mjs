// Render native HTML controls at build time. Neither host needs React or a CDN at runtime.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderConsole } from './src/view.mjs';

const ref = '02420e8d129cf952c6bee3cda96ab7ebc95c2d67';
const checkout = process.argv[2];
if (!checkout) throw Error(`Usage: node apps/web/build.mjs <built NeuroDesign checkout at ${ref}> [--check]`);
const top = execFileSync('git', ['-C', checkout, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
if (realpathSync(top) !== realpathSync(checkout))
  throw Error(`Expected NeuroDesign git root at ${checkout}, got ${top}`);
if (execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== ref)
  throw Error(`Expected NeuroDesign revision ${ref}`);
if (execFileSync('git', ['-C', checkout, 'status', '--porcelain', '--', 'LICENSE', 'packages/ui'], { encoding: 'utf8' }).trim() !== '')
  throw Error('Refusing to build from modified NeuroDesign LICENSE or packages/ui');
const fromDesign = createRequire(join(resolve(checkout), 'package.json'));
const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
const src = name => read(new URL(`./src/${name}`, import.meta.url));
const cssEntry = fromDesign.resolve('@neuro/ui/styles.css');
const pkgRoot = dirname(dirname(cssEntry));
const pkg = JSON.parse(read(join(pkgRoot, 'package.json')));
const ui = await import(pathToFileURL(join(pkgRoot, pkg.exports['.'].import)).href);
const markup = fromDesign('react-dom/server').renderToStaticMarkup(renderConsole(fromDesign('react').createElement, ui));
const iconSvg = `%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%2306080d'/%3E%3Cpath fill='%2322c55e' d='M14 14h12v36H14zM32 14h18v12H32zm0 24h18v12H32z'/%3E%3C/svg%3E`;
const pwaManifest = encodeURIComponent(JSON.stringify({
  name: 'Orchestrator 口袋收件箱',
  short_name: 'Orchestrator',
  description: '分布式多设备 AI 编排与审批回复收件箱',
  start_url: './#inbox',
  display: 'standalone',
  background_color: '#0b0e14',
  theme_color: '#0b0e14',
  icons: [{ src: `data:image/svg+xml,${iconSvg}`, sizes: 'any', type: 'image/svg+xml', purpose: 'any' }]
}));
// The console is a single static asset shared by both hosts. Authorize
// exact inline content, not every script in markup rendered from API data.
const theme=src('theme.js');
const app='\n'+['console.js','turn.js','inbox.js','events.js','operations.js','compute-plan.cjs','cloud-ops.js','cloud-projects.js','compute-workflow.js','resources.js','builds.js','compute-pool.js','identity.js','bindings.js'].map(src).join('\n')+'\n';
const styles=`/* @neuro/ui ${pkg.version}, ${ref}
${read(join(checkout, 'LICENSE'))} */
${read(cssEntry)}
${src('compute-pool.css')}
${src('layout.css')}`;
const hash=value=>`'sha256-${createHash('sha256').update(value).digest('base64')}'`;
const policy=`default-src 'none'; base-uri 'none'; script-src ${hash(theme)} ${hash(app)}; style-src ${hash(styles)}; img-src data:; manifest-src data:; connect-src 'self'`;
const html = `<!doctype html>
<html lang="zh-CN" class="neuro-root" data-neuro-mode="dark" data-auth-state="gate">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark light">
<meta name="theme-color" content="#0b0e14">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Orchestrator">
<link rel="icon" href="data:image/svg+xml,${iconSvg}">
<link rel="apple-touch-icon" href="data:image/svg+xml,${iconSvg}">
<link rel="manifest" href="data:application/manifest+json,${pwaManifest}">
<title>Orchestrator 分布式调度中枢</title>
<script id="theme-init">${theme}</script>
<style>${styles}</style>
</head>
<body>
${markup}
<script id="console-app">${app}</script>
</body>
</html>
`;
const output = new URL('./dist/index.html', import.meta.url);
const normalizedHtml = html.replaceAll('\r\n', '\n');
if (process.argv.includes('--check')) {
  if (read(output) !== normalizedHtml) throw Error('Stale apps/web/dist/index.html; regenerate before shipping');
} else {
  writeFileSync(output, normalizedHtml);
}
