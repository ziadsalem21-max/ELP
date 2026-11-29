"""Validate local video files and write flat, relative HLS output."""

from dataclasses import dataclass
import json
from math import isfinite
from os import environ, killpg
from pathlib import Path
import re
from signal import SIGKILL
from subprocess import DEVNULL, PIPE, Popen, TimeoutExpired
from threading import Thread


INPUTS = {
    "video/mp4": "mov",
    "video/quicktime": "mov",
    "video/webm": "matroska",
    "video/x-matroska": "matroska",
}
MAX_PIXELS = 3840 * 2160
MAX_FILE_BYTES = 24 * 1024 * 1024
# 3 h at the rendition ceilings (450k + 2.2M video, 96k audio each) is about 3.8 GB.
MAX_OUTPUT_BYTES = 4 * 1024 * 1024 * 1024
MAX_SEGMENTS = 3000
FPS = 30
GOP_SECONDS = 4
PROBE_CPU_SECONDS = 300


class MediaError(Exception):
    def __init__(self, code, *, retry=False):
        super().__init__(code)
        self.code = code
        self.retry = retry


@dataclass(frozen=True)
class Video:
    width: int
    height: int
    duration: float
    stream: int
    has_audio: bool


def follow_progress(stream, state):
    """Keep the newest `-progress` position (seconds of media encoded) in `state`."""
    with stream:
        for raw in stream:
            key, _, value = raw.decode("ascii", "replace").strip().partition("=")
            if key in ("out_time_us", "out_time_ms"):  # ffmpeg reports microseconds under both names
                try:
                    state["seconds"] = max(0, int(value)) / 1_000_000
                except ValueError:
                    pass


def tool(args, cwd, tick, cpu_seconds, code, output=DEVNULL, on_progress=None):
    tick()
    # Keep connection credentials and proxy settings out of the child environment.
    env = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": str(cwd), "LC_ALL": "C.UTF-8"}
    # Long encodes are bounded by the job's wall-clock deadline, not by CPU seconds.
    limits = [f"--cpu={cpu_seconds}"] if cpu_seconds else []
    command = [
        "prlimit", *limits, f"--fsize={MAX_FILE_BYTES}", "--core=0",
        "--nofile=128", "--", *args,
    ]
    state = {"seconds": 0.0}
    with Popen(command, cwd=cwd, env=env, stdin=DEVNULL, stdout=PIPE if on_progress else output,
               stderr=DEVNULL, start_new_session=True) as process:
        if on_progress:
            Thread(target=follow_progress, args=(process.stdout, state), daemon=True).start()
        try:
            while True:
                tick()
                if on_progress:
                    on_progress(state["seconds"])
                try:
                    status = process.wait(timeout=0.5)
                    break
                except TimeoutExpired:
                    continue
        finally:
            if process.poll() is None:
                try:
                    killpg(process.pid, SIGKILL)
                except ProcessLookupError:
                    pass
                process.wait()
        if status:
            raise MediaError(code)


def input_options(filename, mime, threads):
    if mime not in INPUTS:
        raise MediaError("worker_invalid_media")
    demuxer = INPUTS[mime]
    args = [
        "-protocol_whitelist", "file", "-f", demuxer, "-probesize", "5242880",
        "-analyzeduration", "5000000", "-max_alloc", "134217728",
        "-threads", str(threads), "-max_pixels", str(MAX_PIXELS),
    ]
    if demuxer == "mov":
        args.extend(("-enable_drefs", "0", "-use_absolute_path", "0"))
    return [*args, "-i", str(filename)]


def inspect(source, mime, max_duration, threads, tick, seconds):
    report = source.parent / "probe.json"
    with report.open("wb") as output:
        tool(
            ["ffprobe", "-hide_banner", "-v", "error",
             *input_options(source, mime, threads), "-show_entries",
             "format=duration:stream=index,codec_type,width,height,channels,sample_rate:"
             "stream_disposition=attached_pic:stream_side_data=rotation", "-of", "json"],
            source.parent, tick, PROBE_CPU_SECONDS, "worker_invalid_media", output,
        )
    try:
        info = json.loads(report.read_text(encoding="utf-8"))
        duration = float(info["format"]["duration"])
        streams = info["streams"]
        videos = [
            stream for stream in streams if stream["codec_type"] == "video"
            and not stream.get("disposition", {}).get("attached_pic")
        ]
        if len(videos) != 1 or not isfinite(duration) or duration < 0.125:
            raise ValueError("The source does not have a supported video timeline")
        video = videos[0]
        width, height = int(video["width"]), int(video["height"])
        if min(width, height) < 16 or max(width, height) > 3840 or width * height > MAX_PIXELS:
            raise MediaError("worker_media_limit")
        rotation = next((item["rotation"] for item in video.get("side_data_list", [])
                         if "rotation" in item), 0)
        if rotation % 90:
            raise MediaError("worker_invalid_media")
        if rotation % 180:
            width, height = height, width
        audio = next((stream for stream in streams if stream["codec_type"] == "audio"), None)
        if audio and (int(audio["channels"]) > 8 or int(audio["sample_rate"]) > 192000):
            raise MediaError("worker_media_limit")
    except (AttributeError, KeyError, TypeError, ValueError, OverflowError) as exc:
        raise MediaError("worker_invalid_media") from exc
    if duration > max_duration:
        raise MediaError("worker_media_limit")
    return Video(width, height, duration, int(video["index"]), audio is not None)


