# Third-party notices — vendored bundles

The vendored ELK bundle beside this file (`mermaid-layout-elk-0.2.3.min.js`) is a minified IIFE re-package built with
`esbuild --legal-comments=none`, which strips every license header the upstream
sources carried. This file restores those notices. Its entries are the `embedded`
list of `mermaid-layout-elk.provenance.json`; that sidecar is the source of truth
and `test/mermaid-elk.vendor-pin.unit.test.ts` fails when an entry there has no
notice here.

The bundle is a derivative work: it contains the packages below in minified,
inlined form. No upstream source was modified — obtain unmodified source from the
repository URL or from the registry tarball the sidecar pins by `tarball_sha512`.

| Package | Version | License | Upstream |
|---------|---------|---------|----------|
| `@mermaid-js/layout-elk` | 0.2.3 | MIT | https://github.com/mermaid-js/mermaid |
| `elkjs` | 0.9.3 | EPL-2.0 | https://github.com/kieler/elkjs |
| `d3` | 7.9.0 | ISC | https://github.com/d3/d3 |
| `mermaid` | 11.17.0 | MIT | https://github.com/mermaid-js/mermaid |

## EPL-2.0 — `elkjs`

`elkjs` is licensed under the Eclipse Public License 2.0. The full license text is
at https://www.eclipse.org/legal/epl-2.0/ and in the `LICENSE` file of the upstream
repository. EPL-2.0 §3.1 requires that the source of the covered code be made
available to recipients of a binary distribution: the unmodified source is the
published `elkjs@0.9.3` package at https://registry.npmjs.org/elkjs/-/elkjs-0.9.3.tgz
and its repository above. This project distributes `elkjs` only as part of the
minified bundle; it applies no patch to it.

## MIT — `@mermaid-js/layout-elk`, `mermaid`

Copyright (c) 2014 - 2024 Knut Sveidqvist

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in the
Software without restriction, including without limitation the rights to use, copy,
modify, merge, publish, distribute, sublicense, and/or sell copies of the Software,
and to permit persons to whom the Software is furnished to do so, subject to the
following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## ISC — `d3`

Copyright 2010-2023 Mike Bostock

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT,
OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE,
DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS
ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS
SOFTWARE.

## MIT — `tailwindcss` (`tailwindcss-play-cdn-3.4.17.min.js`)

The Tailwind Play CDN runtime beside this file is the upstream build byte for byte,
pinned by `tailwindcss-play-cdn.provenance.json`. It keeps the license headers of the
packages it embeds but carries no Tailwind CSS copyright line, so that notice is
restored here.

| Package | Version | License | Upstream |
|---------|---------|---------|----------|
| `tailwindcss` | 3.4.17 | MIT | https://github.com/tailwindlabs/tailwindcss |

Copyright (c) Tailwind Labs, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in the
Software without restriction, including without limitation the rights to use, copy,
modify, merge, publish, distribute, sublicense, and/or sell copies of the Software,
and to permit persons to whom the Software is furnished to do so, subject to the
following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## MIT — `qrcode-generator` (`qrcode-generator-2.0.4.js`)

The QR encoder beside this file is the package's `dist/qrcode.js` byte for byte,
pinned by `qrcode-generator.provenance.json`. Its own header carries the copyright
line and the MIT license reference; the row below records it with the others.

| Package | Version | License | Upstream |
|---------|---------|---------|----------|
| `qrcode-generator` | 2.0.4 | MIT | https://github.com/kazuhikoarase/qrcode-generator |

## Browser libraries and fonts — `npm/`

The shell loads these from its own origin instead of public CDNs, so it works with no
internet. Each file under `npm/<package>@<version>/` is a file of that package's npm
tarball byte for byte, pinned by `npm/vendor-assets.json` (tarball integrity and a sha256
per file); `scripts/vendor-assets.mjs` refetches them. No file was modified. Each
package's own license file is copied beside its files (`LICENSE`, `LICENSE.md`,
`LICENSE.txt`, and `Recharts.js.LICENSE.txt` for the libraries inlined in the Recharts
build), and the minified scripts keep their upstream license headers.

| Package | Version | License | Upstream |
|---------|---------|---------|----------|
| `react` | 18.3.1 | MIT | https://github.com/facebook/react |
| `react-dom` | 18.3.1 | MIT | https://github.com/facebook/react |
| `prop-types` | 15.8.1 | MIT | https://github.com/facebook/prop-types |
| `recharts` | 2.15.4 | MIT | https://github.com/recharts/recharts |
| `@highlightjs/cdn-assets` | 11.9.0 | BSD-3-Clause | https://github.com/highlightjs/highlight.js |
| `marked` | 13.0.0 | MIT | https://github.com/markedjs/marked |
| `dompurify` | 3.4.2 | (MPL-2.0 OR Apache-2.0) | https://github.com/cure53/DOMPurify |
| `lucide` | 0.469.0 | ISC | https://github.com/lucide-icons/lucide |
| `svg-pan-zoom` | 3.6.2 | BSD-2-Clause | https://github.com/bumbu/svg-pan-zoom |
| `mermaid` | 11.15.0 | MIT | https://github.com/mermaid-js/mermaid |
| `pretendard` | 1.3.9 | OFL-1.1 | https://github.com/orioncactus/pretendard |
| `@fontsource-variable/jetbrains-mono` | 5.3.1 | OFL-1.1 | https://github.com/fontsource/font-files |

The Upstream column names the repository of the package the files were copied from.
JetBrains Mono itself is by JetBrains (https://github.com/JetBrains/JetBrainsMono); the
package distributes its font files.

The two fonts are licensed under the SIL Open Font License 1.1, whose full text is the
`LICENSE.txt` / `LICENSE` file beside each font. `public/styles/fonts.css` declares them
under the family names the styles use; the font files themselves are unmodified.
