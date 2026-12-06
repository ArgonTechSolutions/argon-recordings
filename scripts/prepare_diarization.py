"""Prepare the two offline speaker models and their upstream license notices."""
import argparse
import hashlib
from pathlib import Path
import shutil
import tempfile
from urllib.request import urlopen

from argon_recordings.diarization_runtime import FILES

SEGMENTATION = 'sherpa-onnx-pyannote-segmentation-3-0'
SEGMENTATION_URL = f'https://huggingface.co/csukuangfj/{SEGMENTATION}/resolve/9403a6902bb58e3d5ae8c7e77c3422de279db2e0'
# The sherpa release tag replaced this asset. This revision retains the
# original evaluated bytes; FILES remains the independent local trust anchor.
EMBEDDING_URL = ('https://huggingface.co/onemira/eres2net-base-3dspeaker-onnx/resolve/66073afe03e413d4e10233d5ec95972fadd11b70/'
                 '3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx')
ASSETS = {
    f'{SEGMENTATION}/model.int8.onnx': (f'{SEGMENTATION_URL}/model.int8.onnx', FILES[f'{SEGMENTATION}/model.int8.onnx']),
    'embedding.onnx': (EMBEDDING_URL, FILES['embedding.onnx']),
    f'{SEGMENTATION}/LICENSE': (f'{SEGMENTATION_URL}/LICENSE', '14d7016ad68e7394d6e6b78d96cc2ae431c905287b89674cfdf021e79e62b8ba'),
    'LICENSE-3D-Speaker': ('https://raw.githubusercontent.com/modelscope/3D-Speaker/065629c313eaf1a01c65c640c46d77e61e9607b4/LICENSE',
                           'c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4'),
}


def checksum(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def prepare(root):
    root.mkdir(parents=True, exist_ok=True)
    root.chmod(0o755)
    for name, (url, expected) in ASSETS.items():
        target = root / name
        target.parent.mkdir(exist_ok=True)
        target.parent.chmod(0o755)
        if not target.is_file() or checksum(target) != expected:
            with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as stream:
                temporary = Path(stream.name)
                try:
                    with urlopen(url, timeout=120) as response:
                        shutil.copyfileobj(response, stream)
                    stream.flush()
                    if checksum(temporary) != expected:
                        raise ValueError(f'Unexpected checksum for {name}')
                    temporary.chmod(0o644)
                    temporary.replace(target)
                finally:
                    temporary.unlink(missing_ok=True)
        target.chmod(0o644)
    print('Speaker models and license notices verified.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    prepare(parser.parse_args().directory)