def renditions(video):
    """Name, size, CRF and maxrate (kbit/s) per output; a source no larger than the first is not repeated."""
    variants = []
    for name, bounds, crf, maxrate in (
        ("low", (640, 360), 26, 450),
        ("hi", (1280, 720), 24, 2200),
    ):
        if video.height > video.width:
            bounds = bounds[::-1]
        ratio = min(1, bounds[0] / video.width, bounds[1] / video.height)
        width = max(2, int(video.width * ratio) // 2 * 2)
        height = max(2, int(video.height * ratio) // 2 * 2)
        if not variants or variants[0][1:3] != (width, height):
            variants.append((name, width, height, crf, maxrate))
    return variants


def validate_playlist(output, name, duration):
    lines = (output / f"{name}.m3u8").read_text(encoding="utf-8").splitlines()
    segments = [line for line in lines if line and not line.startswith("#")]
    if (not lines or lines[0] != "#EXTM3U" or "#EXT-X-ENDLIST" not in lines
            or not segments or len(segments) > MAX_SEGMENTS):
        raise MediaError("worker_encode_error")
    total = 0
    durations = [float(line[8:].rstrip(",")) for line in lines if line.startswith("#EXTINF:")]
    if len(durations) != len(segments) or abs(sum(durations) - duration) > max(2, duration * 0.001):
        raise MediaError("worker_encode_error")
    for index, filename in enumerate(segments):
        if filename != f"{name}_{index:03d}.ts":
            raise MediaError("worker_encode_error")
        segment = output / filename
        size = segment.stat().st_size
        with segment.open("rb") as body:
            if not size or size % 188 or body.read(1) != b"G":
                raise MediaError("worker_encode_error")
        total += size
    return total


def encode(source, mime, video, threads, tick, on_progress=None):
    """One decode and filter graph feeding two H.264/AAC HLS renditions."""
    output = source.parent / "hls"
    output.mkdir()
    opts = input_options(source, mime, threads)
    variants = renditions(video)
    gop = str(FPS * GOP_SECONDS)
    chain = f"[0:{video.stream}]fps={FPS},setsar=1"
    if len(variants) > 1:
        labels = "".join(f"[s{i}]" for i in range(len(variants)))
        graph = ";".join(
            [f"{chain},split={len(variants)}{labels}"]
            + [f"[s{i}]scale={w}:{h}[v{i}]" for i, (_, w, h, _, _) in enumerate(variants)]
        )
    else:
        graph = f"{chain},scale={variants[0][1]}:{variants[0][2]}[v0]"
    command = [
        "ffmpeg", "-nostdin", "-hide_banner", "-v", "error", "-nostats", "-y", "-xerror",
        "-progress", "pipe:1", "-filter_threads", str(threads), *opts,
        "-filter_complex", graph,
    ]
    for index, (name, _, _, crf, maxrate) in enumerate(variants):
        command += [
            "-map", f"[v{index}]", "-map", "0:a:0?", "-map_metadata", "-1", "-map_chapters", "-1",
            "-t", str(video.duration),
            "-c:v", "libx264", "-profile:v", "main", "-level:v", "3.1",
            "-pix_fmt", "yuv420p", "-preset", "veryfast", "-threads", str(threads),
            "-crf", str(crf), "-maxrate", f"{maxrate}k", "-bufsize", f"{maxrate * 2}k",
            "-g", gop, "-keyint_min", gop, "-sc_threshold", "0",
            "-c:a", "aac", "-b:a", "96k", "-ar", "48000", "-ac", "2",
            "-f", "hls", "-hls_time", str(GOP_SECONDS), "-hls_playlist_type", "vod",
            "-hls_flags", "independent_segments",
            "-hls_segment_filename", f"{name}_%03d.ts", f"{name}.m3u8",
        ]
    tool(command, output, tick, None, "worker_encode_error", on_progress=on_progress)
    total_bytes = 0
    master = ["#EXTM3U", "#EXT-X-VERSION:6", "#EXT-X-INDEPENDENT-SEGMENTS"]
    for name, width, height, _, maxrate in variants:
        total_bytes += validate_playlist(output, name, video.duration)
        if total_bytes > MAX_OUTPUT_BYTES:
            raise MediaError("worker_media_limit")
        codecs = "avc1.4d401f,mp4a.40.2" if video.has_audio else "avc1.4d401f"
        bandwidth = (maxrate + (96 if video.has_audio else 0) + 140) * 1000
        master.extend([
            f'#EXT-X-STREAM-INF:BANDWIDTH={bandwidth},RESOLUTION={width}x{height},CODECS="{codecs}"',
            f"{name}.m3u8",
        ])
    _, width, height, _, _ = variants[-1]
    tool(
        ["ffmpeg", "-nostdin", "-hide_banner", "-v", "error", "-y", "-xerror", *opts,
         "-map", f"0:{video.stream}", "-frames:v", "1", "-vf",
         f"scale={width}:{height},setsar=1", "-threads", str(threads),
         "-map_metadata", "-1", "-update", "1", "poster.jpg"],
        output, tick, PROBE_CPU_SECONDS, "worker_encode_error",
    )
    (output / "master.m3u8").write_text("\n".join(master) + "\n", encoding="utf-8")
    if any(not re.fullmatch(r"(?:master|low|hi)\.m3u8|(?:low|hi)_\d{3,8}\.ts|poster\.jpg", file.name)
           for file in output.iterdir()):
        raise MediaError("worker_encode_error")
    return output
