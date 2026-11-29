"""Seed and qualify the private S3 storage used by the development lesson."""

from argparse import ArgumentParser
from contextlib import closing
from hashlib import sha256
from os import environ
from pathlib import Path
from time import monotonic, sleep
from uuid import uuid4

from boto3 import client
from botocore import UNSIGNED
from botocore.config import Config
from botocore.exceptions import ClientError, ConnectionClosedError, EndpointConnectionError


ASSETS = Path("/assets")
LESSONS = ("", "secondary-2", "secondary-3")
CONTENT_TYPES = {
    ".jpg": "image/jpeg",
    ".m3u8": "application/vnd.apple.mpegurl",
    ".ts": "video/mp2t",
}
MISSING_CODES = {"404", "NotFound", "NoSuchKey", "NoSuchBucket"}


def connect(unsigned=False):
    credentials = {}
    if not unsigned:
        credentials = {
            "aws_access_key_id": environ["S3_ACCESS_KEY_ID"],
            "aws_secret_access_key": environ["S3_SECRET_ACCESS_KEY"],
        }
    return client(
        "s3",
        endpoint_url=environ.get("S3_ENDPOINT", "http://storage:8333"),
        region_name=environ.get("S3_REGION", "us-east-1"),
        config=Config(
            signature_version=UNSIGNED if unsigned else "s3v4",
            s3={"addressing_style": "path"},
            request_checksum_calculation="when_required",
            response_checksum_validation="when_required",
            connect_timeout=3,
            read_timeout=8,
            retries={"max_attempts": 1, "mode": "standard"},
        ),
        **credentials,
    )


def bucket_ready(s3, bucket, create):
    deadline = monotonic() + 75
    while True:
        try:
            try:
                s3.head_bucket(Bucket=bucket)
            except ClientError as exc:
                if not create or exc.response["Error"]["Code"] not in MISSING_CODES:
                    raise
                region = environ.get("S3_REGION", "us-east-1")
                kwargs = {}
                if region != "us-east-1":
                    kwargs["CreateBucketConfiguration"] = {"LocationConstraint": region}
                try:
                    s3.create_bucket(Bucket=bucket, **kwargs)
                except ClientError as race:
                    if race.response["Error"]["Code"] != "BucketAlreadyOwnedByYou":
                        raise
                s3.head_bucket(Bucket=bucket)
            return
        except (EndpointConnectionError, ConnectionClosedError):
            if monotonic() >= deadline:
                raise
            sleep(2)


def digest(data):
    return sha256(data).hexdigest()


def put_asset(s3, bucket, key, path):
    contents = path.read_bytes()
    checksum = digest(contents)
    content_type = CONTENT_TYPES[path.suffix]
    try:
        current = s3.head_object(Bucket=bucket, Key=key)
        if (current["ContentLength"] == len(contents)
                and current["ContentType"] == content_type
                and current["Metadata"].get("sha256") == checksum):
            return False
    except ClientError as exc:
        if exc.response["Error"]["Code"] not in MISSING_CODES:
            raise
    s3.put_object(
        Bucket=bucket, Key=key, Body=contents, ContentType=content_type,
        Metadata={"sha256": checksum},
    )
    return True


def seed(s3, bucket, prefix, assets):
    # Commit leaf objects before publishing playlists that reference them.
    files = sorted((path for path in assets.iterdir() if path.is_file()), key=lambda path: (
        path.name == "master.m3u8", path.suffix == ".m3u8", path.name,
    ))
    written = sum(put_asset(s3, bucket, f"{prefix}/{path.name}", path) for path in files)
    print(f"Demo assets verified ({prefix}): {len(files)} objects, {written} written")


def get_bytes(s3, bucket, key, **kwargs):
    response = s3.get_object(Bucket=bucket, Key=key, **kwargs)
    with closing(response["Body"]) as body:
        return response, body.read()


def read_playlist(s3, bucket, key):
    result, data = get_bytes(s3, bucket, key)
    if (result["ContentType"] != CONTENT_TYPES[".m3u8"]
            or result["Metadata"].get("sha256") != digest(data)
            or not data.startswith(b"#EXTM3U\n")):
        raise RuntimeError(f"Playlist {key} failed content checks")
    return data.decode("utf-8").splitlines()


def assert_private(unsigned, bucket, key):
    try:
        result = unsigned.get_object(Bucket=bucket, Key=key)
    except ClientError as exc:
        if exc.response["ResponseMetadata"]["HTTPStatusCode"] in (401, 403):
            return
        raise
    result["Body"].close()
    raise RuntimeError(f"Anonymous S3 read unexpectedly succeeded for {key}")


