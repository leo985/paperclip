"""Query named event channels and producer-owned diagnostic event feeds."""
import datetime as dt
import itertools
import json
import os
import re
import sys
import select
import subprocess
import time
from pathlib import Path

from platform_support import powershell

FEED = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]{0,63}')
CHANNEL = re.compile(r'[A-Za-z0-9][A-Za-z0-9 ._/-]{0,159}')
CODE = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}')
WINDOWS_EVENTS = r"""
$q = $env:DSP7_EVENT_QUERY | ConvertFrom-Json
$filter = @{ LogName=$q.channel; StartTime=[datetimeoffset]::Parse($q.start).LocalDateTime; EndTime=[datetimeoffset]::Parse($q.end).LocalDateTime }
if ($q.ids.Count) { $filter.Id = [int[]]$q.ids }
try { $events = @(Get-WinEvent -FilterHashtable $filter -MaxEvents 25 -ErrorAction Stop) }
catch { if ($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound*') { $events=@() } else { throw } }
$rows = @(foreach ($e in $events) {
  $row = @{ at=$e.TimeCreated.ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ"); code=[string]$e.Id }
  if ($e.ProviderName -eq 'Application Error' -and $e.Id -eq 1000) {
    foreach ($f in ([xml]$e.ToXml()).Event.EventData.Data) {
      if ($f.Name -eq 'AppName' -and $f.'#text' -match '^[a-z0-9_.-]{1,80}\.exe$') { $row.application=$f.'#text' }
      if ($f.Name -eq 'ExceptionCode' -and $f.'#text' -match '^(0x)?[0-9a-f]{8}$') { $row.exception=$f.'#text' }
    }
  }
  $row
})
ConvertTo-Json -InputObject $rows -Compress
"""


def instant(value):
    parsed = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
    if parsed.tzinfo is None:
        raise ValueError('timezone required')
    return parsed


MAC_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}')


def mac_time(value):
    # Apple timestamps use ±HHMM and variable fractions, including on system Python 3.9.
    return dt.datetime.strptime(value.replace(' +', '+').replace(' -', '-'), '%Y-%m-%d %H:%M:%S.%f%z')


def mac_log(name, start, end):
    # A fixed predicate, a hard byte budget and a deadline also cover noisy subsystems.
    args = ['/usr/bin/log', 'show', '--style', 'ndjson', '--start', '@' + str(int(start.timestamp())),
            '--end', '@' + str(int(end.timestamp()) + 1), '--predicate', 'subsystem == "' + name + '"']
    data = bytearray()
    deadline = time.monotonic() + 12
    limited = False
    with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
        try:
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not select.select([child.stdout], [], [], remaining)[0]:
                    return {'outcome': 'unavailable'}
                chunk = os.read(child.stdout.fileno(), 32768)
                if not chunk:
                    if child.wait(timeout=max(0.1, deadline - time.monotonic())):
                        return {'outcome': 'unavailable'}
                    break
                data.extend(chunk)
                if len(data) >= 256 * 1024:
                    limited = True
                    break
        finally:
            if child.poll() is None:
                child.kill()
    events = []
    for line in data.splitlines():
        try:
            row = json.loads(line)
            at = mac_time(row['timestamp'])
            code = row.get('messageType') or row.get('eventType')
            if not start <= at <= end or not isinstance(code, str) or not CODE.fullmatch(code):
                continue
            event = {'at': at.isoformat(), 'code': code}
            category = row.get('category')
            if isinstance(category, str) and MAC_NAME.fullmatch(category):
                event['category'] = category
            events.append(event)
            if len(events) > 24:
                break
        except (ValueError, TypeError, KeyError):
            continue
    return {'outcome': 'observed', 'events': events[:24], 'limited': limited or len(events) > 24}


