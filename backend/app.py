"""
Flask web server for System Resource Monitor.

Serves the frontend dashboard (`frontend/templates/index.html` and static assets
from `frontend/static`) and exposes JSON REST API endpoints backed by the
real-time `psutil` collectors in `monitor.py`.
"""

from __future__ import annotations

from datetime import datetime, timezone
import os
from typing import Any

from flask import Flask, jsonify, render_template, request
from werkzeug.exceptions import HTTPException

try:
    from monitor import (
        get_cpu_info,
        get_disk_info,
        get_memory_info,
        get_network_info,
        get_process_info,
        get_system_info,
    )
except ImportError:
    from backend.monitor import (
        get_cpu_info,
        get_disk_info,
        get_memory_info,
        get_network_info,
        get_process_info,
        get_system_info,
    )

# Resolve frontend directories relative to this file so Flask locates templates
# and static assets regardless of the working directory used to launch the app.
_BASE_DIR = os.path.dirname(os.path.abspath(__file__))
_FRONTEND_DIR = os.path.abspath(os.path.join(_BASE_DIR, "..", "frontend"))
_TEMPLATE_DIR = os.path.join(_FRONTEND_DIR, "templates")
_STATIC_DIR = os.path.join(_FRONTEND_DIR, "static")

app = Flask(
    __name__,
    template_folder=_TEMPLATE_DIR,
    static_folder=_STATIC_DIR,
    static_url_path="/static",
)

_ALLOWED_PROCESS_SORTS = {"cpu", "memory", "pid", "name"}


def _error_response(message: str, status_code: int = 500, details: str | None = None):
    """Build a consistent JSON error payload with the appropriate HTTP status."""
    payload: dict[str, Any] = {
        "status": "error",
        "error": message,
        "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }
    if details:
        payload["details"] = details
    return jsonify(payload), status_code


@app.route("/", methods=["GET"])
def index():
    """Serve the main System Resource Monitor dashboard page.

    Renders `frontend/templates/index.html`.
    """
    return render_template("index.html")


@app.route("/api/health", methods=["GET"])
def api_health():
    """Health check endpoint confirming that the Flask backend is running.

    Returns HTTP 200 with service status and current UTC timestamp.
    """
    return jsonify(
        {
            "status": "ok",
            "service": "System Resource Monitor",
            "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }
    ), 200


@app.route("/api/stats", methods=["GET"])
def api_stats():
    """Return real-time CPU, RAM, disk, and network statistics as JSON.

    Delegates all metric collection to `monitor.py` functions without caching
    or synthesizing values.
    """
    try:
        payload = {
            "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "cpu": get_cpu_info(),
            "memory": get_memory_info(),
            "disk": get_disk_info(),
            "network": get_network_info(),
        }
        return jsonify(payload), 200
    except Exception as exc:
        return _error_response("Failed to collect system statistics.", 500, str(exc))


@app.route("/api/processes", methods=["GET"])
def api_processes():
    """Return running process metrics (PID, name, CPU, and memory usage) as JSON.

    Supports optional query parameters:
      - `limit` (int, default 15): max processes to return (`0` for all).
      - `sort_by` (str, default `'cpu'`): `'cpu'`, `'memory'`, `'pid'`, or `'name'`.
      - `include_idle` (bool, default `false`): include PID 0 System Idle Process.
    """
    raw_limit = request.args.get("limit", default="15")
    try:
        limit = int(raw_limit)
        if limit < 0:
            return _error_response("Query parameter 'limit' must be non-negative.", 400)
    except ValueError:
        return _error_response("Query parameter 'limit' must be an integer.", 400)

    sort_by = request.args.get("sort_by", default="cpu").strip().lower()
    if sort_by not in _ALLOWED_PROCESS_SORTS:
        return _error_response(
            "Invalid 'sort_by' parameter. Allowed values: cpu, memory, pid, name.",
            400,
        )

    raw_idle = request.args.get("include_idle", default="false").strip().lower()
    include_idle = raw_idle in {"1", "true", "yes"}

    try:
        process_data = get_process_info(
            limit=limit,
            sort_by=sort_by,
            include_idle=include_idle,
        )
        return jsonify(
            {
                "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                **process_data,
            }
        ), 200
    except Exception as exc:
        return _error_response("Failed to collect running process list.", 500, str(exc))


@app.route("/api/system-info", methods=["GET"])
def api_system_info():
    """Return operating system, host, Python runtime, and processor info as JSON."""
    try:
        system_data = get_system_info()
        return jsonify(
            {
                "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                **system_data,
            }
        ), 200
    except Exception as exc:
        return _error_response("Failed to collect system information.", 500, str(exc))


@app.errorhandler(404)
def handle_not_found(exc: HTTPException):
    """Return a JSON 404 response for unknown API routes or missing resources."""
    if request.path.startswith("/api/"):
        return _error_response("API endpoint not found.", 404, str(exc))
    return exc


@app.errorhandler(405)
def handle_method_not_allowed(exc: HTTPException):
    """Return a JSON 405 response when an unsupported HTTP method is used."""
    if request.path.startswith("/api/"):
        return _error_response("HTTP method not allowed for this endpoint.", 405, str(exc))
    return exc


@app.errorhandler(Exception)
def handle_unexpected_error(exc: Exception):
    """Catch unhandled exceptions and return a structured JSON 500 error."""
    if isinstance(exc, HTTPException):
        if request.path.startswith("/api/"):
            return _error_response(exc.name, exc.code or 500, exc.description)
        return exc
    return _error_response("Internal server error.", 500, str(exc))


if __name__ == "__main__":
    # Bind strictly to localhost (127.0.0.1) so the dev server is not exposed publicly.
    app.run(host="127.0.0.1", port=5000, debug=False)
