"""
Core system monitoring engine for System Resource Monitor.

Collects real-time hardware, OS, network, disk, and process metrics on Windows
using `psutil` and the Python standard library. Unavailable sensors,
unmounted drives, and permission-restricted processes are handled gracefully
by returning `None` or an unavailable status rather than raising errors.
"""

from __future__ import annotations

from datetime import datetime, timezone
import os
import platform
import socket
import threading
import time
from typing import Any

import psutil

# Binary unit conversion constants (1 MiB = 1024^2 bytes, 1 GiB = 1024^3 bytes).
_BYTES_PER_MB = 1024**2
_BYTES_PER_GB = 1024**3

# Exceptions commonly raised by psutil or the OS when metrics are restricted
# or unavailable (e.g., empty drives, protected Windows services, disabled counters).
_PSUTIL_SAFE_ERRORS = (
    psutil.Error,
    PermissionError,
    OSError,
    NotImplementedError,
    RuntimeError,
    AttributeError,
    ValueError,
)

# Thread-safe state for computing actual network throughput between readings.
_net_lock = threading.Lock()
_net_state: dict[str, Any] = {
    "counters": None,
    "timestamp": None,
}

# Thread-safe flag for priming per-process CPU percentage measurements once.
_proc_lock = threading.Lock()
_proc_primed = False


def _round_val(value: int | float | None, digits: int = 2) -> float | None:
    """Round a numeric value if present, otherwise return None."""
    if value is None:
        return None
    return round(float(value), digits)


def _bytes_to_mb(value: int | float | None, digits: int = 2) -> float | None:
    """Convert a byte count to megabytes (MiB), returning None if unavailable."""
    if value is None:
        return None
    return round(float(value) / _BYTES_PER_MB, digits)


def _bytes_to_gb(value: int | float | None, digits: int = 2) -> float | None:
    """Convert a byte count to gigabytes (GiB), returning None if unavailable."""
    if value is None:
        return None
    return round(float(value) / _BYTES_PER_GB, digits)


def _format_uptime(seconds: float | None) -> str | None:
    """Format an uptime duration in seconds as 'Xd Xh Xm Xs'."""
    if seconds is None:
        return None
    total_seconds = max(0, int(seconds))
    days, rem = divmod(total_seconds, 86400)
    hours, rem = divmod(rem, 3600)
    minutes, secs = divmod(rem, 60)
    return f"{days}d {hours}h {minutes}m {secs}s"


def get_cpu_info(interval: float | None = 0.1) -> dict[str, Any]:
    """Collect CPU utilization, physical/logical core counts, and clock frequency.

    Args:
        interval: Sampling window in seconds passed to `psutil.cpu_percent`.
            Defaults to `0.1` so single calls return a real reading instead of `0.0`.
            Pass `None` for non-blocking delta calculation in a polling loop.

    Returns:
        A dictionary containing overall and per-core CPU utilization percentages,
        physical and logical core counts, and current/min/max CPU frequencies in MHz.
    """
    utilization_percent: float | None = None
    per_core_percent: list[float] | None = None

    try:
        if interval is not None and interval > 0:
            # Prime per-core counters immediately before the blocking interval so
            # both overall and per-core readings cover the same sampling window.
            psutil.cpu_percent(interval=None, percpu=True)
            utilization_percent = _round_val(psutil.cpu_percent(interval=interval))
            per_core_raw = psutil.cpu_percent(interval=None, percpu=True)
        else:
            utilization_percent = _round_val(psutil.cpu_percent(interval=None))
            per_core_raw = psutil.cpu_percent(interval=None, percpu=True)

        per_core_percent = [round(float(val), 2) for val in per_core_raw]
    except _PSUTIL_SAFE_ERRORS:
        pass

    physical_cores: int | None = None
    logical_cores: int | None = None
    try:
        physical_cores = psutil.cpu_count(logical=False)
        logical_cores = psutil.cpu_count(logical=True)
    except _PSUTIL_SAFE_ERRORS:
        pass

    freq_current: float | None = None
    freq_min: float | None = None
    freq_max: float | None = None
    try:
        freq = psutil.cpu_freq(percpu=False)
        if freq is not None:
            freq_current = _round_val(freq.current)
            freq_min = _round_val(freq.min)
            freq_max = _round_val(freq.max)
    except _PSUTIL_SAFE_ERRORS:
        pass

    return {
        "utilization_percent": utilization_percent,
        "per_core_percent": per_core_percent,
        "physical_cores": physical_cores,
        "logical_cores": logical_cores,
        "frequency_mhz": {
            "current": freq_current,
            "min": freq_min,
            "max": freq_max,
        },
    }


