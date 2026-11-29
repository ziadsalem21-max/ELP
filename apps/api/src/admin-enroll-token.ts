import { db } from "./database.js";
import { issueEnrollToken } from "./enroll-token.js";

// Usage (production): docker compose exec api node dist/admin-enroll-token.js [teacher-email]
try {
  const { token, email, expiresAt } = await issueEnrollToken(process.argv[2]);
  console.log(`Teacher: ${email}`);
  console.log(`Enrollment token (shown once, valid until ${expiresAt.toISOString()}):`);
  console.log(token);
  console.log("Enter it on the teacher sign-in page when setting up the authenticator.");
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not issue a token.");
  process.exitCode = 1;
} finally {
  await db.end();
}
