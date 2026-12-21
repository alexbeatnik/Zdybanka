#!/usr/bin/env bash
# Збирає Node.js для Android з вихідного коду: офіційних збірок Node під Android немає, а nodejs-mobile застряг на Node 18
# (без node:sqlite). Застосунок запускає зібраний файл окремим процесом — це той самий сервер Здибанки, що й на ноутбуці.
#
#   mobile/scripts/build-node-android.sh [arm64-v8a|x86_64]
#
# Потрібні: Android NDK (ANDROID_NDK або найновіший у $ANDROID_HOME/ndk), python3, GNU make 4 (на macOS: brew install make)
# і компілятор для самого комп’ютера (на macOS — Xcode Command Line Tools).
# Вихідний код і збирання — у ~/.cache/zdybanka/node-android (ZDYBANKA_NODE_CACHE); перше збирання триває близько години.
# Результат: mobile/node-bin/<abi>/libnode.so (ім'я lib*.so — щоб Android поклав файл серед бібліотек застосунку,
# звідки його можна запускати).
set -euo pipefail

NODE_VERSION="${NODE_VERSION:-24.23.0}"
ABI="${1:-arm64-v8a}"
API=24 # Android 7.0 — найменше, що підтримує Node
case "$ABI" in
  arm64-v8a) ARCH=arm64; CPU=arm64; TRIPLE=aarch64-linux-android ;;
  x86_64) ARCH=x64; CPU=x64; TRIPLE=x86_64-linux-android ;;
  *) echo "Невідома архітектура: $ABI (arm64-v8a або x86_64)" >&2; exit 1 ;;
esac

here="$(cd "$(dirname "$0")/.." && pwd)"
cache="${ZDYBANKA_NODE_CACHE:-$HOME/.cache/zdybanka/node-android}"
ndk="${ANDROID_NDK:-}"
if [ -z "$ndk" ] && [ -n "${ANDROID_HOME:-}" ] && [ -d "$ANDROID_HOME/ndk" ]; then
  ndk="$(ls -d "$ANDROID_HOME"/ndk/* | sort -V | tail -1)"
fi
[ -d "$ndk" ] || { echo "Не знайдено Android NDK: задайте ANDROID_NDK або ANDROID_HOME" >&2; exit 1; }
host="$(uname -s | tr '[:upper:]' '[:lower:]')-x86_64" # darwin-x86_64 (універсальні файли) чи linux-x86_64
toolchain="$ndk/toolchains/llvm/prebuilt/$host"

mkdir -p "$cache"
tarball="$cache/node-v$NODE_VERSION.tar.xz"
if [ ! -f "$tarball" ]; then
  curl -sSfL -o "$tarball" "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION.tar.xz"
  curl -sSfL -o "$cache/SHASUMS256-$NODE_VERSION.txt" "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
  (cd "$cache" && grep " node-v$NODE_VERSION.tar.xz$" "SHASUMS256-$NODE_VERSION.txt" | shasum -a 256 -c -)
fi

# окрема копія коду для кожної архітектури: Node збирається в out/ поруч із кодом
src="$cache/node-v$NODE_VERSION-$ABI"
if [ ! -d "$src" ]; then
  tmp="$cache/unpack-$ABI"
  rm -rf "$tmp" && mkdir -p "$tmp"
  tar xf "$tarball" -C "$tmp"
  mv "$tmp/node-v$NODE_VERSION" "$src" && rmdir "$tmp"
fi
# Збирання під Android перевіряють лише на Linux: виправлення для macOS і NDK — у patch-node-android.py
python3 "$here/scripts/patch-node-android.py" "$src"

# NDK — для самого Node; для інструментів, що працюють під час збирання (torque, mksnapshot тощо), — компілятор комп’ютера
export PATH="$PATH:$toolchain/bin"
export CC="$toolchain/bin/$TRIPLE$API-clang" CXX="$toolchain/bin/$TRIPLE$API-clang++" AR="$toolchain/bin/llvm-ar"
export AR_target="$AR"
export LDFLAGS="-static-libstdc++" # libc++ всередині: застосунок запускає один файл, без libc++_shared.so
make=make
if [ "$(uname -s)" = Darwin ]; then
  # gyp пише ці команди як для Linux; macos-host-tool.sh перекладає їх для Xcode
  tool="$here/scripts/macos-host-tool.sh"
  export CC_host="$tool cc" CXX_host="$tool c++" AR_host="$tool ar"
  make=gmake # потрібен GNU make 4, у macOS — 3.81
  command -v gmake > /dev/null || { echo "Потрібен GNU make 4: brew install make" >&2; exit 1; }
else
  export CC_host="${CC_host:-cc}" CXX_host="${CXX_host:-c++}" AR_host="${AR_host:-ar}"
fi

cd "$src"
if [ ! -f out/Makefile ] || [ ! -f config.gypi ]; then
  # як android-configure, але без npm і corepack: серверу Здибанки вони не потрібні
  export GYP_DEFINES="target_arch=$ARCH v8_target_arch=$ARCH android_target_arch=$ARCH host_os=$(uname -s | tr '[:upper:]' '[:lower:]' | sed s/darwin/mac/) OS=android android_ndk_path=$ndk"
  ./configure --dest-cpu="$CPU" --dest-os=android --openssl-no-asm --cross-compiling --without-npm --without-corepack
fi
"$make" -j"${JOBS:-$(getconf _NPROCESSORS_ONLN)}" # JOBS — менше, якщо бракує пам’яті

mkdir -p "$here/node-bin/$ABI"
"$toolchain/bin/llvm-strip" -o "$here/node-bin/$ABI/libnode.so" out/Release/node
ls -lh "$here/node-bin/$ABI/libnode.so"