def get_memory_info() -> dict[str, Any]:
    """Collect physical RAM and swap memory statistics.

    Returns:
        A dictionary containing total, available, used, and free RAM (in both
        bytes and GB), RAM utilization percentage, and swap memory details.
    """
    ram_data: dict[str, Any] = {
        "total_bytes": None,
        "available_bytes": None,
        "used_bytes": None,
        "free_bytes": None,
        "total_gb": None,
        "available_gb": None,
        "used_gb": None,
        "free_gb": None,
        "utilization_percent": None,
    }

    try:
        mem = psutil.virtual_memory()
        ram_data.update(
            {
                "total_bytes": int(mem.total),
                "available_bytes": int(mem.available),
                "used_bytes": int(mem.used),
                "free_bytes": int(mem.free),
                "total_gb": _bytes_to_gb(mem.total),
                "available_gb": _bytes_to_gb(mem.available),
                "used_gb": _bytes_to_gb(mem.used),
                "free_gb": _bytes_to_gb(mem.free),
                "utilization_percent": _round_val(mem.percent),
            }
        )
    except _PSUTIL_SAFE_ERRORS:
        pass

    swap_data: dict[str, Any] = {
        "total_bytes": None,
        "used_bytes": None,
        "free_bytes": None,
        "total_gb": None,
        "used_gb": None,
        "free_gb": None,
        "utilization_percent": None,
    }

    try:
        swap = psutil.swap_memory()
        swap_data.update(
            {
                "total_bytes": int(swap.total),
                "used_bytes": int(swap.used),
                "free_bytes": int(swap.free),
                "total_gb": _bytes_to_gb(swap.total),
                "used_gb": _bytes_to_gb(swap.used),
                "free_gb": _bytes_to_gb(swap.free),
                "utilization_percent": _round_val(swap.percent),
            }
        )
    except _PSUTIL_SAFE_ERRORS:
        pass

    return {
        **ram_data,
        "swap": swap_data,
    }


