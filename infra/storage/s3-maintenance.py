"""Back up S3 objects, restore them to an empty destination, or verify a restore."""

import argparse
from contextlib import closing
from hashlib import sha256
import json
from os import environ
from pathlib import Path
import re
from sys import exit, stderr

import boto3
from boto3.s3.transfer import TransferConfig
from botocore import UNSIGNED
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError


CHUNK_SIZE = 1024 * 1024
OBJECT_HEADERS = (
    "CacheControl", "ContentDisposition", "ContentEncoding", "ContentLanguage", "ContentType", "Metadata",
)
MISSING_BUCKET = {"404", "NotFound", "NoSuchBucket"}
TRANSFER = TransferConfig(max_concurrency=2, preferred_transfer_client="classic")


def connect(unsigned=False):
    credentials = {} if unsigned else {
        "aws_access_key_id": environ["S3_ACCESS_KEY_ID"],
        "aws_secret_access_key": environ["S3_SECRET_ACCESS_KEY"],
    }
    return boto3.client(
        "s3",
        endpoint_url=environ["S3_ENDPOINT"],
        region_name=environ.get("S3_REGION", "us-east-1"),
        config=Config(
            signature_version=UNSIGNED if unsigned else "s3v4",
            s3={"addressing_style": "path"},
            request_checksum_calculation="when_required",
            response_checksum_validation="when_required",
            connect_timeout=8,
            read_timeout=45,
            retries={"mode": "standard", "total_max_attempts": 3},
        ),
        **credentials,
    )


def objects(s3, bucket, prefix):
    for page in s3.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=prefix):
        yield from page.get("Contents", ())


def digest_stream(stream, output=None):
    checksum = sha256()
    size = 0
    while chunk := stream.read(CHUNK_SIZE):
        checksum.update(chunk)
        size += len(chunk)
        if output is not None:
            output.write(chunk)
    return size, checksum.hexdigest()


def object_path(bundle, key):
    # Object keys can contain path separators or dot segments and are never local paths.
    return bundle / "objects" / sha256(key.encode("utf-8")).hexdigest()


def selected_headers(response):
    return {name: response[name] for name in OBJECT_HEADERS if name in response}


def backup(s3, destination, bucket, prefix):
    destination.mkdir(mode=0o700)
    (destination / "objects").mkdir(mode=0o700)
    records = []
    inventory = []
    for item in objects(s3, bucket, prefix):
        key = item["Key"]
        response = s3.get_object(Bucket=bucket, Key=key, IfMatch=item["ETag"])
        with closing(response["Body"]) as stream, object_path(destination, key).open("xb") as output:
            size, checksum = digest_stream(stream, output)
        if size != item["Size"] or size != response["ContentLength"]:
            raise ValueError("Source size changed during backup")
        records.append({"key": key, "size": size, "sha256": checksum, "headers": selected_headers(response)})
        inventory.append((key, size, item["ETag"]))
    current = [(item["Key"], item["Size"], item["ETag"]) for item in objects(s3, bucket, prefix)]
    if sorted(current) != sorted(inventory):
        raise ValueError("Source inventory changed during backup")
    partial = destination / "manifest.incomplete"
    with partial.open("x", encoding="utf-8") as output:
        json.dump({"version": 1, "bucket": bucket, "prefix": prefix, "objects": records}, output, ensure_ascii=False, indent=2)
        output.write("\n")
    partial.rename(destination / "manifest.json")
    print(f"PASS backup: {len(records)} objects, {sum(row['size'] for row in records)} bytes")


def load_bundle(bundle):
    with (bundle / "manifest.json").open(encoding="utf-8") as source:
        manifest = json.load(source)
    if manifest.get("version") != 1:
        raise ValueError("Unsupported snapshot manifest version")
    prefix = manifest["prefix"]
    seen = set()
    for record in manifest["objects"]:
        key = record["key"]
        headers = record["headers"]
        if (not isinstance(key, str) or not key or not key.startswith(prefix)
                or key in seen or set(headers) - set(OBJECT_HEADERS)):
            raise ValueError("Invalid or duplicate object entry in snapshot manifest")
        seen.add(key)
        payload = object_path(bundle, key)
        if payload.is_symlink() or not payload.is_file():
            raise ValueError("Object payload must be a regular snapshot file")
        with payload.open("rb") as stream:
            actual = digest_stream(stream)
        if actual != (record["size"], record["sha256"]):
            raise ValueError("Snapshot object failed size or SHA-256 verification")
    return manifest


