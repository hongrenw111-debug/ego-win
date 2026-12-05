# Vendored upstream SDK

`index.js` is the built output of `package/ego-browser` from
`citrolabs/ego-lite` at commit `4cf7935` (release v2.1.0). It is MIT licensed;
see `LICENSE.upstream`.

Rebuild it with `npm run build:sdk`, which clones the pinned commit, normalizes
line endings, and runs the upstream build. Do not edit `index.js` by hand: the
whole point of this port is that the harness above the native bindings stays
byte-identical to upstream.
