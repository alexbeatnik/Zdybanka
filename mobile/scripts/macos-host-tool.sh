#!/bin/sh
# Збирання Node для Android на macOS (див. build-node-android.sh). gyp пише команди для інструментів, що працюють
# під час збирання на самому Mac (torque, mksnapshot тощо), як для Linux: GNU ar з тонкими архівами й ключі
# компонувальника GNU. Цей скрипт перекладає їх для інструментів Xcode.
#   macos-host-tool.sh cc|c++ <аргументи clang>
#   macos-host-tool.sh ar <ключі> <архів> <файли або @список>
mode="$1"
shift
case "$mode" in
  ar)
    shift # ключі (crs, crsT): libtool завжди робить звичайний архів
    out="$1"
    shift
    rm -f "$out"
    case "$1" in
      @*) exec libtool -static -no_warning_for_no_symbols -o "$out" -filelist "${1#@}" ;;
      *) exec libtool -static -no_warning_for_no_symbols -o "$out" "$@" ;;
    esac
    ;;
  cc | c++)
    tool=clang
    [ "$mode" = c++ ] && tool=clang++
    whole=0
    link=1 # компонування (без -c): abseil у V8 бере часовий пояс з CoreFoundation
    for a; do
      shift
      case "$a" in
        -Wl,--whole-archive) whole=1; continue ;;
        -Wl,--no-whole-archive) whole=0; continue ;;
        -Wl,--* | -Wl,-z,* | -Wl,-soname* | -Wl,-Bsymbolic* | -Wl,-rpath=* | -lrt) continue ;;
        *.a)
          if [ "$whole" = 1 ]; then
            set -- "$@" "-Wl,-force_load,$a"
            continue
          fi
          ;;
      esac
      [ "$a" = -c ] && link=0
      set -- "$@" "$a"
    done
    [ "$link" = 1 ] && set -- "$@" -framework CoreFoundation
    exec xcrun "$tool" "$@"
    ;;
  *)
    echo "macos-host-tool.sh: cc, c++ або ar" >&2
    exit 1
    ;;
esac
