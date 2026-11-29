import { HeadObjectCommand, S3ServiceException } from "@aws-sdk/client-s3";
import { config } from "./config.js";
import { db, transaction } from "./database.js";
import { sweepMediaCleanup } from "./lessons.js";
import { s3 } from "./storage.js";

const schema = `
  CREATE TABLE IF NOT EXISTS lesson (
    id uuid PRIMARY KEY,
    course_id uuid NOT NULL REFERENCES course(id),
    title jsonb NOT NULL,
    description jsonb NOT NULL,
    position integer NOT NULL CHECK (position > 0),
    status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
    current_asset_id uuid,
    pending_asset_id uuid,
    created_by uuid REFERENCES "user"(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    published_at timestamptz,
    CHECK (status <> 'published' OR (current_asset_id IS NOT NULL AND published_at IS NOT NULL))
  );
  CREATE INDEX IF NOT EXISTS lesson_course ON lesson(course_id,position,id);
  CREATE TABLE IF NOT EXISTS media_asset (
    id uuid PRIMARY KEY,
    lesson_id uuid NOT NULL REFERENCES lesson(id),
    original_key text UNIQUE,
    output_prefix text NOT NULL UNIQUE,
    ready_prefix text UNIQUE,
    mime_type text NOT NULL,
    size_bytes bigint CHECK (size_bytes > 0),
    duration_ms bigint CHECK (duration_ms > 0),
    status text NOT NULL CHECK (status IN ('uploading','queued','processing','ready','failed')),
    error_code text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (status <> 'ready' OR (ready_prefix IS NOT NULL AND duration_ms IS NOT NULL)),
    UNIQUE (lesson_id,id)
  );
  DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='lesson'::regclass AND conname='lesson_current_media') THEN
      ALTER TABLE lesson ADD CONSTRAINT lesson_current_media FOREIGN KEY (id,current_asset_id) REFERENCES media_asset(lesson_id,id);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='lesson'::regclass AND conname='lesson_pending_media') THEN
      ALTER TABLE lesson ADD CONSTRAINT lesson_pending_media FOREIGN KEY (id,pending_asset_id) REFERENCES media_asset(lesson_id,id);
    END IF;
  END $$;
  CREATE TABLE IF NOT EXISTS media_job (
    id uuid PRIMARY KEY,
    asset_id uuid NOT NULL UNIQUE REFERENCES media_asset(id),
    status text NOT NULL CHECK (status IN ('queued','processing','ready','failed')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
    available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    lease_id uuid,
    lease_until timestamptz,
    error_code text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE INDEX IF NOT EXISTS media_job_ready_to_claim ON media_job(available_at,created_at) WHERE status='queued';
  CREATE INDEX IF NOT EXISTS media_job_expired_lease ON media_job(lease_until) WHERE status='processing';
  CREATE TABLE IF NOT EXISTS lesson_playback_lease (
    id uuid PRIMARY KEY,
    session_id uuid NOT NULL REFERENCES "session"(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES school_profile(user_id),
    lesson_id uuid NOT NULL REFERENCES lesson(id),
    asset_id uuid NOT NULL,
    expires_at timestamptz NOT NULL,
    UNIQUE (session_id,lesson_id),
    FOREIGN KEY (lesson_id,asset_id) REFERENCES media_asset(lesson_id,id)
  );
  CREATE INDEX IF NOT EXISTS lesson_playback_lease_expiry ON lesson_playback_lease(expires_at);
  CREATE INDEX IF NOT EXISTS lesson_playback_lease_student ON lesson_playback_lease(user_id);
  -- One video at a time: the player instance that owns a lease, and tombstones for superseded leases.
  ALTER TABLE lesson_playback_lease ADD COLUMN IF NOT EXISTS player_id uuid;
  CREATE TABLE IF NOT EXISTS lesson_lease_superseded (
    lease_id uuid PRIMARY KEY,
    user_id uuid NOT NULL,
    superseded_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE INDEX IF NOT EXISTS lesson_lease_superseded_age ON lesson_lease_superseded(superseded_at);
  CREATE TABLE IF NOT EXISTS lesson_playback_progress (
    user_id uuid NOT NULL REFERENCES school_profile(user_id),
    lesson_id uuid NOT NULL REFERENCES lesson(id),
    asset_id uuid NOT NULL,
    position_ms integer NOT NULL CHECK (position_ms >= 0),
    watched_ms integer NOT NULL CHECK (watched_ms >= 0),
    ranges jsonb NOT NULL CHECK (jsonb_typeof(ranges)='array'),
    completed boolean NOT NULL DEFAULT false,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (user_id,lesson_id,asset_id),
    FOREIGN KEY (lesson_id,asset_id) REFERENCES media_asset(lesson_id,id)
  );
  CREATE TABLE IF NOT EXISTS lesson_preview_lease (
    id uuid PRIMARY KEY,
    session_id uuid NOT NULL REFERENCES "session"(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    lesson_id uuid NOT NULL REFERENCES lesson(id) ON DELETE CASCADE,
    asset_id uuid NOT NULL,
    expires_at timestamptz NOT NULL,
    UNIQUE (session_id,lesson_id)
  );
  CREATE INDEX IF NOT EXISTS lesson_preview_lease_expiry ON lesson_preview_lease(expires_at);
  CREATE TABLE IF NOT EXISTS media_cleanup (
    prefix text PRIMARY KEY CHECK (prefix LIKE 'lessons/%/'),
    reason text NOT NULL,
    attempts integer NOT NULL DEFAULT 0,
    last_error text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  ALTER TABLE media_asset ADD COLUMN IF NOT EXISTS progress smallint CHECK (progress BETWEEN 0 AND 100);
  CREATE TABLE IF NOT EXISTS media_upload (
    id uuid PRIMARY KEY,
    s3_upload_id text NOT NULL,
    lesson_id uuid NOT NULL REFERENCES lesson(id) ON DELETE CASCADE,
    asset_id uuid NOT NULL UNIQUE REFERENCES media_asset(id) ON DELETE CASCADE,
    object_key text NOT NULL,
    size_bytes bigint NOT NULL CHECK (size_bytes > 0),
    part_size integer NOT NULL CHECK (part_size > 0),
    mime_type text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL
  );
  CREATE INDEX IF NOT EXISTS media_upload_expiry ON media_upload(expires_at);
  CREATE INDEX IF NOT EXISTS media_upload_lesson ON media_upload(lesson_id);

  -- Units: every lesson belongs to one unit of its year. Positions are renumbered under a course row lock
  -- (see units.ts); the deferrable unique constraints turn any missed lock into an error instead of a duplicate.
  CREATE TABLE IF NOT EXISTS course_unit (
    id uuid PRIMARY KEY,
    course_id uuid NOT NULL REFERENCES course(id),
    title jsonb NOT NULL,
    position integer NOT NULL CHECK (position > 0),
    published boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE UNIQUE INDEX IF NOT EXISTS course_unit_identity ON course_unit(id,course_id);
  INSERT INTO course_unit(id,course_id,title,position,published)
    SELECT gen_random_uuid(),c.id,jsonb_build_object('en','Unit 1','ar','الوحدة ١'),1,true FROM course c
    WHERE NOT EXISTS (SELECT 1 FROM course_unit u WHERE u.course_id=c.id);
  ALTER TABLE lesson ADD COLUMN IF NOT EXISTS unit_id uuid;
  UPDATE lesson l SET unit_id=(SELECT u.id FROM course_unit u WHERE u.course_id=l.course_id ORDER BY u.position,u.id LIMIT 1)
    WHERE l.unit_id IS NULL;
  DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='course_unit'::regclass AND conname='course_unit_position') THEN
      ALTER TABLE course_unit ADD CONSTRAINT course_unit_position UNIQUE (course_id,position) DEFERRABLE INITIALLY DEFERRED;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='lesson'::regclass AND conname='lesson_unit_position') THEN
      -- First run only: positions were per year and could have gaps. Renumber per unit, keeping the old order.
      UPDATE lesson l SET position=r.n FROM (
        SELECT id,row_number() OVER (PARTITION BY unit_id ORDER BY position,created_at,id)::integer AS n FROM lesson
      ) r WHERE r.id=l.id AND l.position<>r.n;
      ALTER TABLE lesson ADD CONSTRAINT lesson_unit_position UNIQUE (unit_id,position) DEFERRABLE INITIALLY DEFERRED;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='lesson'::regclass AND conname='lesson_unit') THEN
      ALTER TABLE lesson ADD CONSTRAINT lesson_unit FOREIGN KEY (unit_id,course_id) REFERENCES course_unit(id,course_id);
    END IF;
  END $$;
  ALTER TABLE lesson ALTER COLUMN unit_id SET NOT NULL;
  CREATE INDEX IF NOT EXISTS lesson_unit ON lesson(unit_id,position,id);
  -- A lesson inserted without a unit (older code paths, seeds) lands in the year's first unit.
  CREATE OR REPLACE FUNCTION lesson_default_unit() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF NEW.unit_id IS NULL THEN
      SELECT id INTO NEW.unit_id FROM course_unit WHERE course_id=NEW.course_id ORDER BY position,id LIMIT 1;
      IF NEW.unit_id IS NULL THEN
        NEW.unit_id := gen_random_uuid();
        INSERT INTO course_unit(id,course_id,title,position,published)
          VALUES (NEW.unit_id,NEW.course_id,jsonb_build_object('en','Unit 1','ar','الوحدة ١'),1,true);
      END IF;
    END IF;
    RETURN NEW;
  END;
  $$;
  CREATE OR REPLACE TRIGGER lesson_default_unit BEFORE INSERT ON lesson
    FOR EACH ROW EXECUTE FUNCTION lesson_default_unit();

  -- Lesson materials: bilingual notes and private files. Files live under lessons/<lesson id>/materials/ so the
  -- lesson-delete prefix purge removes them too.
  CREATE TABLE IF NOT EXISTS lesson_material (
    id uuid PRIMARY KEY,
    lesson_id uuid NOT NULL REFERENCES lesson(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('note','pdf','image')),
    title jsonb NOT NULL,
    body jsonb,
    object_key text UNIQUE,
    media_type text,
    size_bytes integer CHECK (size_bytes > 0),
    position integer NOT NULL CHECK (position > 0),
    created_by uuid REFERENCES "user"(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((kind='note' AND body IS NOT NULL AND object_key IS NULL)
      OR (kind<>'note' AND body IS NULL AND object_key IS NOT NULL AND media_type IS NOT NULL AND size_bytes IS NOT NULL)),
    CONSTRAINT lesson_material_position UNIQUE (lesson_id,position) DEFERRABLE INITIALLY DEFERRED
  );
`;

