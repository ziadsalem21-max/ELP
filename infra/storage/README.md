# External S3 storage and recovery

## Run SeaweedFS on a dedicated Linux VM

Run the storage Compose file on a Linux VM attached to a private network. Keep the hypervisor separate. Put the SeaweedFS data volume on persistent VM storage sized for originals, HLS renditions, uploads in progress and free space during a restore. The single storage node can lose availability during host, disk or service failure.

Create a VM-local `/etc/ziad/storage.env` readable only by the operator. Set `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` to new random values. Set `S3_BIND_ADDRESS` to the VM's private address and `S3_PORT` to the desired port. Leaving the address unset binds S3 to loopback. Allow that port only from the application and backup hosts. Use TLS or an encrypted private network for cross-host traffic. The Compose service publishes the S3 port alone.

```sh
docker compose --env-file /etc/ziad/storage.env -f infra/storage/compose.yml up -d --wait
```

With Podman use `podman compose` and a provider that supports `up --wait`. Keep the storage Compose project name and its volume across upgrades and restarts. The environment key pair configures the SeaweedFS fallback admin identity. Provision distinct scoped application, backup and restore identities before commercial deployment, and confirm each identity's permissions on the pinned server. Keep anonymous reads disabled for the paid media, assignment and receipt buckets. [SeaweedFS S3 credentials](https://github.com/seaweedfs/seaweedfs/wiki/S3-Credentials)

## Back up and restore objects

Build the maintenance image from the repository root. `docker` can be replaced by `podman` for build and run.

```sh
docker build -t localhost/ziad-s3-maintenance infra/storage
```

Create two restricted environment files outside the repository, one per endpoint. Set `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, and `S3_REGION` where the region differs from `us-east-1`. Use the endpoint reachable from inside the maintenance container. For the all-in-one stack, add `--network ziad_objects` and set `S3_ENDPOINT=http://storage:8333`, substituting the Compose project name if it differs from `ziad`.

Use an encrypted, independently backed-up snapshot directory. In these Linux examples `/srv/ziad-backups` must already exist and be writable by the chosen container user. The examples use the current operator UID and GID on Docker. On rootless Podman add `--userns=keep-id` to preserve that mapping. On a host enforcing SELinux, use `:Z` on a dedicated backup directory if a private container label is required.

```sh
docker run --rm --user "$(id -u):$(id -g)" \
  --env-file /etc/ziad/s3-source.env -v /srv/ziad-backups:/backup \
  localhost/ziad-s3-maintenance backup --bucket course-private \
  --bundle /backup/checkpoint-001
```

Pause writes for the checkpoint. The tool streams the bytes into hash-named files and records keys, sizes, SHA-256, user metadata and HTTP content headers in `manifest.json`. A completed backup publishes its manifest last. Keep the manifest and object files together. Add `--prefix demo-hls/` to copy only that directory. Repeat per bucket and keep PostgreSQL's snapshot and the object checkpoint together so the application references the same objects after recovery.

Restore to a new bucket or an empty prefix and keep the destination disconnected from writers until verification succeeds. Pre-create the bucket with the intended policies, or use `--create-bucket` in a controlled recovery environment. Use `--assert-private` for private buckets and omit it for intentionally public objects.

```sh
docker run --rm --user "$(id -u):$(id -g)" \
  --env-file /etc/ziad/s3-replacement.env -v /srv/ziad-backups:/backup:ro \
  localhost/ziad-s3-maintenance restore --bucket course-private \
  --bundle /backup/checkpoint-001 --assert-private
```

The tool checks the bundle before writing, rejects a populated destination scope and reads restored objects back to verify the inventory, every SHA-256 and the recorded headers. A failed upload can leave a partial destination. Resolve the failure and retry on a separate empty bucket, or clear the known recovery scope using the operator's storage tooling. The `verify` action repeats integrity checks without writing. The copy covers current object contents and the recorded headers. Recreate access policies, encryption settings, lifecycle, object tags and version retention separately. PostgreSQL requires its own backup and restore workflow.

## Move the application to the replacement endpoint

1. Pause uploads and content changes. Back up PostgreSQL and S3 for the same checkpoint. Keep the original endpoint and its data available for rollback.
2. Restore and verify each bucket on the replacement. Check S3 permissions, bucket and prefix names, and private object access from the application network.
3. Configure the application and worker with the replacement `S3_ENDPOINT`, `S3_REGION`, credentials and bucket names using the application external storage mode. Keep existing object keys and prefixes. Restart the affected services.
4. Test published images and a paid video through the application, then accept one controlled upload. Resume writes after both paths pass. If validation fails before writes resume, revert the endpoint configuration and restart. If writes have resumed, reconcile the new objects and database references before reverting.

For the local application, stop the default project with `docker compose --profile app down` or its Podman equivalent. Keep its volumes. Save the original environment configuration privately, update the existing application `.env` with the external endpoint and S3 credentials, and start with `node scripts/start-local.mjs --engine docker --external-storage` (or `--engine podman`). The override skips local storage and the demo media initializer. It requires a Compose provider that supports `!reset` and `!override`. Keep the recorded object prefix unchanged during a migration. To return to the original store, stop the external-mode app, restore the original configuration and run the default launcher again.

## Isolated qualification

From the repository root, use Node.js and a running supported container engine. The fixture uses a random Compose project, two storage services with distinct generated credentials, separate data volumes and a backup volume. It binds no host ports. It removes the fixture's containers, volumes and image tags on completion.

```sh
node infra/storage/qualify.mjs podman
node infra/storage/qualify.mjs docker
```

The test restores the synthetic HLS lesson onto an empty replacement, checks duplicate restore rejection, stops the source, and restarts and qualifies the replacement without reseeding. Results cover the storage layer. Test application cutover, backup location failure and network reachability separately on the target machines.

### Verification on 16 November 2026

- `node infra/storage/qualify.mjs podman` exited 0 on Windows with Node.js 24.12.0, Podman 6.0.2 and Docker Compose 5.1.4 as provider. Fixture `ziad-storage-qa-3282aee45bd9` restored 20 objects totaling 1,479,164 bytes and checked key, size, SHA-256, headers and anonymous read denial for each object.
- A repeat restore rejected the populated scope. With the source stopped, the replacement recovered from restart and passed integrity, private HLS checks for two renditions and 16 segments, HEAD and range requests, and multipart completion and abort. The fixture removed its containers, volumes, network and image tags.
- A separate `infra/storage/compose.yml` fixture published one ephemeral loopback port, passed the health check and returned 403 for an unsigned bucket list. The fixture was removed. Docker Engine, a Proxmox VM, cross-host TLS and PostgreSQL recovery remain to be checked on their target environments.
