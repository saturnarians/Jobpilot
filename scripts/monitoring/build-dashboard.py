"""Builds deploy/monitoring/grafana/dashboards/jobpilot-overview.json (python3 scripts/monitoring/build-dashboard.py).
Kept as code so the dashboard is reviewable and reproducible; edit here, not in Grafana (provisioned read-only)."""
import json
from pathlib import Path

DS = {"type": "prometheus", "uid": "prometheus"}
panels, y = [], 0
_id = 0

def nid():
    global _id
    _id += 1
    return _id

def row(title):
    global y
    panels.append({"type": "row", "title": title, "id": nid(), "collapsed": False, "gridPos": {"h": 1, "w": 24, "x": 0, "y": y}})
    y += 1

def panel(kind, title, targets, x, w, h=8, unit=None, desc="", mappings=None, thresholds=None, options=None, max_=None):
    defaults = {}
    if unit: defaults["unit"] = unit
    if mappings: defaults["mappings"] = mappings
    if thresholds: defaults["thresholds"] = {"mode": "absolute", "steps": thresholds}
    if max_ is not None: defaults["max"] = max_
    p = {"type": kind, "title": title, "description": desc, "id": nid(), "datasource": DS,
         "gridPos": {"h": h, "w": w, "x": x, "y": y},
         "targets": [{"refId": chr(65 + i), "datasource": DS, "expr": e, "legendFormat": l} for i, (e, l) in enumerate(targets)],
         "fieldConfig": {"defaults": defaults, "overrides": []}}
    if options: p["options"] = options
    panels.append(p)

STATUS_MAP = [{"type": "value", "options": {"0": {"text": "OK", "color": "green"}, "1": {"text": "Degraded", "color": "orange"}, "2": {"text": "Down", "color": "red"}}}]
STATUS_STEPS = [{"color": "green", "value": None}, {"color": "orange", "value": 1}, {"color": "red", "value": 2}]

row("Is everything working?")
panel("stat", "Overall", [("max(jobpilot_component_status)", "")], 0, 4, 6, mappings=STATUS_MAP, thresholds=STATUS_STEPS,
      desc="Worst module right now. `pnpm admin status` on the server explains it.", options={"colorMode": "background"})
panel("stat", "API answering", [('up{job="jobpilot-api"}', "")], 4, 4, 6, thresholds=[{"color": "red", "value": None}, {"color": "green", "value": 1}],
      mappings=[{"type": "value", "options": {"0": {"text": "No"}, "1": {"text": "Yes"}}}], options={"colorMode": "background"})
panel("state-timeline", "Modules", [("jobpilot_component_status", "{{component}}")], 8, 16, 6, mappings=STATUS_MAP, thresholds=STATUS_STEPS,
      desc="Green OK (or switched off), orange degraded, red down.")
y += 6
row("Background work and queues")
panel("timeseries", "Seconds since last heartbeat", [("jobpilot_heartbeat_age_seconds", "{{process}}")], 0, 8, unit="s",
      desc="Worker alert at 180 s, collector at 45 min, backup at 26 h.")
panel("timeseries", "Oldest waiting item", [("jobpilot_queue_oldest_ready_seconds", "{{queue}}")], 8, 8, unit="s", desc="Alert at 15 minutes.")
panel("timeseries", "Queue items", [("jobpilot_queue_ready", "{{queue}} waiting"), ("jobpilot_queue_running", "{{queue}} running"),
      ("jobpilot_queue_stuck", "{{queue}} stuck"), ("jobpilot_queue_failed_24h", "{{queue}} failed 24h")], 16, 8)
y += 8
row("API by module")
panel("timeseries", "Requests per second", [("sum by (module) (rate(jobpilot_http_requests_total[5m]))", "{{module}}")], 0, 8, unit="reqps")
panel("timeseries", "Server errors (5xx share)", [('sum by (module) (rate(jobpilot_http_requests_total{status="5xx"}[5m])) / clamp_min(sum by (module) (rate(jobpilot_http_requests_total[5m])), 0.001)', "{{module}}")],
      8, 8, unit="percentunit", desc="Alert above 2% for 10 minutes.")
panel("timeseries", "95th percentile response time", [("histogram_quantile(0.95, sum by (le, module) (rate(jobpilot_http_request_duration_seconds_bucket[5m])))", "{{module}}")], 16, 8, unit="s")
y += 8
row("Users and retention")
panel("stat", "Active users", [('jobpilot_users_active{window="1d"}', "today"), ('jobpilot_users_active{window="7d"}', "7 days"), ('jobpilot_users_active{window="30d"}', "30 days")], 0, 8, 6,
      desc="Users who signed in or did something (admins excluded).")
panel("stat", "Accounts and signups", [("jobpilot_users_total", "accounts"), ('jobpilot_signups{window="7d"}', "new 7 d"), ('jobpilot_signups{window="30d"}', "new 30 d")], 8, 6, 6)
panel("bargauge", "Still active N weeks after signup", [("jobpilot_retention_ratio", "week {{week}}")], 14, 10, 6, unit="percentunit", max_=1,
      desc="Average over the last 8 signup weeks. `pnpm admin retention` shows each cohort.", options={"orientation": "horizontal", "displayMode": "gradient"})
y += 6
panel("timeseries", "Active users over time", [('jobpilot_users_active{window="1d"}', "daily"), ('jobpilot_users_active{window="7d"}', "weekly")], 0, 12)
panel("timeseries", "Stickiness (daily / monthly active)", [('jobpilot_users_active{window="1d"} / clamp_min(jobpilot_users_active{window="30d"}, 1)', "DAU/MAU")], 12, 12, unit="percentunit",
      desc="How many of this month's users come back on a given day.")
y += 8
row("Collector, AI and server")
panel("timeseries", "Job sources", [('jobpilot_collector_sources{state="enabled"}', "enabled"), ('jobpilot_collector_sources{state="failing"}', "failing")], 0, 6)
panel("timeseries", "AI calls today", [('jobpilot_ai_calls_today{kind="used"}', "used"), ('jobpilot_ai_calls_today{kind="limit"}', "limit")], 6, 6)
panel("timeseries", "CPU busy", [('1 - avg(rate(node_cpu_seconds_total{mode="idle"}[5m]))', "cpu")], 12, 4, unit="percentunit", max_=1)
panel("timeseries", "Memory free", [("node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes", "free")], 16, 4, unit="percentunit", max_=1)
panel("timeseries", "Disk free", [('node_filesystem_avail_bytes{fstype!~"tmpfs|overlay|squashfs"} / node_filesystem_size_bytes{fstype!~"tmpfs|overlay|squashfs"}', "{{mountpoint}}")], 20, 4, unit="percentunit", max_=1)

dashboard = {"uid": "jobpilot-overview", "title": "JobPilot overview", "tags": ["jobpilot"], "timezone": "browser", "schemaVersion": 39,
             "refresh": "1m", "time": {"from": "now-24h", "to": "now"}, "editable": False, "panels": panels}
out = Path(__file__).resolve().parents[2] / "deploy/monitoring/grafana/dashboards/jobpilot-overview.json"
out.write_text(json.dumps(dashboard, indent=2) + "\n", encoding="utf-8")
print(f"wrote {out.relative_to(out.parents[4])} ({len(panels)} panels)")