def mac_reports(name, start, end, directories):
    events = []
    readable = limited = False
    for folder in directories:
        try:
            with os.scandir(folder) as entries:
                readable = True
                for i, entry in enumerate(entries):
                    if i >= 1024:
                        limited = True
                        break
                    if not entry.name.endswith('.ips') or not entry.is_file(follow_symlinks=False):
                        continue
                    try:
                        with open(entry.path, 'rb') as f:
                            header = json.loads(f.readline(16384))
                            if header.get('app_name', '').casefold() != name.casefold():
                                continue
                            at = mac_time(header['timestamp'])
                            if not start <= at <= end:
                                continue
                            event = {'at': at.isoformat(), 'application': name, 'code': 'ips.report'}
                            body = f.read(524289)
                            if len(body) <= 524288:
                                try:
                                    exception = (json.loads(body).get('exception') or {}).get('type')
                                    if isinstance(exception, str) and re.fullmatch(r'EXC_[A-Z0-9_]{1,48}', exception):
                                        event['code'] = exception
                                except (ValueError, AttributeError):
                                    pass
                            events.append(event)
                    except (OSError, ValueError, TypeError, AttributeError, KeyError):
                        limited = True
        except FileNotFoundError:
            continue
        except OSError:
            limited = True
    events.sort(key=lambda e: instant(e['at']), reverse=True)
    return {'outcome': 'observed', 'events': events[:24], 'limited': limited or len(events) > 24} if readable else {'outcome': 'unavailable'}


def query_source(root, query):
    unavailable = {'outcome': 'unavailable'}
    if not isinstance(query, dict):
        return unavailable
    folder = root / 'diagnostic-sources'
    if folder.resolve() != root.resolve() / 'diagnostic-sources':
        return unavailable
    kind = query.get('kind')
    if kind == 'catalog':
        sources = []
        if folder.is_dir():
            sources = sorted(p.stem for p in itertools.islice(folder.glob('*.jsonl'), 256)
                             if FEED.fullmatch(p.stem) and not p.is_symlink() and p.is_file())[:32]
        return {'outcome': 'observed', 'feeds': sources, 'windowsEventsAvailable': sys.platform == 'win32'}
    source = query.get('name', '')
    start, end = instant(query['start']), instant(query['end'])
    if not dt.timedelta(0) < end - start <= dt.timedelta(hours=24):
        return unavailable
    if kind in ('mac_log', 'mac_crash'):
        if sys.platform != 'darwin' or not MAC_NAME.fullmatch(source):
            return unavailable
        if kind == 'mac_log':
            return mac_log(source, start, end)
        return mac_reports(source, start, end, [Path.home() / 'Library/Logs/DiagnosticReports',
                                                Path('/Library/Logs/DiagnosticReports')])
    if kind == 'windows':
        ids = query.get('ids', [])
        if sys.platform != 'win32' or not CHANNEL.fullmatch(source) or not isinstance(ids, list) or len(ids) > 16 or any(
                type(i) is not int or not 0 <= i <= 65535 for i in ids):
            return unavailable
        args = {'channel': source, 'ids': ids, 'start': start.isoformat(), 'end': end.isoformat()}
        rows = json.loads(powershell(WINDOWS_EVENTS, env={**os.environ, 'DSP7_EVENT_QUERY': json.dumps(args)}, timeout=6).stdout)
        return {'outcome': 'observed', 'events': rows[:24], 'limited': len(rows) > 24}
    if kind != 'feed' or not FEED.fullmatch(source):
        return unavailable
    path = folder / (source + '.jsonl')
    if not path.is_file() or path.resolve() != folder.resolve() / path.name:
        return unavailable
    with path.open('rb') as stream:
        offset = max(0, os.fstat(stream.fileno()).st_size - 262144)
        stream.seek(offset)
        if offset:
            stream.readline(262144)
        lines = stream.read(262144).splitlines()
    events = []
    for line in reversed(lines):
        try:
            row = json.loads(line)
            if not isinstance(row, dict) or not isinstance(row.get('at'), str) or not isinstance(row.get('code'), str):
                continue
            at = instant(row['at'])
            if start <= at <= end and CODE.fullmatch(row['code']):
                events.append({'at': at.isoformat(), 'code': row['code']})
                if len(events) == 25:
                    break
        except (ValueError, OverflowError):
            continue
    return {'outcome': 'observed', 'events': events[:24], 'limited': bool(offset or len(events) > 24)}
