"""Conservative estimate of reclaimable memory before each expensive process."""
import platform
import re
import subprocess
import time


def available():
    system = platform.system()
    if system == "Darwin":
        report = subprocess.check_output(["vm_stat"], text=True)
        page = int(re.search(r"page size of (\d+) bytes", report)[1])
        return sum(int(re.search(rf"Pages {name}:\s+(\d+)", report)[1])
                   for name in ("free", "inactive", "speculative")) * page
    if system == "Linux":
        with open("/proc/meminfo", encoding="ascii") as info:
            return int(re.search(r"MemAvailable:\s+(\d+)", info.read())[1]) * 1024
    if system == "Windows":
        kib = subprocess.check_output(["powershell", "-NoProfile", "-Command",
            "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory"], text=True)
        return int(kib.strip()) * 1024
    raise RuntimeError(f"No memory probe for {system}")


def wait_for_memory():
    while True:
        free = available()
        if free >= 2 * 1024**3:
            return
        print(f"Waiting for 2 GiB available ({free / 1024**3:.2f} GiB)", flush=True)
        time.sleep(20)