def verify(s3, bucket, manifest, private):
    records = manifest["objects"]
    expected = sorted((row["key"], row["size"]) for row in records)
    actual = sorted((item["Key"], item["Size"]) for item in objects(s3, bucket, manifest["prefix"]))
    if actual != expected:
        raise ValueError("Destination inventory does not match the snapshot")
    unsigned = connect(unsigned=True) if private else None
    for record in records:
        key = record["key"]
        response = s3.get_object(Bucket=bucket, Key=key)
        with closing(response["Body"]) as stream:
            digest = digest_stream(stream)
        if (digest != (record["size"], record["sha256"])
                or selected_headers(response) != record["headers"]):
            raise ValueError("Destination object failed content or header verification")
        if unsigned is not None:
            assert_private(unsigned, bucket, key)
    suffix = ", anonymous reads denied" if private and records else ""
    print(f"PASS verification: {len(records)} objects matched by key, size, SHA-256 and headers{suffix}")


def assert_private(unsigned, bucket, key):
    try:
        response = unsigned.get_object(Bucket=bucket, Key=key)
    except ClientError as error:
        if error.response["ResponseMetadata"]["HTTPStatusCode"] in {401, 403}:
            return
        raise
    response["Body"].close()
    raise ValueError("Destination object allows anonymous reads")


def restore(s3, bundle, bucket, manifest, create_bucket):
    if create_bucket:
        try:
            s3.head_bucket(Bucket=bucket)
        except ClientError as error:
            if error.response["Error"]["Code"] not in MISSING_BUCKET:
                raise
            region = environ.get("S3_REGION", "us-east-1")
            options = {} if region == "us-east-1" else {"CreateBucketConfiguration": {"LocationConstraint": region}}
            s3.create_bucket(Bucket=bucket, **options)
    if next(objects(s3, bucket, manifest["prefix"]), None) is not None:
        raise ValueError("Restore requires an empty destination bucket or prefix")
    for record in manifest["objects"]:
        key = record["key"]
        s3.upload_file(str(object_path(bundle, key)), bucket, key, ExtraArgs=record["headers"], Config=TRANSFER)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("backup", "restore", "verify"))
    parser.add_argument("--bucket", required=True, help="explicit source or destination bucket")
    parser.add_argument("--bundle", required=True, type=Path, help="snapshot directory")
    parser.add_argument("--prefix", help="optional directory prefix ending in / (backup only)")
    parser.add_argument("--create-bucket", action="store_true", help="create a missing destination bucket (restore only)")
    parser.add_argument("--assert-private", action="store_true", help="require every restored object to deny unsigned reads")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", args.bucket):
        parser.error("invalid S3 bucket name")
    if args.prefix is not None and (args.action != "backup" or not args.prefix.endswith("/")):
        parser.error("--prefix is for backup only and must end in /")
    if args.create_bucket and args.action != "restore":
        parser.error("--create-bucket is for restore only")
    if args.assert_private and args.action == "backup":
        parser.error("--assert-private is for restore and verify")
    s3 = connect()
    if args.action == "backup":
        backup(s3, args.bundle, args.bucket, args.prefix or "")
    else:
        manifest = load_bundle(args.bundle)
        if args.action == "restore":
            restore(s3, args.bundle, args.bucket, manifest, args.create_bucket)
        verify(s3, args.bucket, manifest, args.assert_private)


if __name__ == "__main__":
    try:
        main()
    except ClientError as error:
        print(f"Storage request failed with HTTP {error.response['ResponseMetadata']['HTTPStatusCode']}", file=stderr)
        exit(1)
    except KeyError:
        print("Required environment variable or manifest field missing", file=stderr)
        exit(1)
    except (BotoCoreError, OSError):
        print("Storage connection or snapshot file operation failed", file=stderr)
        exit(1)
    except ValueError as error:
        print(str(error), file=stderr)
        exit(1)
