/* SPDX-FileCopyrightText: Axis Communications AB <https://www.axis.com/> */

// FFmpeg links these entry points even for playback. Resolve them only on MP4
// export, from the verified module selected by the backend at startup.
#include <stdlib.h>
#ifdef _WIN32
#include <windows.h>
#else
#include <dlfcn.h>
#include <pthread.h>
#endif

#include <wels/codec_api.h>
#include <wels/codec_ver.h>

static int (*f_create)(ISVCEncoder **);
static void (*f_destroy)(ISVCEncoder *);

#ifdef _WIN32
static BOOL CALLBACK load_codec(PINIT_ONCE once, PVOID parameter, PVOID *context) {
    wchar_t path[32768];
    DWORD size = GetEnvironmentVariableW(L"AX_DEVIL_OPENH264", path, 32768);
    if (size && size < 32768) {
        HMODULE module = LoadLibraryExW(path, NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (module) {
            f_create = (void *)GetProcAddress(module, "WelsCreateSVCEncoder");
            f_destroy = (void *)GetProcAddress(module, "WelsDestroySVCEncoder");
        }
    }
    return TRUE;
}
#else
static void load_codec(void) {
    const char *path = getenv("AX_DEVIL_OPENH264");
    if (path && path[0] == '/') {
        void *module = dlopen(path, RTLD_NOW | RTLD_LOCAL);
        if (module) {
            f_create = dlsym(module, "WelsCreateSVCEncoder");
            f_destroy = dlsym(module, "WelsDestroySVCEncoder");
        }
    }
}
#endif

int WelsCreateSVCEncoder(ISVCEncoder **encoder) {
#ifdef _WIN32
    static INIT_ONCE f_once = INIT_ONCE_STATIC_INIT;
    if (!InitOnceExecuteOnce(&f_once, load_codec, NULL, NULL))
        return 1;
#else
    static pthread_once_t f_once = PTHREAD_ONCE_INIT;
    if (pthread_once(&f_once, load_codec))
        return 1;
#endif
    return f_create && f_destroy ? f_create(encoder) : 1;
}

void WelsDestroySVCEncoder(ISVCEncoder *encoder) {
    f_destroy(encoder);
}

// The ABI against which FFmpeg's configure checks the adapter.
OpenH264Version WelsGetCodecVersion(void) {
    return g_stCodecVersion;
}
