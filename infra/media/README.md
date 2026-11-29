# Demo lesson and storage qualification

Build and seed synthetic lessons for all three school years. FFmpeg renders original
instruction cards with Arabic on-screen text and English narration generated
locally by eSpeak NG. The 32-second lesson has two H.264/AAC HLS renditions
(360p and 540p) and a poster. Rendered assets are produced at image build time.
The runtime image contains the rendered files and the storage client.

From the repository root, run:

```powershell
podman compose --profile app run --build --rm media-init
podman compose --profile app run --rm media-init qualify
```

The service uses `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`,
`S3_SECRET_ACCESS_KEY`, `S3_PRIVATE_BUCKET` and `DEMO_MEDIA_PREFIX`.
The master keys are `demo-hls/master.m3u8`, `demo-hls/secondary-2/master.m3u8`
and `demo-hls/secondary-3/master.m3u8` in `course-private`. Variant playlist
and segment URLs are relative to each master. Keep S3 on the private object network.

The default `seed` command creates the bucket if necessary and writes changed
assets in segment-to-playlist order. It then runs qualification. Repeated seeds
compare length, media type and SHA-256 metadata and preserve matching objects.
`qualify` checks anonymous read denial, playlist and segment integrity,
poster HEAD metadata, and HTTP 206 byte ranges. It also exercises multipart
create, list, complete, retrieval across the part boundary and abort using
a temporary key under `_qualification/`. It deletes its completed fixture.
The `qualify` command never repairs or seeds demo assets, so a passing run
after restarting storage provides persistence evidence.

## Verification on 14 November 2026

- The image build decoded both complete variants with FFmpeg. FFprobe reported
  H.264 Main and AAC LC at 640×360 and 960×540. The master plays 32 seconds and
  each variant references eight four-second MPEG-TS segments.
- SeaweedFS 4.53 accepted the 20 demo objects. A repeated seed wrote zero
  objects. Both authenticated reads and anonymous read denial were checked.
- After `podman compose restart storage`, the qualifier read two renditions
  and all 16 segments without reseeding. The first immediate post-restart
  multipart listing did not confirm both uploads. The next qualifier passed.
  The final version checks part numbers and ETags with up to four observations.
- In the final image, both standalone qualification and repeat seeding passed,
  including multipart integrity, HTTP 206 across the part boundary, and abort.

## Teacher uploads

The teacher uploads an original from Video studio after satisfying TOTP. The API checks the container header and streams the file into private storage. The worker claims a PostgreSQL job, verifies the clip with FFprobe, encodes two HLS renditions and uploads the output. The teacher publishes the ready asset. Students access it through the session-bound playback gateway, which also authorizes progress updates.

The limits are 2 GiB and three hours per source, with a four-hour job deadline. Uploads above 200 MiB use the resumable multipart path: the browser sends 32 MiB parts to object storage through signed URLs under `/media-upload` and the API completes the upload and queues the job. The worker renews its job claim every five seconds, writes progress to the asset row and keeps its scratch files on the `mediawork` volume. Use `podman compose --profile app logs media-worker` to inspect processing. The worker has a separate CPU and memory budget. The integrated smoke checks an uploaded file through processing, publication, Chromium playback, resume and archival. For load, restore and release evidence see the [handover](../../HANDOVER.md).
