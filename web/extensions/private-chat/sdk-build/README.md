# Browser file of the encryption SDK

`../public/private-chat/near-e2ee-0.6.0.js` is the npm package
`@nearai/inference-sdk` 0.6.0 (MIT) and what it imports, bundled for the browser
with only the five functions named in `entry.mjs`:

    sha256 32126a258ee91f7422bc96dc9b66581a59c3bc77be9db199c4939306ca090b8f

The licenses of everything inside are in `../public/private-chat/LICENSES.txt`.
The private chat page is the only one that loads it.

It is a copy and not a dependency of Brambit because the package is used only in
the browser, pulls 69 packages into every installation, and the page must not
load scripts from another origin.

The check of AMD machines is left out (`external` in `build.mjs`): it is a 1 MB
WebAssembly module that the page's CSP does not run. Evidence from an AMD machine
fails to verify, and the page refuses to send.

`npm audit` names `elliptic` (GHSA-848j-6mx2-7j84), with no fix available. The
advisory is about creating signatures; here it only checks Intel's.

## Updating

1. Change the version in `package.json` and run `npm install --ignore-scripts`.
2. Run `npm run build`. It replaces the browser file and `LICENSES.txt`.
3. Update the version and the sha256 above, and the file name in `../index.mjs` and `../public/private-chat/page.js`.
4. Run `node --test tests/private-chat*.test.mjs` from the repository's root.
