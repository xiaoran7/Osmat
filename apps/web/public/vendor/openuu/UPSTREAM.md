# Upstream Attribution — OpenUU Web Runtime

- **Upstream Repository**: `https://github.com/onekb/OpenUU`
- **Release**: `v0.9.0` (`OpenUU-v0.9.0-Web-Client.zip`, MIT License — see `LICENSE`)
- **Verified SHA-256 (`OpenUU-v0.9.0-Web-Client.zip`)**: `c8c0d7d343ec6f8155a7bcd66db1ebbdacb9444010487b184139b5d9c1bc134f`
- **Included Files**: `transport.js`, `media.js`, `keymap.js`, `pkg/openuu_web.js`, `pkg/openuu_web_bg.wasm`
- **Role in Osmat**: Same-origin, on-demand lazy-loaded WASM + WebCodecs remote desktop transport/decoder engine (zero cross-origin `<iframe>`, zero initial bundle impact, dual Tailnet/Public routing orchestrated by `@osmat/web`).
- **Local Hardening Patches (`transport.js`, `media.js`)**:
  - Disabled public relay fallback (`enable_public_fallback: false`), cleared third-party `1kb.ren` defaults, enforced HTTPS/WSS on non-private ticket relays, and blocked `1kb.ren`, `iroh.network`, `iroh.link`, `iroh.computer`, and `n0.computer` public relays.
  - Removed hardcoded third-party public STUN servers (`iceServers` defaults to `[]` for zero public IP leak in Tailnet/LAN sessions), added RFC 6598 CGNAT / `.ts.net` recognition, reset failed WASM load promise on error, and guaranteed `VideoFrame.close()` in `WindowVideoDecoder` `finally` blocks.
