/**
 * SYSWATCH – System Resource Monitor Frontend Controller
 *
 * Polls the Flask REST APIs (/api/stats, /api/processes, /api/system-info)
 * every 2 seconds, updates dashboard cards, tables, resource alerts, and
 * Chart.js live timelines using actual backend telemetry only.
 */

(() => {
    "use strict";

    const POLL_INTERVAL_MS = 2000;
    const MAX_HISTORY_POINTS = 30;
    const ALERT_THRESHOLD_PERCENT = 80;

    const VIEW_TITLES = {
        overview: "Overview",
        processes: "Processes",
        resources: "Resource Details",
        internal: "Internal Working",
        tests: "Test Results",
    };

    const state = {
        activeView: "overview",
        activeEngineTab: "cpu",
        pollTimerId: null,
        isPolling: false,
        latestStats: null,
        latestProcesses: [],
        totalProcesses: null,
        processSortBy: "cpu",
        processLimit: "15",
        processSearch: "",
        cpuChart: null,
        ramChart: null,
        hasApiError: false,
    };

    /* ----------------------------------------------------------------------
       DOM Helpers & Formatting Utilities
       ---------------------------------------------------------------------- */

    const $ = (id) => document.getElementById(id);

    function escapeHtml(value) {
        if (value === null || value === undefined) return "";
        return String(value)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function isAvailable(value) {
        return value !== null && value !== undefined && !Number.isNaN(value);
    }

    function formatNumber(value, decimals = 1, suffix = "") {
        if (!isAvailable(value)) return "Unavailable";
        return `${Number(value).toFixed(decimals)}${suffix}`;
    }

    function formatInteger(value) {
        if (!isAvailable(value)) return "Unavailable";
        return Number(value).toLocaleString();
    }

    function formatSpeed(kbPerSec) {
        if (!isAvailable(kbPerSec)) return "Unavailable";
        const kbps = Number(kbPerSec);
        if (kbps >= 1024) {
            return `${(kbps / 1024).toFixed(2)} MB/s`;
        }
        return `${kbps.toFixed(2)} KB/s`;
    }

    function formatDataAmount(mbValue) {
        if (!isAvailable(mbValue)) return "Unavailable";
        const mb = Number(mbValue);
        if (mb >= 1024) {
            return `${(mb / 1024).toFixed(2)} GB`;
        }
        return `${mb.toFixed(2)} MB`;
    }

    function setText(id, text) {
        const el = $(id);
        if (el) el.textContent = text;
    }

    function clampPercent(value) {
        if (!isAvailable(value)) return 0;
        return Math.max(0, Math.min(100, Number(value)));
    }

    /* ----------------------------------------------------------------------
       Live Clock
       ---------------------------------------------------------------------- */

    function updateClock() {
        const now = new Date();
        setText(
            "current-date",
            now.toLocaleDateString(undefined, {
                weekday: "short",
                year: "numeric",
                month: "short",
                day: "2-digit",
            })
        );
        setText(
            "current-time",
            now.toLocaleTimeString(undefined, {
                hour12: false,
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
            })
        );
    }

    /* ----------------------------------------------------------------------
       Sidebar & View Navigation
       ---------------------------------------------------------------------- */

    function switchView(viewName) {
        if (!VIEW_TITLES[viewName]) return;
        state.activeView = viewName;

        document.querySelectorAll(".nav-item").forEach((btn) => {
            btn.classList.toggle("active", btn.dataset.view === viewName);
        });

        document.querySelectorAll(".view-section").forEach((section) => {
            section.classList.toggle("active", section.id === `view-${viewName}`);
        });

        setText("current-view-title", VIEW_TITLES[viewName]);

        // Close mobile sidebar drawer after selection
        const sidebar = $("sidebar");
        if (sidebar) sidebar.classList.remove("open");

        if (viewName === "tests") {
            renderTestSuiteTable();
        } else if (viewName === "internal") {
            updateEngineLiveSample();
            const preview = $("internal-json-preview");
            if (preview && preview.textContent.startsWith("Select an endpoint")) {
                inspectApiEndpoint("/api/health");
            }
        }
    }

    function initNavigation() {
        document.querySelectorAll(".nav-item").forEach((btn) => {
            btn.addEventListener("click", () => switchView(btn.dataset.view));
        });

        document.querySelectorAll("[data-jump-view]").forEach((btn) => {
            btn.addEventListener("click", () => switchView(btn.dataset.jumpView));
        });

        const menuToggle = $("menu-toggle");
        const sidebar = $("sidebar");
        if (menuToggle && sidebar) {
            menuToggle.addEventListener("click", () => {
                sidebar.classList.toggle("open");
            });
        }
    }

    /* ----------------------------------------------------------------------
       Chart.js Initialization & Live Updates
       ---------------------------------------------------------------------- */

    function createHistoryChart(canvasId, fallbackId, lineColor, fillTopColor) {
        const canvas = $(canvasId);
        const fallback = $(fallbackId);
        if (!canvas) return null;

        if (typeof Chart === "undefined") {
            if (fallback) fallback.classList.remove("hidden");
            return null;
        }

        const ctx = canvas.getContext("2d");
        const gradient = ctx.createLinearGradient(0, 0, 0, 220);
        gradient.addColorStop(0, fillTopColor);
        gradient.addColorStop(1, "rgba(15, 23, 42, 0.0)");

        return new Chart(ctx, {
            type: "line",
            data: {
                labels: [],
                datasets: [
                    {
                        data: [],
                        borderColor: lineColor,
                        backgroundColor: gradient,
                        borderWidth: 2.2,
                        pointRadius: 2,
                        pointHoverRadius: 5,
                        pointBackgroundColor: lineColor,
                        fill: true,
                        tension: 0.32,
                    },
                ],
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                animation: {
                    duration: 250,
                },
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        backgroundColor: "#0f172a",
                        borderColor: "rgba(56, 189, 248, 0.35)",
                        borderWidth: 1,
                        titleColor: "#e6edf7",
                        bodyColor: "#22d3ee",
                        callbacks: {
                            label: (context) => `Utilization: ${context.parsed.y}%`,
                        },
                    },
                },
                scales: {
                    x: {
                        grid: { color: "rgba(148, 163, 184, 0.08)" },
                        ticks: {
                            color: "#64748b",
                            maxTicksLimit: 6,
                            font: { family: "Consolas, monospace", size: 11 },
                        },
                    },
                    y: {
                        min: 0,
                        max: 100,
                        grid: { color: "rgba(148, 163, 184, 0.08)" },
                        ticks: {
                            color: "#94a3b8",
                            stepSize: 25,
                            callback: (val) => `${val}%`,
                            font: { family: "Consolas, monospace", size: 11 },
                        },
                    },
                },
            },
        });
    }

    function pushChartPoint(chart, label, value) {
        if (!chart || !isAvailable(value)) return;
        const labels = chart.data.labels;
        const points = chart.data.datasets[0].data;

        labels.push(label);
        points.push(Number(value));

        if (labels.length > MAX_HISTORY_POINTS) {
            labels.shift();
            points.shift();
        }
        chart.update("none");
    }

    /* ----------------------------------------------------------------------
       API Fetching
       ---------------------------------------------------------------------- */

    async function fetchJson(url) {
        const response = await fetch(url, {
            method: "GET",
            headers: { Accept: "application/json" },
            cache: "no-store",
        });

        let data = null;
        try {
            data = await response.json();
        } catch {
            throw new Error(`Invalid JSON response from ${url} (HTTP ${response.status})`);
        }

        if (!response.ok) {
            const msg = (data && (data.error || data.details)) || `HTTP ${response.status}`;
            throw new Error(`${url}: ${msg}`);
        }
        return data;
    }

    /* ----------------------------------------------------------------------
       UI Rendering: Status, Alerts, Cards, Details, Processes, System Info
       ---------------------------------------------------------------------- */

    function showApiError(message) {
        state.hasApiError = true;
        const banner = $("api-error-banner");
        if (banner) banner.classList.remove("hidden");
        setText("api-error-message", message);

        const pill = $("system-status-pill");
        if (pill) {
            pill.className = "status-pill error";
            setText("system-status-text", "API Disconnected");
        }

        const dot = $("poll-dot");
        if (dot) dot.classList.add("paused");
    }

    function clearApiError() {
        state.hasApiError = false;
        const banner = $("api-error-banner");
        if (banner) banner.classList.add("hidden");

        const dot = $("poll-dot");
        if (dot) dot.classList.remove("paused");
    }

    function updateAlerts(cpuPercent, ramPercent) {
        const warnings = [];
        const cpuHigh = isAvailable(cpuPercent) && Number(cpuPercent) > ALERT_THRESHOLD_PERCENT;
        const ramHigh = isAvailable(ramPercent) && Number(ramPercent) > ALERT_THRESHOLD_PERCENT;

        if (cpuHigh) {
            warnings.push(`CPU utilization is at ${Number(cpuPercent).toFixed(1)}%`);
        }
        if (ramHigh) {
            warnings.push(`RAM utilization is at ${Number(ramPercent).toFixed(1)}%`);
        }

        const alertBanner = $("resource-alert-banner");
        if (warnings.length > 0) {
            if (alertBanner) alertBanner.classList.remove("hidden");
            setText("resource-alert-message", `${warnings.join(" • ")} (Threshold: ${ALERT_THRESHOLD_PERCENT}%)`);
        } else if (alertBanner) {
            alertBanner.classList.add("hidden");
        }

        // Card-level alert highlights
        const cpuCard = $("card-cpu");
        const cpuBadge = $("cpu-alert-badge");
        const cpuBar = $("cpu-progress-bar");
        if (cpuCard && cpuBadge && cpuBar) {
            cpuCard.classList.toggle("alert-state", cpuHigh);
            cpuBadge.classList.toggle("warn", cpuHigh);
            cpuBadge.textContent = cpuHigh ? "HIGH > 80%" : "NORMAL";
            cpuBar.classList.toggle("high-load", cpuHigh);
        }

        const ramCard = $("card-ram");
        const ramBadge = $("ram-alert-badge");
        const ramBar = $("ram-progress-bar");
        if (ramCard && ramBadge && ramBar) {
            ramCard.classList.toggle("alert-state", ramHigh);
            ramBadge.classList.toggle("warn", ramHigh);
            ramBadge.textContent = ramHigh ? "HIGH > 80%" : "NORMAL";
            ramBar.classList.toggle("high-load", ramHigh);
        }

        // Topbar System Status Pill
        if (!state.hasApiError) {
            const pill = $("system-status-pill");
            if (pill) {
                if (warnings.length > 0) {
                    pill.className = "status-pill warning";
                    setText("system-status-text", "High Resource Usage");
                } else {
                    pill.className = "status-pill ok";
                    setText("system-status-text", "System Operational");
                }
            }
        }
    }

    function renderStats(stats) {
        state.latestStats = stats;
        const cpu = stats.cpu || {};
        const mem = stats.memory || {};
        const disk = stats.disk || {};
        const net = stats.network || {};

        // --- CPU Card ---
        const cpuPct = cpu.utilization_percent;
        setText("cpu-percent-val", isAvailable(cpuPct) ? Number(cpuPct).toFixed(1) : "--");
        setText("cpu-chart-current", isAvailable(cpuPct) ? `${Number(cpuPct).toFixed(1)}%` : "Unavailable");
        const cpuBar = $("cpu-progress-bar");
        if (cpuBar) cpuBar.style.width = `${clampPercent(cpuPct)}%`;

        const phys = isAvailable(cpu.physical_cores) ? cpu.physical_cores : "--";
        const logi = isAvailable(cpu.logical_cores) ? cpu.logical_cores : "--";
        setText("cpu-cores-sub", `${phys} physical / ${logi} logical`);
        setText("cpu-threads-val", isAvailable(cpu.logical_cores) ? `${cpu.logical_cores}` : "Unavailable");

        const freqCurrent = cpu.frequency_mhz ? cpu.frequency_mhz.current : null;
        setText("cpu-freq-val", isAvailable(freqCurrent) ? `${Number(freqCurrent).toFixed(0)} MHz` : "Unavailable");

        // --- RAM Card ---
        const ramPct = mem.utilization_percent;
        setText("ram-percent-val", isAvailable(ramPct) ? Number(ramPct).toFixed(1) : "--");
        setText("ram-chart-current", isAvailable(ramPct) ? `${Number(ramPct).toFixed(1)}%` : "Unavailable");
        const ramBar = $("ram-progress-bar");
        if (ramBar) ramBar.style.width = `${clampPercent(ramPct)}%`;

        setText("ram-total-sub", isAvailable(mem.total_gb) ? `${Number(mem.total_gb).toFixed(2)} GB total` : "Unavailable");
        setText("ram-used-val", isAvailable(mem.used_gb) ? `${Number(mem.used_gb).toFixed(2)} GB` : "Unavailable");
        setText("ram-avail-val", isAvailable(mem.available_gb) ? `${Number(mem.available_gb).toFixed(2)} GB` : "Unavailable");

        // --- Disk Card ---
        const diskPct = disk.utilization_percent;
        setText("disk-percent-val", isAvailable(diskPct) ? Number(diskPct).toFixed(1) : "--");
        const diskBar = $("disk-progress-bar");
        if (diskBar) diskBar.style.width = `${clampPercent(diskPct)}%`;

        const partitions = Array.isArray(disk.partitions) ? disk.partitions : [];
        const accessibleCount = partitions.filter((p) => p.accessible).length;
        setText("disk-partitions-sub", `${accessibleCount} active volume${accessibleCount === 1 ? "" : "s"}`);
        setText("disk-used-val", isAvailable(disk.used_gb) ? `${Number(disk.used_gb).toFixed(2)} GB` : "Unavailable");
        setText("disk-free-val", isAvailable(disk.free_gb) ? `${Number(disk.free_gb).toFixed(2)} GB` : "Unavailable");

        // --- Network Card ---
        setText("net-down-speed", formatSpeed(net.download_kb_per_sec));
        setText("net-up-speed", formatSpeed(net.upload_kb_per_sec));
        setText("net-recv-total", formatDataAmount(net.mb_recv));
        setText("net-sent-total", formatDataAmount(net.mb_sent));

        // --- Live Charts ---
        const timeLabel = new Date().toLocaleTimeString(undefined, {
            hour12: false,
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
        });
        pushChartPoint(state.cpuChart, timeLabel, cpuPct);
        pushChartPoint(state.ramChart, timeLabel, ramPct);

        // --- Alerts (> 80%) ---
        updateAlerts(cpuPct, ramPct);

        // --- Resource Details View ---
        renderResourceDetails(stats);

        // --- Internal Working Live Sample ---
        updateEngineLiveSample();
    }

    function renderResourceDetails(stats) {
        const cpu = stats.cpu || {};
        const mem = stats.memory || {};
        const swap = mem.swap || {};
        const disk = stats.disk || {};
        const io = disk.io_counters || {};
        const net = stats.network || {};

        // Frequency summary
        const freq = cpu.frequency_mhz || {};
        setText(
            "details-freq-summary",
            isAvailable(freq.current)
                ? `${Number(freq.current).toFixed(0)} MHz (max ${isAvailable(freq.max) ? Number(freq.max).toFixed(0) : "--"})`
                : "Frequency Unavailable"
        );

        // Per-core CPU grid
        const perCoreGrid = $("per-core-grid");
        if (perCoreGrid) {
            const cores = Array.isArray(cpu.per_core_percent) ? cpu.per_core_percent : [];
            if (cores.length === 0) {
                perCoreGrid.innerHTML = `<div class="table-empty">Per-core utilization unavailable.</div>`;
            } else {
                perCoreGrid.innerHTML = cores
                    .map((val, idx) => {
                        const pct = clampPercent(val);
                        const barClass = pct > ALERT_THRESHOLD_PERCENT ? "high-load" : "cyan";
                        return `
                            <div class="core-box">
                                <div class="core-box-top">
                                    <span>Core ${idx}</span>
                                    <strong>${Number(val).toFixed(1)}%</strong>
                                </div>
                                <div class="progress-track">
                                    <div class="progress-fill ${barClass}" style="width: ${pct}%;"></div>
                                </div>
                            </div>
                        `;
                    })
                    .join("");
            }
        }

        // Memory & Swap details
        setText("det-ram-total", isAvailable(mem.total_gb) ? `${Number(mem.total_gb).toFixed(2)} GB (${formatInteger(mem.total_bytes)} B)` : "Unavailable");
        setText("det-ram-used", isAvailable(mem.used_gb) ? `${Number(mem.used_gb).toFixed(2)} GB` : "Unavailable");
        setText("det-ram-avail", isAvailable(mem.available_gb) ? `${Number(mem.available_gb).toFixed(2)} GB` : "Unavailable");
        setText("det-ram-free", isAvailable(mem.free_gb) ? `${Number(mem.free_gb).toFixed(2)} GB` : "Unavailable");
        setText("det-swap-total", isAvailable(swap.total_gb) ? `${Number(swap.total_gb).toFixed(2)} GB` : "Unavailable");
        setText("det-swap-used", isAvailable(swap.used_gb) ? `${Number(swap.used_gb).toFixed(2)} GB` : "Unavailable");
        setText("det-swap-percent", isAvailable(swap.utilization_percent) ? `${Number(swap.utilization_percent).toFixed(1)}%` : "Unavailable");

        // Partitions table
        const partTbody = $("partitions-tbody");
        if (partTbody) {
            const partitions = Array.isArray(disk.partitions) ? disk.partitions : [];
            if (partitions.length === 0) {
                partTbody.innerHTML = `<tr><td colspan="7" class="table-empty">No disk partitions detected.</td></tr>`;
            } else {
                partTbody.innerHTML = partitions
                    .map((part) => {
                        if (!part.accessible) {
                            return `
                                <tr>
                                    <td class="mono">${escapeHtml(part.device || "--")}</td>
                                    <td class="mono">${escapeHtml(part.mountpoint || "--")}</td>
                                    <td>${escapeHtml(part.fstype || "N/A")}</td>
                                    <td colspan="4"><span class="status-chip unavailable">Unavailable (${escapeHtml(part.error || "Access denied")})</span></td>
                                </tr>
                            `;
                        }
                        return `
                            <tr>
                                <td class="mono">${escapeHtml(part.device)}</td>
                                <td class="mono">${escapeHtml(part.mountpoint)}</td>
                                <td>${escapeHtml(part.fstype || "--")}</td>
                                <td class="mono">${formatNumber(part.used_gb, 2, " GB")}</td>
                                <td class="mono">${formatNumber(part.free_gb, 2, " GB")}</td>
                                <td class="mono">${formatNumber(part.total_gb, 2, " GB")}</td>
                                <td class="mono">${formatNumber(part.utilization_percent, 1, "%")}</td>
                            </tr>
                        `;
                    })
                    .join("");
            }
        }

        // Disk I/O counters
        setText("io-read-count", formatInteger(io.read_count));
        setText("io-write-count", formatInteger(io.write_count));
        setText("io-read-mb", formatDataAmount(io.read_mb));
        setText("io-write-mb", formatDataAmount(io.write_mb));

        // Network details
        setText("det-net-down", formatSpeed(net.download_kb_per_sec));
        setText("det-net-up", formatSpeed(net.upload_kb_per_sec));
        setText("det-net-recv", formatDataAmount(net.mb_recv));
        setText("det-net-sent", formatDataAmount(net.mb_sent));
        setText("det-pkt-recv", formatInteger(net.packets_recv));
        setText("det-pkt-sent", formatInteger(net.packets_sent));
        setText(
            "det-net-errors",
            isAvailable(net.errors_in) && isAvailable(net.errors_out)
                ? `${formatInteger(net.errors_in)} / ${formatInteger(net.errors_out)}`
                : "Unavailable"
        );
        setText(
            "det-net-drops",
            isAvailable(net.drop_in) && isAvailable(net.drop_out)
                ? `${formatInteger(net.drop_in)} / ${formatInteger(net.drop_out)}`
                : "Unavailable"
        );
    }

    function renderSystemInfo(sys) {
        if (!sys) return;
        const osLabel = [sys.os, sys.os_release].filter(Boolean).join(" ") || "Unavailable";
        setText("sys-os", osLabel);
        setText("sys-platform", sys.os_platform || sys.os_version || "Unavailable");
        setText("sys-hostname", sys.computer_name || "Unavailable");
        setText("sys-processor", sys.processor || "Unavailable");

        const phys = isAvailable(sys.physical_cores) ? sys.physical_cores : "--";
        const logi = isAvailable(sys.logical_cores) ? sys.logical_cores : "--";
        setText("sys-cores", `${phys} physical / ${logi} logical`);
        setText("sys-arch", sys.architecture || "Unavailable");

        const pyLabel = sys.python_version
            ? `${sys.python_implementation || "Python"} ${sys.python_version}`
            : "Unavailable";
        setText("sys-python", pyLabel);
        setText("sys-uptime", sys.uptime_formatted || "Unavailable");
        setText("sidebar-host", `Host: ${sys.computer_name || "localhost"}`);
    }

    function renderProcesses(processPayload) {
        if (!processPayload) return;
        const list = Array.isArray(processPayload.processes) ? processPayload.processes : [];
        state.latestProcesses = list;
        state.totalProcesses = processPayload.total_processes;

        setText("nav-process-count", isAvailable(state.totalProcesses) ? String(state.totalProcesses) : "--");
        setText("proc-total-count", isAvailable(state.totalProcesses) ? String(state.totalProcesses) : "Unavailable");

        // Overview top processes preview (top 8 from returned payload)
        const overviewTbody = $("overview-process-tbody");
        if (overviewTbody) {
            const topRows = list.slice(0, 8);
            if (topRows.length === 0) {
                overviewTbody.innerHTML = `<tr><td colspan="5" class="table-empty">No running processes reported.</td></tr>`;
            } else {
                overviewTbody.innerHTML = topRows
                    .map(
                        (p) => `
                        <tr>
                            <td class="proc-name-cell" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</td>
                            <td class="mono">${escapeHtml(p.pid)}</td>
                            <td class="mono">${formatNumber(p.cpu_percent, 1, "%")}</td>
                            <td class="mono">${formatNumber(p.memory_percent, 2, "%")}</td>
                            <td class="mono">${isAvailable(p.memory_rss_mb) ? `${Number(p.memory_rss_mb).toFixed(1)} MB` : "N/A"}</td>
                        </tr>
                    `
                    )
                    .join("");
            }
        }

        renderFilteredFullProcesses();
    }

    function renderFilteredFullProcesses() {
        const fullTbody = $("full-process-tbody");
        if (!fullTbody) return;

        const query = state.processSearch.trim().toLowerCase();
        const filtered = state.latestProcesses.filter((p) => {
            if (!query) return true;
            const nameMatch = String(p.name || "").toLowerCase().includes(query);
            const pidMatch = String(p.pid || "").includes(query);
            return nameMatch || pidMatch;
        });

        if (filtered.length === 0) {
            fullTbody.innerHTML = `<tr><td colspan="6" class="table-empty">No processes match the current filter.</td></tr>`;
            return;
        }

        fullTbody.innerHTML = filtered
            .map(
                (p) => `
                <tr>
                    <td class="proc-name-cell" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</td>
                    <td class="mono">${escapeHtml(p.pid)}</td>
                    <td><span class="status-chip">${escapeHtml(p.status || "unknown")}</span></td>
                    <td class="mono">${formatNumber(p.cpu_percent, 1, "%")}</td>
                    <td class="mono">${formatNumber(p.memory_percent, 2, "%")}</td>
                    <td class="mono">${isAvailable(p.memory_rss_mb) ? `${Number(p.memory_rss_mb).toFixed(2)} MB` : "Unavailable"}</td>
                </tr>
            `
            )
            .join("");
    }

    /* ----------------------------------------------------------------------
       Internal Working Interactive Sections
       ---------------------------------------------------------------------- */

    const ARCH_STAGES = {
        windows: {
            badge: "OS Kernel Layer",
            file: "Windows Kernel / Win32 & PDH APIs",
            title: "1. Windows Operating System",
            desc: "The Windows kernel maintains live hardware and process accounting structures—CPU execution times, physical memory page frames, NTFS volume space, network adapter byte/packet counters, and process descriptors—exposed through Win32 and Performance Data Helper (PDH) APIs.",
        },
        psutil: {
            badge: "System Library",
            file: "psutil (Python + Windows C Extension)",
            title: "2. Python Psutil Library",
            desc: "Psutil wraps Windows Win32/PDH system calls into a cross-platform Python API, reading real-time counters without shelling out to external commands.",
        },
        monitor: {
            badge: "Implemented Collector",
            file: "backend/monitor.py",
            title: "3. Core Monitoring Engine (monitor.py)",
            desc: "Implements get_cpu_info(), get_memory_info(), get_disk_info(), get_network_info(), get_process_info(), and get_system_info(). Handles unit conversions, delta speed math, CPU priming, and PermissionError/unavailable counter fallbacks.",
        },
        flask: {
            badge: "Implemented Backend",
            file: "backend/app.py",
            title: "4. Flask Web Server (app.py)",
            desc: "Serves frontend/templates/index.html at / and static CSS/JS at /static, validates query parameters, catches exceptions with structured JSON error handlers, and binds locally to 127.0.0.1:5000.",
        },
        json: {
            badge: "REST Interface",
            file: "/api/stats, /api/processes, /api/system-info, /api/health",
            title: "5. JSON API Responses",
            desc: "Flask serializes Python dictionaries from monitor.py via jsonify() into structured UTF-8 JSON payloads with UTC ISO-8601 timestamps and standard HTTP status codes (200, 400, 404, 405, 500).",
        },
        fetch: {
            badge: "Implemented Client",
            file: "frontend/static/js/script.js",
            title: "6. JavaScript fetch() & 2s Polling",
            desc: "fetchJson() sends non-cached HTTP GET requests every 2 seconds using Promise.all() and a sequential setTimeout scheduler guarded against overlapping calls.",
        },
        dashboard: {
            badge: "Implemented UI",
            file: "index.html + style.css + Chart.js",
            title: "7. SYSWATCH Dashboard UI",
            desc: "Renders live KPI cards, Chart.js CPU/RAM history graphs (up to 30 real samples), sortable process tables, >80% threshold alert banners, and explicit API error notifications.",
        },
    };

    const ENGINE_TABS = {
        cpu: {
            func: "get_cpu_info(interval=0.1)",
            calls: "cpu_percent(), cpu_count(), cpu_freq()",
            mechanism:
                "Primes per-core counters with cpu_percent(interval=None, percpu=True) right before calling cpu_percent(interval=0.1), ensuring both overall and per-core readings cover the same 100 ms window. Also reads physical/logical core counts and MHz clock frequency.",
            errors:
                "Wraps each Psutil call in _PSUTIL_SAFE_ERRORS (psutil.Error, PermissionError, OSError, RuntimeError). If clock frequency is unavailable, frequency_mhz fields return None.",
        },
        ram: {
            func: "get_memory_info()",
            calls: "virtual_memory(), swap_memory()",
            mechanism:
                "Reads physical RAM totals (total, available, used, free) in bytes, converts them to binary GiB (_bytes_to_gb), and records utilization_percent. Separately queries virtual swap memory usage.",
            errors:
                "Physical RAM and swap are collected in independent try/except blocks. If Windows PDH performance counters are disabled, swap fields safely return None without disrupting RAM metrics.",
        },
        disk: {
            func: "get_disk_info()",
            calls: "disk_partitions(), disk_usage(), disk_io_counters()",
            mechanism:
                "Enumerates mounted filesystems (all=False), queries per-drive space, sums unique accessible mountpoints into aggregate disk totals, and reads cumulative read/write counts and MB counters.",
            errors:
                "Empty Windows optical drives or restricted volumes raise PermissionError/OSError; those partitions are marked accessible=False with an error note, and disabled disk I/O counters return None.",
        },
        network: {
            func: "get_network_info(sample_interval=0.2)",
            calls: "net_io_counters() + time.monotonic()",
            mechanism:
                "Tracks cumulative bytes_sent, bytes_recv, packets, errors, and drops. Computes real upload/download speeds from byte deltas divided by elapsed monotonic time using a thread-safe _net_lock baseline.",
            errors:
                "If no prior baseline exists (first call) or elapsed time is < 0.05s, takes a short sample_interval reading so initial speeds are real. Returns None fields if net_io_counters() fails or is None.",
        },
        processes: {
            func: "get_process_info(limit=15, sort_by='cpu')",
            calls: "process_iter(['pid', 'name', 'status', 'cpu_percent', 'memory_percent', 'memory_info'])",
            mechanism:
                "Primes per-process cpu_percent once on first invocation (_proc_primed), iterates active processes, converts memory_info.rss to MB, excludes PID 0 by default, and sorts by cpu, memory, pid, or name.",
            errors:
                "Catches NoSuchProcess, AccessDenied, ZombieProcess, PermissionError, and OSError per process so protected Windows services or exiting processes never break enumeration.",
        },
    };

    function selectArchStage(stageKey) {
        const info = ARCH_STAGES[stageKey];
        if (!info) return;

        document.querySelectorAll(".pipeline-node").forEach((btn) => {
            const active = btn.dataset.archStage === stageKey;
            btn.classList.toggle("active", active);
            btn.setAttribute("aria-selected", active ? "true" : "false");
        });

        setText("arch-detail-badge", info.badge);
        setText("arch-detail-file", info.file);
        setText("arch-detail-title", info.title);
        setText("arch-detail-desc", info.desc);
    }

    function selectEngineTab(tabKey) {
        const info = ENGINE_TABS[tabKey];
        if (!info) return;
        state.activeEngineTab = tabKey;

        document.querySelectorAll(".engine-tab").forEach((btn) => {
            const active = btn.dataset.engineTab === tabKey;
            btn.classList.toggle("active", active);
            btn.setAttribute("aria-selected", active ? "true" : "false");
        });

        setText("eng-func-name", info.func);
        setText("eng-psutil-calls", info.calls);
        setText("eng-mechanism", info.mechanism);
        setText("eng-error-handling", info.errors);
        updateEngineLiveSample();
    }

    function updateEngineLiveSample() {
        const stats = state.latestStats;
        const tab = state.activeEngineTab;
        let summary = "Waiting for live poll...";

        if (tab === "processes") {
            if (isAvailable(state.totalProcesses)) {
                const top = state.latestProcesses[0];
                summary = top
                    ? `${state.totalProcesses} total | Top: ${top.name} (PID ${top.pid}, CPU ${formatNumber(top.cpu_percent, 1, "%")})`
                    : `${state.totalProcesses} total processes`;
            }
        } else if (stats) {
            if (tab === "cpu" && stats.cpu) {
                summary = `CPU ${formatNumber(stats.cpu.utilization_percent, 1, "%")} (${stats.cpu.physical_cores ?? "--"}P/${stats.cpu.logical_cores ?? "--"}L cores)`;
            } else if (tab === "ram" && stats.memory) {
                summary = `RAM ${formatNumber(stats.memory.utilization_percent, 1, "%")} (${formatNumber(stats.memory.used_gb, 2, " GB")} / ${formatNumber(stats.memory.total_gb, 2, " GB")})`;
            } else if (tab === "disk" && stats.disk) {
                const count = Array.isArray(stats.disk.partitions) ? stats.disk.partitions.length : 0;
                summary = `Disk ${formatNumber(stats.disk.utilization_percent, 1, "%")} across ${count} partition(s)`;
            } else if (tab === "network" && stats.network) {
                summary = `↓ ${formatSpeed(stats.network.download_kb_per_sec)} | ↑ ${formatSpeed(stats.network.upload_kb_per_sec)}`;
            }
        }
        setText("eng-live-sample", summary);
    }

    async function inspectApiEndpoint(endpoint) {
        const preview = $("internal-json-preview");
        if (!preview) return;

        document.querySelectorAll("[data-inspect-api]").forEach((btn) => {
            btn.classList.toggle("active", btn.dataset.inspectApi === endpoint);
        });

        preview.textContent = `Fetching ${endpoint}...`;
        try {
            const payload = await fetchJson(endpoint);
            preview.textContent = JSON.stringify(payload, null, 2);
        } catch (err) {
            preview.textContent = `Error fetching ${endpoint}: ${err.message}`;
        }
    }

    async function traceLiveDataFlow() {
        const btn = $("trace-flow-btn");
        if (btn) btn.disabled = true;

        setText("trace-status-label", "Tracing GET /api/stats...");
        setText("trace-latency-label", "Measuring...");
        const steps = document.querySelectorAll("#live-flow-timeline .flow-step");
        steps.forEach((step) => step.classList.remove("traced"));

        const startedAt = new Date().toLocaleTimeString(undefined, { hour12: false });
        const t0 = performance.now();

        try {
            setText("flow-val-1", `Dispatched at ${startedAt} → GET /api/stats`);
            const data = await fetchJson("/api/stats");
            const elapsedMs = (performance.now() - t0).toFixed(1);

            const cpuPct = formatNumber(data.cpu?.utilization_percent, 1, "%");
            const ramPct = formatNumber(data.memory?.utilization_percent, 1, "%");
            const diskPct = formatNumber(data.disk?.utilization_percent, 1, "%");
            const netDown = formatSpeed(data.network?.download_kb_per_sec);
            const netUp = formatSpeed(data.network?.upload_kb_per_sec);

            setText("flow-val-2", "Matched @app.route('/api/stats') → api_stats()");
            setText("flow-val-3", `Collected CPU (${cpuPct}), RAM (${ramPct}), Disk (${diskPct}), Net (↓${netDown} ↑${netUp})`);
            setText("flow-val-4", `Windows counters read; backend timestamp: ${data.timestamp || "--"}`);
            setText("flow-val-5", `HTTP 200 OK JSON received in ${elapsedMs} ms`);
            setText("flow-val-6", "fetchJson() validated response.ok and parsed JSON object");
            setText("flow-val-7", `Rendered UI cards & charts (CPU ${cpuPct}, RAM ${ramPct})`);

            steps.forEach((step) => step.classList.add("traced"));
            setText("trace-status-label", `Success at ${startedAt}`);
            setText("trace-latency-label", `${elapsedMs} ms`);
        } catch (err) {
            const elapsedMs = (performance.now() - t0).toFixed(1);
            setText("trace-status-label", `Failed: ${err.message}`);
            setText("trace-latency-label", `${elapsedMs} ms`);
            setText("flow-val-5", `Error: ${err.message}`);
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    function initInternalWorking() {
        document.querySelectorAll(".pipeline-node").forEach((btn) => {
            btn.addEventListener("click", () => selectArchStage(btn.dataset.archStage));
        });

        document.querySelectorAll(".engine-tab").forEach((btn) => {
            btn.addEventListener("click", () => selectEngineTab(btn.dataset.engineTab));
        });

        document.querySelectorAll("[data-inspect-api]").forEach((btn) => {
            btn.addEventListener("click", () => inspectApiEndpoint(btn.dataset.inspectApi));
        });

        const traceBtn = $("trace-flow-btn");
        if (traceBtn) {
            traceBtn.addEventListener("click", traceLiveDataFlow);
        }
    }

    /* ----------------------------------------------------------------------
       Live Test Suite Dashboard (Test Results Tab)
       ---------------------------------------------------------------------- */

    const TEST_CASES = [
        {
            id: "TC-01",
            description: "Flask server startup",
            expected: "GET /api/health returns HTTP 200 with status='ok'.",
            run: async () => {
                const t0 = performance.now();
                const res = await fetch("/api/health", { cache: "no-store" });
                const ms = (performance.now() - t0).toFixed(1);
                const data = await res.json();
                if (res.status === 200 && data && data.status === "ok") {
                    return {
                        status: "PASS",
                        actual: `HTTP 200 in ${ms} ms — service='${data.status}', timestamp=${data.timestamp}.`,
                    };
                }
                return {
                    status: "FAIL",
                    actual: `HTTP ${res.status} — unexpected payload: ${JSON.stringify(data)}.`,
                };
            },
        },
        {
            id: "TC-02",
            description: "CPU monitoring",
            expected: "/api/stats returns numeric CPU % (0–100) and core counts > 0.",
            run: async () => {
                const data = await fetchJson("/api/stats");
                const cpu = data.cpu || {};
                const validPct = isAvailable(cpu.utilization_percent) && cpu.utilization_percent >= 0 && cpu.utilization_percent <= 100;
                const validCores = isAvailable(cpu.physical_cores) && cpu.physical_cores > 0 && isAvailable(cpu.logical_cores) && cpu.logical_cores > 0;
                const freq = cpu.frequency_mhz ? cpu.frequency_mhz.current : null;
                if (validPct && validCores) {
                    return {
                        status: "PASS",
                        actual: `CPU=${Number(cpu.utilization_percent).toFixed(1)}%, cores=${cpu.physical_cores}P/${cpu.logical_cores}L, clock=${isAvailable(freq) ? Number(freq).toFixed(0) + " MHz" : "Unavailable"}.`,
                    };
                }
                return {
                    status: "FAIL",
                    actual: `Invalid or missing CPU metrics: ${JSON.stringify(cpu)}.`,
                };
            },
        },
        {
            id: "TC-03",
            description: "RAM monitoring",
            expected: "/api/stats returns total_gb > 0, used_gb >= 0, available_gb >= 0, and 0–100%.",
            run: async () => {
                const data = await fetchJson("/api/stats");
                const mem = data.memory || {};
                const ok =
                    isAvailable(mem.total_gb) && mem.total_gb > 0 &&
                    isAvailable(mem.used_gb) && mem.used_gb >= 0 &&
                    isAvailable(mem.available_gb) && mem.available_gb >= 0 &&
                    isAvailable(mem.utilization_percent) && mem.utilization_percent >= 0 && mem.utilization_percent <= 100;
                const swapNote = mem.swap && isAvailable(mem.swap.utilization_percent)
                    ? `swap=${Number(mem.swap.utilization_percent).toFixed(1)}%`
                    : "swap=Unavailable (PDH disabled)";
                if (ok) {
                    return {
                        status: "PASS",
                        actual: `RAM=${Number(mem.utilization_percent).toFixed(1)}% (${Number(mem.used_gb).toFixed(2)}/${Number(mem.total_gb).toFixed(2)} GB), ${swapNote}.`,
                    };
                }
                return {
                    status: "FAIL",
                    actual: `Invalid or missing memory metrics: ${JSON.stringify(mem)}.`,
                };
            },
        },
        {
            id: "TC-04",
            description: "Disk monitoring",
            expected: "/api/stats returns accessible partition usage and safe I/O counter structure.",
            run: async () => {
                const data = await fetchJson("/api/stats");
                const disk = data.disk || {};
                const parts = Array.isArray(disk.partitions) ? disk.partitions : [];
                const accessible = parts.filter((p) => p.accessible);
                const io = disk.io_counters || {};
                const ioState = isAvailable(io.read_count) ? `I/O reads=${io.read_count}` : "disk I/O counters=Unavailable";
                if (accessible.length > 0 && isAvailable(disk.utilization_percent)) {
                    return {
                        status: "PASS",
                        actual: `${accessible.length}/${parts.length} accessible partition(s), used=${Number(disk.used_gb).toFixed(2)}/${Number(disk.total_gb).toFixed(2)} GB (${Number(disk.utilization_percent).toFixed(1)}%), ${ioState}.`,
                    };
                }
                return {
                    status: "FAIL",
                    actual: `No accessible disk partitions reported (${parts.length} detected).`,
                };
            },
        },
        {
            id: "TC-05",
            description: "Network monitoring",
            expected: "/api/stats returns cumulative bytes sent/received and live download/upload speeds.",
            run: async () => {
                const data = await fetchJson("/api/stats");
                const net = data.network || {};
                const ok =
                    isAvailable(net.bytes_sent) && net.bytes_sent >= 0 &&
                    isAvailable(net.bytes_recv) && net.bytes_recv >= 0 &&
                    isAvailable(net.download_kb_per_sec) && isAvailable(net.upload_kb_per_sec);
                if (ok) {
                    return {
                        status: "PASS",
                        actual: `Down=${formatSpeed(net.download_kb_per_sec)}, Up=${formatSpeed(net.upload_kb_per_sec)}, Total Recv=${formatDataAmount(net.mb_recv)}, Sent=${formatDataAmount(net.mb_sent)}.`,
                    };
                }
                return {
                    status: "FAIL",
                    actual: `Network counters or speeds unavailable: ${JSON.stringify(net)}.`,
                };
            },
        },
        {
            id: "TC-06",
            description: "Process enumeration",
            expected: "/api/processes returns running processes with PID, name, CPU %, and memory usage.",
            run: async () => {
                const data = await fetchJson("/api/processes?limit=10&sort_by=cpu");
                const list = Array.isArray(data.processes) ? data.processes : [];
                const validItems = list.length > 0 && list.every((p) => isAvailable(p.pid) && Boolean(p.name));
                if (validItems && isAvailable(data.total_processes) && data.total_processes > 0) {
                    const top = list[0];
                    return {
                        status: "PASS",
                        actual: `Enumerated ${list.length} of ${data.total_processes} processes. Top: ${top.name} (PID ${top.pid}, CPU ${formatNumber(top.cpu_percent, 1, "%")}, RAM ${formatNumber(top.memory_percent, 2, "%")}).`,
                    };
                }
                return {
                    status: "FAIL",
                    actual: `Process enumeration returned empty or malformed data (count=${list.length}).`,
                };
            },
        },
        {
            id: "TC-07",
            description: "API response validation",
            expected: "/api/system-info returns HTTP 200 JSON and invalid query params return HTTP 400 JSON error.",
            run: async () => {
                const sysRes = await fetch("/api/system-info", { cache: "no-store" });
                const sysJson = await sysRes.json();
                const badRes = await fetch("/api/processes?sort_by=invalid_field", { cache: "no-store" });
                const badJson = await badRes.json();

                const sysOk = sysRes.status === 200 && Boolean(sysJson.os && sysJson.computer_name && sysJson.python_version);
                const badOk = badRes.status === 400 && badJson && badJson.status === "error";
                if (sysOk && badOk) {
                    return {
                        status: "PASS",
                        actual: `/api/system-info HTTP 200 (${sysJson.os} ${sysJson.os_release || ""} on ${sysJson.computer_name}); invalid sort_by rejected with HTTP 400 JSON error.`,
                    };
                }
                return {
                    status: "FAIL",
                    actual: `/api/system-info status=${sysRes.status}; invalid query status=${badRes.status}.`,
                };
            },
        },
        {
            id: "TC-08",
            description: "Frontend-backend communication",
            expected: "Dashboard fetches Flask APIs without error banners and populates Chart.js history arrays.",
            run: async () => {
                await pollAllMetrics();
                const errBanner = $("api-error-banner");
                const bannerHidden = errBanner ? errBanner.classList.contains("hidden") : false;
                const cpuPoints = state.cpuChart ? state.cpuChart.data.datasets[0].data.length : 0;
                const ramPoints = state.ramChart ? state.ramChart.data.datasets[0].data.length : 0;
                const chartOk = typeof Chart === "undefined" ? true : (cpuPoints > 0 && ramPoints > 0);
                if (bannerHidden && state.latestStats && chartOk) {
                    return {
                        status: "PASS",
                        actual: `Live poll succeeded; API error banner hidden; Chart.js samples: CPU=${cpuPoints}, RAM=${ramPoints}.`,
                    };
                }
                return {
                    status: "FAIL",
                    actual: `Communication check failed (errorBannerHidden=${bannerHidden}, cpuPoints=${cpuPoints}, ramPoints=${ramPoints}).`,
                };
            },
        },
        {
            id: "TC-09",
            description: "Live data refresh",
            expected: "Two /api/stats reads ~2 seconds apart return updated backend timestamps.",
            run: async () => {
                const first = await fetchJson("/api/stats");
                await new Promise((resolve) => setTimeout(resolve, 2050));
                const second = await fetchJson("/api/stats");
                if (first.timestamp && second.timestamp && first.timestamp !== second.timestamp) {
                    return {
                        status: "PASS",
                        actual: `Refresh confirmed after 2.05s: timestamp updated from ${first.timestamp} to ${second.timestamp}.`,
                    };
                }
                return {
                    status: "FAIL",
                    actual: `Timestamp did not advance (${first.timestamp} -> ${second.timestamp}).`,
                };
            },
        },
        {
            id: "TC-10",
            description: "Resource threshold warning",
            expected: "Alert banner activates when live CPU or RAM utilization exceeds 80%.",
            run: async () => {
                const data = await fetchJson("/api/stats");
                const cpuPct = data.cpu?.utilization_percent;
                const ramPct = data.memory?.utilization_percent;
                renderStats(data);

                const cpuHigh = isAvailable(cpuPct) && Number(cpuPct) > ALERT_THRESHOLD_PERCENT;
                const ramHigh = isAvailable(ramPct) && Number(ramPct) > ALERT_THRESHOLD_PERCENT;
                const banner = $("resource-alert-banner");
                const bannerVisible = banner ? !banner.classList.contains("hidden") : false;

                if (cpuHigh || ramHigh) {
                    if (bannerVisible) {
                        return {
                            status: "PASS",
                            actual: `Threshold >80% triggered under live load (CPU=${formatNumber(cpuPct, 1, "%")}, RAM=${formatNumber(ramPct, 1, "%")}); warning banner is visible.`,
                        };
                    }
                    return {
                        status: "FAIL",
                        actual: `Threshold exceeded (CPU=${formatNumber(cpuPct, 1, "%")}, RAM=${formatNumber(ramPct, 1, "%")}) but alert banner stayed hidden.`,
                    };
                }

                // Do not invent a pass when live system load has not crossed 80%.
                return {
                    status: "PENDING",
                    actual: `Live CPU=${formatNumber(cpuPct, 1, "%")} & RAM=${formatNumber(ramPct, 1, "%")} (both <= 80%). Banner stayed hidden; >80% alert trigger remains unverified under current load.`,
                };
            },
        },
    ];

    const testState = {
        isRunning: false,
        results: Object.fromEntries(
            TEST_CASES.map((tc) => [
                tc.id,
                {
                    status: "PENDING",
                    actual: "Not yet executed — click 'Run Live Test Suite' or 'Run' to verify.",
                },
            ])
        ),
    };

    function updateTestSummaryCounts() {
        const entries = Object.values(testState.results);
        const passed = entries.filter((r) => r.status === "PASS").length;
        const failed = entries.filter((r) => r.status === "FAIL").length;
        const pending = entries.filter((r) => r.status === "PENDING" || r.status === "RUNNING").length;

        setText("tc-total-count", String(TEST_CASES.length));
        setText("tc-pass-count", String(passed));
        setText("tc-fail-count", String(failed));
        setText("tc-pending-count", String(pending));
    }

    function renderTestSuiteTable() {
        const tbody = $("test-results-tbody");
        if (!tbody) return;

        tbody.innerHTML = TEST_CASES.map((tc) => {
            const res = testState.results[tc.id];
            const statusLower = res.status.toLowerCase();
            return `
                <tr>
                    <td>${escapeHtml(tc.id)}</td>
                    <td><strong>${escapeHtml(tc.description)}</strong></td>
                    <td>${escapeHtml(tc.expected)}</td>
                    <td>${escapeHtml(res.actual)}</td>
                    <td><span class="status-chip ${escapeHtml(statusLower)}">${escapeHtml(res.status)}</span></td>
                    <td>
                        <button type="button" class="btn-run-one" data-run-tc="${escapeHtml(tc.id)}" ${testState.isRunning ? "disabled" : ""}>
                            Run
                        </button>
                    </td>
                </tr>
            `;
        }).join("");

        tbody.querySelectorAll("[data-run-tc]").forEach((btn) => {
            btn.addEventListener("click", () => runSingleTestCase(btn.dataset.runTc));
        });

        updateTestSummaryCounts();
    }

    async function executeTestCase(tc) {
        testState.results[tc.id] = {
            status: "RUNNING",
            actual: "Executing live check against Flask backend...",
        };
        renderTestSuiteTable();

        try {
            const outcome = await tc.run();
            testState.results[tc.id] = outcome;
        } catch (err) {
            testState.results[tc.id] = {
                status: "FAIL",
                actual: `Execution error: ${err.message}`,
            };
        }
        renderTestSuiteTable();
    }

    async function runSingleTestCase(tcId) {
        if (testState.isRunning) return;
        const tc = TEST_CASES.find((item) => item.id === tcId);
        if (!tc) return;

        testState.isRunning = true;
        const runAllBtn = $("run-tests-btn");
        if (runAllBtn) runAllBtn.disabled = true;
        setText("test-suite-status", `Running ${tc.id}...`);

        await executeTestCase(tc);

        testState.isRunning = false;
        if (runAllBtn) runAllBtn.disabled = false;
        setText("test-suite-status", `Updated ${tc.id} at ${new Date().toLocaleTimeString(undefined, { hour12: false })}`);
        renderTestSuiteTable();
    }

    async function runLiveTestSuite() {
        if (testState.isRunning) return;
        testState.isRunning = true;

        const runAllBtn = $("run-tests-btn");
        const resetBtn = $("reset-tests-btn");
        if (runAllBtn) runAllBtn.disabled = true;
        if (resetBtn) resetBtn.disabled = true;

        for (const tc of TEST_CASES) {
            setText("test-suite-status", `Executing ${tc.id}: ${tc.description}...`);
            await executeTestCase(tc);
        }

        testState.isRunning = false;
        if (runAllBtn) runAllBtn.disabled = false;
        if (resetBtn) resetBtn.disabled = false;
        setText("test-suite-status", `Completed at ${new Date().toLocaleTimeString(undefined, { hour12: false })}`);
        renderTestSuiteTable();
    }

    function resetTestSuite() {
        if (testState.isRunning) return;
        TEST_CASES.forEach((tc) => {
            testState.results[tc.id] = {
                status: "PENDING",
                actual: "Not yet executed — click 'Run Live Test Suite' or 'Run' to verify.",
            };
        });
        setText("test-suite-status", "Status: Awaiting execution");
        renderTestSuiteTable();
    }

    /* ----------------------------------------------------------------------
       Polling Loop (Every 2 Seconds)
       ---------------------------------------------------------------------- */

    async function fetchProcessesOnly() {
        const url = `/api/processes?limit=${encodeURIComponent(state.processLimit)}&sort_by=${encodeURIComponent(state.processSortBy)}`;
        const processData = await fetchJson(url);
        renderProcesses(processData);
    }

    async function pollAllMetrics() {
        if (state.isPolling) return;
        state.isPolling = true;

        try {
            const procUrl = `/api/processes?limit=${encodeURIComponent(state.processLimit)}&sort_by=${encodeURIComponent(state.processSortBy)}`;
            const [statsData, procData, sysData] = await Promise.all([
                fetchJson("/api/stats"),
                fetchJson(procUrl),
                fetchJson("/api/system-info"),
            ]);

            clearApiError();
            renderStats(statsData);
            renderProcesses(procData);
            renderSystemInfo(sysData);
        } catch (err) {
            showApiError(err.message || "Failed to fetch live system metrics.");
        } finally {
            state.isPolling = false;
        }
    }

    function scheduleNextPoll() {
        if (state.pollTimerId) {
            clearTimeout(state.pollTimerId);
        }
        state.pollTimerId = setTimeout(async () => {
            await pollAllMetrics();
            scheduleNextPoll();
        }, POLL_INTERVAL_MS);
    }

    /* ----------------------------------------------------------------------
       Event Bindings & Bootstrap
       ---------------------------------------------------------------------- */

    function initControls() {
        const sortSelect = $("proc-sort-select");
        const limitSelect = $("proc-limit-select");
        const searchInput = $("proc-search-input");
        const retryBtn = $("retry-fetch-btn");
        const runTestsBtn = $("run-tests-btn");
        const resetTestsBtn = $("reset-tests-btn");

        if (sortSelect) {
            sortSelect.addEventListener("change", async (e) => {
                state.processSortBy = e.target.value;
                try {
                    await fetchProcessesOnly();
                } catch (err) {
                    showApiError(err.message);
                }
            });
        }

        if (limitSelect) {
            limitSelect.addEventListener("change", async (e) => {
                state.processLimit = e.target.value;
                try {
                    await fetchProcessesOnly();
                } catch (err) {
                    showApiError(err.message);
                }
            });
        }

        if (searchInput) {
            searchInput.addEventListener("input", (e) => {
                state.processSearch = e.target.value;
                renderFilteredFullProcesses();
            });
        }

        if (retryBtn) {
            retryBtn.addEventListener("click", () => {
                pollAllMetrics();
            });
        }

        if (runTestsBtn) {
            runTestsBtn.addEventListener("click", () => {
                runLiveTestSuite();
            });
        }

        if (resetTestsBtn) {
            resetTestsBtn.addEventListener("click", () => {
                resetTestSuite();
            });
        }
    }

    async function init() {
        updateClock();
        setInterval(updateClock, 1000);

        initNavigation();
        initControls();
        initInternalWorking();
        renderTestSuiteTable();

        state.cpuChart = createHistoryChart(
            "cpuHistoryChart",
            "cpu-chart-fallback",
            "#22d3ee",
            "rgba(34, 211, 238, 0.28)"
        );
        state.ramChart = createHistoryChart(
            "ramHistoryChart",
            "ram-chart-fallback",
            "#2dd4bf",
            "rgba(20, 184, 166, 0.28)"
        );

        await pollAllMetrics();
        scheduleNextPoll();
    }

    document.addEventListener("DOMContentLoaded", init);
})();
