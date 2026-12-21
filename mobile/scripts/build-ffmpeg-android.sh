#!/usr/bin/env bash
# Збирає ffmpeg для Android з вихідного коду: з ним вузол на телефоні, як і на комп’ютері, грає AVI, MKV, звук AC3 і DTS,
# робить обкладинки й стискає відео. Офіційних збірок ffmpeg під Android немає.
#
#   mobile/scripts/build-ffmpeg-android.sh [arm64-v8a|x86_64]
#
# Що всередині:
# - ffmpeg (ffmpeg.org) — усі декодери й формати, лише потрібні кодери: H.264 (libx264 і апаратний кодер телефона через
#   MediaCodec), AAC, JPEG, PNG, WebVTT. З мережі — лише HTTP: файли з NAS сервер Здибанки дає ffmpeg посиланням на себе;
# - x264 (videolan.org) — програмне стиснення H.264. З ним ffmpeg поширюється за ліцензією GPL (окрема програма поруч
#   із застосунком; вихідний код — за адресами нижче).
#
# Потрібні: Android NDK (ANDROID_NDK або найновіший у $ANDROID_HOME/ndk), git, curl, GNU make (на macOS — будь-який),
# shasum. Вихідний код і збирання — у ~/.cache/zdybanka/ffmpeg-android (ZDYBANKA_FFMPEG_CACHE); збирання — хвилини.
# Результат: mobile/node-bin/<abi>/libffmpeg.so, libffprobe.so (самі програми — під іменами lib*.so, щоб Android поклав
# їх серед бібліотек застосунку, звідки їх можна запускати) і бібліотеки libavcodec.so та інші поруч.
set -euo pipefail

FFMPEG_VERSION=9.1
FFMPEG_SHA256=1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433
X264_COMMIT=b35605ace3ddf7c1a5d67a2eb553f034aef41d55 # гілка stable
ABI="${1:-arm64-v8a}"
API=24 # як у Node: Android 7.0
case "$ABI" in
  arm64-v8a) ARCH=aarch64; TRIPLE=aarch64-linux-android; X264_ASM="" ;;
  x86_64) ARCH=x86_64; TRIPLE=x86_64-linux-android; X264_ASM=--disable-asm ;; # без nasm; x86_64 — лише для емулятора
  *) echo "Невідома архітектура: $ABI (arm64-v8a або x86_64)" >&2; exit 1 ;;
esac

here="$(cd "$(dirname "$0")/.." && pwd)"
cache="${ZDYBANKA_FFMPEG_CACHE:-$HOME/.cache/zdybanka/ffmpeg-android}"
ndk="${ANDROID_NDK:-}"
if [ -z "$ndk" ] && [ -n "${ANDROID_HOME:-}" ] && [ -d "$ANDROID_HOME/ndk" ]; then
  ndk="$(ls -d "$ANDROID_HOME"/ndk/* | sort -V | tail -1)"
fi
[ -d "$ndk" ] || { echo "Не знайдено Android NDK: задайте ANDROID_NDK або ANDROID_HOME" >&2; exit 1; }
host="$(uname -s | tr '[:upper:]' '[:lower:]')-x86_64" # darwin-x86_64 (універсальні файли) чи linux-x86_64
toolchain="$ndk/toolchains/llvm/prebuilt/$host"
CC="$toolchain/bin/$TRIPLE$API-clang"
jobs="${JOBS:-$(getconf _NPROCESSORS_ONLN)}"
make=make
command -v gmake > /dev/null && make=gmake

mkdir -p "$cache"
# ffmpeg — архів з ffmpeg.org, звірений за SHA-256
tarball="$cache/ffmpeg-$FFMPEG_VERSION.tar.xz"
if [ ! -f "$tarball" ]; then
  curl -sSfL -o "$tarball.part" "https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz"
  mv "$tarball.part" "$tarball"
fi
echo "$FFMPEG_SHA256  $tarball" | shasum -a 256 -c - > /dev/null || { echo "Архів ffmpeg не збігається з очікуваним" >&2; rm -f "$tarball"; exit 1; }
# x264 — точно цей коміт (git звіряє вміст за його хешем)
x264src="$cache/x264-$X264_COMMIT"
if [ ! -d "$x264src" ]; then
  rm -rf "$x264src.part" && mkdir -p "$x264src.part"
  git -C "$x264src.part" init -q
  git -C "$x264src.part" fetch -q --depth 1 https://code.videolan.org/videolan/x264.git "$X264_COMMIT"
  git -C "$x264src.part" -c advice.detachedHead=false checkout -q FETCH_HEAD
  mv "$x264src.part" "$x264src"
