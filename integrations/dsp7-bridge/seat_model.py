"""Run-scoped execution models. Do not persist service credentials or provider errors."""
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request

from pilot import BridgeError


def validate(value, runtime):
    invalid = BridgeError('席位模型配置无效，请核对运行器、地址和密钥')
    if not isinstance(value, dict) or value.get('runtime') != runtime:
        raise invalid
    url = urllib.parse.urlsplit(value.get('baseUrl') or '')
    if (url.scheme not in ('http', 'https') or not url.hostname or url.username is not None
            or url.password is not None or url.query or url.fragment or not value.get('apiKey')
            or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}', value.get('model') or '')
            or value.get('effort') not in (None, 'low', 'medium', 'high', 'max')
            or runtime == 'deepseek' and value.get('effort') in ('low','medium')):
        raise invalid
    return value


def claude_args(args, model):
    result = []
    i = 0
    while i < len(args):
        name, sep, _ = args[i].partition('=')
        if name in ('--model', '--effort'):
            i += 1 if sep else 2
            continue
        result.append(args[i])
        i += 1
    result += ['--model', model['model']]
    if model.get('effort'):
        result += ['--effort', model['effort']]
    return result


def apply_environment(env, model):
    # Only the terminal child gets the override. Never edit the user's settings.
    for name in list(env):
        if name.startswith(('ANTHROPIC_', 'DEEPSEEK_')) or name in (
            'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
            'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_EFFORT_LEVEL', 'DSH_MODEL',
        ):
            env.pop(name)
    if model['runtime'] == 'deepseek':
        env['DSP7_RUN_MODEL'] = json.dumps(model)
    else:
        env['ANTHROPIC_BASE_URL'] = model['baseUrl']
        env['ANTHROPIC_MODEL'] = model['model']
        env['DSP7_SEAT_MODEL_API_KEY'] = model['apiKey']


def claude_settings(settings, model):
    # User/project settings can override the inherited shell environment.
    # The session settings take precedence, but contain no credential.
    env = dict(settings.get('env') or {})
    for name in list(env):
        if name.startswith('ANTHROPIC_') or name == 'DSP7_SEAT_MODEL_API_KEY':
            del env[name]
    env.update(ANTHROPIC_BASE_URL=model['baseUrl'], ANTHROPIC_MODEL=model['model'],
               ANTHROPIC_AUTH_TOKEN='', ANTHROPIC_API_KEY='', CLAUDE_CODE_OAUTH_TOKEN='',
               CLAUDE_CODE_USE_BEDROCK='0', CLAUDE_CODE_USE_VERTEX='0', CLAUDE_CODE_USE_FOUNDRY='0',
               ANTHROPIC_CUSTOM_HEADERS='', CLAUDE_CODE_EFFORT_LEVEL=model.get('effort', ''))
    settings['env'] = env
    settings['model'] = model['model']
    settings['apiKeyHelper'] = ('''powershell.exe -NoProfile -NonInteractive -Command "[Environment]::GetEnvironmentVariable('DSP7_SEAT_MODEL_API_KEY')"'''
                                if os.name == 'nt' else 'printenv DSP7_SEAT_MODEL_API_KEY')


class TerminalMask:
    """Hold an unfinished credential prefix across PTY writes."""
    def __init__(self, model):
        self.key = model['apiKey'].encode() if model else b''
        self.pending = b''

    def feed(self, data):
        if not self.key:
            return data
        data = self.pending + data
        self.pending = b''
        pieces = data.split(self.key)
        tail = pieces[-1]
        start = max(0, len(tail) - len(self.key) + 1)
        while start < len(tail):
            start = tail.find(self.key[:1], start)
            if start < 0:
                break
            if self.key.startswith(tail[start:]):
                self.pending = tail[start:]
                pieces[-1] = tail[:start]
                break
            start += 1
        return b'[REDACTED]'.join(pieces)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def probe(model):
    # Both Claude Code and the pinned DeepSeek SDK use the Messages protocol.
    headers = {'Content-Type':'application/json', 'anthropic-version':'2023-06-01'}
    headers['x-api-key'] = model['apiKey']
    if model['runtime'] == 'claude':
        headers['Authorization'] = 'Bearer ' + model['apiKey']
    body = {'model':model['model'], 'max_tokens':128, 'stream':True,
            'messages':[{'role':'user','content':'Reply OK'}]}
    if model.get('effort') or model['runtime'] == 'deepseek':
        body['output_config'] = {'effort': model.get('effort') or 'high'}
    if model['runtime'] == 'deepseek':
        body['thinking'] = {'type':'enabled'}
    request = urllib.request.Request(model['baseUrl'].rstrip('/') + '/v1/messages',
                                     data=json.dumps(body).encode(), headers=headers)
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=12) as response:
            started = output = stopped = False
            for _ in range(1024):
                line = response.readline(65536)
                if not line:
                    break
                if not line.startswith(b'data:'):
                    continue
                payload = json.loads(line[5:])
                kind = payload.get('type')
                if kind == 'error':
                    return 'rejected'
                if kind == 'message_start':
                    if started or not payload.get('message', {}).get('model'):
                        return 'protocol'
                    started = True
                elif started and kind in ('content_block_start', 'content_block_delta'):
                    block = payload.get('delta') or payload.get('content_block') or {}
                    if isinstance(block.get('text'), str) and block['text'].strip():
                        output = True
                elif started and kind == 'message_delta':
                    stopped = payload.get('delta', {}).get('stop_reason') in ('end_turn','stop_sequence')
                elif kind == 'message_stop':
                    return 'valid' if started and output and stopped else 'protocol'
    except urllib.error.HTTPError as error:
        error.close()
        return 'authentication' if error.code in (401,403) else 'rejected'
    except (OSError, urllib.error.URLError):
        return 'network'
    except (ValueError, AttributeError):
        pass
    return 'protocol'


def report_check(api, agent_id, identity, runtime, order):
    try:
        status = probe(validate(order, runtime))
    except Exception:
        status = 'protocol'
    try:
        api.request('POST', '/agents/'+agent_id+'/dsp7-seat-model-result',
                    {**identity, 'checkId':order['checkId'], 'revision':order['revision'], 'status':status})
    except Exception:
        # Expired probes must never interrupt heartbeat or start another paid request.
        pass
