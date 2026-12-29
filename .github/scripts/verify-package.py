"""Compare the npm tarball with this checkout, without extracting its contents."""

from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile


def require(condition, message):
    if not condition:
        sys.exit(message)


def check_archive(stream):
    paths = ('LICENSE', 'README.md', 'README.en.md', 'package.json', 'cordis.patch.yml', 'screenshots.json',
             'lib/client.js', 'lib/index.js', 'lib/prediction.js', 'locale/zh.json', 'locale/en.json',
             'assets/ghost-completion.png', 'assets/reply-chips.png', 'assets/settings.png')
    expected = {'package/' + name: Path(name) for name in paths}
    with tarfile.open(fileobj=stream, mode='r:gz') as archive:
        for entry in archive:
            path = expected.pop(entry.name, None)
            require(path and entry.isfile(), f'Unexpected, duplicate or non-file entry: {entry.name!r}')
            require(path.is_file() and not path.is_symlink(), f'Invalid source file: {path}')
            require(entry.size == path.stat().st_size and archive.extractfile(entry).read() == path.read_bytes(),
                    f'Package differs from source: {path}')
    require(not expected, f'Missing files: {sorted(expected)}')
    print(f'All {len(paths)} package files match the checkout.')


def published_package():
    event = json.loads(Path(os.environ['GITHUB_EVENT_PATH']).read_bytes())['release']
    package = json.loads(Path('package.json').read_bytes())
    sha = os.environ['GITHUB_SHA']
    require(re.fullmatch(r'[0-9a-f]{40}', sha), 'Invalid release commit SHA')
    version = package['version']
    tag = 'v' + version
    require(package['name'] == 'dsh-input-prediction' and re.fullmatch(r'v(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}', tag),
            'Invalid package name or version')
    require(os.environ['GITHUB_REF'] == 'refs/tags/' + tag, 'Release ref differs from package version')
    for ref in ('HEAD', 'refs/tags/' + tag + '^{commit}'):
        require(subprocess.check_output(['git', 'rev-parse', '--verify', ref], text=True).strip() == sha,
                f'{ref} differs from the release commit')

    api = ['gh', 'api']
    base = f"repos/{os.environ['GITHUB_REPOSITORY']}/releases/"
    release = json.loads(subprocess.check_output([*api, base + str(event['id'])]))
    for key, value in dict(id=event['id'], name=tag, tag_name=tag, target_commitish=sha, draft=False, prerelease=False).items():
        require(release[key] == event[key] == value, f'Release metadata mismatch: {key}')
    notes = release['body'].splitlines()
    markers = re.findall(r'<!-- release-draft:[1-9]\d*:[1-9]\d*:([a-f0-9]{40}) -->', release['body'])
    require(markers == [sha], 'Missing or invalid build reference')

    tgz = f'dsh-input-prediction-{version}.tgz'
    assets = release['assets']
    require(sorted(a['name'] for a in assets) == ['SHA256SUMS', tgz], 'Unexpected release asset list')
    require(len({a['id'] for a in assets}) == 2, 'Duplicate asset ID')
    if event.get('assets'):
        def identity(items):
            return sorted((a['name'], a['id'], a['size']) for a in items)
        require(identity(assets) == identity(event['assets']), 'Assets changed after publication')

    files = {}
    for asset in assets:
        name, aid = asset['name'], asset['id']
        require(type(aid) is int and aid > 0 and asset['state'] == 'uploaded', f'Invalid release asset: {name}')
        data = subprocess.check_output([*api, base + f'assets/{aid}', '-H', 'Accept: application/octet-stream'])
        digest = sha256(data).hexdigest()
        require(len(data) == asset['size'] > 0 and asset['digest'] == 'sha256:' + digest,
                f'Invalid size or digest for {name} (ID {aid})')
        require(notes.count(f'{digest}  {name}') == 1, f'Release notes checksum mismatch: {name}')
        files[name] = data
        print(f'{name} (ID {aid}, {len(data)} bytes) {digest}')
    checksum = f'{sha256(files[tgz]).hexdigest()}  {tgz}\n'.encode()
    require(files['SHA256SUMS'] == checksum, 'Invalid SHA256SUMS content')
    return BytesIO(files[tgz])


if __name__ == '__main__':
    try:
        source = published_package() if sys.argv[1] == '--published' else open(sys.argv[1], 'rb')
        with source:
            check_archive(source)
    except (OSError, EOFError, tarfile.TarError, KeyError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f'Package verification failed: {error}')
