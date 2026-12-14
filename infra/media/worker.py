"""Consume queued video jobs and prepare private, unpublished HLS assets."""

from base64 import b64encode
from contextlib import closing
from dataclasses import dataclass
from hashlib import md5, sha256
import json
from os import environ
from pathlib import Path
from signal import SIGINT, SIGTERM, signal
from sys import argv
from shutil import disk_usage, rmtree
from tempfile import TemporaryDirectory
from time import monotonic, sleep, time

from botocore.exceptions import BotoCoreError, ClientError
import psycopg

from queue_jobs import claim, complete, fail, renew
from storage import CONTENT_TYPES, connect
from transcode import MediaError, encode, inspect


# A disk-backed volume: 2 GiB sources plus 3 h of HLS output do not fit in tmpfs.
WORK = Path(environ.get("MEDIA_WORKER_WORK_DIR", "/work/ziad-media-worker"))
HEARTBEAT = WORK / "heartbeat"
CHUNK_BYTES = 1024 * 1024
# A claim lasts only this long without renewal, so a crashed worker's job is retaken in minutes
# while a healthy 4 h encode keeps its claim through renewals every PROGRESS_EVERY seconds.
LEASE_SECONDS = 180
PROGRESS_EVERY = 5
ENCODE_SHARE = 95


class Stopping(Exception):
    pass


class Superseded(Exception):
    """The job's claim was lost (expired or taken over), so this worker must stop writing."""


class Canceled(Superseded):
    """The teacher canceled the upload: its job row is gone, so stop FFmpeg and remove what was written."""


def limit(name, default, lower, upper):
    value = int(environ.get(f"MEDIA_WORKER_{name}", default))
    if not lower <= value <= upper:
        raise ValueError(f"MEDIA_WORKER_{name} outside [{lower}, {upper}]")
    return value


@dataclass(frozen=True)
class Limits:
    bytes: int
    duration: int
    timeout: int
    threads: int

    @classmethod
    def from_env(cls):
        return cls(
            limit("MAX_BYTES", 2048 * CHUNK_BYTES, 1, 2048 * CHUNK_BYTES),
            limit("MAX_DURATION_SECONDS", 10800, 1, 10800),
            limit("TIMEOUT_SECONDS", 14400, 1, 21600),
            limit("THREADS", 2, 1, 2),
        )


class Worker:
    def __init__(self):
        self.running = True
        self.last_beat = None
        self.db = None
        self.job = None
        self.percent = 0
        self.last_renew = 0.0

    def stop(self, *_):
        self.running = False

    def tick(self):
        if not self.running:
            raise Stopping
        now = monotonic()
        if self.last_beat is None or now - self.last_beat >= 2:
            partial = HEARTBEAT.with_suffix(".tmp")
            partial.write_text("ready\n", encoding="ascii")
            partial.replace(HEARTBEAT)
            self.last_beat = now

    def attach(self, db, job):
        self.db, self.job, self.percent = db, job, 0
        self.last_renew = monotonic()

    def report(self, percent):
        self.percent = max(self.percent, min(99, int(percent)))

    def renew(self):
        """Extend the claim and publish progress; at most one write per PROGRESS_EVERY seconds."""
        now = monotonic()
        if self.job is None or now - self.last_renew < PROGRESS_EVERY:
            return
        self.last_renew = now
        try:
            alive = renew(self.db, self.job, LEASE_SECONDS, self.percent)
        except psycopg.Error as exc:
            log("media_progress_unavailable", sqlstate=exc.sqlstate)
            return
        if not alive:
            try:
                exists = self.db.execute("SELECT 1 FROM media_job WHERE id = %s", (self.job.id,)).fetchone()
            except psycopg.Error:
                exists = True
            raise Superseded if exists else Canceled

    def deadline(self, seconds):
        deadline = monotonic() + seconds

        def tick():
            self.tick()
            self.renew()
            if monotonic() >= deadline:
                raise MediaError("worker_timeout", retry=True)

        return tick


def log(event, **data):
    print(json.dumps({"event": event, **data}), flush=True)


def read_original(s3, bucket, job, destination, max_bytes, tick):
    base = f"lessons/{job.lesson_id}/{job.asset_id}"
    if job.original_key != f"{base}/original" or job.output_prefix != f"{base}/hls":
        raise MediaError("worker_invalid_media")
    if not 0 < job.size_bytes <= max_bytes:
        raise MediaError("worker_media_limit")
    response = s3.get_object(Bucket=bucket, Key=job.original_key)
    received = 0
    checksum = sha256()
    with closing(response["Body"]) as body, destination.open("xb") as output:
        if response["ContentLength"] != job.size_bytes:
            raise MediaError("worker_invalid_media")
        for data in body.iter_chunks(chunk_size=CHUNK_BYTES):
            tick()
            received += len(data)
            if received > job.size_bytes:
                raise MediaError("worker_invalid_media")
            checksum.update(data)
            output.write(data)
    expected = response.get("Metadata", {}).get("sha256")
    if received != job.size_bytes or (expected and checksum.hexdigest() != expected.lower()):
        raise MediaError("worker_invalid_media")