def get_disk_info() -> dict[str, Any]:
    """Collect disk space usage per partition, aggregate totals, and disk I/O counters.

    Handles Windows-specific inaccessible drives (such as empty optical drives
    or permission-restricted volumes) without failing the entire collection.

    Returns:
        A dictionary containing aggregate disk totals and utilization, a list of
        detected partitions with per-drive usage, and system-wide disk I/O counters.
    """
    partitions_info: list[dict[str, Any]] = []
    seen_mountpoints: set[str] = set()
    agg_total = 0
    agg_used = 0
    agg_free = 0
    has_accessible_disk = False

    try:
        partitions = psutil.disk_partitions(all=False)
    except _PSUTIL_SAFE_ERRORS:
        partitions = []

    for part in partitions:
        entry: dict[str, Any] = {
            "device": part.device,
            "mountpoint": part.mountpoint,
            "fstype": part.fstype or None,
            "opts": part.opts or None,
            "accessible": False,
            "total_bytes": None,
            "used_bytes": None,
            "free_bytes": None,
            "total_gb": None,
            "used_gb": None,
            "free_gb": None,
            "utilization_percent": None,
        }

        try:
            usage = psutil.disk_usage(part.mountpoint)
            entry.update(
                {
                    "accessible": True,
                    "total_bytes": int(usage.total),
                    "used_bytes": int(usage.used),
                    "free_bytes": int(usage.free),
                    "total_gb": _bytes_to_gb(usage.total),
                    "used_gb": _bytes_to_gb(usage.used),
                    "free_gb": _bytes_to_gb(usage.free),
                    "utilization_percent": _round_val(usage.percent),
                }
            )
            if part.mountpoint not in seen_mountpoints:
                seen_mountpoints.add(part.mountpoint)
                agg_total += int(usage.total)
                agg_used += int(usage.used)
                agg_free += int(usage.free)
                has_accessible_disk = True
        except (PermissionError, OSError, psutil.Error) as exc:
            # Empty optical drives or restricted volumes on Windows raise
            # PermissionError / OSError; record as unavailable and continue.
            entry["error"] = str(exc)

        partitions_info.append(entry)

    agg_percent: float | None = None
    if has_accessible_disk and agg_total > 0:
        agg_percent = round((agg_used / agg_total) * 100.0, 2)

    io_data: dict[str, Any] = {
        "read_count": None,
        "write_count": None,
        "read_bytes": None,
        "write_bytes": None,
        "read_mb": None,
        "write_mb": None,
        "read_time_ms": None,
        "write_time_ms": None,
    }

    try:
        disk_io = psutil.disk_io_counters()
        if disk_io is not None:
            io_data.update(
                {
                    "read_count": int(disk_io.read_count),
                    "write_count": int(disk_io.write_count),
                    "read_bytes": int(disk_io.read_bytes),
                    "write_bytes": int(disk_io.write_bytes),
                    "read_mb": _bytes_to_mb(disk_io.read_bytes),
                    "write_mb": _bytes_to_mb(disk_io.write_bytes),
                    "read_time_ms": int(getattr(disk_io, "read_time", 0)),
                    "write_time_ms": int(getattr(disk_io, "write_time", 0)),
                }
            )
    except _PSUTIL_SAFE_ERRORS:
        pass

    return {
        "total_bytes": agg_total if has_accessible_disk else None,
        "used_bytes": agg_used if has_accessible_disk else None,
        "free_bytes": agg_free if has_accessible_disk else None,
        "total_gb": _bytes_to_gb(agg_total) if has_accessible_disk else None,
        "used_gb": _bytes_to_gb(agg_used) if has_accessible_disk else None,
        "free_gb": _bytes_to_gb(agg_free) if has_accessible_disk else None,
        "utilization_percent": agg_percent,
        "partitions": partitions_info,
        "io_counters": io_data,
    }


