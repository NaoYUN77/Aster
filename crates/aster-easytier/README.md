# aster-easytier

Shared EasyTier `--no-tun` userspace client used by the Aster desktop shell (PR2) and, next, the Android shell (PR3).

This crate talks to the same network the server sidecar (`easytier/easytier:v2.6.4`) hosts. It never creates a TUN device and never publishes a business port: it joins the mesh and port-forwards the Aster HTTP API to a loopback address (`127.0.0.1`).

## Crate path

```
crates/aster-easytier
```

## What it exposes

- `parse_pair_link` / `extract_pair_link` — parse an `aster://pair?net&secret&peer&target` link (also extracts one from a messy paste).
- `render_client_config` — render the v2.6.4-compatible TOML (`[network_identity]`, `[[peer]]`, `[[port_forward]]`, `[flags] no_tun = true`).
- `NoTunClient` (feature `runtime`, default) — start/stop an embedded easytier node from those params.

Pairing secrets may appear in pairing links by spec, but this crate does not put the secret into error messages.

## Desktop (this PR)

`web/src-tauri` depends on the path crate:

```toml
aster-easytier = { path = "../../crates/aster-easytier" }
```

The Tauri shell calls `connect_pair_link` after the user pastes a link, then points the webview and the SSE daemon at `http://127.0.0.1:<local-port>`.

## Android (PR3) — how to depend on this crate

Do **not** copy this code into `web/android/`. Add a small JNI cdylib that depends on the same path:

```
crates/aster-easytier-jni/          # PR3 creates this
  Cargo.toml
  src/lib.rs
```

`crates/aster-easytier-jni/Cargo.toml`:

```toml
[package]
name = "aster-easytier-jni"
version = "0.1.0"
edition = "2024"

[lib]
crate-type = ["cdylib"]

[dependencies]
aster-easytier = { path = "../aster-easytier" }
jni = "0.21"
```

Suggested JNI surface (names can match the existing Java package):

| JNI method | Rust |
| --- | --- |
| `startFromPairLink(link: String) -> int` | `parse_pair_link` + `pick_loopback_port` + `NoTunClient::start`; return the bound local port |
| `stop()` | drop the `NoTunClient` |
| `isRunning() -> boolean` | `NoTunClient::is_running` |
| `renderConfig(link, bind) -> String` | `render_client_config` if you would rather feed official `easytier-android-jni` `runNetworkInstance(toml)` |

Cross-compile with the NDK for `aarch64-linux-android` (`arm64-v8a`) only in PR3 CI. Disable EasyTier's `tun` feature (already off in this crate's dependency) so the build does not need VpnService or a TUN fd.

The Java/Kotlin side should then point its HTTP client at `http://127.0.0.1:<port>` the same way the desktop shell does. Keep-alive / WorkManager work stays in `web/android/` and is out of scope for this crate.

## Tests

```bash
# pair-link + TOML rendering; no easytier compile
cargo test --manifest-path crates/aster-easytier/Cargo.toml --no-default-features

# includes the runtime wrapper (needs Rust 1.95+, protoc, and a long easytier build)
cargo test --manifest-path crates/aster-easytier/Cargo.toml
```
