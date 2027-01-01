#!/usr/bin/env bash
# Build only the formats used for playback, fixtures and export. A general-purpose LGPL build can still
# incorporate static third-party libraries with separate distribution terms.
#   scripts/ffmpeg-build.sh linux|win|mac PREFIX
#   scripts/ffmpeg-build.sh source DIR
#   scripts/ffmpeg-build.sh notice
set -euo pipefail

VERSION=9.0.2
URL="https://github.com/FFmpeg/FFmpeg/archive/refs/tags/n$VERSION.tar.gz"
SHA256=6e374ed621e48faa40639307dff48ba6fe574a509977956d2cce9669b7cc27e9
OPENH264=1bca62311e447fd9c39fc93de2c4b96cd5ce971c
OPENH264_SHA256=2238d3e5956ef0d288dd43842a0220015cf72c4327d98684e8bc47ffa7cf5308
ZLIB=1.3.1
ZLIB_SHA256=9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23
TERMS_SHA256=bd9f363c5ea11ef723d0304cddacb5273c43c0e1194097c7a045d05273635418
adapter="$(cd "$(dirname "$0")" && pwd)/openh264.c"
# shellcheck disable=SC2054 # the commas belong to the options
CONFIGURE=(
  --enable-shared --disable-static --disable-programs --disable-doc --disable-autodetect --disable-debug
  --enable-network --disable-everything --disable-avdevice --disable-avfilter --enable-zlib
  --enable-protocol=file,tcp,udp,rtp,http
  --enable-demuxer=mov,matroska,nut,avi,mpegts,h264,hevc,image2,mjpeg,rtsp,rtp,sdp
  --enable-decoder=h264,hevc,mjpeg,png,rawvideo,mpeg4,vp9,ffv1
  --enable-parser=h264,hevc,mjpeg,png,vp9
  --enable-encoder=png,mjpeg --enable-muxer=mp4
)

# Downloads $1 to $2 and fails unless it has the SHA-256 $3.
download() {
  curl --proto '=https' --tlsv1.2 -sSfL --retry 10 --retry-delay 20 --retry-all-errors --connect-timeout 30 -o "$2" "$1"
  if command -v sha256sum >/dev/null; then
    echo "$3  $2" | sha256sum -c -
  else
    echo "$3  $2" | shasum -a 256 -c -
  fi
}

sources() {
  download "$URL" "$1/ffmpeg-source-$VERSION.tar.gz" "$SHA256"
  if [[ $2 != mac ]]; then
    download "https://github.com/cisco/openh264/archive/$OPENH264.tar.gz" "$1/openh264-$OPENH264.tar.gz" "$OPENH264_SHA256"
    download https://www.openh264.org/BINARY_LICENSE.txt "$1/OPENH264-BINARY-LICENSE.txt" "$TERMS_SHA256"
    cp "$adapter" "$1/openh264.c"
  fi
  if [[ $2 == win || $2 == source ]]; then
    download "https://zlib.net/fossils/zlib-$ZLIB.tar.gz" "$1/zlib-$ZLIB.tar.gz" "$ZLIB_SHA256"
  fi
}

os="${1:-}"
if [[ $os == notice ]]; then
  cat <<NOTICE
ax-devil uses FFmpeg $VERSION under LGPL version 2.1 or later. The five shared libraries
in resources/bin (Contents/Resources/bin on macOS) can be replaced with compatible versions.
See FFMPEG-LICENSE.txt beside them. Source: ffmpeg-source-$VERSION.tar.gz ($URL).
Linux and Windows include only an adapter (openh264.c) built against the OpenH264 headers
(openh264-$OPENH264.tar.gz). The optional Cisco module is not distributed with ax-devil.
See OPENH264-BINARY-LICENSE.txt for its terms.
Windows also includes zlib (zlib-$ZLIB.tar.gz). macOS uses system VideoToolbox.
Build instructions and exact configure flags: scripts/ffmpeg-build.sh in the tagged source.
NOTICE
  exit 0
fi

prefix="${2:?usage: scripts/ffmpeg-build.sh linux|win|mac|source DIR}"
mkdir -p "$prefix"
if [[ $os == source ]]; then
  sources "$prefix" source
  exit 0
fi
case "$os" in
linux | win | mac) ;;
*) echo "Unknown FFmpeg target: $os" >&2; exit 2 ;;
esac
if [[ -n $(ls -A "$prefix" 2>/dev/null) ]]; then
  echo "$prefix is not empty" >&2
  exit 1
fi
prefix="$(cd "$prefix" && pwd)"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
sources "$work" "$os"
cd "$work"
for archive in *.tar.gz; do tar -xzf "$archive"; done
jobs="$(sysctl -n hw.ncpu 2>/dev/null || nproc)"
if [[ $os == mac ]]; then
  CONFIGURE+=(--install-name-dir=@rpath --enable-encoder=h264_videotoolbox --enable-videotoolbox)
else
  cross=''
  libs='-ldl -lpthread'
  if [[ $os == win ]]; then
    if [[ $(uname -s) == Linux ]]; then cross=x86_64-w64-mingw32-; fi
    libs=''
    make -C "zlib-$ZLIB" -j"$jobs" -f win32/Makefile.gcc PREFIX="$cross" libz.a
    CONFIGURE+=(--target-os=mingw32 --arch=x86_64 --cross-prefix="$cross" --pkg-config=pkg-config
      "--extra-cflags=-I$work/zlib-$ZLIB" "--extra-ldflags=-L$work/zlib-$ZLIB -static")
  fi
  make -C "openh264-$OPENH264" PREFIX="$work/deps" install-headers
  mkdir -p deps/lib/pkgconfig
  "${cross}gcc" -O2 -fPIC -I deps/include -c openh264.c -o adapter.o
  "${cross}ar" crs deps/lib/libopenh264.a adapter.o
  cat > deps/lib/pkgconfig/openh264.pc <<PC
Name: OpenH264
Description: ax-devil optional Cisco module adapter
Version: 2.7.0
Cflags: -I$work/deps/include
Libs: -L$work/deps/lib -lopenh264 $libs
PC
  export PKG_CONFIG_LIBDIR="$work/deps/lib/pkgconfig"
  unset PKG_CONFIG_PATH
  CONFIGURE+=(--enable-libopenh264 --enable-encoder=libopenh264 --extra-version=ax-devil-optional-openh264)
fi

cd "FFmpeg-n$VERSION"
./configure --prefix="$prefix" "${CONFIGURE[@]}" | tee "$work/configure.log"
# A GPL or non-free build must never ship; the summary names the license.
grep -q '^License: LGPL version 2.1 or later' "$work/configure.log" || {
  echo "configure did not report an LGPL build" >&2
  exit 1
}
make -j"$jobs"
make install
if [[ $os == win ]]; then
  # FFmpeg installs MSVC import libraries beside the DLLs; ffmpeg-sys looks in lib.
  mv "$prefix"/bin/*.lib "$prefix/lib/"
fi
{
  echo "ax-devil uses FFmpeg $VERSION under LGPL version 2.1 or later."
  cat COPYING.LGPLv2.1
  if [[ $os != mac ]]; then
    echo "OpenH264 ($OPENH264)"
    cat "$work/openh264-$OPENH264/LICENSE"
    printf '\n\n'
    cat "$work/OPENH264-BINARY-LICENSE.txt"
  fi
  if [[ $os == win ]]; then
    printf '\n\nzlib %s\n' "$ZLIB"
    cat "$work/zlib-$ZLIB/LICENSE"
  fi
} > "$prefix/LICENSE.txt"
