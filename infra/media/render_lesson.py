"""Render an original synthetic English lesson to adaptive HLS."""

from pathlib import Path
from subprocess import run
from sys import argv
from tempfile import TemporaryDirectory


FIRST_YEAR = (
    ("Learn one thing well.", "The present simple", "Everyday routines / 01", "زمن المضارع البسيط",
     "The present simple. We use it for things we do regularly."),
    ("I read every day.", "Subject + verb", "The routine / 02", "أقرأ كل يوم",
     "I read every day. Start with the subject, I, and then use the verb, read."),
    ("She reads every day.", "She / he / it + verb-s", "Change the subject / 03", "هي تقرأ كل يوم",
     "She reads every day. With she, add an S to the verb. She reads."),
    ("They play football.", "Try the same sentence with he.", "Your turn / 04", "جرّب بنفسك",
     "They play football. Try saying this with he. He plays football."),
)
SECOND_YEAR = (
    ("Tell a finished story.", "The past simple", "Finished actions / 01", "زمن الماضي البسيط",
     "Use the past simple when an action started and finished in the past."),
    ("We visited Luxor.", "A regular verb uses -ed.", "Regular verbs / 02", "زرنا الأقصر",
     "We visited Luxor last Friday. Visit is a regular verb. Add E D."),
    ("We went by train.", "An irregular verb changes.", "Irregular verbs / 03", "ذهبنا بالقطار",
     "We went by train. Go is irregular. Its past simple form is went."),
    ("Did you take photos?", "Did + subject + base verb", "Your turn / 04", "هل التقطت صورًا؟",
     "Did you take photos? After did, use the base form, take."),
)
THIRD_YEAR = (
    ("Connect two ideas.", "The first conditional", "Real possibilities / 01", "الشرط الأول",
     "Use the first conditional for a possible situation and its result."),
    ("If it rains tomorrow ...", "If + present simple", "Set the condition / 02", "إذا هطل المطر غدًا",
     "If it rains tomorrow. Use the present simple in the if clause."),
    ("... we will study inside.", "Will + base verb", "Predict the result / 03", "سندرس في الداخل",
     "We will study inside. Use will and the base verb for the result."),
    ("If I finish early ...", "Finish the sentence.", "Your turn / 04", "إذا انتهيت مبكرًا",
     "If I finish early, I will call you. Now think of your own result."),
)

SANS = "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf"
SANS_BOLD = "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf"
ARABIC = "/usr/share/fonts/truetype/noto/NotoSansArabic-Regular.ttf"


def ffmpeg(*args):
    run(["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y", *args], check=True)


def draw_text(text_path, font, size, x, y, color):
    return (f"drawtext=textfile={text_path}:fontfile={font}:fontsize={size}"
            f":x={x}:y={y}:fontcolor={color}:text_shaping=1")


def render_card(work, index, card):
    title, subtitle, label, arabic, narration = card
    stem = work / f"card{index}"
    voice = stem.with_suffix(".wav")
    run(["espeak-ng", "-v", "en-gb", "-s", "145", "-w", str(voice), narration], check=True)
    layers = [
        "drawbox=x=47:y=39:w=864:h=461:color=0xf7f5ef:t=fill",
        "drawbox=x=89:y=92:w=36:h=5:color=0x8d5059:t=fill",
        "drawbox=x=89:y=393:w=742:h=1:color=0xd9d2c7:t=fill",
    ]
    for role, line, font, size, x, y, color in (
        ("label", label.upper(), SANS_BOLD, 22, 145, 78, "0x813d4a"),
        ("title", title, SANS_BOLD, 61, 86, 158, "0x101b2d"),
        ("subtitle", subtitle, SANS, 35, 89, 255, "0x364763"),
        ("arabic", arabic, ARABIC, 38, "831-tw", 300, "0x364763"),
        ("footer", "ZIAD   /   ENGLISH FOR SECONDARY SCHOOL", SANS_BOLD, 17, 89, 424, "0x555b4d"),
    ):
        text_path = work / f"{role}.txt"
        text_path.write_text(line, encoding="utf-8")
        layers.append(draw_text(text_path, font, size, x, y, color))
    rendered = stem.with_suffix(".mp4")
    ffmpeg("-f", "lavfi", "-i", "color=0x101b2d:size=960x540:rate=24",
           "-i", str(voice), "-vf", ",".join(layers),
           "-af", "adelay=400,apad", "-t", "8", "-c:v", "libx264", "-preset",
           "veryfast", "-pix_fmt", "yuv420p", "-threads", "2", "-c:a", "aac",
           "-b:a", "64k", "-ar", "48000", "-ac", "1", str(rendered))
    return rendered


def render(output, cards, original=None):
    output.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="ziad-lesson-") as temp:
        work = Path(temp)
        sources = [render_card(work, index, card) for index, card in enumerate(cards)]
        concat = work / "cards.txt"
        concat.write_text("".join(f"file '{path}'\nduration 8\n" for path in sources), encoding="utf-8")
        ffmpeg("-i", str(sources[0]), "-frames:v", "1", "-update", "1", str(output / "poster.jpg"))
        if original:
            original.parent.mkdir(parents=True, exist_ok=True)
            ffmpeg("-f", "concat", "-safe", "0", "-i", str(concat), "-t", "32", "-c", "copy",
                   "-movflags", "+faststart", str(original))
        for name, size, bitrate, maxrate in (
            ("low", "640:360", "250k", "300k"),
            ("hi", "960:540", "520k", "650k"),
        ):
            ffmpeg("-f", "concat", "-safe", "0", "-i", str(concat),
                   "-vf", f"scale={size}", "-r", "24", "-t", "32",
                   "-c:v", "libx264", "-profile:v", "main",
                   "-level:v", "3.1", "-pix_fmt", "yuv420p", "-preset", "veryfast",
                   "-threads", "2", "-b:v", bitrate, "-maxrate", maxrate, "-bufsize", maxrate,
                   "-g", "96", "-keyint_min", "96", "-sc_threshold", "0", "-c:a", "aac",
                   "-b:a", "64k", "-ar", "48000", "-ac", "1",
                   "-hls_time", "4", "-hls_playlist_type", "vod",
                   "-hls_flags", "independent_segments",
                   "-hls_segment_filename", str(output / f"{name}_%03d.ts"),
                   str(output / f"{name}.m3u8"))
    (output / "master.m3u8").write_text(
        "#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-INDEPENDENT-SEGMENTS\n"
        '#EXT-X-STREAM-INF:BANDWIDTH=475000,RESOLUTION=640x360,CODECS="avc1.4d401f,mp4a.40.2"\nlow.m3u8\n'
        '#EXT-X-STREAM-INF:BANDWIDTH=850000,RESOLUTION=960x540,CODECS="avc1.4d401f,mp4a.40.2"\nhi.m3u8\n',
        encoding="utf-8",
    )
    for name in ("low", "hi"):
        ffmpeg("-xerror", "-i", str(output / f"{name}.m3u8"), "-f", "null", "-")


if __name__ == "__main__":
    target = Path(argv[1])
    render(target, FIRST_YEAR, Path(argv[2]) if len(argv) > 2 else None)
    render(target / "secondary-2", SECOND_YEAR)
    render(target / "secondary-3", THIRD_YEAR)