fi

work="$cache/$ABI"
prefix="$work/prefix"
rm -rf "$work" && mkdir -p "$work" "$prefix"

# x264: статична бібліотека, яку ffmpeg вбудує в себе
cp -R "$x264src" "$work/x264"
(
  cd "$work/x264"
  CC="$CC" AR="$toolchain/bin/llvm-ar" RANLIB="$toolchain/bin/llvm-ranlib" STRIP="$toolchain/bin/llvm-strip" \
    ./configure --host="$TRIPLE" --sysroot="$toolchain/sysroot" --prefix="$prefix" \
    --enable-static --enable-pic --disable-cli --disable-opencl --bit-depth=8 $X264_ASM > /dev/null
  "$make" -j"$jobs" > /dev/null
  "$make" install > /dev/null
)

# pkg-config, який знає лише x264 зібраний вище: так ffmpeg його знайде, і справжній pkg-config не потрібен
shim="$work/pkg-config"
cat > "$shim" <<EOF
#!/bin/sh
for a; do case "\$a" in --version) echo 0.29.2; exit 0 ;; esac; done
case " \$* " in *" x264 "*|*" x264") ;; *) exit 1 ;; esac
case " \$* " in
  *" --cflags "*) echo "-I$prefix/include" ;;
  *" --libs "*) echo "-L$prefix/lib -lx264 -lm" ;;
esac
exit 0
EOF
chmod +x "$shim"

tar xf "$tarball" -C "$work"
cd "$work/ffmpeg-$FFMPEG_VERSION"
# бібліотеки (libavcodec.so та інші) програма знаходить через LD_LIBRARY_PATH, який задає застосунок
./configure \
  --prefix="$prefix" --target-os=android --arch="$ARCH" --enable-cross-compile \
  --cc="$CC" --cxx="$toolchain/bin/$TRIPLE$API-clang++" --ar="$toolchain/bin/llvm-ar" --nm="$toolchain/bin/llvm-nm" \
  --ranlib="$toolchain/bin/llvm-ranlib" --strip="$toolchain/bin/llvm-strip" --sysroot="$toolchain/sysroot" \
  --pkg-config="$shim" \
  --enable-shared --disable-static --enable-pic --disable-debug --disable-doc --disable-ffplay \
  --disable-autodetect --enable-zlib --enable-jni --enable-mediacodec --enable-gpl --enable-libx264 \
  --disable-avdevice --disable-hwaccels \
  --disable-encoders --enable-encoder=libx264,h264_mediacodec,aac,mjpeg,png,webvtt \
  --disable-protocols --enable-protocol=file,pipe,http,tcp \
  > "$work/configure.log" || { tail -30 "$work/configure.log" >&2; tail -40 ffbuild/config.log >&2; exit 1; }
grep -q "^CONFIG_H264_MEDIACODEC_ENCODER=yes" ffbuild/config.mak || { echo "ffmpeg без MediaCodec" >&2; exit 1; }
"$make" -j"$jobs" > "$work/make.log" 2>&1 || { tail -40 "$work/make.log" >&2; exit 1; }
"$make" install > /dev/null

out="$here/node-bin/$ABI"
mkdir -p "$out"
rm -f "$out"/libav*.so "$out"/libsw*.so "$out"/libffmpeg.so "$out"/libffprobe.so
for lib in "$prefix"/lib/lib*.so; do "$toolchain/bin/llvm-strip" -o "$out/$(basename "$lib")" "$lib"; done
"$toolchain/bin/llvm-strip" -o "$out/libffmpeg.so" "$prefix/bin/ffmpeg"
"$toolchain/bin/llvm-strip" -o "$out/libffprobe.so" "$prefix/bin/ffprobe"
ls -lh "$out"/libffmpeg.so "$out"/libffprobe.so "$out"/libav*.so "$out"/libsw*.so
du -ch "$out"/libffmpeg.so "$out"/libffprobe.so "$out"/libav*.so "$out"/libsw*.so | tail -1
