FROM docker.io/library/python:3.13-slim@sha256:bf44cdfcb76cd3b41e879bc058fc37ec5872002ccfde7fcb765e218cde0cd79c
RUN apt-get update && apt-get -y upgrade && rm -rf /var/lib/apt/lists/*
COPY requirements.txt /requirements.txt
RUN pip install --no-cache-dir --requirement /requirements.txt && python -m pip uninstall -y pip setuptools wheel
COPY s3-maintenance.py /s3-maintenance.py
RUN install -d -m 0700 -o 65534 -g 65534 /backup
USER 65534:65534
ENTRYPOINT ["python", "/s3-maintenance.py"]
