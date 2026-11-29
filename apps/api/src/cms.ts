import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { demoDescriptions, demoHomepage, type CmsContent } from "./cms-content.js";
import { config } from "./config.js";
import { db, transaction } from "./database.js";
import { DomainError } from "./school.js";

const schema = `
  ALTER TABLE course ADD COLUMN IF NOT EXISTS description_en text NOT NULL DEFAULT '';
  ALTER TABLE course ADD COLUMN IF NOT EXISTS description_ar text NOT NULL DEFAULT '';
  CREATE TABLE IF NOT EXISTS cms_revision (
    id uuid PRIMARY KEY,
    version integer NOT NULL UNIQUE CHECK (version > 0),
    kind text NOT NULL CHECK (kind IN ('seed','draft','publish','rollback')),
    restored_from_id uuid REFERENCES cms_revision(id),
    actor_id uuid REFERENCES "user"(id) ON DELETE SET NULL,
    content jsonb NOT NULL CHECK (jsonb_typeof(content)='object'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((kind='rollback') = (restored_from_id IS NOT NULL))
  );
  CREATE TABLE IF NOT EXISTS cms_state (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    version integer NOT NULL CHECK (version > 0),
    published_id uuid NOT NULL REFERENCES cms_revision(id),
    draft_id uuid REFERENCES cms_revision(id)
  );
  CREATE INDEX IF NOT EXISTS cms_public_history ON cms_revision(version DESC) WHERE kind <> 'draft';
`;

type Kind = "seed" | "draft" | "publish" | "rollback";
type RevisionSummary = {
  id: string;
  version: number;
  createdAt: string;
  kind: Kind;
  restoredFromId: string | null;
};
type Revision = RevisionSummary & { content: CmsContent };
type CmsState = {
  version: number;
  published_id: string;
  draft_id: string | null;
};
type AdminView = {
  version: number;
  published: Revision;
  draft: Revision | null;
  history: RevisionSummary[];
};

export class MissingTranslations extends DomainError {
  constructor(public fields: string[]) {
    super(422, "cms_translation_required");
  }
}

