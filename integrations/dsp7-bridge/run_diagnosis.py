"""Collect bounded, structured evidence for one explicitly selected failed run."""
import datetime as dt
import json
import os
import re
import subprocess
import sys
import uuid
from pathlib import Path

from pilot import BridgeError, atomic_json, read_json
from seats import identity, seat_api

SIGNALS = {
    'terminal_agent_lost': 'lost connection to agent',
    'network_error': 'API 网络异常',
    'permit_expired': '执行许可到期',
    'unverified_delivery': '原生交付未核验',
}
APPLICATIONS = {'conhost.exe', 'windowsterminal.exe', 'openconsole.exe', 'claude.exe',
                'python.exe', 'pythonw.exe', 'winpty-agent.exe'}


def timestamp(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
        return parsed.isoformat() if parsed.tzinfo is not None else None
    except ValueError:
        return None


def read_run_file(root, path, limit, tail=False):
    if not path.is_file() or path.resolve() != path or not path.is_relative_to(root):
        return b''
    with path.open('rb') as stream:
        size = path.stat().st_size
        if tail:
            stream.seek(max(0, size - limit))
        elif size > limit:
            return b''
        return stream.read(limit)


def record(root, path, run_id, signals):
    try:
        data = json.loads(read_run_file(root, path, 512 * 1024))
    except (ValueError, OSError):
        return None
    if not isinstance(data, dict) or data.get('run_id') != run_id:
        return None
    status = data.get('status')
    result = {'status': status if status in ('running', 'exited', 'bootstrap_failed') else 'unknown'}
    for key, target in [('finished_at', 'finishedAt'), ('terminal_disconnected_at', 'disconnectedAt')]:
        value = timestamp(data.get(key))
        if value:
            result[target] = value
    for key, target in [('pid', 'pid'), ('wrapper_pid', 'wrapperPid'), ('supervisor_pid', 'supervisorPid')]:
        value = data.get(key)
        if type(value) is int and 0 < value <= 0xffffffff:
            result[target] = value
    if type(data.get('exit_code')) is int:
        result['exitCode'] = data['exit_code']
    reason = data.get('stop_reason')
    if reason:
        result['stopReason'] = reason if reason in ('terminal_disconnected', 'terminal_io_error', 'interrupted_or_attach_timeout') else 'other'
    for key, marker in SIGNALS.items():
        if marker in str(data.get('error', '')):
            signals.add(key)
    return result


# Extract named EventData fields; localized message prose and dump files stay on the device.
EVENTS = r"""
$t = [DateTimeOffset]::Parse($env:DSP7_DIAG_TIME).LocalDateTime
$errorsFound = @()
$events = Get-WinEvent -FilterHashtable @{LogName='Application'; Id=1000,1001; StartTime=$t.AddMinutes(-2); EndTime=$t.AddMinutes(2)} -ErrorAction SilentlyContinue -ErrorVariable errorsFound
if ($errorsFound | Where-Object { $_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*' }) { throw 'Event query failed' }
$rows = @(foreach ($event in $events) {
  $fields = @{}
  foreach ($entry in ([xml]$event.ToXml()).Event.EventData.Data) { $fields[[string]$entry.Name] = [string]$entry.'#text' }
  if ($event.Id -eq 1000 -and $event.ProviderName -eq 'Application Error') {
    $app=$fields.AppName; $module=$fields.ModuleName; $code=$fields.ExceptionCode; $report=$fields.IntegratorReportId; $process=$fields.ProcessId
  } elseif ($event.Id -eq 1001 -and $event.ProviderName -eq 'Windows Error Reporting' -and $fields.EventName -in 'APPCRASH','BEX','BEX64') {
    $app=$fields.P1; $module=$fields.P4; $report=$fields.ReportId; $process=$null
    $code=if ($fields.EventName -eq 'APPCRASH') { $fields.P7 } else { $fields.P8 }
  } else { continue }
  if ($app -in 'conhost.exe','WindowsTerminal.exe','OpenConsole.exe','claude.exe','python.exe','pythonw.exe','winpty-agent.exe') {
    @{at=$event.TimeCreated.ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ");eventId=$event.Id;application=$app.ToLowerInvariant();module=$module;exception=$code;reportId=$report;pid=$process}
  }
})
ConvertTo-Json -InputObject @($rows | Select-Object -First 12) -Compress
"""


def windows_crashes(at):
    from platform_support import powershell
    rows = json.loads(powershell(EVENTS, env={**os.environ, 'DSP7_DIAG_TIME': at}, timeout=6).stdout)
    crashes = []
    for row in rows[:12]:
        if row.get('application') not in APPLICATIONS or not timestamp(row.get('at')):
            continue
        event = {k: row[k] for k in ('at', 'eventId', 'application')}
        for key, pattern in [('module', r'[\w.-]{1,100}'), ('exception', r'(?:0x)?[a-f0-9]{8}')]:
            if re.fullmatch(pattern, row.get(key) or '', flags=re.ASCII | re.I):
                event[key] = row[key]
        try:
            event['reportId'] = str(uuid.UUID(row.get('reportId') or ''))
        except ValueError:
            pass
        try:
            pid = int(str(row.get('pid')), 0)
            if 0 < pid <= 0xffffffff:
                event['pid'] = pid
        except ValueError:
            pass
        crashes.append(event)
    return crashes


def collect(root, run_id, finished_at):
    run_id = str(uuid.UUID(run_id))
    root = root.resolve()
    folder = root / 'interactive' / 'runs' / run_id
    signals = set()
    session = record(root, folder / 'session.json', run_id, signals)
    summary = record(root, folder / 'summary.json', run_id, signals)
    for path in [root / 'outbound' / run_id / 'worker.log', folder / 'terminal.log']:
        try:
            text = read_run_file(root, path, 16384, tail=True).decode('utf-8', errors='replace')
        except OSError:
            continue
        signals.update(key for key, marker in SIGNALS.items() if marker in text)
    evidence = {'session': session, 'summary': summary, 'signals': sorted(signals),
                'windowsEvents': 'not_windows', 'crashes': []}
    if sys.platform == 'win32':
        try:
            at = (session or {}).get('finishedAt') or (summary or {}).get('finishedAt') or finished_at
            evidence['crashes'] = windows_crashes(at)
            evidence['windowsEvents'] = 'queried'
        except (OSError, ValueError, TypeError, subprocess.SubprocessError):
            evidence['windowsEvents'] = 'unavailable'
    return evidence


def handle_order(b, order, folder):
    try:
        request_id, run_id = (str(uuid.UUID(order[k])) for k in ('id', 'runId'))
        at = timestamp(order['finishedAt'])
        if not at:
            return
        path = folder / 'run-diagnosis-receipt.json'
        saved = read_json(path) if path.is_file() else {}
        if saved.get('id') != request_id or saved.get('runId') != run_id:
            saved = {'id': request_id, 'runId': run_id, 'local': collect(Path(b.cfg['database']).parent, run_id, at)}
            atomic_json(path, saved)
        seat_api(b).request('POST', '/agents/' + b.cfg['agent_id'] + '/dsp7-run-diagnosis-result',
                            {**identity(b), **saved}, timeout=5)
    except (BridgeError, OSError, ValueError, KeyError, TypeError):
        return
