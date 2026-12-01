# Third-party: wasm-media-encoders 0.7.0

Vendored unmodified from the npm package `wasm-media-encoders@0.7.0`
(<https://github.com/arseneyr/wasm-media-encoders>), used for Ogg Vorbis and MP3 export.

| File | From the package | SHA-256 |
| --- | --- | --- |
| `WasmMediaEncoder.min.js` | `dist/umd/WasmMediaEncoder.min.js` | `dd4e17abf5377dfecc726d6ec5e7b72dab01cf3522974278e5347f4e68480fb3` |
| `ogg.wasm` | `wasm/ogg.wasm` | `cd1f50349e58e650e33e3f0b850a785ed612c4abaa4756e520e50b2583cf07ed` |
| `mp3.wasm` | `wasm/mp3.wasm` | `85e81719250b9a667b1258143f689dda70e3e57a7e7c29ab0b4cef65c8f6eb9a` |
| `LICENSE` | `LICENSE` (MIT) | |

`ogg.wasm` contains libvorbis and libogg compiled to WebAssembly. Those libraries are
© Xiph.Org Foundation, distributed under the BSD-style license reproduced below.

```
Copyright (c) 2002-2020 Xiph.org Foundation

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions
are met:

- Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.

- Redistributions in binary form must reproduce the above copyright
notice, this list of conditions and the following disclaimer in the
documentation and/or other materials provided with the distribution.

- Neither the name of the Xiph.org Foundation nor the names of its
contributors may be used to endorse or promote products derived from
this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
``AS IS'' AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED.  IN NO EVENT SHALL THE FOUNDATION
OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

`mp3.wasm` contains the LAME MP3 encoder (<https://lame.sourceforge.io/>) compiled to
WebAssembly. LAME is © the LAME project authors and distributed under the GNU Lesser
General Public License, version 2 or later (<https://www.gnu.org/licenses/old-licenses/lgpl-2.0.html>).
It is shipped here unmodified as a separate file that the app loads at run time, so it can
be swapped for another build of the same package: replace `mp3.wasm` with any compatible
`wasm/mp3.wasm` from `wasm-media-encoders`. Its source is in the package's repository
above, which builds it from upstream LAME.