def get_network_info(sample_interval: float = 0.2) -> dict[str, Any]:
    """Collect cumulative network I/O counters and real-time upload/download speeds.

    Uses elapsed monotonic time between consecutive calls to compute actual
    upload and download rates. On the very first call (when no baseline exists),
    samples over `sample_interval` seconds so speeds are immediately accurate.

    Args:
        sample_interval: Fallback sampling delay in seconds used only when no
            prior baseline reading exists or when calls occur too close together.

    Returns:
        A dictionary containing total bytes/packets sent and received, error/drop
        counts, and upload/download speeds in bytes/sec and KB/sec.
    """
    result: dict[str, Any] = {
        "bytes_sent": None,
        "bytes_recv": None,
        "mb_sent": None,
        "mb_recv": None,
        "packets_sent": None,
        "packets_recv": None,
        "errors_in": None,
        "errors_out": None,
        "drop_in": None,
        "drop_out": None,
        "upload_bytes_per_sec": None,
        "download_bytes_per_sec": None,
        "upload_kb_per_sec": None,
        "download_kb_per_sec": None,
    }

    with _net_lock:
        try:
            current_counters = psutil.net_io_counters()
            current_time = time.monotonic()
        except _PSUTIL_SAFE_ERRORS:
            return result

        if current_counters is None:
            return result

        prev_counters = _net_state["counters"]
        prev_time = _net_state["timestamp"]

        # If there is no prior reading (or elapsed time is negligible), take a
        # short baseline sample so the caller receives a real measured rate.
        if prev_counters is None or prev_time is None or (current_time - prev_time) < 0.05:
            if sample_interval > 0:
                prev_counters = current_counters
                prev_time = current_time
                time.sleep(sample_interval)
                try:
                    current_counters = psutil.net_io_counters()
                    current_time = time.monotonic()
                except _PSUTIL_SAFE_ERRORS:
                    return result
                if current_counters is None:
                    return result

        upload_bps: float | None = None
        download_bps: float | None = None

        if prev_counters is not None and prev_time is not None:
            elapsed = current_time - prev_time
            if elapsed > 0:
                sent_delta = max(0, int(current_counters.bytes_sent) - int(prev_counters.bytes_sent))
                recv_delta = max(0, int(current_counters.bytes_recv) - int(prev_counters.bytes_recv))
                upload_bps = sent_delta / elapsed
                download_bps = recv_delta / elapsed

        _net_state["counters"] = current_counters
        _net_state["timestamp"] = current_time

    result.update(
        {
            "bytes_sent": int(current_counters.bytes_sent),
            "bytes_recv": int(current_counters.bytes_recv),
            "mb_sent": _bytes_to_mb(current_counters.bytes_sent),
            "mb_recv": _bytes_to_mb(current_counters.bytes_recv),
            "packets_sent": int(current_counters.packets_sent),
            "packets_recv": int(current_counters.packets_recv),
            "errors_in": int(current_counters.errin),
            "errors_out": int(current_counters.errout),
            "drop_in": int(current_counters.dropin),
            "drop_out": int(current_counters.dropout),
            "upload_bytes_per_sec": _round_val(upload_bps),
            "download_bytes_per_sec": _round_val(download_bps),
            "upload_kb_per_sec": _round_val(upload_bps / 1024.0) if upload_bps is not None else None,
            "download_kb_per_sec": _round_val(download_bps / 1024.0) if download_bps is not None else None,
        }
    )
    return result


def get_process_info(
    limit: int = 15,
    sort_by: str = "cpu",
    include_idle: bool = False,
) -> dict[str, Any]:
    """Collect running process details including PID, name, CPU, and memory usage.

    Safely skips or records unavailable fields for processes that exit mid-scan
    or deny access due to Windows privilege boundaries.

    Args:
        limit: Maximum number of sorted processes to return. Pass `0` or `None`
            (if typed loosely) to return all collected processes.
        sort_by: Field used for sorting (`'cpu'`, `'memory'`, `'pid'`, or `'name'`).
        include_idle: Whether to include Windows PID 0 (`System Idle Process`).

    Returns:
        A dictionary containing `total_processes` and a sorted `processes` list.
    """
    global _proc_primed

    # Prime process CPU counters on the very first invocation so initial readings
    # reflect actual CPU activity rather than psutil's initial 0.0 baseline.
    with _proc_lock:
        if not _proc_primed:
            try:
                for proc in psutil.process_iter(attrs=["pid"]):
                    try:
                        proc.cpu_percent(interval=None)
                    except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
                        continue
                time.sleep(0.1)
            except _PSUTIL_SAFE_ERRORS:
                pass
            _proc_primed = True

    processes: list[dict[str, Any]] = []
    total_processes = 0
    attrs = ["pid", "name", "status", "cpu_percent", "memory_percent", "memory_info"]

    try:
        iterator = psutil.process_iter(attrs=attrs)
    except _PSUTIL_SAFE_ERRORS:
        return {"total_processes": 0, "processes": []}

    for proc in iterator:
        try:
            info = proc.info
            pid = info.get("pid")
            if pid is None:
                continue

            total_processes += 1
            if not include_idle and pid == 0:
                continue

            mem_info = info.get("memory_info")
            rss_bytes = int(mem_info.rss) if mem_info is not None and hasattr(mem_info, "rss") else None

            processes.append(
                {
                    "pid": int(pid),
                    "name": info.get("name") or "Unknown",
                    "status": info.get("status"),
                    "cpu_percent": _round_val(info.get("cpu_percent")),
                    "memory_percent": _round_val(info.get("memory_percent")),
                    "memory_rss_bytes": rss_bytes,
                    "memory_rss_mb": _bytes_to_mb(rss_bytes),
                }
            )
        except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess, PermissionError, OSError):
            # Processes can terminate or restrict access during enumeration.
            continue

    sort_key = sort_by.lower().strip() if isinstance(sort_by, str) else "cpu"
    if sort_key == "memory":
        processes.sort(
            key=lambda p: (
                p["memory_percent"] is not None,
                p["memory_percent"] if p["memory_percent"] is not None else -1.0,
            ),
            reverse=True,
        )
    elif sort_key == "pid":
        processes.sort(key=lambda p: p["pid"])
    elif sort_key == "name":
        processes.sort(key=lambda p: (p["name"] or "").lower())
    else:
        processes.sort(
            key=lambda p: (
                p["cpu_percent"] is not None,
                p["cpu_percent"] if p["cpu_percent"] is not None else -1.0,
            ),
            reverse=True,
        )

    if limit and limit > 0:
        processes = processes[:limit]

    return {
        "total_processes": total_processes,
        "processes": processes,
    }


