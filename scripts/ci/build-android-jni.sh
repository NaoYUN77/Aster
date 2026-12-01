#!/usr/bin/env bash
# Build / test the Aster EasyTier Android JNI wrapper (crates/aster-easytier-jni).
#
#   bash scripts/ci/build-android-jni.sh --unit-only
#       cargo test --no-default-features (pair-link / TOML; no easytier compile)
#
#   bash scripts/ci/build-android-jni.sh --cross
#       cross-compile the cdylib for aarch64-linux-android (arm64-v8a) and copy
#       libaster_easytier_jni.so into web/android/app/src/main/jniLibs/arm64-v8a/.
#
# Requires: rustc/cargo (and rustup for --cross), protoc plus the protobuf
# well-known types (Debian/Ubuntu: protobuf-compiler libprotoc-dev
# libprotobuf-dev) for the runtime build, and ANDROID_NDK_HOME (or
# ANDROID_NDK_ROOT / ANDROID_HOME/ndk/<ver>) for --cross.
set -euo pipefail

usage() {
  echo "usage: $0 --unit-only | --cross" >&2
  exit 2
}

if [[ $# -ne 1 ]]; then
  usage
fi
mode=$1

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd "$script_dir/../.." && pwd)
cd "$repo_root"

if [[ -n "${CARGO_HOME:-}" && -d "$CARGO_HOME/bin" ]]; then
  PATH="$CARGO_HOME/bin:$PATH"
fi
if [[ -d "$HOME/.cargo/bin" ]]; then
  PATH="$HOME/.cargo/bin:$PATH"
fi
export PATH

run_unit_tests() {
  echo "==> cargo test aster-easytier --no-default-features"
  cargo test --manifest-path crates/aster-easytier/Cargo.toml --no-default-features
  echo "==> cargo test aster-easytier-jni --no-default-features"
  cargo test --manifest-path crates/aster-easytier-jni/Cargo.toml --no-default-features
}

resolve_ndk() {
  if [[ -n "${ANDROID_NDK_HOME:-}" && -d "$ANDROID_NDK_HOME" ]]; then
    echo "$ANDROID_NDK_HOME"
    return
  fi
  if [[ -n "${ANDROID_NDK_ROOT:-}" && -d "$ANDROID_NDK_ROOT" ]]; then
    echo "$ANDROID_NDK_ROOT"
    return
  fi
  if [[ -n "${ANDROID_HOME:-}" && -d "$ANDROID_HOME/ndk" ]]; then
    # Prefer a side-by-side NDK already installed under the SDK.
    local latest
    latest=$(find "$ANDROID_HOME/ndk" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1 || true)
    if [[ -n "$latest" ]]; then
      echo "$latest"
      return
    fi
  fi
  echo "ANDROID_NDK_HOME is not set and no NDK was found under ANDROID_HOME" >&2
  exit 1
}

run_cross() {
  local ndk prebuilt target api clang llvm_ar dest so
  ndk=$(resolve_ndk)
  prebuilt="$ndk/toolchains/llvm/prebuilt/linux-x86_64"
  if [[ ! -d "$prebuilt" ]]; then
    # macOS / unusual host (documented for completeness; CI is linux-x86_64).
    prebuilt=$(echo "$ndk"/toolchains/llvm/prebuilt/*)
  fi
  api=24
  clang="$prebuilt/bin/aarch64-linux-android${api}-clang"
  llvm_ar="$prebuilt/bin/llvm-ar"
  if [[ ! -x "$clang" ]]; then
    echo "NDK clang not found at $clang" >&2
    exit 1
  fi

  # easytier v2.6.4 requires Rust 1.95+. The --no-default-features unit tests
  # still run on the crate rust-version (1.85).
  rustc_ver=$(rustc -vV | awk '/^release:/{print $2}' | cut -d. -f1,2)
  rustc_maj=${rustc_ver%%.*}
  rustc_min=${rustc_ver#*.}
  rustc_min=${rustc_min%%.*}
  if [[ "$rustc_maj" -lt 1 || ( "$rustc_maj" -eq 1 && "$rustc_min" -lt 95 ) ]]; then
    echo "cross-compile needs rustc 1.95+ (easytier v2.6.4); found $rustc_ver" >&2
    echo "install a newer toolchain, e.g. rustup default stable, and retry" >&2
    exit 1
  fi

  if command -v rustup >/dev/null 2>&1; then
    rustup target add aarch64-linux-android
  fi

  export ANDROID_NDK_HOME="$ndk"
  export ANDROID_NDK_ROOT="$ndk"
  export AR_aarch64_linux_android="$llvm_ar"
  export CC_aarch64_linux_android="$clang"
  export CXX_aarch64_linux_android="${clang}++"
  export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$clang"
  # bindgen / libclang from the NDK, when a crate needs them.
  if [[ -z "${LIBCLANG_PATH:-}" && -d "$prebuilt/lib" ]]; then
    export LIBCLANG_PATH="$prebuilt/lib"
  fi

  # prost-wkt-types 0.6.1 compiles pbtime.proto, which imports
  # google/protobuf/{duration,timestamp}.proto. Ubuntu's protobuf-compiler
  # package does not ship those includes; libprotoc-dev / libprotobuf-dev do.
  # The job template in scripts/ci/android-jni-workflow-job.yml also lists
  # those packages. Live .github/workflows/ci.yml could not be updated from
  # this token (needs the `workflow` OAuth scope), so the script installs
  # them itself when running on GitHub Actions.
  ensure_protoc_wkt() {
    local have_protoc=0 have_wkt=0
    if command -v protoc >/dev/null 2>&1; then
      have_protoc=1
    fi
    if [[ -f /usr/include/google/protobuf/timestamp.proto || -f /usr/local/include/google/protobuf/timestamp.proto ]]; then
      have_wkt=1
    fi
    if [[ "$have_protoc" -eq 1 && "$have_wkt" -eq 1 ]]; then
      return 0
    fi
    if [[ -n "${GITHUB_ACTIONS:-}" ]] && command -v sudo >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
      echo "==> installing protobuf-compiler libprotoc-dev libprotobuf-dev (well-known types)"
      sudo apt-get update
      sudo apt-get install -y --no-install-recommends protobuf-compiler libprotoc-dev libprotobuf-dev
    fi
    if ! command -v protoc >/dev/null 2>&1; then
      echo "protoc is required for --features runtime (prost-wkt-types)" >&2
      echo "on Debian/Ubuntu: sudo apt-get install -y protobuf-compiler libprotoc-dev libprotobuf-dev" >&2
      exit 1
    fi
    if [[ ! -f /usr/include/google/protobuf/timestamp.proto && ! -f /usr/local/include/google/protobuf/timestamp.proto ]]; then
      echo "google/protobuf well-known .proto files not found (needed by prost-wkt-types)" >&2
      echo "on Debian/Ubuntu: sudo apt-get install -y libprotoc-dev libprotobuf-dev" >&2
      exit 1
    fi
  }
  ensure_protoc_wkt
  export PROTOC="${PROTOC:-$(command -v protoc)}"

  echo "==> cargo build aster-easytier-jni --release --target aarch64-linux-android"
  echo "    NDK=$ndk"
  cargo build \
    --manifest-path crates/aster-easytier-jni/Cargo.toml \
    --release \
    --target aarch64-linux-android \
    --features runtime

  so="$repo_root/crates/aster-easytier-jni/target/aarch64-linux-android/release/libaster_easytier_jni.so"
  # cargo may place the target dir at the crate or, if a workspace is used, at the repo.
  if [[ ! -f "$so" ]]; then
    so="$repo_root/target/aarch64-linux-android/release/libaster_easytier_jni.so"
  fi
  if [[ ! -f "$so" ]]; then
    echo "expected JNI shared library was not produced" >&2
    exit 1
  fi

  echo "==> verify ELF ABI"
  if command -v file >/dev/null 2>&1; then
    file "$so"
    if ! file "$so" | grep -Eqi 'aarch64|ARM aarch64|ARM64'; then
      echo "libaster_easytier_jni.so is not an aarch64 binary" >&2
      exit 1
    fi
  fi
  # The official EasyTier APK has no usable JNI (only a GUI-bound libapp_lib.so).
  # This build must be a standalone cdylib, not an APK wrapper.
  local size
  size=$(wc -c < "$so")
  if [[ "$size" -lt 10000 ]]; then
    echo "JNI library looks suspiciously small ($size bytes)" >&2
    exit 1
  fi

  dest="$repo_root/web/android/app/src/main/jniLibs/arm64-v8a"
  mkdir -p "$dest"
  cp -f "$so" "$dest/libaster_easytier_jni.so"
  echo "==> installed $dest/libaster_easytier_jni.so ($size bytes)"
}

case "$mode" in
  --unit-only) run_unit_tests ;;
  --cross) run_cross ;;
  *) usage ;;
esac
