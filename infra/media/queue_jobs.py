"""Durable PostgreSQL queue for immutable video processing jobs."""

from dataclasses import dataclass
from uuid import UUID, uuid4


@dataclass(frozen=True)
class Job:
    id: UUID
    asset_id: UUID
    lesson_id: UUID
    lease_id: UUID
    original_key: str
    output_prefix: str
    mime_type: str
    size_bytes: int

    @property
    def generation(self):
        return f"{self.output_prefix}/{self.lease_id}"


def claim(db, lease_seconds):
    with db.transaction():
        exhausted = db.execute(
            """
            SELECT id FROM media_job
            WHERE status = 'processing' AND lease_until <= now() AND attempts >= max_attempts
            ORDER BY lease_until, id LIMIT 1 FOR UPDATE SKIP LOCKED
            """
        ).fetchone()
        if exhausted:
            row = db.execute(
                """
                UPDATE media_job SET status = 'failed', lease_id = NULL, lease_until = NULL,
                    error_code = 'worker_exhausted', updated_at = now()
                WHERE id = %s
                RETURNING asset_id
                """,
                exhausted,
            ).fetchone()
            set_asset_status(db, row[0], "failed", "worker_exhausted")
        row = db.execute(
            """
            SELECT j.id, a.id, a.lesson_id, a.original_key, a.output_prefix, a.mime_type, a.size_bytes
            FROM media_job j JOIN media_asset a ON a.id = j.asset_id
            WHERE j.attempts < j.max_attempts
                AND ((j.status = 'queued' AND j.available_at <= now() AND a.status = 'queued')
                    OR (j.status = 'processing' AND j.lease_until <= now() AND a.status = 'processing'))
            ORDER BY j.available_at, j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED
            """
        ).fetchone()
        if not row:
            return None
        job_id, asset_id, lesson_id, original_key, prefix, mime_type, size = row
        lease_id = uuid4()
        db.execute(
            """
            UPDATE media_job SET status = 'processing', attempts = attempts + 1,
                lease_id = %s, lease_until = now() + make_interval(secs => %s),
                error_code = NULL, updated_at = now()
            WHERE id = %s
            """,
            (lease_id, lease_seconds, job_id),
        )
        set_asset_status(db, asset_id, "processing")
        db.execute("UPDATE media_asset SET progress = 0 WHERE id = %s", (asset_id,))
        return Job(job_id, asset_id, lesson_id, lease_id, original_key, prefix, mime_type, size)


def set_asset_status(db, asset_id, status, error=None):
    db.execute(
        """
        UPDATE media_asset SET status = %s, error_code = %s, updated_at = now()
        WHERE id = %s
        """,
        (status, error, asset_id),
    )


def renew(db, job, lease_seconds, progress):
    """Extend the claim and record progress (0-100); False once the claim has been lost."""
    with db.transaction():
        row = db.execute(
            """
            UPDATE media_job SET lease_until = now() + make_interval(secs => %s), updated_at = now()
            WHERE id = %s AND status = 'processing' AND lease_id = %s AND lease_until > now()
            RETURNING asset_id
            """,
            (lease_seconds, job.id, job.lease_id),
        ).fetchone()
        if not row:
            return False
        db.execute("UPDATE media_asset SET progress = %s WHERE id = %s", (progress, row[0]))
        return True


def complete(db, job, duration_ms):
    with db.transaction():
        row = db.execute(
            """
            UPDATE media_job SET status = 'ready', lease_id = NULL, lease_until = NULL,
                error_code = NULL, updated_at = now()
            WHERE id = %s AND status = 'processing' AND lease_id = %s AND lease_until > now()
            RETURNING asset_id
            """,
            (job.id, job.lease_id),
        ).fetchone()
        if not row:
            return False
        db.execute(
            """
            UPDATE media_asset SET status = 'ready', ready_prefix = %s, duration_ms = %s,
                progress = 100, error_code = NULL, updated_at = now()
            WHERE id = %s
            """,
            (job.generation, duration_ms, job.asset_id),
        )
        return True


def fail(db, job, error_code, retry):
    with db.transaction():
        row = db.execute(
            """
            UPDATE media_job
            SET status = CASE WHEN %s AND attempts < max_attempts THEN 'queued' ELSE 'failed' END,
                available_at = now() + make_interval(secs => power(2, LEAST(attempts, 5)) * 2),
                error_code = %s, lease_id = NULL, lease_until = NULL, updated_at = now()
            WHERE id = %s AND status = 'processing' AND lease_id = %s AND lease_until > now()
            RETURNING status
            """,
            (retry, error_code, job.id, job.lease_id),
        ).fetchone()
        if not row:
            return "superseded"
        set_asset_status(db, job.asset_id, row[0], error_code)
        return row[0]