async function insertRevision(
  tx: PoolClient,
  version: number,
  kind: Kind,
  content: CmsContent,
  actorId: string | null,
  restoredFromId: string | null = null,
) {
  const id = randomUUID();
  await tx.query(
    `INSERT INTO cms_revision (id,version,kind,actor_id,content,restored_from_id)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [id, version, kind, actorId, content, restoredFromId],
  );
  return id;
}

// Use the same transaction as the published pointer so checkout and catalog see one price.
async function projectCatalog(tx: PoolClient, content: CmsContent) {
  for (const course of content.courses) {
    await tx.query(
      `UPDATE course SET title_en=$2,title_ar=$3,description_en=$4,description_ar=$5,price_minor=$6,
         yearly_price_minor=coalesce($7::integer, yearly_price_minor)
       WHERE id=$1`,
      [course.id, course.title.en, course.title.ar, course.description.en, course.description.ar, course.priceMinor,
        course.yearlyPriceMinor ?? null],
    );
  }
}

export async function initializeCms() {
  await transaction(async (tx) => {
    await tx.query(schema);
    const present = await tx.query("SELECT 1 FROM cms_state");
    if (present.rowCount) return;

    const { rows } = await tx.query<{
      id: string; year: number; title_en: string; title_ar: string;
      description_en: string; description_ar: string; price_minor: number; yearly_price_minor: number | null;
    }>(`SELECT id,year,title_en,title_ar,description_en,description_ar,price_minor,yearly_price_minor
        FROM course WHERE published ORDER BY year`);
    const demo = config.DEMO_MODE === "true";
    const blank = { en: "", ar: "" };
    const content: CmsContent = {
      homepage: demo ? demoHomepage : { teacherName: blank, headline: blank, subtitle: blank, bio: blank },
      courses: rows.map((course) => {
        const description = demo ? demoDescriptions[course.year - 1] : blank;
        return {
          id: course.id,
          year: course.year,
          title: { en: course.title_en, ar: course.title_ar },
          description: {
            en: course.description_en || description.en,
            ar: course.description_ar || description.ar,
          },
          priceMinor: course.price_minor,
          ...(course.yearly_price_minor ? { yearlyPriceMinor: course.yearly_price_minor } : {}),
        };
      }),
    };
    const seedId = await insertRevision(tx, 1, "seed", content, null);
    await projectCatalog(tx, content);
    await tx.query("INSERT INTO cms_state (version,published_id) VALUES (1,$1)", [seedId]);
  });
}

const publicRevision = `jsonb_build_object(
  'id',p.id,'version',p.version,'createdAt',p.created_at,'kind',p.kind,
  'restoredFromId',p.restored_from_id,'content',p.content
)`;

export async function readPublishedCms() {
  const { rows } = await db.query<{ published: Revision }>(
    `SELECT ${publicRevision} AS published FROM cms_state s JOIN cms_revision p ON p.id=s.published_id`,
  );
  return rows[0];
}

export async function readAdminCms(connection: PoolClient | typeof db = db) {
  const { rows } = await connection.query<AdminView>(
    `SELECT s.version,${publicRevision} AS published,
       CASE WHEN d.id IS NOT NULL THEN jsonb_build_object(
         'id',d.id,'version',d.version,'createdAt',d.created_at,'kind',d.kind,
         'restoredFromId',d.restored_from_id,'content',d.content
       ) END AS draft,
       (SELECT jsonb_agg(jsonb_build_object(
          'id',h.id,'version',h.version,'createdAt',h.created_at,'kind',h.kind,'restoredFromId',h.restored_from_id
        ) ORDER BY h.version DESC)
        FROM (SELECT id,version,created_at,kind,restored_from_id FROM cms_revision WHERE kind <> 'draft'
          ORDER BY version DESC LIMIT 30) h) AS history
     FROM cms_state s JOIN cms_revision p ON p.id=s.published_id
     LEFT JOIN cms_revision d ON d.id=s.draft_id`,
  );
  return rows[0];
}

async function lockedState(tx: PoolClient, expectedVersion: number) {
  const { rows } = await tx.query<CmsState>("SELECT * FROM cms_state WHERE singleton FOR UPDATE");
  const current = rows[0];
  if (current.version !== expectedVersion) throw new DomainError(409, "cms_version_conflict");
  return current;
}

async function validateCatalog(tx: PoolClient, content: CmsContent) {
  const { rows } = await tx.query<{ id: string; year: number }>(
    "SELECT id,year FROM course WHERE published ORDER BY year FOR SHARE",
  );
  const submitted = [...content.courses].sort((a, b) => a.year - b.year);
  if (rows.length !== submitted.length ||
      !rows.every((course, index) => course.id === submitted[index].id && course.year === submitted[index].year)) {
    throw new DomainError(422, "cms_catalog_mismatch");
  }
  return { ...content, courses: submitted };
}

function validateTranslations(content: CmsContent) {
  const fields: string[] = [];
  function requireText(path: string, value: { en: string; ar: string }) {
    for (const locale of ["en", "ar"] as const) {
      if (!value[locale]) fields.push(`${path}.${locale}`);
    }
  }
  for (const field of ["teacherName", "headline", "subtitle", "bio"] as const) {
    requireText(`homepage.${field}`, content.homepage[field]);
  }
  for (const course of content.courses) {
    requireText(`courses.${course.year}.title`, course.title);
    requireText(`courses.${course.year}.description`, course.description);
  }
  if (fields.length) throw new MissingTranslations(fields);
}

async function readRevisionContent(tx: PoolClient, revisionId: string, kind: "draft" | "public") {
  const { rows } = await tx.query<{ content: CmsContent }>(
    `SELECT content FROM cms_revision WHERE id=$1 AND (kind='draft')=$2`,
    [revisionId, kind === "draft"],
  );
  if (!rows.length) throw new DomainError(404, "cms_revision_not_found");
  return rows[0].content;
}

export async function saveCmsDraft(actorId: string, expectedVersion: number, submitted: CmsContent) {
  return transaction(async (tx) => {
    const current = await lockedState(tx, expectedVersion);
    const content = await validateCatalog(tx, submitted);
    const version = current.version + 1;
    const id = await insertRevision(tx, version, "draft", content, actorId);
    await tx.query("UPDATE cms_state SET version=$1,draft_id=$2 WHERE singleton", [version, id]);
    return readAdminCms(tx);
  });
}

export async function publishCmsDraft(actorId: string, expectedVersion: number) {
  return transaction(async (tx) => {
    const current = await lockedState(tx, expectedVersion);
    if (!current.draft_id) throw new DomainError(409, "cms_no_draft");
    const draft = await readRevisionContent(tx, current.draft_id, "draft");
    validateTranslations(draft);
    const content = await validateCatalog(tx, draft);
    const version = current.version + 1;
    const id = await insertRevision(tx, version, "publish", content, actorId);
    await projectCatalog(tx, content);
    await tx.query("UPDATE cms_state SET version=$1,published_id=$2,draft_id=NULL WHERE singleton", [version, id]);
    return readAdminCms(tx);
  });
}

export async function rollbackCms(actorId: string, expectedVersion: number, sourceId: string) {
  return transaction(async (tx) => {
    const current = await lockedState(tx, expectedVersion);
    if (sourceId === current.published_id) return readAdminCms(tx);
    const previous = await readRevisionContent(tx, sourceId, "public");
    const content = await validateCatalog(tx, previous);
    const version = current.version + 1;
    const id = await insertRevision(tx, version, "rollback", content, actorId, sourceId);
    await projectCatalog(tx, content);
    // A rollback changes live content without replacing a teacher's unfinished draft.
    await tx.query("UPDATE cms_state SET version=$1,published_id=$2 WHERE singleton", [version, id]);
    return readAdminCms(tx);
  });
}
