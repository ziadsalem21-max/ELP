FROM docker.io/library/python:3.13-slim@sha256:bf44cdfcb76cd3b41e879bc058fc37ec5872002ccfde7fcb765e218cde0cd79c AS ffmpeg
RUN apt-get update \
    && apt-get -y upgrade \
    && apt-get install -y --no-install-recommends ffmpeg=7:7.1.5-0+deb13u1 \
    && rm -rf /var/lib/apt/lists/*

FROM ffmpeg AS video
RUN apt-get update \
    && apt-get install -y --no-install-recommends espeak-ng=1.52.0+dfsg-5 fonts-noto-core=20201225-2 \
    && rm -rf /var/lib/apt/lists/*
COPY render_lesson.py /render_lesson.py
RUN python /render_lesson.py /assets /fixtures/upload.mp4

FROM ffmpeg AS worker
COPY requirements.txt requirements-worker.txt /
# pip and setuptools (with the copies of urllib3, certifi and msgpack vendored inside pip) are not needed once installed.
RUN pip install --no-cache-dir --requirement /requirements-worker.txt && python -m pip uninstall -y pip setuptools wheel
COPY --from=video /fixtures/upload.mp4 /fixtures/upload.mp4
COPY storage.py queue_jobs.py transcode.py worker.py /
# Disk-backed scratch space (named volume) for sources and HLS output.
RUN mkdir /work && chown 65534:65534 /work
USER 65534:65534
ENTRYPOINT ["python", "-u", "/worker.py"]

FROM docker.io/library/python:3.13-slim@sha256:bf44cdfcb76cd3b41e879bc058fc37ec5872002ccfde7fcb765e218cde0cd79c
RUN apt-get update && apt-get -y upgrade && rm -rf /var/lib/apt/lists/*
COPY requirements.txt /requirements.txt
RUN pip install --no-cache-dir --requirement /requirements.txt && python -m pip uninstall -y pip setuptools wheel
COPY --from=video /assets /assets
COPY storage.py /storage.py
USER 65534:65534
ENTRYPOINT ["python", "/storage.py"]
CMD ["seed"]
