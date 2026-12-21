#!/usr/bin/env python3
"""Виправлення коду Node.js для збирання під Android (викликає build-node-android.sh; повторний запуск нічого не ламає).

Збирання Node під Android перевіряють лише на Linux, тож на macOS дещо не сходиться: gyp вважає, що інструменти,
які працюють під час збирання (torque, mksnapshot, js2c), теж для Android, і дає їм файли Linux.

    python3 patch-node-android.py <тека з кодом Node>
"""
import os
import sys


PATCHES = [
    # V8: обробник пасток WebAssembly вимикаємо й для mksnapshot на комп'ютері, щоб знімок збігався з тим, що
    # працює на Android (https://github.com/nodejs/node/issues/36287; android-patches/ робить це лише на Linux).
    ('deps/v8/src/trap-handler/trap-handler.h',
     '\n#if V8_OS_ANDROID && V8_TRAP_HANDLER_SUPPORTED',
     '\n// zdybanka: Android — без обробника пасток\n'
     '#undef V8_TRAP_HANDLER_SUPPORTED\n#define V8_TRAP_HANDLER_SUPPORTED false\n#undef V8_TRAP_HANDLER_VIA_SIMULATOR\n'
     '#if V8_OS_ANDROID && V8_TRAP_HANDLER_SUPPORTED'),
    # V8: інструментам на комп'ютері під macOS — platform-darwin.cc (його додає умова host_os=="mac"), а не linux.
    ('tools/v8_gypfiles/v8.gyp',
     """            ['_toolset=="host"', {
              'sources': [
                '<(V8_ROOT)/src/base/debug/stack_trace_posix.cc',
                '<(V8_ROOT)/src/base/platform/platform-linux.cc',
              ],
            }, {
              'sources': [
                '<(V8_ROOT)/src/base/debug/stack_trace_android.cc',""",
     """            ['_toolset=="host" and host_os=="linux"', {  # zdybanka: host_os mac
              'sources': [
                '<(V8_ROOT)/src/base/debug/stack_trace_posix.cc',
                '<(V8_ROOT)/src/base/platform/platform-linux.cc',
              ],
            }],
            ['_toolset=="target"', {
              'sources': [
                '<(V8_ROOT)/src/base/debug/stack_trace_android.cc',"""),
    # V8: вбудовані функції (embedded builtins) генерує mksnapshot на комп'ютері, і можливості процесора бере з
    # компілятора комп'ютера. На Mac з Apple Silicon це JSCVT (ARMv8.3), DOTPROD, LSE і PMULL, тож у libnode.so
    # потрапляли інструкції, яких немає в багатьох телефонах (Cortex-A55/A78, як у Motorola g75): вузол падав
    # одразу після запуску з SIGILL. Для Android вбудовані функції — лише з базового ARMv8; решту V8 визначає
    # на самому телефоні під час роботи.
    ('deps/v8/src/codegen/arm64/assembler-arm64.cc',
     """constexpr unsigned CpuFeaturesFromCompiler() {
  unsigned features = 0;
#if defined(__ARM_FEATURE_JCVT) && !defined(V8_TARGET_OS_IOS)""",
     """constexpr unsigned CpuFeaturesFromCompiler() {
  unsigned features = 0;
#if defined(V8_TARGET_OS_ANDROID)  // zdybanka: знімок для телефонів, зроблений на Mac, — без можливостей Mac
  return features;
#endif
#if defined(__ARM_FEATURE_JCVT) && !defined(V8_TARGET_OS_IOS)"""),
    # libuv: js2c на комп'ютері під macOS — з файлами Apple, а не Android.
    ('deps/uv/uv.gyp',
     """        [ 'OS=="android"', {
          'defines': [
            '_GNU_SOURCE',
          ],
          'sources': [
            '<@(uv_sources_android)',
          ],""",
     """        [ 'OS=="android"', {  # zdybanka: host_os mac
          'target_conditions': [
            ['_toolset=="target" or host_os!="mac"', {
              'defines': [ '_GNU_SOURCE' ],
              'sources': [ '<@(uv_sources_android)' ],
            }, {
              'defines': [ '_DARWIN_USE_64_BIT_INODE=1', '_DARWIN_UNLIMITED_SELECT=1' ],
              'sources': [ '<@(uv_sources_apple)', '<@(uv_sources_bsd_common)' ],
            }],
          ],"""),
    # zlib: можливості процесора на Android — через getauxval, як на Linux (bionic це вміє); інакше потрібна
    # бібліотека cpufeatures з NDK, якої gyp не підключає.
    ('deps/zlib/zlib.gyp',
     """                ['OS=="android"', {
                  'defines': [ 'ARMV8_OS_ANDROID' ],
                }],
                ['OS=="linux" or OS=="openharmony"', {
                  'defines': [ 'ARMV8_OS_LINUX' ],
                }],""",
     """                ['OS=="linux" or OS=="openharmony" or OS=="android"', {  # zdybanka: getauxval
                  'defines': [ 'ARMV8_OS_LINUX' ],
                }],"""),
    ('deps/zlib/zlib.gyp',
     """                  ['OS=="android"', {
                    'defines': [ 'ARMV8_OS_ANDROID' ],
                  }],
                  ['OS=="linux" or OS=="openharmony"', {
                    'defines': [ 'ARMV8_OS_LINUX' ],
                  }],""",
     """                  ['OS=="linux" or OS=="openharmony" or OS=="android"', {  # zdybanka: getauxval
                    'defines': [ 'ARMV8_OS_LINUX' ],
                  }],"""),
]


def main(src):
    for rel, old, new in PATCHES:
        path = os.path.join(src, rel)
        with open(path, encoding='utf-8') as f:
            text = f.read()
        # уже виправлено — і під старою назвою позначки (код Node, виправлений до перейменування застосунку,
        # лежить у кеші збирання: виправляти його знову означало б збирати Node наново, а це година)
        if new in text or new.replace('zdybanka:', 'freetter:') in text:
            continue
        if text.count(old) != 1:
            sys.exit(f'Не вдалося виправити {rel}: код Node змінився, перевірте patch-node-android.py')
        with open(path, 'w', encoding='utf-8') as f:
            f.write(text.replace(old, new))
        print(f'Виправлено: {rel}')


if __name__ == '__main__':
    main(sys.argv[1])