def qualify_hls(s3, bucket, prefix):
    master = f"{prefix}/master.m3u8"
    poster_key = f"{prefix}/poster.jpg"
    head = s3.head_object(Bucket=bucket, Key=poster_key)
    if head["ContentType"] != CONTENT_TYPES[".jpg"] or not head["ContentLength"]:
        raise RuntimeError("The demo lesson poster metadata is missing or invalid")
    playlist = read_playlist(s3, bucket, master)
    variants = [line for line in playlist if line and not line.startswith("#")]
    if variants != ["low.m3u8", "hi.m3u8"]:
        raise RuntimeError("The demo HLS master has unexpected variant names")
    unsigned = connect(unsigned=True)
    assert_private(unsigned, bucket, master)
    assert_private(unsigned, bucket, poster_key)
    segments_checked = 0
    for variant in variants:
        playlist = read_playlist(s3, bucket, f"{prefix}/{variant}")
        assert_private(unsigned, bucket, f"{prefix}/{variant}")
        segments = [line for line in playlist if line and not line.startswith("#")]
        expected = [f"{variant.removesuffix('.m3u8')}_{index:03d}.ts" for index in range(8)]
        if segments != expected or "#EXT-X-ENDLIST" not in playlist:
            raise RuntimeError(f"The demo HLS variant has unexpected segments: {variant}")
        for segment in segments:
            key = f"{prefix}/{segment}"
            response, chunk = get_bytes(s3, bucket, key)
            if response["ContentType"] != CONTENT_TYPES[".ts"] or response["Metadata"].get("sha256") != digest(chunk):
                raise RuntimeError(f"Segment {segment} failed content checks")
            parts, data = get_bytes(s3, bucket, key, Range="bytes=0-187")
            if (parts["ResponseMetadata"]["HTTPStatusCode"] != 206
                    or parts.get("ContentRange") != f"bytes 0-187/{len(chunk)}"
                    or len(data) != 188 or data[0] != 0x47 or data != chunk[:188]):
                raise RuntimeError(f"Byte-range verification failed for {segment}")
            assert_private(unsigned, bucket, key)
            segments_checked += 1
    print(f"Private HLS qualification passed: {len(variants)} renditions, {segments_checked} segments, HEAD and byte ranges")


def qualify_multipart(s3, bucket):
    key = f"_qualification/{uuid4()}.bin"
    first = b"ziad-" * (1024 * 1024)
    last = b"multipart-tail"
    upload_id = s3.create_multipart_upload(
        Bucket=bucket, Key=key, ContentType="application/octet-stream",
        Metadata={"sha256": digest(first + last)},
    )["UploadId"]
    completed = False
    try:
        parts = []
        for number, data in enumerate((first, last), start=1):
            result = s3.upload_part(Bucket=bucket, Key=key, UploadId=upload_id, PartNumber=number, Body=data)
            parts.append({"ETag": result["ETag"], "PartNumber": number})
        expected = {part["PartNumber"]: part["ETag"] for part in parts}
        for attempt in range(4):
            listed = s3.list_parts(Bucket=bucket, Key=key, UploadId=upload_id)
            observed = {part["PartNumber"]: part["ETag"] for part in listed.get("Parts", [])}
            if observed == expected:
                if attempt:
                    print(f"Multipart parts confirmed on read {attempt + 1}")
                break
            sleep(0.5)
        else:
            raise RuntimeError(f"Multipart parts list did not confirm both uploads (observed part numbers: {sorted(observed)})")
        s3.complete_multipart_upload(
            Bucket=bucket, Key=key, UploadId=upload_id, MultipartUpload={"Parts": parts},
        )
        completed = True
        head = s3.head_object(Bucket=bucket, Key=key)
        _, downloaded = get_bytes(s3, bucket, key)
        if (head["ContentLength"] != len(first) + len(last)
                or head["Metadata"].get("sha256") != digest(downloaded)
                or downloaded != first + last):
            raise RuntimeError("Multipart round-trip integrity failed")
        result, tail = get_bytes(s3, bucket, key, Range=f"bytes={len(first) - 4}-")
        if (result["ResponseMetadata"]["HTTPStatusCode"] != 206
                or tail != first[-4:] + last):
            raise RuntimeError("Range across the multipart boundary failed")
    finally:
        if completed:
            s3.delete_object(Bucket=bucket, Key=key)
        else:
            s3.abort_multipart_upload(Bucket=bucket, Key=key, UploadId=upload_id)
    upload_id = s3.create_multipart_upload(Bucket=bucket, Key=key)["UploadId"]
    s3.abort_multipart_upload(Bucket=bucket, Key=key, UploadId=upload_id)
    try:
        s3.list_parts(Bucket=bucket, Key=key, UploadId=upload_id)
    except ClientError as exc:
        if exc.response["Error"]["Code"] != "NoSuchUpload":
            raise
    else:
        raise RuntimeError("S3 still returns parts after multipart abort")
    print("Multipart qualification passed: two parts, SHA-256 integrity, byte-range boundary, abort")


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("seed", "qualify"))
    options = parser.parse_args()
    bucket = environ.get("S3_PRIVATE_BUCKET") or environ.get("S3_BUCKET", "course-private")
    prefix = environ.get("DEMO_MEDIA_PREFIX", "demo-hls").strip("/")
    if not prefix or any(part in {".", ".."} for part in prefix.split("/")):
        parser.error("DEMO_MEDIA_PREFIX must be a nonempty object prefix without dot segments")
    s3 = connect()
    bucket_ready(s3, bucket, create=options.action == "seed")
    for suffix in LESSONS:
        lesson_prefix = f"{prefix}/{suffix}" if suffix else prefix
        if options.action == "seed":
            seed(s3, bucket, lesson_prefix, ASSETS / suffix)
        qualify_hls(s3, bucket, lesson_prefix)
    qualify_multipart(s3, bucket)


if __name__ == "__main__":
    main()