def get_system_info() -> dict[str, Any]:
    """Collect operating system, host, Python runtime, processor, and uptime metadata.

    Returns:
        A dictionary containing OS identification, computer name, Python version,
        processor description and core counts, system boot time, and uptime.
    """
    os_name = platform.system() or None
    os_release = platform.release() or None
    os_version = platform.version() or None
    os_platform = platform.platform() or None
    architecture = platform.machine() or None

    computer_name: str | None = None
    try:
        computer_name = platform.node() or socket.gethostname() or None
    except OSError:
        pass

    processor = platform.processor() or os.environ.get("PROCESSOR_IDENTIFIER") or None

    physical_cores: int | None = None
    logical_cores: int | None = None
    try:
        physical_cores = psutil.cpu_count(logical=False)
        logical_cores = psutil.cpu_count(logical=True)
    except _PSUTIL_SAFE_ERRORS:
        pass

    boot_time_iso: str | None = None
    uptime_seconds: int | None = None
    try:
        boot_ts = psutil.boot_time()
        boot_dt = datetime.fromtimestamp(boot_ts, tz=timezone.utc).astimezone()
        boot_time_iso = boot_dt.isoformat(timespec="seconds")
        uptime_seconds = max(0, int(time.time() - boot_ts))
    except _PSUTIL_SAFE_ERRORS:
        pass

    return {
        "os": os_name,
        "os_release": os_release,
        "os_version": os_version,
        "os_platform": os_platform,
        "architecture": architecture,
        "computer_name": computer_name,
        "python_version": platform.python_version(),
        "python_implementation": platform.python_implementation(),
        "processor": processor,
        "physical_cores": physical_cores,
        "logical_cores": logical_cores,
        "boot_time": boot_time_iso,
        "uptime_seconds": uptime_seconds,
        "uptime_formatted": _format_uptime(uptime_seconds),
    }


def get_all_metrics(process_limit: int = 15, process_sort_by: str = "cpu") -> dict[str, Any]:
    """Collect a combined snapshot of all system resource metrics.

    Args:
        process_limit: Maximum number of top processes to include.
        process_sort_by: Sort field for processes (`'cpu'`, `'memory'`, `'pid'`, `'name'`).

    Returns:
        A unified dictionary containing a UTC timestamp and outputs from all
        monitoring functions.
    """
    return {
        "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "system": get_system_info(),
        "cpu": get_cpu_info(),
        "memory": get_memory_info(),
        "disk": get_disk_info(),
        "network": get_network_info(),
        "processes": get_process_info(limit=process_limit, sort_by=process_sort_by),
    }