const descriptions = [
  { en: "Practise how to use the present simple in everyday sentences.", ar: "تدرّب على استخدام المضارع البسيط في جمل من الحياة اليومية." },
  { en: "Practise finding the main idea and evidence in a short passage.", ar: "تدرّب على تحديد الفكرة الرئيسية والدليل في نص قصير." },
  { en: "Plan a paragraph around a clear topic sentence and supporting ideas.", ar: "خطّط لفقرة تبدأ بجملة موضوع واضحة وأفكار داعمة." },
];

export async function initializeLessonMedia() {
  await db.query(schema);
  void sweepMediaCleanup().catch(() => console.warn("media_cleanup_sweep_failed"));
  if (config.DEMO_MODE !== "true") return;
  const { rows: offerings } = await db.query<{
    id: string; year: number; lesson_en: string; lesson_ar: string; media_prefix: string | null;
  }>("SELECT id,year,lesson_en,lesson_ar,media_prefix FROM course WHERE published ORDER BY year");
  for (const offering of offerings) {
    const lessonId = `20260000-0000-4000-8200-00000000000${offering.year}`;
    const assetId = `20260000-0000-4000-8300-00000000000${offering.year}`;
    const exists = await db.query("SELECT 1 FROM lesson WHERE id=$1", [lessonId]);
    if (exists.rowCount) continue;
    const prefix = offering.media_prefix ?? `${config.DEMO_MEDIA_PREFIX}/secondary-${offering.year}`;
    if (!offering.media_prefix && !await seedMediaExists(prefix)) continue;
    await transaction(async (tx) => {
      const result = await tx.query(
        `INSERT INTO lesson(id,course_id,title,description,position)
         VALUES ($1,$2,$3,$4,1) ON CONFLICT(id) DO NOTHING`,
        [lessonId, offering.id, { en: offering.lesson_en, ar: offering.lesson_ar }, descriptions[offering.year - 1]],
      );
      if (!result.rowCount) return;
      await tx.query(
        `INSERT INTO media_asset(id,lesson_id,output_prefix,ready_prefix,mime_type,duration_ms,status)
         VALUES ($1,$2,$3,$3,'application/vnd.apple.mpegurl',32000,'ready')`,
        [assetId, lessonId, prefix],
      );
      await tx.query(
        `UPDATE lesson SET status='published',current_asset_id=$2,published_at=clock_timestamp() WHERE id=$1`,
        [lessonId, assetId],
      );
    });
  }
}

async function seedMediaExists(prefix: string) {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: config.S3_PRIVATE_BUCKET, Key: `${prefix}/master.m3u8` }),
      { abortSignal: AbortSignal.timeout(5000) });
    return true;
  } catch (error) {
    // Older external stores may have only the first fixture until the operator restores years two and three.
    if (!(error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404)) {
      console.warn("demo_media_fixture_unavailable");
    }
    return false;
  }
}
