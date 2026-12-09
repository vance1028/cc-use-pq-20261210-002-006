#define _GNU_SOURCE
#include <dlfcn.h>
#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef BENCH_SHIFT
#define BENCH_SHIFT 0
#endif

static uint64_t local_tick(unsigned int source, unsigned int milliseconds) {
    uint64_t origin = source == 1 ? 9007199254742000ULL : 9007199254755000ULL;
    return origin + milliseconds;
}

static uintptr_t address_of(void (*function)(void)) {
    Dl_info info;
    if (dladdr((const void *)function, &info) == 0) exit(9);
    return (uintptr_t)function - (uintptr_t)info.dli_fbase;
}

static int lane;
static unsigned int cycle_no;
static unsigned int planned_ms;

static void event(unsigned int source, const char *type, unsigned int ms,
                  uintptr_t address, int argument, uint64_t reference) {
    bool scoped = strcmp(type, "sync") != 0 && strcmp(type, "loss") != 0;
    printf("%u %s %d %u %" PRIu64 " %" PRIuPTR " %d %" PRIu64 "\n",
           source, type, scoped ? lane : 0, scoped ? cycle_no : 0,
           local_tick(source, ms), address, argument, reference);
}

__attribute__((noinline)) void ls_drive(void) {
    event(2, "drive", planned_ms, address_of(ls_drive), 0, 0);
}

__attribute__((noinline)) void ls_settle(void) {
    event(2, "settle", planned_ms, address_of(ls_settle), 0, 0);
}

__attribute__((noinline)) void ls_finish(void) {
    event(2, "finish", planned_ms, address_of(ls_finish), 0, 0);
}

__attribute__((noinline)) void ls_cancel(void) {
    event(2, "finish", planned_ms, address_of(ls_cancel), 1, 0);
}

static void anchors(unsigned int ms, uint64_t reference, bool firmware) {
    event(1, "sync", ms, 0, 0, reference);
    if (firmware) event(2, "sync", ms, 0, 0, reference);
}

static void play(int line, unsigned int number, unsigned int start, int target, const char *mode) {
    lane = line;
    cycle_no = number;
    event(1, "request", start, 0, target, 0);
    event(1, "level", start + 2, 0, target - 24, 0);
    planned_ms = start + 3 + (line == 1 ? BENCH_SHIFT : 0);
    ls_drive();
    if (strcmp(mode, "loss") == 0 && line == 1) {
        event(2, "loss", start + 10, 0, 2, 0);
    }
    event(1, "level", start + 12, 0, target - 3, 0);
    planned_ms = start + 14 + (line == 1 ? BENCH_SHIFT : 0);
    if (strcmp(mode, "cancel") == 0 && line == 1) {
        ls_cancel();
        return;
    }
    ls_settle();
    event(1, "level", start + 18, 0, target, 0);
    planned_ms = start + 21 + (line == 1 ? BENCH_SHIFT : 0);
    ls_finish();
}

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    const char *mode = argv[1];
    bool fixed = strcmp(mode, "unsynced") != 0;
    anchors(0, 1000000000ULL, true);
    play(1, 1, 5, 180, mode);
    play(2, 1, 40, 120, mode);
    anchors(75, strcmp(mode, "drift") == 0 ? 1081000000ULL : 1075000000ULL, fixed);
    return ferror(stdout) ? 3 : 0;
}
