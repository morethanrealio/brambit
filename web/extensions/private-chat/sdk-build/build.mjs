// Bundles the SDK into one browser file next to the page, with the licenses of
// everything that went into it. Steps and the reason for a copy: README.md.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, '../public/private-chat');
const { version } = JSON.parse(fs.readFileSync(path.join(here, 'node_modules/@nearai/inference-sdk/package.json'), 'utf8'));
const name = `near-e2ee-${version}.js`;

const { outputFiles, metafile } = await build({
  absWorkingDir: here,
  entryPoints: ['entry.mjs'],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  minify: true,
  write: false,
  metafile: true,
  outfile: name,
  legalComments: 'none',
  // The AMD check is a 1 MB WebAssembly module, which the page's CSP does not
  // run anyway. Left out, evidence from an AMD machine fails to verify and the
  // page refuses to send.
  external: ['./snp-tdx-verifier-*'],
});
const code = outputFiles[0].contents;
fs.mkdirSync(out, { recursive: true });
for (const f of fs.readdirSync(out)) if (/^near-e2ee-.*\.js$/.test(f)) fs.rmSync(path.join(out, f));
fs.writeFileSync(path.join(out, name), code);

const packages = new Set();
for (const [file, { bytesInOutput }] of Object.entries(metafile.outputs[name].inputs)) {
  // "(disabled):" marks a Node module left empty for the browser.
  const dir = /^((?!\(disabled\)).*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1];
  if (dir && bytesInOutput) packages.add(dir);
}
const notices = [...packages].sort().map((dir) => {
  const full = path.join(here, dir);
  const p = JSON.parse(fs.readFileSync(path.join(full, 'package.json'), 'utf8'));
  const license = fs.readdirSync(full).find((f) => /^(licen[cs]e|copying)/i.test(f));
  return { id: `${p.name} ${p.version} (${p.license || 'see text'})`, text: license ? fs.readFileSync(path.join(full, license), 'utf8').trim() : '' };
});
fs.writeFileSync(path.join(out, 'LICENSES.txt'), [
  `Packages bundled in ${name}, with their licenses.`,
  ...notices.map((n) => `${'='.repeat(72)}\n${n.id}\n${'='.repeat(72)}\n\n${n.text || 'The package ships no license file; the license named above is the one in its package.json.'}`),
].join('\n\n') + '\n');

console.log(`${name}: ${code.length} bytes, sha256 ${createHash('sha256').update(code).digest('hex')}`);
for (const n of notices) console.log(`  ${n.id}${n.text ? '' : '  no license file'}`);
