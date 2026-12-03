import hashlib
import os
import shutil

from fastapi import HTTPException


async def write_source(chunks, path, limit, reserve, length=None):
    if length is not None and limit is not None and int(length) > limit:
        raise HTTPException(413, 'File exceeds size limit')
    total, digest = 0, hashlib.sha256()
    output = path.open('xb')
    try:
        with output:
            async for block in chunks:
                total += len(block)
                if limit is not None and total > limit:
                    raise HTTPException(413, 'File exceeds size limit')
                if shutil.disk_usage(path.parent).free < reserve + len(block):
                    raise HTTPException(507, 'Insufficient workspace capacity')
                output.write(block)
                digest.update(block)
            output.flush()
            os.fsync(output.fileno())
        if total == 0:
            raise HTTPException(400, 'Empty file')
        return total, digest.hexdigest()
    except BaseException:
        path.unlink(missing_ok=True)
        raise
