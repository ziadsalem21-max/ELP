import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const engine = process.argv[2] ?? "docker";
if (!["docker", "podman"].includes(engine) || process.argv.length > 3) {
  console.error("Usage: node infra/storage/qualify.mjs [docker|podman]");
  process.exit(2);
}

const project = `ziad-storage-qa-${randomBytes(6).toString("hex")}`;
const composeFile = fileURLToPath(new URL("./compose.qa.yml", import.meta.url));
const compose = ["compose", "-p", project, "-f", composeFile];
const environment = {
  ...process.env,
  ZIAD_QA_PROJECT: project,
  ZIAD_QA_SOURCE_ACCESS_KEY: randomBytes(12).toString("hex"),
  ZIAD_QA_SOURCE_SECRET_KEY: randomBytes(24).toString("hex"),
  ZIAD_QA_TARGET_ACCESS_KEY: randomBytes(12).toString("hex"),
  ZIAD_QA_TARGET_SECRET_KEY: randomBytes(24).toString("hex"),
};

function run(args, capture = false) {
  const result = spawnSync(engine, [...compose, ...args], {
    env: environment,
    encoding: "utf8",
    stdio: capture ? "pipe" : "inherit",
  });
  if (result.error) throw result.error;
  return result;
}

function checked(...args) {
  if (run(args).status !== 0) {
    throw new Error(`${engine} compose ${args.join(" ")} failed`);
  }
}

console.log(`Qualifying S3 backup and endpoint replacement in ${project} via ${engine}`);
let started = false;
try {
  checked("build", "seed-source", "backup-source");
  started = true;
  checked("up", "-d", "--wait", "source", "replacement");
  checked("run", "--rm", "--no-deps", "seed-source");
  checked("run", "--rm", "--no-deps", "backup-source");
  checked("run", "--rm", "--no-deps", "restore-replacement");
  const repeated = run(["run", "--rm", "--no-deps", "restore-replacement"], true);
  if (repeated.status !== 1 || !repeated.stderr.includes("Restore requires an empty destination")) {
    throw new Error("A second restore did not reject the already populated destination");
  }
  console.log("PASS restore rejects a populated destination");

  checked("stop", "source");
  checked("restart", "replacement");
  checked("up", "-d", "--wait", "replacement");
  checked("run", "--rm", "--no-deps", "verify-replacement");
  checked("run", "--rm", "--no-deps", "verify-replacement-media");
  console.log("PASS independent S3 endpoint serves restored private media after restart without the source");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (started) {
    if (process.exitCode) run(["ps", "-a"]);
    if (run(["down", "--volumes"]).status !== 0) {
      process.exitCode = 1;
    } else {
      const removed = spawnSync(engine, ["image", "rm", `localhost/${project}-media`, `localhost/${project}-maintenance`], {
        env: environment,
        stdio: "inherit",
      });
      if (removed.status !== 0) process.exitCode = 1;
    }
  }
}
