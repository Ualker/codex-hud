"""Optional benchmark sampler. Read reaped child CPU outside the measured HUDs."""

import json
import os
import sys


def linux():
    tick_ms = 1000 / os.sysconf("SC_CLK_TCK")

    def sample(pid):
        with open(f"/proc/{pid}/stat", "rb") as stream:
            # Field 2 (comm) can itself contain spaces or parentheses.
            fields = stream.read().rsplit(b") ", 1)[1].split()
        return (int(fields[16 - 3]) + int(fields[17 - 3])) * tick_ms

    return sample


def darwin():
    import ctypes as c

    # <sys/resource.h> RUSAGE_INFO_V1. Use kernel ticks, including on arm64.
    # ps -S can report the parent's CPU alone even after the child is reaped.
    class Usage(c.Structure):
        _fields_ = [
            ("uuid", c.c_uint8 * 16),
            ("parent", c.c_uint64 * 10),
            ("child_user", c.c_uint64),
            ("child_system", c.c_uint64),
            ("other_child_fields", c.c_uint64 * 4),
        ]

    ticks = (c.c_uint32 * 2)()
    if c.CDLL(None).mach_timebase_info(c.byref(ticks)) != 0:
        raise RuntimeError("Could not read the Mach clock scale")
    tick_ms = ticks[0] / ticks[1] / 1_000_000
    read = c.CDLL("/usr/lib/libproc.dylib", use_errno=True).proc_pid_rusage
    read.argtypes = [c.c_int, c.c_int, c.POINTER(Usage)]

    def sample(pid):
        usage = Usage()
        if read(pid, 1, c.byref(usage)) != 0:
            code = c.get_errno()
            raise OSError(code, os.strerror(code))
        return (usage.child_user + usage.child_system) * tick_ms

    return sample


if __name__ == "__main__":
    sample = {"darwin": darwin, "linux": linux}[sys.platform]()
    available = sys.argv[1:2] == ["--available"]
    results = []
    for pid in sys.argv[2 if available else 1:]:
        try:
            results.append(sample(int(pid)))
        except (OSError, IndexError, ValueError):
            if not available:
                raise
            results.append(None)
    print(json.dumps(results))