def publish_files(s3, bucket, prefix, renditions, tick, uploaded, report=lambda percent: None):
    files = sorted(renditions.iterdir(), key=lambda path: (
        path.name == "master.m3u8", path.suffix == ".m3u8", path.name,
    ))
    for number, path in enumerate(files):
        tick()
        report(ENCODE_SHARE + (99 - ENCODE_SHARE) * number / len(files))
        key = f"{prefix}/{path.name}"
        content = path.read_bytes()
        checksum = sha256(content).hexdigest()
        media_type = CONTENT_TYPES[path.suffix]
        # A timed-out PUT can still have succeeded, so remember it before the call.
        uploaded.append({"Key": key})
        s3.put_object(
            Bucket=bucket, Key=key, Body=content, ContentLength=len(content),
            ContentType=media_type, ContentMD5=b64encode(md5(content, usedforsecurity=False).digest()).decode("ascii"),
            Metadata={"sha256": checksum},
        )
        tick()
        stored = s3.head_object(Bucket=bucket, Key=key)
        if (stored["ContentLength"] != len(content) or stored["ContentType"] != media_type
                or stored["Metadata"].get("sha256") != checksum):
            raise MediaError("worker_storage_error", retry=True)


def transcode_job(s3, bucket, job, limits, tick, uploaded, report=lambda percent: None):
    try:
        with TemporaryDirectory(prefix="job-", dir=WORK) as directory:
            source = Path(directory) / "source"
            tick()
            # The source, its HLS output (at most 4 GiB) and some headroom must fit.
            if disk_usage(WORK).free < job.size_bytes + 5 * 1024 ** 3:
                raise MediaError("worker_storage_error", retry=True)
            read_original(s3, bucket, job, source, limits.bytes, tick)
            video = inspect(source, job.mime_type, limits.duration, limits.threads, tick, limits.timeout)

            def encoded(seconds):
                report(ENCODE_SHARE * min(1.0, seconds / video.duration))

            renditions = encode(source, job.mime_type, video, limits.threads, tick, encoded)
            publish_files(s3, bucket, job.generation, renditions, tick, uploaded, report)
            return round(video.duration * 1000)
    except (BotoCoreError, ClientError) as exc:
        raise MediaError("worker_storage_error", retry=True) from exc
    except (OSError, ValueError) as exc:
        code = "worker_media_limit" if getattr(exc, "errno", None) in (27, 28) else "worker_encode_error"
        raise MediaError(code) from exc


def clear_partial(s3, bucket, objects, job_id):
    if objects:
        try:
            result = s3.delete_objects(Bucket=bucket, Delete={"Objects": objects, "Quiet": True})
            if result.get("Errors"):
                log("media_cleanup_pending", jobId=str(job_id))
        except (BotoCoreError, ClientError):
            log("media_cleanup_pending", jobId=str(job_id))


def handle(db, s3, bucket, job, limits, worker):
    tick = worker.deadline(limits.timeout)
    uploaded = []
    worker.attach(db, job)
    try:
        duration_ms = transcode_job(s3, bucket, job, limits, tick, uploaded, worker.report)
        tick()
    except Canceled:
        log("media_job_canceled", jobId=str(job.id), assetId=str(job.asset_id))
        clear_partial(s3, bucket, uploaded, job.id)
        return
    except Superseded:
        log("media_job_superseded", jobId=str(job.id))
        clear_partial(s3, bucket, uploaded, job.id)
        return
    except MediaError as exc:
        status = fail(db, job, exc.code, exc.retry)
        log("media_job_ended", jobId=str(job.id), status=status, code=exc.code)
        clear_partial(s3, bucket, uploaded, job.id)
        return
    finally:
        worker.job = None
    if complete(db, job, duration_ms):
        log("media_job_ready", jobId=str(job.id), durationMs=duration_ms)
    else:
        log("media_job_superseded", jobId=str(job.id))
        clear_partial(s3, bucket, uploaded, job.id)


def run():
    limits = Limits.from_env()
    worker = Worker()
    signal(SIGTERM, worker.stop)
    signal(SIGINT, worker.stop)
    WORK.mkdir(mode=0o700, parents=True, exist_ok=True)
    for stale in WORK.iterdir():  # leftovers of a killed run; a restart always re-claims its job
        rmtree(stale, ignore_errors=True) if stale.is_dir() else stale.unlink(missing_ok=True)
    HEARTBEAT.unlink(missing_ok=True)
    endpoint = environ["DATABASE_URL"]
    bucket = environ.get("S3_PRIVATE_BUCKET") or environ.get("S3_BUCKET", "course-private")
    s3 = connect()
    while worker.running:
        try:
            with psycopg.connect(endpoint, connect_timeout=4, autocommit=True,
                                 options="-c statement_timeout=5000 -c lock_timeout=3000") as db:
                while worker.running:
                    job = claim(db, LEASE_SECONDS)
                    worker.tick()
                    if job:
                        handle(db, s3, bucket, job, limits, worker)
                    else:
                        sleep(1)
        except Stopping:
            break
        except psycopg.Error as exc:
            log("media_queue_unavailable", sqlstate=exc.sqlstate)
            for _ in range(5):
                if worker.running:
                    sleep(1)
    HEARTBEAT.unlink(missing_ok=True)


def health():
    try:
        age = time() - HEARTBEAT.stat().st_mtime
        return 0 if 0 <= age <= 20 else 1
    except OSError:
        return 1


if __name__ == "__main__":
    if argv[1:] == ["health"]:
        raise SystemExit(health())
    if argv[1:]:
        raise SystemExit("Usage: worker.py [health]")
    run()
