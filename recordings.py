#!/usr/bin/env python3
"""Argon Recordings local installer. Requires Python 3.11+ and working Docker."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import time
import tomllib
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parent
LABEL = 'com.argon.recordings.installation'


def load_config(path):
    path = path.resolve()
    data = tomllib.loads(path.read_text())
    allowed = {'app': {'port', 'name', 'max_upload_mb'}, 'models': {'transcription', 'embedding', 'turbo_path', 'diarization'},
               'resources': {'cpus', 'memory_gib', 'job_timeout_seconds'}, 'docker': {'sudo'}, 'auth': {'mode', 'public_url', 'allow_totp', 'private_admin'},
               'workers': {'count', 'chunk_seconds', 'overlap_seconds', 'api_cpus', 'api_memory_gib'},
               'deployment': {'mode'}, 'ai': {'key_file', 'budget_usd'},
               'meeting_bot': {'provider','origin','media_origin','key_file','use_login','calendar_id','project_id','invite_address','organizer'},
               'transport': {'origin','bind_address','port','certificate','private_key','peer_certificate'}}
    for section, fields in data.items():
        if section not in allowed or not isinstance(fields, dict) or set(fields) - allowed[section]:
            raise ValueError(f'Unknown configuration key in {section}')
    app, models, resources = data.get('app', {}), data.get('models', {}), data.get('resources', {})
    port, name = app.get('port', 8787), app.get('name', 'argon-recordings')
    if type(port) is not int or not 1024 <= port <= 65535:
        raise ValueError('app.port must be an integer from 1024 to 65535')
    if not isinstance(name, str) or not re.fullmatch(r'[a-z][a-z0-9-]{0,39}', name):
        raise ValueError('app.name must use lowercase letters, digits and hyphens')
    max_upload_mb = app.get('max_upload_mb', 256)
    if type(max_upload_mb) is not int or not 1 <= max_upload_mb <= (2**53 - 1) // 1024**2:
        raise ValueError('app.max_upload_mb must be a positive whole MiB value within the supported byte range')
    embedding = models.get('embedding', 'large')
    diarization = models.get('diarization', True)
    if type(diarization) is not bool:
        raise ValueError('models.diarization must be true or false')
    if not isinstance(embedding, str) or embedding not in {'large', 'base', 'small', 'off'} or models.get('transcription', 'turbo') != 'turbo':
        raise ValueError('Choose transcription=turbo and embedding=large, base, small, or off')
    mode = data.get('deployment', {}).get('mode', 'local')
    from scripts.remote_stack import configuration
    transport = configuration(data.get('transport', {}), path.parent, mode)
    cpus, memory = resources.get('cpus', 2.5 if mode=='worker' else 2), resources.get('memory_gib', 6)
    if type(cpus) not in {int, float} or not .5 <= cpus <= 8 or type(memory) is not int or not 4 <= memory <= 32:
        raise ValueError('resources: cpus must be 0.5..8 and memory_gib must be 4..32')
    if mode == 'worker' and cpus < .6:
        raise ValueError('Remote worker needs at least 0.6 CPUs including transport')
    timeout = resources.get('job_timeout_seconds', 0)
    if type(timeout) is not int or timeout < 0:
        raise ValueError('resources.job_timeout_seconds must be zero (disabled) or a positive integer')
    sudo = data.get('docker', {}).get('sudo', False)
    if type(sudo) is not bool:
        raise ValueError('docker.sudo must be true or false')
    external = models.get('turbo_path')
    if external is not None and (not isinstance(external, str) or not external.strip()):
        raise ValueError('models.turbo_path must be a nonempty path when specified')
    auth = data.get('auth', {})
    auth_mode, public_url = auth.get('mode', 'local'), auth.get('public_url', '')
    from urllib.parse import urlsplit
    if auth_mode not in {'local', 'accounts'} or not isinstance(public_url, str):
        raise ValueError('auth.mode must be local or accounts')
    private_admin = auth.get('private_admin', False)
    if type(private_admin) is not bool or (private_admin and not public_url):
        raise ValueError('auth.private_admin requires an HTTPS public URL and a boolean')
    allow_totp = auth.get('allow_totp', False)
    if type(allow_totp) is not bool or (allow_totp and auth_mode != 'accounts'):
        raise ValueError('auth.allow_totp must be a boolean and requires account mode')
    if public_url:
        url = urlsplit(public_url)
        if auth_mode != 'accounts' or url.scheme != 'https' or not url.netloc or url.username or url.password or url.path not in {'', '/'} or url.query or url.fragment:
            raise ValueError('auth.public_url requires account mode and an HTTPS origin')
    workers = data.get('workers', {})
    count = workers.get('count', 1)
    chunk_seconds, overlap = workers.get('chunk_seconds', 180), workers.get('overlap_seconds', 2)
    api_cpus, api_memory = workers.get('api_cpus', .5), workers.get('api_memory_gib', 2)
    if mode != 'local' and count != 1:
        raise ValueError('Split deployment supports exactly one worker')
    if type(count) is not int or not 1 <= count <= 8:
        raise ValueError('workers.count must be an integer from 1 to 8')
    if type(chunk_seconds) is not int or not 30 <= chunk_seconds <= 600:
        raise ValueError('workers.chunk_seconds must be 30..600')
    if type(overlap) not in {int, float} or not .5 <= overlap <= 5:
        raise ValueError('workers.overlap_seconds must be 0.5..5 per side')
    if type(api_cpus) not in {int, float} or not .25 <= api_cpus <= 8 or (mode=='local' and cpus - api_cpus < .5 * count):
        raise ValueError('Reserve at least 0.5 CPU per worker after workers.api_cpus')
    if type(api_memory) is not int or api_memory < 1 or (mode=='local' and memory - api_memory < 2 * count):
        raise ValueError('Reserve at least 2 GiB per worker after workers.api_memory_gib')
    home = path.parent
    if ':' in str(home) or (external and ':' in external):
        raise ValueError('Installation and model paths cannot contain a colon')
    ai = data.get('ai', {})
    budget = ai.get('budget_usd', 10)
    if type(budget) not in {int, float} or not 0 <= budget <= 1000:
        raise ValueError('ai.budget_usd must be 0..1000 USD')
    key = ai.get('key_file')
    if key is not None and (mode == 'worker' or not isinstance(key, str) or not key.strip() or any(c in key for c in ':,\x00\n\r')):
        raise ValueError('ai.key_file requires a coordinator/local role and a safe nonempty local path')
    ai_key_file = home / key if key is not None else None
    from backend.argon_recordings.meeting_config import configuration as meeting_configuration
    meeting_bot = meeting_configuration(data.get('meeting_bot',{}), home, mode)
    turbo = (home / external).resolve() if external else home / 'models' / 'turbo'
    return dict(ai_key_file=ai_key_file, ai_budget=budget, mode=mode, transport=transport, workers=count, chunk_seconds=chunk_seconds, overlap_seconds=overlap, api_cpus=api_cpus, api_memory=api_memory, private_admin=private_admin, allow_totp=allow_totp, auth_mode=auth_mode, public_url=public_url.rstrip('/'), config_path=path, max_upload_mb=max_upload_mb, timeout=timeout, port=port, name=name, embedding=embedding, cpus=cpus, memory=memory, sudo=sudo,
                meeting_bot=meeting_bot, home=home, turbo=turbo, diarization=diarization, external=bool(external), identity=hashlib.sha256(str(home).encode()).hexdigest()[:16])


def docker(config, *args, **kwargs):
    base = (['sudo', '-n'] if config['sudo'] else []) + ['docker']
    arguments = list(map(str, args))
    temporary = None
    if arguments[:1] == ['run'] and '--rm' in arguments and not any(
            value == '--name' or value.startswith('--name=') for value in arguments):
        roles = {'scripts/prepare_turbo.py': 'prepare-turbo',
                 'scripts/prepare_diarization.py': 'prepare-speakers',
                 'scripts/prepare_embeddings.py': 'prepare-search',
                 'scripts/evaluate_embeddings.py': 'evaluate-search'}
        role = next((role for script, role in roles.items() if script in arguments), 'utility')
        temporary = 'argon-recordings-' + role + '-' + uuid.uuid4().hex[:12]
        # Separate project labels from installation ownership: utility containers
        # must not be mistaken for persistent API/worker stack members.
        arguments[1:1] = ['--name', temporary, '--label', 'com.argon.recordings.project=argon-recordings',
                          '--label', 'com.argon.recordings.function=' + role]
    try:
        return subprocess.run([*base, *arguments], check=True, **kwargs)
    finally:
        if temporary:
            # Killing/interruption of the attached Docker client can otherwise
            # leave its container running despite --rm. Target only this UUID.
            try:
                subprocess.run([*base, 'rm', '-f', temporary], check=False,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
            except (OSError, subprocess.TimeoutExpired):
                print('Temporary container cleanup could not be confirmed: ' + temporary, file=sys.stderr)


def source_id():
    digest = hashlib.sha256()
    paths = [ROOT / 'Dockerfile.install', ROOT / 'backend/requirements.txt', ROOT / 'backend/requirements-inference.lock']
    paths += list((ROOT / 'backend/argon_recordings').glob('*.py'))
    paths += [ROOT / 'scripts' / name for name in ['prepare_turbo.py', 'prepare_embeddings.py', 'prepare_diarization.py',
                                                  'check_media_runtime.py', 'evaluate_embeddings.py', 'preview_meeting_invitation.py']]
    paths += [ROOT / 'scripts' / name for name in ['worker_stack.py','remote_stack.py','git_updates.py','update_backups.py','visual_netguard.c']]
    skill = ROOT / 'scripts/agent-integration/plugin/skills/recording-summary'
    paths += [skill / 'SKILL.md', skill / 'references/output-contract.md']
    for directory, folders, filenames in os.walk(ROOT / 'web'):
        folders[:] = [name for name in folders if name not in {'node_modules', 'dist', '.git'}]
        paths += [Path(directory) / name for name in filenames if not name.endswith('.log')]
    for path in sorted(paths):
        digest.update(str(path.relative_to(ROOT)).encode())
        digest.update(path.read_bytes())
    return digest.hexdigest()[:16]


def state_path(config):
    return config['home'] / '.recordings' / 'installation.json'


def state(config):
    data = json.loads(state_path(config).read_text())
    if data.get('mode','local') != config.get('mode','local'):
        raise ValueError('Deployment mode changed; run install before starting')
    if (data['source'] != source_id() or data['embedding'] != config['embedding'] or data['turbo'] != str(config['turbo'])
            or (config['mode'] != 'coordinator' and data.get('diarization', False) != config['diarization'])):
        raise ValueError('Source or model configuration changed; run install again before starting')
    return data


def inspect(config):
    owned = docker(config, 'container', 'ls', '-a', '--filter', 'label=' + LABEL + '=' + config['identity'], '--format', '{{.Names}}', capture_output=True, text=True).stdout.splitlines()
    names = {config['name'], config['name']+'-transport', config['name']+'-prepare'}
    if any(name not in names and not re.fullmatch(re.escape(config['name']) + r'-worker-[1-8]', name) for name in owned):
        raise ValueError('This installation already has a differently named container; restore app.name before managing it')
    result = docker(config, 'container', 'ls', '-a', '--filter', 'name=^/' + config['name'] + '$', '--format', '{{.ID}}', capture_output=True, text=True)
    if not result.stdout.strip():
        return None
    item = json.loads(docker(config, 'inspect', config['name'], capture_output=True, text=True).stdout)[0]
    if item['Config'].get('Labels', {}).get(LABEL) != config['identity']:
        raise ValueError('Container name belongs to another installation; choose a different app.name')
    return item


def doctor(config):
    if sys.platform != 'linux':
        raise ValueError('Install on Linux; access a remote installation through an SSH tunnel')
    info = json.loads(docker(config, 'info', '--format', '{{json .}}', capture_output=True, text=True).stdout)
    if int(info['ServerVersion'].split('.')[0]) < 28 or str(info['CgroupVersion']) != '2':
        raise ValueError('Docker 28+ with cgroup v2 is required for the local port/resource profile')
    if info.get('Architecture') not in {'x86_64', 'amd64'}:
        raise ValueError('This curated CPU installation currently supports Linux x86-64')
    print(f"Docker {info['ServerVersion']} / cgroup {info['CgroupVersion']} / CPUs {info['NCPU']} / RAM {info['MemTotal']}")
    print('Deployment:', config['mode'])
    print('Local URL:', f"http://localhost:{config['port']}")
    print('Models: Turbo CPU INT8; embeddings:', config['embedding'])
    print('Aggregate budget:', config['cpus'], 'CPUs,', config['memory'], 'GiB RAM, no swap;', config['workers'], 'isolated worker(s)')
    print('Free disk GiB:', round(shutil.disk_usage(config['home']).free / 1024**3, 1))


def install(config):
    from scripts.update_backups import update_lock
    with update_lock(config,blocking=True):
        return _install(config)


def _install(config):
    doctor(config)
    from scripts.worker_stack import stack_items
    if any(item['State']['Running'] for item in stack_items(sys.modules[__name__], config)):
        raise ValueError('Stop this installation before rebuilding or preparing models')
    if shutil.disk_usage(config['home']).free < 8 * 1024**3:
        raise ValueError('At least 8 GiB free required for builds, model preparation and work files')
    revision = source_id()
    image = 'argon-recordings:install-' + revision
    docker(config, 'build', '--label', 'com.argon.recordings.source=' + revision, '-f', ROOT / 'Dockerfile.install', '-t', image, ROOT)
    # Prove the actual image user can import app modules and read shipped assets
    # before publishing installation metadata. No production volumes or secrets.
    docker(config, 'run', '--rm', '--network', 'none', '--cpus=1', '--memory=512m', '--memory-swap=512m',
           '--user', '10001:10001', '--entrypoint', 'python', image, '-c',
           "import os; from pathlib import Path; from argon_recordings.api import create_app; "
           "from argon_recordings.reports import install; from argon_recordings.report_generation import Generation; "
           "paths=list(Path('/app').rglob('*')); "
           "assert all(os.access(p,os.R_OK | (os.X_OK if p.is_dir() else 0)) for p in paths), 'Unreadable application files'; "
           "assert Path('/app/static/index.html').read_bytes(); print('Nonroot application image check passed')")
    models = config['home'] / 'models'
    models.mkdir(exist_ok=True)
    if config['mode'] != 'coordinator':
        if config['external']:
            if not config['turbo'].is_dir():
                raise ValueError('Configured existing turbo_path does not exist')
            docker(config, 'run', '--rm', '--network', 'none', '--cpus=1', '--memory=512m', '--memory-swap=512m',
                   '-v', f"{config['turbo']}:/existing:ro", '--entrypoint', 'python', image,
                   'scripts/prepare_turbo.py', '/existing', '--verify-only')
        else:
            docker(config, 'run', '--rm', '--user', '0:0', '--cpus=1', '--memory=512m', '--memory-swap=512m',
                   '-v', f'{models}:/models', '--entrypoint', 'python', image, 'scripts/prepare_turbo.py', '/models/turbo')
    if config['mode'] != 'coordinator' and config['diarization']:
        docker(config, 'run', '--rm', '--user', '0:0', '--cpus=1', '--memory=512m', '--memory-swap=512m',
               '-v', f'{models}:/models', '--entrypoint', 'python', image, 'scripts/prepare_diarization.py', '/models/diarization')
    if config['mode'] != 'coordinator' and config['embedding'] != 'off':
        docker(config, 'run', '--rm', '--user', '0:0', '--cpus=1', '--memory=512m', '--memory-swap=512m',
               '-v', f'{models}:/models', '--entrypoint', 'python', image,
               'scripts/prepare_embeddings.py', '/models/e5-' + config['embedding'], config['embedding'])
    path = state_path(config)
    path.parent.mkdir(exist_ok=True)
    temporary = path.with_suffix('.part')
    temporary.write_text(json.dumps(dict(mode=config['mode'], image=image, source=revision, embedding=config['embedding'],
                                         diarization=config['diarization'], turbo=str(config['turbo'])), indent=2) + '\n')
    temporary.replace(path)
    print('Installed. Start with: python3 recordings.py start')


def start_args(config, installed):
    from scripts.worker_stack import api_args
    return api_args(config, installed, LABEL)


def start(config):
    from scripts.boot_recovery import lifecycle_lock
    from scripts.update_backups import update_lock
    with update_lock(config,blocking=True), lifecycle_lock(config):
        return _start(config)


def _start(config):
    if config.get('mode','local') != 'local':
        from scripts.remote_stack import start as remote_start
        return remote_start(sys.modules[__name__], config)
    from scripts.worker_stack import start_stack
    start_stack(sys.modules[__name__], config)


def stop(config):
    from scripts.boot_recovery import lifecycle_lock
    from scripts.update_backups import update_lock
    with update_lock(config,blocking=True), lifecycle_lock(config):
        _stop(config)


def _stop(config):
    from scripts.worker_stack import stop_stack
    stop_stack(sys.modules[__name__], config)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, default=ROOT / 'recordings.toml')
    parser.add_argument('command', choices=['init', 'doctor', 'install', 'up', 'start', 'stop', 'status', 'logs', 'evaluate', 'update', 'setup-boot-recovery', 'setup-admin', 'setup-oidc', 'recover-admin', 'setup-admin-mfa', 'recover-admin-mfa', 'admin-runner', 'setup-admin-runner'])
    parser.add_argument('--adopt-existing', action='store_true')
    parser.add_argument('--keep-backups', action='store_true', help='Keep all previous backups after a successful update')
    args = parser.parse_args()
    if args.keep_backups and args.command != 'update':
        parser.error('--keep-backups applies only to update')
    try:
        if args.command == 'init':
            with args.config.open('x') as out:
                out.write((ROOT / 'recordings.example.toml').read_text())
            print('Created', args.config, '— edit it, then run install.')
            return
        config = load_config(args.config)
        if args.command in {'setup-admin', 'setup-oidc', 'recover-admin', 'setup-admin-mfa', 'recover-admin-mfa'}:
            item = inspect(config)
            if config['mode']=='worker' or config['auth_mode'] != 'accounts' or not item or not item['State']['Running'] or 'RECORDINGS_AUTH_MODE=accounts' not in item['Config']['Env']:
                raise ValueError('Set auth.mode=accounts and restart the app before interactive setup')
            command = ['exec', '-it', config['name'], 'python', '-m', 'argon_recordings.account_cli', args.command]
            if args.adopt_existing:
                command += ['--adopt-existing']
            docker(config, *command)
        elif args.command == 'setup-boot-recovery':
            from scripts.boot_recovery import setup
            setup(sys.modules[__name__], config)
        elif args.command == 'setup-admin-runner':
            from scripts.admin_runner_service import setup
            setup(sys.modules[__name__],config)
        elif args.command == 'admin-runner':
            from scripts.admin_runner import run
            run(sys.modules[__name__],config)
        elif args.command == 'update':
            from scripts.git_updates import update
            update(sys.modules[__name__], config, keep_backups=args.keep_backups)
        elif args.command == 'doctor':
            doctor(config)
        elif args.command == 'install':
            install(config)
        elif args.command in {'start', 'up'}:
            if args.command == 'up':
                try:
                    state(config)
                except (OSError, ValueError, KeyError):
                    install(config)
            start(config)
        elif args.command == 'evaluate':
            installed = state(config)
            if config['mode']=='worker' or config['embedding'] == 'off':
                raise ValueError('Choose an embedding profile before evaluating retrieval')
            docker(config, 'run', '--rm', '--network', 'none', '--cpus', str(config['cpus']), '--memory=3g', '--memory-swap=3g',
                   '-v', str(config['home'] / 'models' / ('e5-' + config['embedding'])) + ':/models/embeddings:ro',
                   '--entrypoint', 'python', installed['image'], 'scripts/evaluate_embeddings.py', '/models/embeddings', '--profile', config['embedding'])
        else:
            item = inspect(config)
            if args.command == 'stop':
                stop(config)
            elif args.command == 'logs':
                from scripts.worker_stack import stack_items
                for member in stack_items(sys.modules[__name__], config):
                    print('Container:', member['Name'].lstrip('/'))
                    docker(config, 'logs', '--tail', '100', member['Name'].lstrip('/'))
            elif not item:
                print('API not started. Data volumes, if any, are preserved; stop also stops remaining workers.')
            else:
                from scripts.worker_stack import stack_items
                print(json.dumps(dict(deployment=config['mode'], workers=[dict(name=member['Name'].lstrip('/'), status=member['State']['Status'], cpus=member['HostConfig']['NanoCpus'], memory_bytes=member['HostConfig']['Memory'], mounts=[dict(destination=m['Destination'], volume=m.get('Name')) for m in member['Mounts']]) for member in stack_items(sys.modules[__name__], config) if member['Config'].get('Labels', {}).get('com.argon.recordings.role') == 'worker'], status=item['State']['Status'], image=item['Config']['Image'],
                                      ports=item['HostConfig']['PortBindings'], cpus=item['HostConfig']['NanoCpus'],
                                      memory_bytes=item['HostConfig']['Memory'], mounts=[dict(destination=m['Destination'], volume=m.get('Name'), source=m['Source']) for m in item['Mounts']]), indent=2))
    except (ValueError, RuntimeError, OSError, subprocess.SubprocessError, KeyError) as exc:
        parser.exit(1, f'Error: {exc}\n')


if __name__ == '__main__':
    main()
